// SPDX-License-Identifier: MIT
// Copyright (c) 2026 alfinium

/**
 * Background page: wires the modules together.
 *
 *  - one MailboxSync per mailbox (sync/mailbox.mjs), one MailStore per
 *    Thunderbird account (tb/mail-store.mjs), one shared EchoRegistry;
 *  - per mailbox, the calendar objects (invitation table, calendar store,
 *    scheduler, calendar engine), handed to its MailboxSync and rebuilt with
 *    it; Thunderbird's calendars themselves are made by the first pass that
 *    needs them, never at load time;
 *  - the confirmation window of meeting messages (confirm/confirm.mjs): one
 *    question at a time, each under a one-use token;
 *  - every request goes through a verified connection (sync443Net) and an
 *    EasClient built with the mailbox's own origin, password and pins;
 *  - local actions (tb/events.mjs) become journal entries, sent shortly after;
 *    so are the changes the user makes in the mailbox's calendars;
 *  - fail-closed sending (send.mjs), installed before anything else;
 *  - the settings page talks to us through runtime.sendMessage (protocol in
 *    options/options.mjs) and follows our records through storage.onChanged;
 *  - timers (alarms), the "Synchronize" button and menus.
 *
 * What the user sees is in the language of Thunderbird (i18n.mjs); the log
 * stays in French. Nothing here holds a password longer than the client
 * that uses it.
 */

import { Store, checkMailbox, newIds, SYNC_KINDS, CALENDAR_PERIODS, TASK_FILTERS } from "./sync/store.mjs";
import { parseServer } from "./core/server.mjs";
import { EasClient, EasError, ERR } from "./transport/client.mjs";
import { emailAddress, personName } from "./core/sanitize.mjs";
import { userInformationRequest, parseUserInformation } from "./core/protocol.mjs";
import { log, setDebugFor, getLog, clearLog, loadLog, errorCode } from "./log.mjs";
import { installSendHandler } from "./send.mjs";
import { initialHealth } from "./sync/health.mjs";
import { MailboxSync, MAIL_REMOVAL } from "./sync/mailbox.mjs";
import { MailStore } from "./tb/mail-store.mjs";
import { LocalEvents } from "./tb/events.mjs";
import { EchoRegistry } from "./sync/echo.mjs";
import { InvitationTable } from "./sync/invitations.mjs";
import { CalendarStore } from "./tb/calendar-store.mjs";
import { Scheduler, EXPIRED } from "./sync/scheduling.mjs";
import { PimSync } from "./sync/pim.mjs";
import { ContactStore } from "./tb/contact-store.mjs";
import { contactSync } from "./sync/contacts.mjs";
import { lookupAvailability } from "./sync/availability.mjs";
import { TLS_PIN } from "./core/ids.mjs";
import { MAX_MEETING_RECIPIENTS } from "./core/itip.mjs";
import { toHex } from "./core/sha256.mjs";
import { t, uiLanguage, errorText, errorDetail, serverErrorText, calendarNotice, cleanLine } from "./i18n.mjs";

const api = globalThis.browser;
const ALARM = "sync443:";
const PUSH_FALLBACK_MINUTES = 30; // safety net when immediate delivery (push) is on
const LOCAL_DELAY_MS = 3000; // local actions are sent shortly after the last one
const STARTUP_DELAY_MS = 10_000;
const MAX_ROUNDS = 10; // passes in a row while the server has more to send
const MAX_HANDOVER = 10_000; // local actions kept while an engine is being replaced
const FREQUENCIES = new Set([0, 1, 5, 15, 30, 60]);
const PERIODS = new Set(["0", "1", "2", "3", "4", "5"]);
const CONFIRM_PAGE = "confirm/confirm.html";
const CONFIRM_TTL_MS = 600_000; // a question nobody answers means "Don't send" after 10 minutes
const CONFIRM_WINDOW = Object.freeze({ width: 520, height: 440 });
const CONFIRM_CLOSE_MS = 2000; // a window that was given its answer closes itself; after this long, it is closed for it
const MEETING_KINDS = new Set(["invite", "update", "cancel"]);
// Refused in a sign-in name, as the account experiment refuses them (controls, invisible, bidirectional).
const LOGIN_REFUSED = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/;

const store = new Store(api.storage.local);
const echo = new EchoRegistry();
const entries = new Map(); // mailbox id -> { mailbox, sync, calendar, stopCalendar, inFlight, again, againUser, againConfirm, timer, closing, buffer, handover }
const marked = new Set(); // account keys of our mailboxes
// Test builds only. The blocks between "// <test-hooks>" and "// </test-hooks>"
// are removed by tools/build_xpi.py: in a published package this stays null.
let testConfig = null;
let ready = null;

/** How a mailbox is named in the log: never its address or display name (rule 13). */
const label = (mb) => `boîte ${mb.id}`;

/** clearTimeout, where there is one (the unit tests' JavaScript shell has none). */
const cancelTimer = (t) => {
  if (t !== null && t !== undefined && typeof clearTimeout === "function") clearTimeout(t);
};

// A notification is one clean line, whatever it quotes (a title, a reason): cleaned here, where it is shown.
const notify = (message) =>
  api.notifications
    .create({ type: "basic", title: "Sync443", message: cleanLine(String(message), 300) })
    .catch(() => {});

// ── Sending: installed first, so no message can leave before it exists ─────

installSendHandler({
  clientFor: async (mailboxId) => {
    const mb = await store.getMailbox(mailboxId);
    if (!mb) throw new EasError(ERR.CONFIG, "Boîte inconnue.", { key: "errorUnknownMailbox" });
    return clientFor(mb);
  },
  accountOfIdentity: (identityId) => api.sync443Account.accountOfIdentity(identityId),
  // The identity must still send through our neutral server (repaired if the user relinked it).
  checkSendRoute: (identityId) => api.sync443Account.checkSendRoute(identityId),
  afterSend: (mailboxId) => runSync(mailboxId, { reason: "envoi" }),
  log,
  notify,
});

// ── Clients ──────────────────────────────────────────────────────────────

const serverOf = (origin) => parseServer(origin, { allowLocal: Boolean(testConfig?.allowLocal) });
const loginOf = (mb) => mb.username || mb.email;

async function passwordOf(mb) {
  try {
    return await api.sync443Account.getPassword(mb.origin, loginOf(mb));
  } catch (e) {
    // LOCKED: the primary password was not entered; temporary, retried later.
    throw new EasError(/^LOCKED:/.test(e?.message ?? "") ? ERR.NETWORK : ERR.CONFIG, "Mot de passe inaccessible pour le moment.", {
      key: "errorPasswordLocked",
    });
  }
}

async function clientFor(mb, password = null) {
  const pw = password ?? (await passwordOf(mb));
  if (!pw) throw new EasError(ERR.CONFIG, "Mot de passe absent : modifiez la boîte pour le saisir.", { key: "errorPasswordAbsent" });
  const records = store.mailbox(mb.id);
  return new EasClient({
    server: serverOf(mb.origin),
    username: loginOf(mb),
    password: pw,
    deviceId: mb.deviceId,
    connector: api.sync443Net,
    pins: mb.tlsPins,
    proto: await records.get("proto", null),
    saveProto: (p) => records.set("proto", p),
    log,
  });
}

// ── Meeting messages: the confirmation window ────────────────────────────

/**
 * No invitation, update or cancellation leaves without the user's own yes
 * (security rule 23). Each question gets a window of its own
 * (confirm/confirm.html?token=…, opened with windows.create as a popup) and
 * a random token that names it, usable once and for 10 minutes. One window
 * at a time: further questions wait their turn. Only `true`, given by that
 * very page for the token in force, sends; a window closed, a token that
 * ran out, an engine stopped or the extension restarted all mean "Don't
 * send" (after a restart no token is known any more: the scheduler asks
 * again). A token that ran out is told apart ("expired"), so that the
 * scheduler can tell the user that the message was not sent.
 */
const questions = []; // waiting their turn: { mailboxId, info, resolve }
let asked = null; // the question whose window is open: { mailboxId, info, resolve, token, url, windowId, tabId, expiresAt, timer }

/**
 * What a question says, copied field by field (the window checks every value again); null when it is not one.
 * `from`: the address of the mailbox that sends, shown in the window so that the user knows which one writes.
 */
function meetingInfo(q) {
  if (!q || typeof q !== "object" || !MEETING_KINDS.has(q.kind)) return null;
  if (typeof q.summary !== "string" || typeof q.start !== "string" || typeof q.allDay !== "boolean") return null;
  const list = q.recipients;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_MEETING_RECIPIENTS || list.some((r) => typeof r !== "string")) return null;
  if (typeof q.from !== "string" || emailAddress(q.from) !== q.from) return null;
  return Object.freeze({ kind: q.kind, summary: q.summary, start: q.start, allDay: q.allDay, recipients: Object.freeze([...list]), from: q.from });
}

/**
 * The scheduler's `confirm` for a mailbox: → true for Send, "expired" when
 * nobody answered within the life of the question, false for anything
 * else. Never rejects.
 */
function askMeeting(mailboxId, question) {
  return new Promise((resolve) => {
    const info = meetingInfo(question);
    if (!info) {
      resolve(false);
      return;
    }
    questions.push({ mailboxId, info, resolve });
    nextQuestion();
  });
}

/** Open the window of the next question, unless one is open. */
function nextQuestion() {
  while (!asked && questions.length) {
    const q = questions.shift();
    let token;
    try {
      token = toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    } catch {
      q.resolve(false); // no token, no question: not a yes
      continue;
    }
    const ttl = Number.isFinite(testConfig?.confirmTtlMs) ? testConfig.confirmTtlMs : CONFIRM_TTL_MS;
    const current = { ...q, token, url: api.runtime.getURL(`${CONFIRM_PAGE}?token=${token}`), windowId: null, tabId: null, expiresAt: Date.now() + ttl, timer: null };
    asked = current;
    current.timer = setTimeout(() => settleQuestion(current, EXPIRED), ttl);
    Promise.resolve()
      .then(() => api.windows.create({ url: current.url, type: "popup", ...CONFIRM_WINDOW }))
      .then(
        (win) => {
          if (!Number.isInteger(win?.id)) return;
          if (asked === current) current.windowId ??= win.id;
          else closeWindow(win.id, CONFIRM_CLOSE_MS); // settled before the window was known: its page may be closing it
        },
        (e) => {
          if (asked !== current) return;
          log.warn(`Fenêtre de confirmation non ouverte (${errorCode(e)}) : message de réunion non envoyé.`);
          notify(calendarNotice("sendFailed", current.info.summary, t("sendReasonUnexpected")));
          settleQuestion(current, false);
        },
      );
  }
}

/** Close a confirmation window, now or after `delayMs`; one that is gone already is no error. */
function closeWindow(windowId, delayMs = 0) {
  const close = () => Promise.resolve().then(() => api.windows.remove(windowId)).catch(() => {});
  if (delayMs > 0) setTimeout(close, delayMs);
  else close();
}

/**
 * The question is over: its token dies with it, its window goes, the next
 * one opens. `send`: true for Send, EXPIRED for a question nobody answered
 * in time, anything else for Don't send; the scheduler is given true,
 * EXPIRED or false. `byPage`: the answer came from the window's own page, which
 * closes itself once it has our reply; closing it under that reply would
 * leave its message unanswered (an error in Thunderbird's console), so the
 * window is only closed for it if it is still there a moment later.
 * → false when the question was over already.
 */
function settleQuestion(q, send, { byPage = false } = {}) {
  if (asked !== q) return false;
  asked = null;
  cancelTimer(q.timer);
  q.resolve(send === true ? true : send === EXPIRED ? EXPIRED : false);
  if (q.windowId !== null) closeWindow(q.windowId, byPage ? CONFIRM_CLOSE_MS : 0);
  nextQuestion();
  return true;
}

/** The questions of a mailbox whose engine stops: none is asked any more (their messages stay queued). */
function withdrawQuestions(mailboxId) {
  for (let i = questions.length - 1; i >= 0; i--) {
    if (questions[i].mailboxId === mailboxId) questions.splice(i, 1)[0].resolve(false);
  }
  if (asked?.mailboxId === mailboxId) settleQuestion(asked, false);
}

/**
 * The open question, for a message of its own window: the token in force,
 * sent by the very page opened for it (this extension's confirmation page,
 * with that token in its address), from the tab and the window it was
 * first seen in. → the question, or null.
 */
function questionOf(msg, sender) {
  const q = asked;
  if (!q || typeof msg?.token !== "string" || msg.token !== q.token || sender?.url !== q.url) return null;
  if (Date.now() >= q.expiresAt) {
    settleQuestion(q, EXPIRED);
    return null;
  }
  const tabId = Number.isInteger(sender.tab?.id) ? sender.tab.id : null;
  const windowId = Number.isInteger(sender.tab?.windowId) ? sender.tab.windowId : null;
  if ((q.tabId !== null && tabId !== q.tabId) || (q.windowId !== null && windowId !== null && windowId !== q.windowId)) return null;
  q.tabId ??= tabId;
  q.windowId ??= windowId;
  return q;
}

/** { type: "meetingConfirmInfo", token }: what the window shows. */
function meetingConfirmInfo(msg, sender) {
  const q = questionOf(msg, sender);
  return q ? { ok: true, ...q.info, recipients: [...q.info.recipients] } : { ok: false };
}

/** { type: "meetingConfirm", token, send }: the user's answer, taken once. Only `true` is Send; nothing a page says is "expired". */
function meetingConfirm(msg, sender) {
  const q = questionOf(msg, sender);
  if (!q) return { ok: false };
  settleQuestion(q, msg.send === true, { byPage: true });
  return { ok: true };
}

// A confirmation window closed without an answer: "Don't send".
api.windows.onRemoved.addListener((windowId) => {
  if (asked && asked.windowId === windowId) settleQuestion(asked, false);
});

// ── Calendar, tasks and meetings: the objects of a mailbox ────────────────

/** The name the user writes under, for the From field of meeting messages: that of the account's identity; "" when none. */
async function senderNameOf(mb) {
  try {
    const account = mb.accountKey ? await api.accounts.get(mb.accountKey) : null;
    return personName(String(account?.identities?.[0]?.name ?? "")) ?? "";
  } catch {
    return "";
  }
}

/**
 * The calendar objects of a mailbox, built in this order: the invitation
 * table (the same one for the mail engine and the scheduler), the calendar
 * store, the scheduler, the calendar engine. Building them touches none of
 * Thunderbird's calendars: those are made by the first pass that
 * synchronises the calendar or the tasks. → null when Thunderbird's
 * calendars cannot be reached: the mailbox then synchronises mail only.
 */
/**
 * The contact objects of a mailbox: its address books (tb/contact-store.mjs)
 * and the contact engine. Building them touches no address book: those are
 * made by the first pass that synchronises contacts. → null when
 * Thunderbird's address books cannot be reached.
 */
function contactParts(mb) {
  try {
    const records = store.mailbox(mb.id);
    const contactStore = new ContactStore({ mailboxId: mb.id, records, api });
    return { contactStore, contacts: contactSync({ mailbox: mb, records, contactStore, notify, log }) };
  } catch (e) {
    log.warn(`Contacts indisponibles (${label(mb)}) : ${errorCode(e)}.`);
    return null;
  }
}

function calendarParts(mb, senderName = "") {
  try {
    const records = store.mailbox(mb.id);
    const invitations = new InvitationTable({ records, log });
    const calendarStore = new CalendarStore({ mailboxId: mb.id, ownEmail: mb.email, api: api.sync443Calendar });
    const scheduler = new Scheduler({ mailbox: mb, records, invitations, confirm: (question) => askMeeting(mb.id, question), notify, log, senderName });
    const pim = new PimSync({ mailbox: mb, records, calendarStore, scheduler, log });
    return { invitations, calendarStore, scheduler, pim };
  } catch (e) {
    log.warn(`Agenda indisponible (${label(mb)}) : ${errorCode(e)}.`);
    return null;
  }
}

/**
 * Calendars of ours whose mailbox no longer exists (a removal that could
 * not finish): removed from Thunderbird, where the user has no other way to
 * remove them. Nothing waits for this, and nothing depends on it.
 */
async function sweepCalendars() {
  const calendars = api.sync443Calendar;
  if (typeof calendars?.listCalendars !== "function") return;
  // Listed first, the mailboxes read after: a mailbox is stored before its first calendar exists.
  const list = await calendars.listCalendars();
  const known = new Set((await store.listMailboxes()).map((m) => m.id));
  let removed = 0;
  for (const c of Array.isArray(list) ? list : []) {
    if (typeof c?.calendarId !== "string" || typeof c.mailboxId !== "string" || known.has(c.mailboxId)) continue;
    if (await calendars.removeCalendar(c.calendarId)) removed++;
  }
  if (removed) log.info(`${removed} agenda(s) d'une boîte disparue retiré(s) de Thunderbird.`);
}

// ── One engine per mailbox ───────────────────────────────────────────────

/**
 * Stop an engine for good: no pass, no Ping, no storage write after this.
 * Local actions recorded meanwhile wait in `entry.buffer` (handed to the
 * next engine by attach()).
 */
async function retire(entry) {
  entry.closing = true;
  cancelTimer(entry.timer);
  // The user's calendar changes are no longer listened to; the next engine reads those made meanwhile.
  entry.stopCalendar?.();
  entry.stopCalendar = null;
  entry.stopContacts?.();
  entry.stopContacts = null;
  if (!entry.sync) return;
  const closed = entry.sync.close().catch((e) => log.warn(`Arrêt du moteur (${label(entry.mailbox)}) : ${errorCode(e)}.`));
  // Its delivery of meeting messages has stopped: the question it was asking, if any, is withdrawn (its message stays queued).
  withdrawQuestions(entry.mailbox.id);
  await closed;
  await entry.inFlight?.catch(() => {});
}

/**
 * (Re)start the engine of a mailbox. The previous engine, if any, is fully
 * stopped first, so two engines never work on the same records; actions
 * recorded in between are handed over in order. The calendar objects are
 * built anew with each engine, from the mailbox as it is now.
 */
async function attach(mb) {
  const senderName = await senderNameOf(mb);
  const old = entries.get(mb.id);
  if (old) await retire(old);
  if (old?.mailbox.accountKey && old.mailbox.accountKey !== mb.accountKey) marked.delete(old.mailbox.accountKey);
  const entry = { mailbox: mb, inFlight: null, again: false, timer: null, sync: null, calendar: null, stopCalendar: null, contacts: null, stopContacts: null, closing: false, buffer: old?.buffer ?? [], handover: true };
  if (mb.accountKey) {
    marked.add(mb.accountKey);
    entry.calendar = calendarParts(mb, senderName);
    entry.contacts = contactParts(mb);
    entry.sync = new MailboxSync({
      mailbox: mb,
      store,
      clientFactory: () => clientFor(mb),
      mailStore: new MailStore({ accountKey: mb.accountKey, echo }),
      log,
      now: () => Date.now(),
      ...(entry.calendar ? { invitations: entry.calendar.invitations, scheduler: entry.calendar.scheduler, pim: entry.calendar.pim } : {}),
      ...(entry.contacts ? { contacts: entry.contacts.contacts } : {}),
    });
    // The address books are listened to from now on: a deletion counts only when Thunderbird said the user made it.
    entry.stopContacts = entry.contacts?.contactStore.onLocalChange(() => {
      if (entries.get(mb.id) === entry && !entry.closing) scheduleLocal(entry);
    }) ?? null;
    // A change the user makes in one of the mailbox's calendars is sent shortly after, like a local mail action.
    entry.stopCalendar = entry.calendar?.calendarStore.onLocalChange(() => {
      if (entries.get(mb.id) === entry && !entry.closing) scheduleLocal(entry);
    }) ?? null;
  }
  entries.set(mb.id, entry);
  // Actions that arrive while the buffer drains join its end: order is kept.
  let handed = 0;
  while (entry.buffer.length && entry.sync && !entry.closing) {
    const intent = entry.buffer.shift();
    await entry.sync.recordIntent(intent).then(
      () => handed++,
      (e) => log.warn(`Action locale non enregistrée (${label(mb)}) : ${errorCode(e)}.`),
    );
  }
  if (entry.buffer.length && !entry.closing) {
    log.warn(`${entry.buffer.length} action(s) locale(s) abandonnée(s) (${label(mb)} sans compte Thunderbird).`);
    entry.buffer = [];
  }
  entry.handover = false;
  if (handed && !entry.closing) scheduleLocal(entry);
  return entry;
}

async function detach(id) {
  const entry = entries.get(id);
  if (!entry) return;
  entries.delete(id);
  await retire(entry);
  entry.buffer = [];
  if (entry.mailbox.accountKey && ![...entries.values()].some((e) => e.mailbox.accountKey === entry.mailbox.accountKey)) {
    marked.delete(entry.mailbox.accountKey);
  }
}

async function setRunning(id, running) {
  await store.mailbox(id).set("status", { running }).catch(() => {});
}

/** Run passes for a mailbox; concurrent requests are merged into one more pass. */
function runSync(id, { reason = "auto", confirmDeletes = false } = {}) {
  const entry = entries.get(id);
  if (!entry?.sync || entry.closing) return Promise.resolve();
  if (entry.inFlight) {
    entry.again = true;
    if (reason === "user") entry.againUser = true;
    if (confirmDeletes) entry.againConfirm = true;
    return entry.inFlight;
  }
  entry.inFlight = (async () => {
    await setRunning(id, true);
    updateBadge();
    try {
      let why = reason;
      let confirm = confirmDeletes;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        // `round`: passes of one run share its attempt count (journal entries are tried once per run).
        const result = await entry.sync.run({ reason: why, confirmDeletes: confirm, round });
        if (!result?.moreAvailable) break;
        why = "suite";
        confirm = false;
      }
    } catch (e) {
      // The engine has already recorded the failure in the mailbox's health.
      log.warn(`Synchro (${label(entry.mailbox)}) : ${errorCode(e)}.`);
    } finally {
      await setRunning(id, false);
      entry.inFlight = null;
      updateBadge();
    }
    const current = entries.get(id) === entry && !entry.closing;
    if (entry.again && current) {
      const user = entry.againUser;
      const confirm = entry.againConfirm;
      entry.again = entry.againUser = entry.againConfirm = false;
      await runSync(id, { reason: user ? "user" : "suite", confirmDeletes: confirm });
      return;
    }
    if (entry.mailbox.syncMinutes === 0 && current) entry.sync.startPush();
  })();
  return entry.inFlight;
}

// ── Local actions ────────────────────────────────────────────────────────

function scheduleLocal(entry) {
  cancelTimer(entry.timer);
  entry.timer = setTimeout(() => runSync(entry.mailbox.id, { reason: "local" }), LOCAL_DELAY_MS);
}

function keep(entry, intent) {
  if (entry.buffer.length < MAX_HANDOVER) entry.buffer.push(intent);
  else log.warn(`Action locale abandonnée (${label(entry.mailbox)} : trop d'actions en attente).`);
}

/** A local action on one of our accounts: into its journal, sent shortly after. */
async function onLocalIntent(accountKey, intent) {
  const entry = [...entries.values()].find((e) => e.mailbox.accountKey === accountKey);
  if (!entry?.sync && !entry?.handover) return;
  // Mail not synchronised (unchecked): nothing to send, nothing kept for later.
  if (entry.mailbox.sync?.mail !== true) return;
  // The engine is being replaced: the action waits for the next one.
  if (entry.closing || entry.handover) return keep(entry, intent);
  try {
    await entry.sync.recordIntent(intent);
  } catch (e) {
    if (e?.code !== "CLOSED") throw e;
    return keep(entry, intent);
  }
  scheduleLocal(entry);
}

const events = new LocalEvents({ echo, isMarked: (accountKey) => marked.has(accountKey), onIntent: onLocalIntent, log });

// The user removed one of our accounts in Thunderbird's account settings.
api.accounts.onDeleted.addListener(async (accountKey) => {
  const mb = (await store.listMailboxes()).find((m) => m.accountKey === accountKey);
  if (mb) await removeMailbox(mb.id, { accountGone: true });
});

// ── Timers ───────────────────────────────────────────────────────────────

async function scheduleAlarms() {
  const list = await store.listMailboxes();
  const existing = await api.alarms.getAll();
  for (const a of existing) {
    if (a.name.startsWith(ALARM) && !list.some((m) => ALARM + m.id === a.name)) await api.alarms.clear(a.name);
  }
  for (const mb of list) {
    const minutes = mb.syncMinutes === 0 ? PUSH_FALLBACK_MINUTES : mb.syncMinutes;
    const name = ALARM + mb.id;
    const current = existing.find((a) => a.name === name);
    if (!current || current.periodInMinutes !== minutes) api.alarms.create(name, { delayInMinutes: minutes, periodInMinutes: minutes });
  }
}

// ── Free/busy data of attendees ───────────────────────────────────────────

/** Answers kept for a short while: the attendee window asks again at every scroll. */
const freeBusyCache = new Map(); // "mailbox|address|start|end" → { at, intervals }
const FREEBUSY_CACHE_MS = 120_000;
const FREEBUSY_CACHE_MAX = 200;
/** After a failure, how long a mailbox is not asked again: the password is not sent once per attendee and per scroll. */
const FREEBUSY_QUIET_MS = 15 * 60_000;
const freeBusyQuiet = new Map(); // mailbox id → until when nothing is asked
const freeBusyInFlight = new Map(); // key → the lookup under way, shared by the requests that ask the same

/**
 * Thunderbird's attendee window, open on a meeting of a Sync443 calendar,
 * asks whether an attendee is free (sync443Calendar.onFreeBusyRequest: the
 * privileged module names the mailbox of that calendar). The mailbox's own
 * server is asked, when the mailbox synchronizes its calendar and is not
 * blocked; anything else is answered with nothing. A reading only: no
 * message goes to anybody. The log names no address.
 */
async function answerFreeBusy(request) {
  let intervals = [];
  try {
    const { mailboxId, email, start, end } = request ?? {};
    const entry = entries.get(mailboxId);
    if (entry && !entry.closing && entry.mailbox.sync?.calendar === true) {
      const key = `${mailboxId}|${String(email).toLowerCase()}|${start}|${end}`;
      const cached = freeBusyCache.get(key);
      if (cached && Date.now() - cached.at < FREEBUSY_CACHE_MS) {
        intervals = cached.intervals;
      } else {
        const health = await store.mailbox(mailboxId).get("health", null);
        // After an authentication failure nothing is tried again by itself, and a mailbox that is waiting
        // before its next attempt is left alone: both rules are kept here too. A lookup that failed is not
        // tried again for a while, whatever the reason.
        const waiting = Number.isFinite(health?.nextAttemptAt) && health.nextAttemptAt > Date.now();
        if (!health?.blocked && !waiting && (freeBusyQuiet.get(mailboxId) ?? 0) <= Date.now()) {
          let lookup = freeBusyInFlight.get(key);
          if (!lookup) {
            lookup = (async () => lookupAvailability({ client: await clientFor(entry.mailbox), email, start, end }))();
            freeBusyInFlight.set(key, lookup);
            lookup.catch(() => {}).finally(() => freeBusyInFlight.delete(key));
          }
          try {
            intervals = await lookup;
          } catch (e) {
            freeBusyQuiet.set(mailboxId, Date.now() + FREEBUSY_QUIET_MS);
            throw e;
          }
          freeBusyCache.set(key, { at: Date.now(), intervals });
          while (freeBusyCache.size > FREEBUSY_CACHE_MAX) freeBusyCache.delete(freeBusyCache.keys().next().value);
        }
      }
    }
  } catch (e) {
    log.debug(`Disponibilités d'un participant non obtenues : ${errorCode(e)}.`);
  }
  await api.sync443Calendar.answerFreeBusy(String(request?.requestId ?? ""), intervals).catch(() => {});
}

api.sync443Calendar?.onFreeBusyRequest?.addListener((request) => {
  answerFreeBusy(request);
});

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith(ALARM)) runSync(alarm.name.slice(ALARM.length), { reason: "auto" });
});

// ── Mailboxes (settings page) ────────────────────────────────────────────

/** A refusal for the settings page: `message` in the interface's language; `detail`: the engine's French reason, if any. */
class FieldError extends Error {
  constructor(field, message, detail = "") {
    super(message);
    this.field = field;
    this.detail = detail;
  }
}

function checkInput(input) {
  if (!input || typeof input !== "object") throw new FieldError(null, t("invalidRequest"));
  const email = emailAddress(String(input.email ?? ""));
  if (!email) throw new FieldError("email", t("invalidEmail"));
  const username = String(input.username ?? "").trim();
  // Basic authentication cannot carry a colon in the user name (RFC 7617).
  if (username.length > 256 || username.includes(":") || LOGIN_REFUSED.test(username) || !username.isWellFormed()) {
    throw new FieldError("username", t("invalidUsername"));
  }
  const name = personName(String(input.name ?? "")) ?? email;
  let server;
  try {
    server = serverOf(String(input.server ?? ""));
  } catch (e) {
    throw new FieldError("server", serverErrorText(e));
  }
  const syncMinutes = Number(input.syncMinutes);
  if (!FREQUENCIES.has(syncMinutes)) throw new FieldError("syncMinutes", t("invalidFrequency"));
  const filterType = String(input.filterType);
  if (!PERIODS.has(filterType)) throw new FieldError("filterType", t("invalidPeriod"));
  const sync = Object.fromEntries(SYNC_KINDS.map((k) => [k, input.sync?.[k] === true]));
  if (!SYNC_KINDS.some((k) => sync[k])) throw new FieldError("sync", t("chooseKind"));
  // The calendar period and the task filter. Absent: the mailbox keeps its own (a new one takes the defaults).
  const choice = (value) => (value === undefined || value === null ? null : typeof value === "string" || typeof value === "number" ? String(value) : "");
  const calendarPeriod = choice(input.calendarPeriod);
  if (calendarPeriod !== null && !CALENDAR_PERIODS.includes(calendarPeriod)) throw new FieldError("calendarPeriod", t("chooseCalendarPeriod"));
  const taskFilter = choice(input.taskFilter);
  if (taskFilter !== null && !TASK_FILTERS.includes(taskFilter)) throw new FieldError("taskFilter", t("chooseTaskFilter"));
  // The fingerprints trusted for this server (a private authority). Absent: the mailbox keeps its own.
  let tlsPins = null;
  if (input.tlsPins !== undefined && input.tlsPins !== null) {
    // One at most: the settings page shows one, and a fingerprint nobody sees must not be trusted.
    if (!Array.isArray(input.tlsPins) || input.tlsPins.length > 1 || input.tlsPins.some((p) => typeof p !== "string" || !TLS_PIN.test(p))) {
      throw new FieldError("caFingerprint", t("caFingerprintInvalid"));
    }
    tlsPins = [...new Set(input.tlsPins)];
  }
  // The signature of the messages written from the mailbox: plain text or HTML code, lines ended by a line feed.
  // Absent: kept, and its format with it.
  let signature = null;
  if (input.signature !== undefined && input.signature !== null) {
    const typed = typeof input.signature === "string" ? input.signature.replace(/\r\n?/g, "\n").replace(/[ \t\n]+$/, "") : null;
    if (typed === null || typed.length > 10000 || !typed.isWellFormed() || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(typed)) {
      throw new FieldError("signature", t("signatureInvalid"));
    }
    signature = typed;
  }
  if (input.signatureHtml !== undefined && input.signatureHtml !== null && typeof input.signatureHtml !== "boolean") {
    throw new FieldError("signature", t("signatureInvalid"));
  }
  const signatureHtml = typeof input.signatureHtml === "boolean" ? input.signatureHtml : null;
  return { email, username, name, server, syncMinutes, filterType, sync, calendarPeriod, taskFilter, signature, signatureHtml, tlsPins, tlsPinsTyped: input.tlsPinsTyped === true, confirmMailRemoval: input.confirmMailRemoval === true };
}

/** Errors of the connection check, pointed at the field the user can fix. */
function fieldOf(e) {
  switch (e?.code) {
    case ERR.AUTH:
      return "password";
    case ERR.DENIED:
      return "email";
    default:
      return "server";
  }
}

// Saves and removals run one at a time: permissions, accounts, passwords and records are shared.
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

const saveMailbox = (input, password) => serial(() => saveMailboxNow(input, password));

async function saveMailboxNow(input, password) {
  try {
    return await saveMailboxChecked(input, password);
  } catch (e) {
    // A host permission accepted for a save that failed is given back.
    await prunePermissions().catch(() => {});
    throw e;
  }
}

async function saveMailboxChecked(input, password) {
  const v = checkInput(input);
  const id = input.id ? String(input.id) : null;
  const existing = id ? await store.getMailbox(id) : null;
  if (id && !existing) throw new FieldError(null, t("mailboxGone"));
  const all = await store.listMailboxes();
  if (all.some((m) => m.id !== id && m.email.toLowerCase() === v.email.toLowerCase())) {
    throw new FieldError("email", t("emailTaken"));
  }
  if (existing && existing.email.toLowerCase() !== v.email.toLowerCase()) {
    throw new FieldError("email", t("emailFixed"));
  }
  const login = v.username || v.email;
  if (all.some((m) => m.id !== id && m.origin === v.server.origin && loginOf(m).toLowerCase() === login.toLowerCase())) {
    throw new FieldError("username", t("loginTaken"));
  }
  const newPassword = typeof password === "string" && password.length ? password : null;
  // The password only ever goes to the origin and sign-in name it was typed for.
  const moved = Boolean(existing) && (existing.origin !== v.server.origin || loginOf(existing) !== login);
  if (newPassword) {
    if (newPassword.length > 1024 || newPassword.includes("\u0000")) throw new FieldError("password", t("invalidPassword"));
  } else if (!existing || moved) {
    throw new FieldError("password", existing ? t("passwordRetype") : t("passwordType"));
  }
  const pattern = `https://${v.server.host}/*`;
  if (!(await api.permissions.contains({ origins: [pattern] }))) {
    throw new FieldError("server", t("permissionRefused"));
  }

  const ids = existing ? { mailboxId: existing.id, deviceId: existing.deviceId } : newIds();
  const originChanged = Boolean(existing) && existing.origin !== v.server.origin;
  // A fingerprint holds for one server only (rule 3): left as it was while the server changed, it is asked again.
  // Typed again in the form, it is the user's word for the new server (the same authority, another host).
  if (originChanged && !v.tlsPinsTyped && v.tlsPins?.length && existing.tlsPins.length && v.tlsPins.every((p) => existing.tlsPins.includes(p))) {
    throw new FieldError("caFingerprint", t("caFingerprintServerChanged"));
  }
  const draft = checkMailbox({
    id: ids.mailboxId,
    email: v.email,
    username: v.username,
    name: v.name,
    origin: v.server.origin,
    deviceId: ids.deviceId,
    syncMinutes: v.syncMinutes,
    filterType: v.filterType,
    // (undefined: checkMailbox gives the default.) A change of either restarts its collections at the pass that follows.
    calendarPeriod: v.calendarPeriod ?? existing?.calendarPeriod,
    taskFilter: v.taskFilter ?? existing?.taskFilter,
    accountKey: existing?.accountKey ?? null,
    // Pins hold for one server only (rule 3).
    tlsPins: v.tlsPins ?? (existing && !originChanged ? existing.tlsPins : testConfig?.pins ?? []),
    sync: v.sync,
    // An empty signature for a mailbox that never had one set here is no signature set: the identity keeps its own.
    signature: v.signature === null || (v.signature === "" && typeof existing?.signature !== "string") ? existing?.signature : v.signature,
    signatureHtml: v.signatureHtml ?? existing?.signatureHtml === true,
  });

  // Prove the settings with an authenticated command before changing anything.
  // (For another server, the stored protocol state must not be reused.)
  let displayName = null;
  let proto = null;
  try {
    const client = await clientFor(moved ? { ...draft, id: newIds().mailboxId } : draft, newPassword);
    const doc = await client.command("Settings", userInformationRequest(), { timeoutMs: 60_000 });
    displayName = doc ? parseUserInformation(doc).displayName : null;
    proto = { ...client.proto };
  } catch (e) {
    if (!(e instanceof EasError)) throw new FieldError("server", t("cannotConnect"));
    const message = errorText(e, "cannotConnect");
    throw new FieldError(fieldOf(e), message, errorDetail(e, message));
  }

  // 1. The Thunderbird account: the step most likely to be refused, done
  //    before anything is stored or erased.
  const fullName = displayName ? personName(displayName) : null;
  let account;
  try {
    account = await api.sync443Account.ensureAccount({ mailboxId: draft.id, email: draft.email, name: draft.name, ...(fullName ? { fullName } : {}), ...(typeof draft.signature === "string" ? { signature: draft.signature, signatureHtml: draft.signatureHtml === true } : {}) });
  } catch (e) {
    log.warn(`Compte Thunderbird non créé (${label(draft)}) : ${errorCode(e)}.`);
    throw new FieldError(null, t("accountNotPrepared", errorCode(e)));
  }
  // Only an account made for a new mailbox is taken back.
  const undoAccount = async () => {
    if (!existing) await api.sync443Account.removeAccount(account.accountKey).catch(() => {});
  };

  // 2. The new password.
  if (newPassword) {
    try {
      await api.sync443Account.setPassword(draft.origin, login, newPassword);
    } catch (e) {
      await undoAccount();
      log.warn(`Mot de passe non enregistré (${label(draft)}) : ${errorCode(e)}.`);
      throw new FieldError("password", t("passwordNotSaved"));
    }
  }

  // 3. Another server or sign-in name: what we learned no longer holds (the
  //    old engine stops first, so it cannot write any more). The calendars
  //    made from the old server leave Thunderbird as they do when a mailbox
  //    is removed, before the new server is read: their items belong to
  //    collections the new server does not have, and would otherwise sit
  //    among its own. Nothing is touched on either server.
  if (moved) {
    const calendar = entries.get(existing.id)?.calendar ?? calendarParts(existing);
    const contacts = entries.get(existing.id)?.contacts ?? contactParts(existing);
    await detach(existing.id);
    await calendar?.pim.removeLocal().catch((e) => log.warn(`Agendas non retirés de Thunderbird (${label(existing)}) : ${errorCode(e)}.`));
    await contacts?.contacts.removeLocal().catch((e) => log.warn(`Carnets d'adresses non retirés de Thunderbird (${label(existing)}) : ${errorCode(e)}.`));
    await store.mailbox(existing.id).clear();
  }

  // 4. The records.
  let saved;
  try {
    if (!existing || moved) await store.mailbox(draft.id).set("proto", proto);
    saved = await store.putMailbox({ ...draft, accountKey: account.accountKey });
    // Mail unchecked with the user's yes to the removal of its local copies: only then does the engine remove
    // them. Mail checked: nothing is asked for any more.
    if (existing?.sync?.mail === true && !draft.sync.mail && v.confirmMailRemoval) await store.mailbox(saved.id).set(MAIL_REMOVAL, true);
    else if (draft.sync.mail) await store.mailbox(saved.id).remove(MAIL_REMOVAL).catch(() => {});
  } catch (e) {
    if (!existing) {
      await store.mailbox(draft.id).clear().catch(() => {});
      if (newPassword) await api.sync443Account.removePassword(draft.origin, login).catch(() => {});
      await undoAccount();
    } else if (moved) {
      // The record still names the old server, whose password is untouched: that mailbox starts again.
      await api.sync443Account.removePassword(draft.origin, login).catch(() => {});
      await attach(existing).catch(() => {});
    }
    log.error(`Boîte non enregistrée (${label(draft)}) : ${errorCode(e)}.`);
    throw new FieldError(null, t("mailboxNotSaved"));
  }
  if (moved) {
    await api.sync443Account.removePassword(existing.origin, loginOf(existing)).catch(() => log.warn(`Ancien mot de passe non supprimé (${label(existing)}).`));
  }

  await attach(saved);
  await scheduleAlarms();
  await prunePermissions();
  log.info(`${existing ? "Boîte modifiée" : "Boîte ajoutée"} (${label(saved)}).`);
  runSync(saved.id, { reason: "user" });
  return { id: saved.id };
}

const removeMailbox = (id, options) => serial(() => removeMailboxChecked(id, options));

async function removeMailboxChecked(id, { accountGone = false } = {}) {
  const mb = await store.getMailbox(String(id));
  // Our own account removal fires accounts.onDeleted: that second call waits in
  // the queue and then finds nothing left to remove.
  if (!mb) return;
  await removeMailboxNow(mb, accountGone);
}

async function removeMailboxNow(mb, accountGone) {
  const calendar = entries.get(mb.id)?.calendar ?? calendarParts(mb);
  const contacts = entries.get(mb.id)?.contacts ?? contactParts(mb);
  await detach(mb.id);
  // The mailbox's calendars leave Thunderbird with it, and so does everything the calendar engine recorded.
  await calendar?.pim.removeLocal().catch((e) => log.warn(`Agendas non retirés de Thunderbird (${label(mb)}) : ${errorCode(e)}.`));
  await contacts?.contacts.removeLocal().catch((e) => log.warn(`Carnets d'adresses non retirés de Thunderbird (${label(mb)}) : ${errorCode(e)}.`));
  if (mb.accountKey && !accountGone) {
    await api.sync443Account.removeAccount(mb.accountKey).catch((e) =>
      // FILES: the account is gone, but its folder was not where Thunderbird keeps mail, so its files were left alone.
      errorCode(e) === "FILES"
        ? log.warn(`Compte Thunderbird retiré, fichiers laissés en place hors du dossier Mail du profil (${label(mb)}).`)
        : log.warn(`Compte Thunderbird non supprimé (${label(mb)}) : ${errorCode(e)}.`),
    );
  }
  await api.sync443Account.removePassword(mb.origin, loginOf(mb)).catch(() => log.warn(`Mot de passe non supprimé du gestionnaire (${label(mb)}).`));
  await store.deleteMailbox(mb.id);
  await api.alarms.clear(ALARM + mb.id);
  await prunePermissions();
  updateBadge();
  log.info(`Boîte retirée de Thunderbird, rien n'est supprimé sur le serveur (${label(mb)}).`);
}

/** Host permissions no mailbox uses any more are given back. */
async function prunePermissions() {
  const used = new Set((await store.listMailboxes()).map((m) => `https://${serverOf(m.origin).host}/*`));
  const granted = (await api.permissions.getAll()).origins ?? [];
  const unused = granted.filter((o) => /^https:\/\/[^*/]+\/\*$/.test(o) && !used.has(o));
  if (unused.length) await api.permissions.remove({ origins: unused }).catch(() => {});
}

async function mailboxView(mb) {
  const records = store.mailbox(mb.id);
  const health = { ...initialHealth(), ...(await records.get("health", {})) };
  const entry = entries.get(mb.id);
  let pending = 0;
  try {
    pending = entry?.sync ? (await entry.sync.pendingDeletes()).count : 0;
  } catch {
    pending = 0;
  }
  return {
    id: mb.id,
    email: mb.email,
    username: mb.username,
    name: mb.name,
    origin: mb.origin,
    server: serverOf(mb.origin).display,
    syncMinutes: mb.syncMinutes,
    filterType: mb.filterType,
    calendarPeriod: mb.calendarPeriod,
    taskFilter: mb.taskFilter,
    sync: mb.sync,
    tlsPins: [...mb.tlsPins],
    signature: typeof mb.signature === "string" ? mb.signature : "",
    signatureHtml: mb.signatureHtml === true,
    status: {
      running: Boolean(entry?.inFlight),
      lastSuccessAt: health.lastSuccessAt,
      nextAttemptAt: health.nextAttemptAt,
      lastError: health.lastError,
      blocked: health.blocked,
      // Both counts are the mailbox's whole: messages, events and tasks.
      pendingDeletes: pending,
      failedItems: health.failedItems ?? 0,
      failedCalendarItems: health.failedCalendarItems ?? 0, // the events and tasks among failedItems
    },
  };
}

/** The page's answer; a failure in the interface's language (FieldError), or chosen by its code (EasError). */
const answer = (promise) =>
  promise.then(
    (value) => ({ ok: true, ...(value ?? {}) }),
    (e) => {
      if (e instanceof FieldError) return { ok: false, error: e.message, field: e.field ?? undefined, ...(e.detail ? { detail: e.detail } : {}) };
      const error = e instanceof EasError ? errorText(e) : t("unexpectedError");
      const detail = e instanceof EasError ? errorDetail(e, error) : "";
      return { ok: false, error, ...(detail ? { detail } : {}) };
    },
  );

api.runtime.onMessage.addListener((msg, sender) => {
  // Only this extension's own pages.
  if (sender?.id !== api.runtime.id || !String(sender?.url ?? "").startsWith(api.runtime.getURL(""))) return undefined;
  switch (msg?.type) {
    case "listMailboxes":
      return answer(ready.then(async () => ({ mailboxes: await Promise.all((await store.listMailboxes()).map(mailboxView)) })));
    case "saveMailbox":
      return answer(ready.then(() => saveMailbox(msg.mailbox, typeof msg.password === "string" ? msg.password : null)));
    case "removeMailbox":
      return answer(ready.then(() => removeMailbox(msg.id)));
    case "syncMailbox":
      return answer(
        ready.then(() => {
          if (!entries.has(String(msg.id))) throw new FieldError(null, t("errorUnknownMailbox"));
          runSync(String(msg.id), { reason: "user", confirmDeletes: msg.confirmDeletes === true });
        }),
      );
    case "discardDeletes":
      // The user keeps the local copies instead of applying the retained deletions (messages, events and tasks).
      return answer(
        ready.then(async () => {
          const entry = entries.get(String(msg.id));
          if (!entry?.sync) throw new FieldError(null, t("errorUnknownMailbox"));
          await entry.sync.discardPendingDeletes();
          log.info(`Suppressions retenues abandonnées, copies locales gardées (${label(entry.mailbox)}).`);
          runSync(entry.mailbox.id, { reason: "user" });
        }),
      );
    case "meetingConfirmInfo":
      // The confirmation window asks what it is to show (see questionOf: its own page and token only).
      return Promise.resolve(meetingConfirmInfo(msg, sender));
    case "meetingConfirm":
      return Promise.resolve(meetingConfirm(msg, sender));
    case "getLog":
      return answer(Promise.resolve({ entries: getLog(), debugUntil: log.debugUntil }));
    case "clearLog":
      return answer(clearLog());
    case "setDebug":
      return answer(setDebugFor(msg.enabled === true ? 3_600_000 : 0).then(() => ({ debugUntil: log.debugUntil })));
    default:
      return undefined;
  }
});

// ── Button and menus ─────────────────────────────────────────────────────

const syncAll = () => Promise.all([...entries.keys()].map((id) => runSync(id, { reason: "user" })));

let badgeUpdate = Promise.resolve();
function updateBadge() {
  badgeUpdate = badgeUpdate.then(applyBadge).catch(() => {});
}

async function applyBadge() {
  const action = api.browserAction;
  if ([...entries.values()].some((e) => e.inFlight)) {
    await action.setBadgeBackgroundColor({ color: "#0060df" });
    await action.setBadgeText({ text: "…" });
    await action.setTitle({ title: t("syncRunning") });
    return;
  }
  const views = await Promise.all((await store.listMailboxes()).map(mailboxView));
  const failing = views.filter((v) => v.status.blocked || (v.status.lastError && (v.status.lastSuccessAt ?? 0) < v.status.lastError.at));
  if (failing.length) {
    await action.setBadgeBackgroundColor({ color: "#c50042" });
    await action.setBadgeText({ text: "!" });
    await action.setTitle({ title: t("actionCheckSettings", failing.map((v) => v.name).join(", ")) });
    return;
  }
  await action.setBadgeText({ text: "" });
  const last = Math.max(0, ...views.map((v) => v.status.lastSuccessAt ?? 0));
  const when = last ? new Date(last).toLocaleTimeString(uiLanguage(), { hour: "2-digit", minute: "2-digit" }) : null;
  await action.setTitle({ title: when ? t("actionSyncLast", when) : t("actionSync") });
}

api.browserAction.onClicked.addListener(() => {
  if (!entries.size) api.runtime.openOptionsPage();
  else syncAll();
});

const MENU_SETTINGS = "sync443-settings";
const MENU_SYNC_ALL = "sync443-sync-all";
const MENU_SYNC_ONE = "sync443-sync-one";
const ignore = () => void api.runtime.lastError;
api.menus.create({ id: MENU_SYNC_ALL, title: t("menuSyncAll"), contexts: ["tools_menu"] }, ignore);
api.menus.create({ id: MENU_SETTINGS, title: t("menuSettings"), contexts: ["tools_menu"] }, ignore);
api.menus.create({ id: MENU_SYNC_ONE, title: t("menuSyncOne"), contexts: ["folder_pane"], visible: false }, ignore);

const mailboxOfMenu = (info) => {
  const accountKey = info.selectedAccount?.id ?? info.selectedFolders?.[0]?.accountId ?? info.selectedFolder?.accountId ?? null;
  return [...entries.values()].find((e) => e.mailbox.accountKey === accountKey) ?? null;
};
api.menus.onShown.addListener(async (info) => {
  if (!info.contexts?.includes("folder_pane")) return;
  await api.menus.update(MENU_SYNC_ONE, { visible: Boolean(mailboxOfMenu(info)) });
  api.menus.refresh();
});
api.menus.onClicked.addListener((info) => {
  if (info.menuItemId === MENU_SETTINGS) api.runtime.openOptionsPage();
  else if (info.menuItemId === MENU_SYNC_ALL) syncAll();
  else if (info.menuItemId === MENU_SYNC_ONE) {
    const entry = mailboxOfMenu(info);
    if (entry) runSync(entry.mailbox.id, { reason: "user" });
  }
});

// ── Start-up ─────────────────────────────────────────────────────────────

// <test-hooks>
/**
 * The confirmation window, for the tests: what is asked, and a way to answer
 * as the window would without driving it.
 *   current() → { mailboxId, token, url, kind, summary, start, allDay, recipients } | null   the open question
 *   waiting() → [{ mailboxId, kind, … }]   those waiting their turn
 *   answer(send) → boolean                 true (Send) or false (Don't send) for the open question; false: none open
 *   ask(mailboxId, question) → Promise<boolean | "expired">   what a scheduler's `confirm` calls
 *   notify(message)                        shows a notification, as the schedulers and the send handler do
 * testConfig.confirmTtlMs shortens the life of a question.
 */
function testMeetings() {
  return {
    current: () => (asked ? { mailboxId: asked.mailboxId, token: asked.token, url: asked.url, ...asked.info } : null),
    waiting: () => questions.map((q) => ({ mailboxId: q.mailboxId, ...q.info })),
    answer: (send) => (asked ? settleQuestion(asked, send === true) : false),
    ask: askMeeting,
    notify, // the notification itself, as every module of the mailbox is given it
  };
}

async function loadTestConfig() {
  // Packaged by the end-to-end runner only.
  try {
    const resp = await fetch(api.runtime.getURL("test-config.json"));
    if (resp.ok) testConfig = await resp.json();
  } catch {
    testConfig = null;
  }
}
// </test-hooks>

async function startup() {
  await loadLog();
  // <test-hooks>
  await loadTestConfig();
  // </test-hooks>
  await store.init();
  const swept = await store.sweepOrphans();
  if (swept) log.info(`${swept} enregistrement(s) orphelin(s) retiré(s).`);
  // Our accounts as Thunderbird knows them: a mailbox whose account vanished gets a new one at its next save.
  const accounts = new Set((await api.sync443Account.listAccounts()).map((a) => a.accountKey));
  for (const mb of await store.listMailboxes()) await attach(accounts.has(mb.accountKey) ? mb : { ...mb, accountKey: null });
  // Our identities must send through the neutral server (repaired here if the user relinked them).
  if (accounts.size) {
    await api.sync443Account
      .checkSendRoute()
      .then((repaired) => repaired && log.warn("Serveur d'envoi des comptes Sync443 rétabli."))
      .catch((e) => log.error(`Serveur d'envoi des comptes Sync443 non vérifié : ${errorCode(e)}.`));
  }
  events.start();
  await scheduleAlarms();
  updateBadge();
  // Not waited for: nothing at start-up depends on Thunderbird's calendars.
  sweepCalendars().catch((e) => log.warn(`Agendas sans boîte non vérifiés : ${errorCode(e)}.`));
}

ready = startup().catch((e) => {
  log.error(`Démarrage de Sync443 : ${String(e?.message ?? e).slice(0, 200)}`);
});

ready.then(async () => {
  // <test-hooks>
  if (testConfig?.scenario) {
    // Packaged by the end-to-end runner only (never in a release build).
    const { runScenario } = await import(api.runtime.getURL("test-scenario.mjs"));
    await runScenario({ api, store, saveMailbox, removeMailbox, runSync, entries, echo, log, testConfig, attach, detach, onLocalIntent, meetings: testMeetings() });
    return;
  }
  // </test-hooks>
  setTimeout(() => {
    for (const id of entries.keys()) runSync(id, { reason: "démarrage" });
  }, STARTUP_DELAY_MS);
});
