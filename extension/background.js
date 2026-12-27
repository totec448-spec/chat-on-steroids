/**
 * Service worker: the only part of the extension that talks to the app.
 *
 * The pairing token lives here and in chrome.storage.local, never in a content
 * script and never in the page. A content script that were somehow compromised can
 * ask this worker to post observations about the page it is already reading; it
 * cannot read the token, cannot reach the app on its own (the app refuses a
 * https://chatgpt.com origin), and there is no message that makes the app touch a
 * file, run a command or change a permission.
 *
 * Discovery is a scan of five fixed loopback ports for a /hello that identifies the
 * app. Nothing is broadcast and nothing listens.
 *
 * This worker also owns the observation journal. A content script lives only as long as
 * its page: a reload, a navigation or a crash takes its memory with it, and ChatGPT
 * virtualises old turns, so what is gone is often gone for good. So a content script
 * hands an observation over immediately and the durable copy lives here, in
 * chrome.storage.session — which survives this worker being shut down (Chrome does that
 * after seconds of idling) and dies with the browser, which is the right lifetime for a
 * record the app has not accepted yet.
 */

import { createBrowserControl } from './browser-control.js';
import { createActiveTabs } from './active-tabs.js';
// Side-effect import: CLF_I18N serves catalogs to content scripts, which cannot read them.
import './i18n.js';

const activeTabs = globalThis.chrome?.debugger ? createActiveTabs(chrome) : null;

// The app's Auto order (src/shared/browser-bridge.ts): the primary range, then two fallback ranges
// for when Windows reserves 8765-8769 (#1314). Refused local ports fail at once, so scanning is cheap.
const PORTS = [8765, 8766, 8767, 8768, 8769, 18765, 18766, 18767, 18768, 18769, 38765, 38766, 38767, 38768, 38769];
const HELLO_TIMEOUT_MS = 1200;
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * A page's reason for releasing an input before Send: one of its own short codes, some naming what
 * moved the turn ("turn-progressed by app-tool_call"). Free text never travels (#820, #1787).
 */
const RELEASE_DETAIL = /^[a-z][a-z0-9 _-]{0,79}$/;
/** A journal receipt follows durable session writes, which can outlast an ordinary read. */
const EVENTS_REQUEST_TIMEOUT_MS = 60_000;
/**
 * The deadline for the one route that waits on a model rather than on the app's own state.
 *
 * Ordinary reads use ten seconds; journal delivery has its own durable-write budget.
 * `/goal/open` is different: it holds the
 * connection open for a whole OpenRouter completion, which the app itself allows 180s for. A
 * shorter deadline here does not cancel that work — the app keeps going and the account is
 * still billed for the answer — it only guarantees nobody is left to receive it.
 *
 * So this sits above the app's own timeout on purpose. Whichever way the request ends, the
 * app's error handling is the half that gets to say why.
 */
const MODEL_REQUEST_TIMEOUT_MS = 190_000;

/** The reason a deadline aborts with, so it is a fact the caller can act on rather than prose. */
const TIMED_OUT = 'the app took too long to answer';
/** Bumped only when the request/response shape changes; the app compares it. */
const BRIDGE_PROTOCOL = 15;
/** Browser-owned presentation preferences also exposed by the popup. */
const RENDER_STREAM_KEY = 'renderStreamEnabled';
const SHOW_TIMES_KEY = 'showStreamTimes';
let companionDiagnosticsFlight = null;

/**
 * Journal caps. The byte figure is what actually matters — chrome.storage.session has a
 * ten-megabyte budget for the whole extension — and the count keeps a pathological run
 * of tiny events from making every write expensive.
 */
const MAX_JOURNAL = 4000;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const BATCH = 100;
const RETRY_ALARM = 'clf-bridge-drain';
/**
 * How long the worker sleeps between maintenance passes, in minutes.
 *
 * Thirty seconds, because thirty seconds is the floor. Chrome fires an alarm at most twice a
 * minute and clamps anything shorter in a packed extension — an unpacked development copy is
 * exempt, which is the trap: 0.25 works on this machine and silently becomes 0.5 for everybody
 * who installs a release.
 *
 * The app owns repair deadlines and normally wakes this worker over its socket.
 * This alarm is the fallback when that wake is unavailable; it can add up to
 * thirty seconds before the next collection pass.
 *
 * That floor is also why one pass collects *every* repair now due rather than one: the app can
 * decide three at the same instant, and handing them out one per pass would spread three
 * reloads across a minute and a half for no reason anybody chose.
 *
 * A one-shot re-armed at the end of every pass, rather than `periodInMinutes`: a period may not
 * go below a minute at all, and that periodic form was why a repair armed at T+20 could wait
 * until T+75.
 */
const RETRY_PERIOD_MIN = 0.5;
let retryAlarmScheduled = false;

let port = null;
let token = null;
let loaded = false;
/**
 * The one `load()` in flight, shared by everything that has to wait for it.
 *
 * `loaded` alone is not a guard, because it is only set after two awaited storage reads.
 * Chrome stops this worker after seconds of idling, so the cold path is the normal path:
 * two tabs report at the same moment, both see `loaded === false`, and both walk the whole
 * of load(). The first finishes, its handler enqueues an observation and persists it — and
 * then the second finishes and assigns the journal it read *before* that write straight
 * over the global. The entry the first handler already answered `ok` for is gone, and
 * nothing anywhere reports a loss, because as far as both halves are concerned each did
 * its job. Serialising initialisation is the whole fix: after this, the second caller
 * awaits the same promise and never re-reads.
 */
let loading = null;

/**
 * Set when the user disconnected on purpose, and cleared only when they connect again.
 *
 * Without it, "Disconnect" cleared the token and the very next `/hello` handed this
 * browser a new one — a button whose effect lasted until the next poll, roughly two
 * seconds. Auto-provisioning is right for a browser that has never connected and wrong
 * for one that was told to stop, and only this flag can tell those two apart.
 */
let disconnected = false;
/**
 * Monotonic user connection intent for this worker lifetime.
 *
 * `/pair` is an async mint. A user can press Disconnect after that request has left but
 * before its response arrives; without an intent fence the old response writes its token and
 * clears `disconnected`, undoing the newer click. Worker restart needs no persisted generation
 * because an in-flight fetch cannot survive it; the persisted `disconnected` flag is the
 * cross-worker authority.
 */
let connectionEpoch = 0;

/**
 * The `/pair` in flight, shared by everything that wants a token.
 *
 * Several tabs coming back at once all find no token and all call `/pair`. Each call
 * mints a fresh credential and invalidates the one before it, so the tabs rotate each
 * other's tokens: every request 401s, drops its token, and provisions again. One promise
 * means one credential no matter how many callers arrive together.
 */
let pairing = null;
let pairingEpoch = -1;
let pairingReconnect = false;
/** Most recent pairing failure, for the popup. Process-local and never a credential. */
let pairingError = null;

/**
 * When the app was last confirmed to be on `port`, and how long that is believed for.
 *
 * `discover()` used to run a `/hello` before every authenticated request, which doubled
 * the bridge traffic of an already-chatty poll and, with several tabs open, could spend
 * the 900/min budget on nothing but asking whether the app was still there. A failed
 * request re-checks immediately, so nothing is lost by believing a recent answer.
 */
let portCheckedAt = 0;
let portCompatible = null;
let appVersion = null;
let appProtocol = null;
const PORT_TRUST_MS = 30_000;

/**
 * Observations accepted from content scripts but not yet accepted by the app.
 *
 * Each entry carries the conversation it was observed in, captured at that moment.
 * Flushing groups by that field rather than labelling a whole batch with whatever
 * conversation happens to be current — a tab that moves from chat A to chat B while the
 * app is unreachable would otherwise file A's messages into B's history.
 */
let journal = [];
/** Two transport slots, with one in-flight batch per conversation. The journal owns custody. */
const JOURNAL_CONCURRENCY = 2;
const journalWorkers = new Set();
const journalInFlight = new Map();
const journalFailed = new Set();
const journalServed = new Set();
const journalPreferences = new Set();

/**
 * What the last /events delivery did, kept only so the popup can show it.
 *
 * Nothing in the transport reads this. It exists because "is my chat actually reaching
 * the app?" was previously answerable only by reading the app's log, and a popup that
 * cannot answer it is a popup that gets replaced by guesswork.
 */
let delivery = { at: 0, ok: null, events: 0, total: 0, conversationId: null, status: 0, error: null };
/** Idempotent conversation-close deliveries awaiting an app ACK. */
let closeOutbox = [];
/** Last autonomous close decision, without chat IDs, for the existing /diagnostics report. */
let closeOutboxDecision = null;
/** Successful managed removals awaiting onRemoved; exact document receipts survive MV3 sleep. */
let tabRemovals = {};
/**
 * Idle chats whose tab this worker borrowed for a new chat, by tab: the exact document and the
 * chat it held. That chat leaving the document is this extension's doing, not the user's (#1086).
 */
let tabReuses = {};
let closing = false;
/**
 * Command acknowledgements accepted from a content script but not yet accepted by the app.
 *
 * A fresh ChatGPT page is allowed to disappear immediately after it tells this worker that
 * its bootstrap was sent. Keeping that result only in the page, or only in the request that
 * happens to be in flight, creates a classic lost-final-ACK window: the app may commit the
 * command and the HTTP response may still be lost, after which the page is gone and nobody
 * retries. This outbox is worker-owned and storage.session-backed for exactly the same reason
 * as the observation journal. The wire payload is intentionally the existing /commands/ack
 * body unchanged; durability is a transport concern, not a protocol fork.
 */
let commandAckOutbox = [];
// These receipts already reached the desktop; only optional model attribution remains.
// Bound their storage independently. Eviction can lose historic attribution, never delivery.
const LEGACY_PROOF_LIMIT = 200;
let legacyProofOutbox = [];
let ackingCommands = false;

/**
 * Which ChatGPT conversation each browser tab currently represents.
 *
 * Conversation lifetime is a browser-level fact, not a document-level one. A content
 * script dies on reload and `pagehide` fires even though the tab and conversation are
 * still alive; with two tabs on one chat, either document can disappear while the other
 * remains. Keeping this in the service worker lets a tab reload without closing the
 * app-side session and lets `/closed` mean the last live tab really left.
 *
 * Persisted in storage.session because Chrome routinely stops this worker while tabs stay
 * open. `chrome.tabs.onRemoved` wakes it again and can then retire the right conversation.
 */
let tabConversations = {};
/** Browser-supplied document owner for each tab, plus bounded retired owners. */
let tabDocuments = {};
/** Highest same-document SPA navigation generation accepted for each tab. */
let tabEpochs = {};
let retiredDocuments = {};
/** Durable terminal lease; cleared only when a different browser document speaks. */
let terminalDocuments = {};

/**
 * Command ids this browser has already delivered.
 *
 * Fresh worker/resume commands are app-opened; revivals are routed here after a fresh tab scan.
 * This latch stays because a marked page that reloads must not type the same bootstrap into a
 * second conversation.
 */
let settled = [];
/**
 * Existing-chat revivals that a content document saw while the target chat was not yet safe for
 * another user message. Marker + conversation only: the prime's actual text stays exclusively in
 * the app-side durable command/broker state until a submit-ready page redeems it.
 *
 * Unlike the observation journal this lives in storage.local. A browser restart clears
 * storage.session, and "browser closed while the worker's final answer is still settling" is a
 * normal wait, not permission to lose the wake request. Stale markers are harmless because the
 * bridge redeem is still the authority fence and rejects commands that no longer exist.
 */
let deferredRevivals = [];
// Opening custody is durable independently of a page receipt. Only the app's next outbox
// publication retires an input id; navigation, user-close and MV3 suspension do not.
let inputOpenings = {};
// Stop uses the existing command's absolute lifetime, including across browser restart.
// An elected/loading/user-closed tab never gives that command another opening attempt.
let stopOpenings = {};
/** One in-flight same-tab offer per deferred command in this MV3 worker lifetime. */
const deferredRevivalOffers = new Map();
/** App says an active agent/recovery episode still needs the maintenance cadence. */
let recoveryMonitoring = false;
/** Discard custody; command openings retain their identity until app policy takes over. */
let discardProtectedTabs = {};
const COMMAND_TAB_PROTECTION_MS = 30 * 60_000;
/**
 * This install's connector names in ChatGPT, as the paired app reports them. A computer that
 * shares its ChatGPT account with another one names its connectors with a suffix, e.g.
 * "Chat On Steroids Core (Windows)"; pages recognize exactly these names as this app's traffic.
 * Kept in local storage so a restarted service worker does not fall back to the plain names
 * and claim the other computer's calls until the app answers again. Null until the app says.
 */
let connectorNames = null;
/**
 * This install's Core app as a page last listed it: `{ appId, name }`, name being the exact Core
 * connector name at that moment. A fresh tab whose own plugin list has not arrived yet uses it for
 * the Core mention, so a worker's first message does not go out without one (and, in a workspace
 * shared with another computer, to that computer's plain Core).
 */
let ownCoreApp = null;

function cleanOwnCoreApp(value) {
  return value && typeof value === 'object' && typeof value.appId === 'string' &&
    /^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(value.appId) && typeof value.name === 'string' &&
    /^Chat On Steroids Core(?: \([\p{L}\p{N} ._-]{1,32}\))?$/u.test(value.name)
    ? { appId: value.appId, name: value.name } : null;
}

/** The app's names, or null for anything that is not three plain "Chat On Steroids …" strings. */
function cleanConnectorNames(value) {
  if (!value || typeof value !== 'object') return null;
  const names = {};
  for (const [surface, word] of [['core', 'Core'], ['desktop', 'Desktop'], ['plugins', 'Plugins']]) {
    const name = value[surface];
    if (typeof name !== 'string' || name.length > 80 || (name !== `Chat On Steroids ${word}` &&
        !/^Chat On Steroids (Core|Desktop|Plugins) \([\p{L}\p{N} ._-]{1,32}\)$/u.test(name)) ||
        !name.startsWith(`Chat On Steroids ${word}`)) return null;
    names[surface] = name;
  }
  return names;
}

async function rememberOwnCoreApp(value) {
  const next = cleanOwnCoreApp(value);
  if (JSON.stringify(next) === JSON.stringify(ownCoreApp)) return;
  ownCoreApp = next;
  try { await chrome.storage.local.set({ ownCoreApp: next }); } catch { /* Kept in memory for this worker. */ }
}

/**
 * This install's connector apps as the app proved them from its own served requests
 * (connector-identity.ts): ChatGPT keeps an app's id across a rename, so pages recognize a renamed
 * connector by these ids. At most four per surface, ids exact, names one short line.
 */
let connectorApps = null;
function cleanConnectorApps(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const surface of ['core', 'desktop', 'plugins']) {
    out[surface] = (Array.isArray(value[surface]) ? value[surface] : []).slice(0, 4)
      .filter(app => app && typeof app.appId === 'string' && /^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(app.appId))
      .map(app => ({ appId: app.appId,
        linkId: typeof app.linkId === 'string' && /^link_[A-Za-z0-9_-]{1,160}$/.test(app.linkId) ? app.linkId : null,
        name: typeof app.name === 'string' && app.name ? app.name.slice(0, 64) : null }));
  }
  return out;
}
async function rememberConnectorApps(value) {
  const apps = cleanConnectorApps(value);
  if (!apps || JSON.stringify(apps) === JSON.stringify(connectorApps)) return;
  connectorApps = apps;
  try { await chrome.storage.local.set({ connectorApps: apps }); } catch { /* Kept in memory for this worker. */ }
}

async function rememberConnectorNames(value) {
  const names = cleanConnectorNames(value);
  if (!names || JSON.stringify(names) === JSON.stringify(connectorNames)) return;
  connectorNames = names;
  try { await chrome.storage.local.set({ connectorNames: names }); } catch { /* Kept in memory for this worker. */ }
}

function load() {
  if (loaded) return Promise.resolve();
  if (!loading) {
    loading = loadOnce().finally(() => {
      // Only ever cleared after loadOnce() has run to completion or thrown. A throw leaves
      // `loaded` false, so the next caller genuinely retries rather than proceeding on
      // half-initialised globals.
      loading = null;
    });
  }
  return loading;
}

async function loadOnce() {
  const stored = await chrome.storage.local.get(['port', 'token', 'disconnected', 'deferredRevivals', 'commandAckOutbox', 'legacyProofOutbox', 'inputOpenings', 'desktopInputTabs', 'stopOpenings', 'browserId', 'connectorNames', 'ownCoreApp', 'connectorApps', 'backgroundPlacement']);
  port = typeof stored.port === 'number' ? stored.port : null;
  connectorNames = cleanConnectorNames(stored.connectorNames);
  setBackgroundPlacement(stored.backgroundPlacement);
  ownCoreApp = cleanOwnCoreApp(stored.ownCoreApp);
  connectorApps = cleanConnectorApps(stored.connectorApps);
  // Tells this browser apart from another one paired with the same app, so a new chat is opened
  // and sent in one browser only. Random, local, and never tied to the profile or the user.
  browserId = typeof stored.browserId === 'string' && /^[a-z0-9]{16,64}$/.test(stored.browserId) ? stored.browserId : '';
  if (!browserId && typeof globalThis.crypto?.getRandomValues === 'function') {
    browserId = [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    await chrome.storage.local.set({ browserId });
  }
  token = typeof stored.token === 'string' ? stored.token : null;
  // Deliberately in `local` rather than `session`: a choice to disconnect that a browser
  // restart undoes is not a choice, it is a delay.
  disconnected = stored.disconnected === true;
  deferredRevivals = Array.isArray(stored.deferredRevivals) ? stored.deferredRevivals.slice(-100) : [];
  stored.inputOpenings = { ...(stored.desktopInputTabs || {}), ...(stored.inputOpenings || {}) };
  inputOpenings = stored.inputOpenings && typeof stored.inputOpenings === 'object' && !Array.isArray(stored.inputOpenings)
    ? Object.fromEntries(Object.entries(stored.inputOpenings).filter(([id, row]) => /^[a-f0-9-]{36}$/i.test(id) && row && (row.tab === null || Number.isInteger(row.tab))).slice(-1000)) : {};
  // Elections saved under the old key move once into `inputOpenings`: left behind, one forgotten
  // there would come back at the next start (CodeRabbit on #1980).
  if (stored.desktopInputTabs !== undefined) {
    try {
      await chrome.storage.local.set({ inputOpenings });
      await chrome.storage.local.remove('desktopInputTabs');
    } catch { /* The next start merges them again; nothing is lost. */ }
  }
  stopOpenings = stored.stopOpenings && typeof stored.stopOpenings === 'object' && !Array.isArray(stored.stopOpenings)
    ? Object.fromEntries(Object.entries(stored.stopOpenings).filter(([id, row]) => commandMarkerId(id) && row &&
      (row.tab === null || Number.isInteger(row.tab)) && cleanConversationId(row.conversationId) &&
      typeof row.turnId === 'string' && row.turnId.length > 0 && row.turnId.length <= 256 &&
      Number.isFinite(row.expiresAt) && row.expiresAt > Date.now()).slice(-1000)) : {};
  const live = await chrome.storage.session.get([
    'settled',
    'journal',
    'tabConversations',
    'tabDocuments',
    'tabEpochs',
    'retiredDocuments',
    'terminalDocuments',
    'closeOutbox',
    'tabRemovals',
    'tabReuses',
    'commandAckOutbox',
    'recoveryMonitoring',
    'discardProtectedTabs',
    'delivery'
  ]);
  settled = Array.isArray(live.settled) ? live.settled : [];
  journal = Array.isArray(live.journal) ? live.journal : [];
  tabConversations =
    live.tabConversations && typeof live.tabConversations === 'object' && !Array.isArray(live.tabConversations)
      ? { ...live.tabConversations }
      : {};
  tabDocuments = live.tabDocuments && typeof live.tabDocuments === 'object' ? { ...live.tabDocuments } : {};
  tabEpochs = live.tabEpochs && typeof live.tabEpochs === 'object' ? { ...live.tabEpochs } : {};
  retiredDocuments =
    live.retiredDocuments && typeof live.retiredDocuments === 'object' ? { ...live.retiredDocuments } : {};
  terminalDocuments =
    live.terminalDocuments && typeof live.terminalDocuments === 'object' ? { ...live.terminalDocuments } : {};
  closeOutbox = Array.isArray(live.closeOutbox) ? live.closeOutbox.slice(-200) : [];
  tabRemovals = Object.fromEntries(Object.entries(
    live.tabRemovals && typeof live.tabRemovals === 'object' && !Array.isArray(live.tabRemovals) ? live.tabRemovals : {}
  ).filter(([key, row]) => row && String(row.tab) === key && Number.isInteger(row.tab) &&
    typeof row.documentId === 'string' && row.documentId === tabDocuments[key] &&
    Number.isSafeInteger(row.navigationEpoch) && row.navigationEpoch === tabEpochs[key] &&
    cleanConversationId(row.conversationId) === tabConversations[key]).slice(-1000));
  tabReuses = Object.fromEntries(Object.entries(
    live.tabReuses && typeof live.tabReuses === 'object' && !Array.isArray(live.tabReuses) ? live.tabReuses : {}
  ).filter(([key, row]) => row && /^\d+$/.test(key) && typeof row.documentId === 'string' &&
    cleanConversationId(row.conversationId) && Number.isFinite(row.at)).slice(-200));
  // Browser-close durability: a send already accepted by ChatGPT is irreversible. Its final ACK
  // therefore has to survive storage.session being cleared on browser restart. Prefer the local
  // copy, while still accepting the old session copy as an upgrade migration path.
  commandAckOutbox = Array.isArray(stored.commandAckOutbox)
    ? stored.commandAckOutbox.slice(-200)
    : Array.isArray(live.commandAckOutbox)
      ? live.commandAckOutbox.slice(-200)
      : [];
  const legacy = entry => entry?.kind === 'input' && Number.isFinite(entry.proofRetryAfter);
  const migrated = commandAckOutbox.filter(legacy);
  commandAckOutbox = commandAckOutbox.filter(entry => !legacy(entry));
  const seen = new Set(commandAckOutbox.filter(entry => entry?.kind === 'input').map(entry => entry.id));
  // Local storage is authoritative. Never replay a second proof for a delivery ID,
  // or let malformed old sidecar data hide a valid migrated receipt with that ID.
  legacyProofOutbox = [...(Array.isArray(stored.legacyProofOutbox) ? stored.legacyProofOutbox : []), ...migrated]
    .filter(entry => {
      if (!legacy(entry) || ![entry.id, entry.owner, entry.conversationId, entry.messageId,
        entry.pickerProof?.row, entry.pickerProof?.model, entry.pickerProof?.effort].every(v => typeof v === 'string' && v.trim()) ||
        seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    }).slice(-LEGACY_PROOF_LIMIT);
  recoveryMonitoring = live.recoveryMonitoring === true;
  const savedDiscardProtection =
    live.discardProtectedTabs && typeof live.discardProtectedTabs === 'object' && !Array.isArray(live.discardProtectedTabs)
      ? live.discardProtectedTabs
      : {};
  discardProtectedTabs = Object.fromEntries(
    Object.entries(savedDiscardProtection).filter(([id, owned]) => /^\d+$/.test(id) && (owned === true ||
      (owned && commandMarkerId(owned.commandId) && Number.isFinite(owned.at) &&
        (owned.conversationId === null || cleanConversationId(owned.conversationId))))).slice(-1000)
  );
  if (live.delivery && typeof live.delivery === 'object' && !Array.isArray(live.delivery)) {
    delivery = { ...delivery, ...live.delivery };
  }
  loaded = true;
}

async function persist() {
  await chrome.storage.local.set({ port, token, disconnected });
}

let liveWriteQueue = Promise.resolve();

function persistLive() {
  const write = liveWriteQueue.then(() =>
    Promise.all([
      chrome.storage.session.set({
        settled: settled.slice(-40),
        tabConversations,
        tabDocuments,
        tabEpochs,
        retiredDocuments,
        terminalDocuments,
        closeOutbox: closeOutbox.slice(-200),
        tabRemovals,
        tabReuses,
        commandAckOutbox: commandAckOutbox.slice(-200),
        recoveryMonitoring,
        discardProtectedTabs,
        delivery
      }),
      // Only small command-control metadata crosses browser restarts. No transcript and no
      // revival text is duplicated into extension storage.
      chrome.storage.local.set({
        commandAckOutbox: commandAckOutbox.slice(-200),
        legacyProofOutbox,
        inputOpenings,
        stopOpenings,
        deferredRevivals: deferredRevivals.slice(-100)
      })
    ])
  );
  liveWriteQueue = write.then(
    () => undefined,
    () => undefined
  );
  return write;
}

/**
 * Writes the journal where it will survive this worker being shut down.
 *
 * Chrome stops the service worker after seconds of idling, so an in-memory journal is
 * not a journal at all. If the write is refused the size estimate was optimistic, so
 * compact harder and try once more; only if *that* fails is durability genuinely lost,
 * and then the journal says so in place rather than pretending it is safe.
 */
let durabilityGap = false;
let journalWriteQueue = Promise.resolve();

async function persistJournalNow() {
  try {
    await chrome.storage.session.set({ journal });
    durabilityGap = false;
    return true;
  } catch {
    makeRoom(true);
    try {
      await chrome.storage.session.set({ journal });
      durabilityGap = false;
      return true;
    } catch (err) {
      if (!durabilityGap) {
        durabilityGap = true;
        journal.push(
          gapEntry(
            journal.length > 0 ? journal[journal.length - 1] : null,
            'chat_error',
            '⚠ The browser refused to store this extension’s pending observations. Until the app accepts them they exist only in memory, so closing the browser or reloading the extension would lose them.'
          )
        );
      }
      return false;
    }
  }
}

/** The write queued behind the one in flight; it has not taken its snapshot yet. */
let queuedJournalWrite = null;

function persistJournal() {
  // storage.session.set is asynchronous and whole-snapshot writes may complete out of order.
  // Serialize them so an older snapshot can never land after a newer one while both callers
  // were already told their observations were durable.
  //
  // Each write stores the whole journal (up to 4 MiB), and the snapshot is taken when the write
  // starts. Callers arriving while one write is in flight therefore share the next one: it holds
  // all of their observations. One write per message cost a slow Windows machine ~29 s of service
  // worker time in seven minutes and made pages wait up to ~100 s (#1648).
  if (queuedJournalWrite) return queuedJournalWrite;
  const write = journalWriteQueue.then(() => {
    queuedJournalWrite = null;
    return persistJournalNow();
  });
  queuedJournalWrite = write;
  journalWriteQueue = write.then(
    () => undefined,
    () => undefined
  );
  return write;
}

// --------------------------------------------------------------------- journal

/**
 * Events that are dropped only when there is genuinely nothing else to give up.
 *
 * Progress lines are not among them: they are dense, repetitive, and their outline can
 * be inferred from what surrounds them. A user message cannot be inferred from anything.
 */
const ESSENTIAL = new Set(['user_message', 'assistant_message', 'chat_error', 'turn_start', 'turn_end']);

/**
 * Cached per-entry serialised size, kept out-of-band so measuring an entry does not
 * mutate the thing we later write to chrome.storage.session.
 *
 * The old cache lived as `entry.b`. That made every measured entry several bytes larger
 * after it had been measured, so the journal could report itself under the 4 MiB cap
 * while the actual JSON written to Chrome was already over it.
 */
const sizeCache = new WeakMap();
const utf8 = new TextEncoder();

function sizeOf(entry) {
  const cached = sizeCache.get(entry);
  if (typeof cached === 'number') return cached;
  let bytes = 500;
  try {
    // Chrome limits storage by bytes. JS string length counts UTF-16 code units, so German
    // text, CJK and especially emoji could make the journal several times larger than this
    // guard believed and turn an acknowledged observation back into volatile RAM.
    bytes = utf8.encode(JSON.stringify(entry)).byteLength;
  } catch {
    // A malformed observation will be rejected by the app later; keep its pressure
    // estimate conservative here so it cannot bypass the browser journal cap.
  }
  sizeCache.set(entry, bytes);
  return bytes;
}

/** Exact JSON-array size for the journal itself, including commas and brackets. */
function totalBytes() {
  if (journal.length === 0) return 2;
  let sum = 2 + journal.length - 1;
  for (const entry of journal) sum += sizeOf(entry);
  return sum;
}

/**
 * Copies the identity that decides where one queued observation may be delivered.
 *
 * A fresh chat has no conversation id yet, so `provisional` is just as important as the
 * eventual id. Worker provenance also has to stay on the exact row that carried it: combining
 * an agent label from one row with another row's command id would manufacture authority.
 */
function routeOf(entry) {
  return {
    conversationId: entry && typeof entry.conversationId === 'string' ? entry.conversationId : null,
    provisional: entry && typeof entry.provisional === 'string' ? entry.provisional : null,
    agent: entry && typeof entry.agent === 'string' ? entry.agent : null,
    agentCommandId: entry && typeof entry.agentCommandId === 'string' ? entry.agentCommandId : null
  };
}

function routeKey(entry) {
  const route = routeOf(entry);
  return JSON.stringify([route.conversationId, route.provisional, route.agent, route.agentCommandId]);
}

function gapEntry(source, kind, text) {
  return { ...routeOf(source), gap: true, event: { kind, time: Date.now(), text } };
}

/**
 * Brings the journal back inside both budgets — count *and* bytes.
 *
 * Both matter and for different reasons: the count keeps a run of tiny events from
 * making every write expensive, and the byte figure is the one Chrome enforces. Being
 * under one while over the other is what quietly turned this journal back into plain
 * RAM, because chrome.storage.session then refused the write.
 *
 * Progress lines go first, oldest first. Essentials are given up only when dropping
 * every last progress line still leaves the journal over budget — and when that
 * happens it is stated in the record, in place, rather than closed over. A history with
 * an acknowledged hole is usable; one with an invisible hole is not.
 *
 * `tighten` compacts to roughly three quarters of the budget instead of exactly to it,
 * used when Chrome has already refused a write and the estimate is evidently optimistic.
 */
function makeRoom(tighten = false) {
  const countCap = tighten ? Math.floor(MAX_JOURNAL * 0.75) : MAX_JOURNAL;
  const byteCap = tighten ? Math.floor(MAX_JOURNAL_BYTES * 0.75) : MAX_JOURNAL_BYTES;
  // Measure once. sizeOf() is cached, but summing all 4,000 retained entries on every
  // discarded row still made quota compaction quadratic under a long outage.
  let bytes = totalBytes();
  const fits = () => journal.length <= countCap && bytes <= byteCap;
  if (fits()) return;

  const removeAt = (index) => {
    const before = journal.length;
    const [entry] = journal.splice(index, 1);
    if (!entry) return null;
    bytes -= sizeOf(entry) + (before > 1 ? 1 : 0);
    return entry;
  };
  const insertAt = (index, entry) => {
    const comma = journal.length > 0 ? 1 : 0;
    journal.splice(Math.min(index, journal.length), 0, entry);
    bytes += sizeOf(entry) + comma;
  };
  /** Updates a gap and keeps the running exact serialised size in sync. */
  const setGapText = (gap, text) => {
    const before = sizeOf(gap);
    gap.event.text = text;
    sizeCache.delete(gap);
    bytes += sizeOf(gap) - before;
  };

  // Pass one: progress and other non-essential lines, oldest first. The gap marker is
  // inserted on the first removal and counts against the limits while we keep trimming,
  // so pressure can never make the algorithm delete its own evidence of what was lost.
  const progressGaps = new Map();
  let progressAt = 0;
  while (!fits()) {
    while (
      progressAt < journal.length &&
      (journal[progressAt].gap || ESSENTIAL.has(journal[progressAt].event.kind))
    ) {
      progressAt++;
    }
    if (progressAt >= journal.length) break;
    const index = progressAt;
    const entry = removeAt(index);
    if (!entry) break;
    const key = routeKey(entry);
    let bucket = progressGaps.get(key);
    if (!bucket) {
      bucket = { gap: gapEntry(entry, 'progress', ''), dropped: 0 };
      progressGaps.set(key, bucket);
      insertAt(index, bucket.gap);
      progressAt = index + 1;
    }
    bucket.dropped++;
    setGapText(
      bucket.gap,
      `⚠ ${bucket.dropped} progress line(s) observed here were dropped in the browser before the app accepted them. The app was unreachable and the local queue was full.`
    );
  }
  if (fits()) return;

  // Pass two: essentials themselves have to go. This is real loss, so keep one durable
  // marker naming exactly what kinds disappeared. As above, the marker is present while
  // trimming, which guarantees the final journal is genuinely inside both caps.
  const lossGaps = new Map();
  let lossAt = 0;
  while (!fits()) {
    while (lossAt < journal.length && journal[lossAt].gap) lossAt++;
    if (lossAt >= journal.length) break;
    const index = lossAt;
    const entry = removeAt(index);
    if (!entry) break;
    const key = routeKey(entry);
    let bucket = lossGaps.get(key);
    if (!bucket) {
      bucket = { gap: gapEntry(entry, 'chat_error', ''), lost: 0, counts: {} };
      lossGaps.set(key, bucket);
      insertAt(index, bucket.gap);
      lossAt = index + 1;
    }
    bucket.lost++;
    bucket.counts[entry.event.kind] = (bucket.counts[entry.event.kind] || 0) + 1;
    const detail = Object.entries(bucket.counts)
      .map(([kind, count]) => `${count} ${kind}`)
      .join(', ');
    setGapText(
      bucket.gap,
      `⚠ ${bucket.lost} observation(s) (${detail}) were lost in the browser before the app accepted them: the local journal hit its storage limit while the app was unreachable. This part of the history is incomplete.`
    );
  }
}

function enqueue(entries) {
  for (const entry of entries) {
    if (!entry || !entry.event || typeof entry.event.kind !== 'string') continue;
    journal.push({
      conversationId: typeof entry.conversationId === 'string' ? entry.conversationId : null,
      // Observations made before ChatGPT has assigned a conversation id are held under
      // the tab that saw them; bindProvisional() renames them once the id exists.
      provisional: typeof entry.provisional === 'string' ? entry.provisional : null,
      agent: typeof entry.agent === 'string' ? entry.agent : null,
      agentCommandId: typeof entry.agentCommandId === 'string' ? entry.agentCommandId : null,
      // The ChatGPT Project the recording tab showed (#1744); the app puts the chat into the
      // CoS project linked to it. Read from the tab's URL here, never from the page's report.
      chatgptProject: typeof entry.chatgptProject === 'string' && CHATGPT_PROJECT_ID.test(entry.chatgptProject) ? entry.chatgptProject : null,
      event: entry.event
    });
  }
  makeRoom();
}

/**
 * Gives a real conversation id to everything a tab observed before one existed.
 *
 * A brand new chat has no id until ChatGPT accepts the first message, and that is
 * exactly when the first user message is observed. Those entries are journalled here
 * immediately under the tab's key, so a reload in that window does not take them with
 * it, and this renames them the moment the id turns up.
 *
 * Only entries observed in the last ten minutes are bound. A tab that sat on an empty
 * composer this morning and is used for a different chat this afternoon must not have
 * the morning's observations filed into the afternoon's conversation.
 */
const PROVISIONAL_TTL_MS = 10 * 60 * 1000;

function bindProvisional(provisional, conversationId) {
  if (!provisional || !conversationId) return 0;
  const cutoff = Date.now() - PROVISIONAL_TTL_MS;
  let bound = 0;
  for (const entry of journal) {
    if (entry.provisional !== provisional || entry.conversationId) continue;
    if (typeof entry.event.time === 'number' && entry.event.time < cutoff) continue;
    entry.conversationId = conversationId;
    entry.provisional = null;
    sizeCache.delete(entry);
    bound++;
  }
  return bound;
}

/**
 * Promotes a fresh command's durable ACK gate once ChatGPT finally assigns /c/<id>.
 *
 * A command may report `sent` before the fresh route exists. Its observations are still
 * journalled under this document's provisional key, so if the ACK itself is waiting on a
 * transient bridge failure we must carry that same identity forward when `bind` happens.
 * Otherwise the newly named observations could overtake the still-pending command result.
 */
function bindCommandAckProvisional(provisional, conversationId) {
  if (!provisional || !conversationId) return 0;
  let bound = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== provisional) continue;
    entry.conversationId = conversationId;
    bound++;
  }
  return bound;
}

/**
 * Delivers what the app has not accepted yet, FIFO within each conversation.
 *
 * Nothing leaves the journal until the app answers 200 for that batch. A 413 is the one
 * case where retrying unchanged is pointless, so the batch is halved instead.
 */
/** Records one /events attempt for the popup's diagnostics. Never affects delivery. */
function noteDelivery(result, count, conversationId) {
  delivery = {
    at: Date.now(),
    ok: result.ok === true,
    events: count,
    total: delivery.total + (result.ok === true ? count : 0),
    conversationId: conversationId || null,
    status: result.status || 0,
    error: result.ok === true ? null : String(result.error || `HTTP ${result.status || 0}`)
  };
}

/** Finds the next deliverable conversation and its first batch in one journal pass. */
function nextJournalBatch(preferredConversationId = null, excluded = []) {
  const blocked = new Set(excluded);
  for (const ack of commandAckOutbox) {
    if (ack && ack.conversationId) blocked.add(ack.conversationId);
  }
  const preferred = cleanConversationId(preferredConversationId);
  let conversationId =
    preferred && !blocked.has(preferred) && journal.some((entry) => entry.conversationId === preferred)
      ? preferred
      : null;
  let agent;
  let agentCommandId;
  let chatgptProject;
  const mine = [];
  for (const entry of journal) {
    if (!conversationId) {
      if (!entry.conversationId || blocked.has(entry.conversationId)) continue;
      conversationId = entry.conversationId;
    }
    if (entry.conversationId !== conversationId || mine.length >= BATCH) continue;
    mine.push(entry);
    // Recovery provenance must come from the same journal entry. Older entries can have an
    // agent label but no command id; keep delivering them, but never upgrade that label into
    // worker-binding authority by combining it with another row's command id.
    if (!agent && entry.agent && entry.agentCommandId) {
      agent = entry.agent;
      agentCommandId = entry.agentCommandId;
    }
    if (!chatgptProject && entry.chatgptProject) chatgptProject = entry.chatgptProject;
    if (mine.length >= BATCH) break;
  }
  return conversationId ? { conversationId, mine, agent, agentCommandId, chatgptProject } : null;
}

async function deliverJournalBatch(batch) {
  const { conversationId, mine, agent, agentCommandId, chatgptProject } = batch;
  const result = await call('/events', {
    method: 'POST',
    timeoutMs: EVENTS_REQUEST_TIMEOUT_MS,
    body: JSON.stringify({
      conversationId,
      agent,
      agentCommandId,
      chatgptProject,
      events: mine.map((entry) => entry.event)
    })
  });
  noteDelivery(result, mine.length, conversationId);
  if (result.status === 413 && mine.length > 1) {
    // Too big for the app to accept. Send half; the remainder stays queued.
    const half = mine.slice(0, Math.floor(mine.length / 2));
    const retry = await call('/events', {
      method: 'POST',
      timeoutMs: EVENTS_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ conversationId, agent, agentCommandId, chatgptProject, events: half.map((entry) => entry.event) })
    });
    noteDelivery(retry, half.length, conversationId);
    if (!retry.ok) return false;
    const sent = new Set(half);
    journal = journal.filter((entry) => !sent.has(entry));
    return true;
  }
  if (result.status === 413 && mine.length === 1) {
    const rejected = mine[0];
    journal = journal.filter((entry) => entry !== rejected);
    journal.unshift(
      gapEntry(
        rejected,
        'chat_error',
        '⚠ One browser observation was too large for the local bridge and was replaced by this explicit gap.'
      )
    );
    return true;
  }
  if (!result.ok) {
    // A permanently malformed/authenticated item must not hold every later
    // conversation hostage. Replace it with an explicit gap and continue; transport,
    // auth, throttling and server failures remain retryable.
    if (result.status >= 400 && result.status < 500 && ![401, 408, 409, 426, 429].includes(result.status)) {
      const rejected = mine[0];
      journal = journal.filter((entry) => entry !== rejected);
      if (!rejected.gap) {
        journal.unshift(
          gapEntry(
            rejected,
            'chat_error',
            `⚠ One browser observation was rejected by the local bridge (HTTP ${result.status}) and was replaced by this explicit gap.`
          )
        );
      }
      return true;
    }
    scheduleRetry();
    return false;
  }
  const sent = new Set(mine);
  journal = journal.filter((entry) => !sent.has(entry));
  return true;
}

function selectJournalBatch() {
  const excluded = new Set([...journalInFlight.keys(), ...journalFailed]);
  for (const preference of journalPreferences) {
    const batch = nextJournalBatch(preference.conversationId, excluded);
    if (batch?.conversationId === preference.conversationId) return batch;
  }
  // A hot conversation must yield to another ready conversation between batches.
  let batch = nextJournalBatch(null, [...excluded, ...journalServed]);
  if (!batch) {
    batch = nextJournalBatch(null, excluded);
    if (batch) journalServed.clear();
  }
  return batch;
}

async function runJournalWorker(batch) {
  try {
    for (let attempt = 0; batch && attempt < 20; attempt++) {
      const id = batch.conversationId;
      journalServed.add(id);
      const work = deliverJournalBatch(batch);
      journalInFlight.set(id, work);
      try {
        if (!(await work)) journalFailed.add(id);
      } catch {
        journalFailed.add(id);
      } finally {
        if (journalInFlight.get(id) === work) journalInFlight.delete(id);
      }
      batch = selectJournalBatch();
    }
  } finally {
    // Retain the original drain-level storage cadence. App ACKs permit removal;
    // suspension before this snapshot may replay accepted rows, never lose pending ones.
    await persistJournal();
  }
}

function startJournalWorkers() {
  if (!token) return [];
  if (journalWorkers.size === 0) {
    journalFailed.clear();
    journalServed.clear();
  }
  const started = [];
  while (journalWorkers.size < JOURNAL_CONCURRENCY) {
    const batch = selectJournalBatch();
    if (!batch) break;
    const work = runJournalWorker(batch).finally(() => {
      journalWorkers.delete(work);
      if (journal.length > 0) scheduleRetry();
      else clearRetryIfIdle();
    });
    journalWorkers.add(work);
    started.push(work);
  }
  if (journal.length > 0) scheduleRetry();
  return started;
}

/** Normal callers acknowledge journal custody without joining another chat's transport. */
async function drain() {
  await load();
  const alreadyRunning = journalWorkers.size > 0;
  const started = startJournalWorkers();
  if (!alreadyRunning) await Promise.all(started);
  return { ok: true, pending: journal.length };
}

function journalCountForConversation(conversationId) {
  return journal.reduce((count, entry) => count + (entry.conversationId === conversationId ? 1 : 0), 0);
}

/** Goal joins its own batches; another conversation's slow request is not its read barrier. */
async function deliverConversationJournal(conversationId) {
  const preference = { conversationId };
  journalPreferences.add(preference);
  try {
    // Covers the bounded 4,000-row journal, including slot handoffs and split batches.
    for (let attempt = 0; attempt < 120; attempt++) {
      if (journalCountForConversation(conversationId) === 0) {
        if (attempt > 0) await persistJournal();
        return true;
      }
      startJournalWorkers();
      if (journalFailed.has(conversationId)) return false;
      const own = journalInFlight.get(conversationId);
      if (own) {
        if (!(await own)) return false;
      } else {
        // A pending command receipt forbids transcript delivery even if a slot is free.
        if (commandAckOutbox.some(ack => ack?.conversationId === conversationId)) return false;
        if (journalWorkers.size === 0) return false;
        // A slot may be finishing its storage snapshot after the last HTTP batch. Its
        // completion also frees capacity; waiting only on the other HTTP slot would stall.
        await Promise.race([...journalInFlight.values(), ...journalWorkers]);
      }
    }
    return journalCountForConversation(conversationId) === 0;
  } finally {
    journalPreferences.delete(preference);
  }
}

// -------------------------------------------------------------------- transport

async function fetchBounded(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const external = init.signal;
  const abort = () => controller.abort();
  if (external && external.aborted) controller.abort();
  else if (external && typeof external.addEventListener === 'function') external.addEventListener('abort', abort, { once: true });
  // Aborted with a reason on purpose. An abort with none rejects as the platform's opaque
  // "signal is aborted without reason", which is exactly what this worker's own deadline
  // used to put on screen in place of anything a reader could act on.
  const timer = setTimeout(() => controller.abort(new Error(TIMED_OUT)), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (external && typeof external.removeEventListener === 'function') external.removeEventListener('abort', abort);
  }
}

/**
 * Whether the periodic alarm still has something to do.
 *
 * Undelivered records are the obvious half. Open ChatGPT tabs are the other: while this
 * browser is holding chats, the app may need one of them reloaded — see maintain() — and this
 * alarm is the only thing that wakes a stopped service worker to ask. Both halves are work
 * this worker owes somebody, so they share the one alarm rather than growing a second.
 *
 * It is also what ends the cadence: the pass that finds nothing left to do arms nothing, and
 * the worker goes back to sleep until a page or the browser wakes it.
 */
function retryWanted() {
  // Paired at all is reason enough. The app hands out reopen/reload work only when this worker
  // asks for it, and after a browser restart this worker holds no tabs and no queues — which is
  // exactly when a Loop chat the user closed is waiting to be opened again. On 2026-09-02 a Loop
  // prime sat unopened for good because nothing here thought it had a reason to ask.
  return (
    token !== null ||
    // An unpaired worker has no other reason to wake up and ask. After a fresh Load unpacked
    // (new extension id, empty storage) it used to sit idle until someone opened the popup (#568).
    !disconnected ||
    journal.length > 0 ||
    closeOutbox.length > 0 ||
    commandAckOutbox.length > 0 || legacyProofOutbox.length > 0 ||
    deferredRevivals.length > 0 ||
    Object.keys(tabConversations).length > 0 ||
    Object.keys(discardProtectedTabs).length > 0 ||
    recoveryMonitoring
  );
}

function scheduleRetry() {
  if (!retryWanted()) return;
  if (retryAlarmScheduled) return;
  try {
    if (chrome.alarms && typeof chrome.alarms.create === 'function') {
      chrome.alarms.create(RETRY_ALARM, { delayInMinutes: RETRY_PERIOD_MIN });
      retryAlarmScheduled = true;
    }
  } catch {
    // A later content-script message or browser lifecycle wake still retries.
  }
}

function clearRetryIfIdle() {
  if (retryWanted()) return;
  try {
    if (chrome.alarms && typeof chrome.alarms.clear === 'function') void chrome.alarms.clear(RETRY_ALARM);
    retryAlarmScheduled = false;
  } catch {
    // No alarms API in narrow test harnesses.
  }
}

async function hello(candidate) {
  try {
    // The first greeting should already name the build, but it is a diagnostic: never let it
    // hold up discovery for longer than a packaged file read takes.
    await Promise.race([workerStampReady, new Promise(resolve => setTimeout(resolve, 500))]);
    const response = await fetchBounded(`http://127.0.0.1:${candidate}/hello`, {
      cache: 'no-store',
      headers: versionHeaders()
    }, HELLO_TIMEOUT_MS);
    if (!response.ok) return null;
    const body = await response.json();
    return body && body.app === 'chat-on-steroids' ? body : null;
  } catch {
    return null;
  }
}

/**
 * Which build of this extension is running, as written by scripts/write-extension-stamp.mjs.
 *
 * The manifest version cannot answer that: Chrome keeps a service worker alive across a folder
 * change, so a replaced extension reports the new version and runs the old code. The stamp is
 * written once per packaged build over every file the browser loads, so reading it here is one
 * fetch. A checkout that was never packaged has no stamp and sends no header.
 */
let workerStampValue = '';
let browserId = '';
const workerStampReady = (async () => {
  try {
    const stamped = await (await fetch(chrome.runtime.getURL('build-stamp.txt'))).text();
    if (/^[0-9a-f]{12}$/.test(stamped.trim())) workerStampValue = stamped.trim();
  } catch {
    // No stamp: the app simply cannot compare builds, as before there was one.
  }
})();

/**
 * The proof the app minted for this worker, when it runs in the app's own browser (#2356). The app hands it over the
 * worker's own channel, so no other process or page can present it. Empty until the app has answered; polls without it
 * are simply not verified. It travels only on authenticated browser-control requests, never on discovery probes or
 * pairing, so a listener that merely answers `/hello` never sees it.
 */
let workerInstance = '';
let workerInstanceFlight = null;
function loadWorkerInstance() {
  if (!globalThis.__cosBrowserWorker || workerInstance || workerInstanceFlight) return;
  workerInstanceFlight = globalThis.__cosBrowserWorker.call('cos.workerInstance', [])
    .then(value => { if (typeof value === 'string') workerInstance = value; })
    .catch(() => {})
    .finally(() => { workerInstanceFlight = null; });
}

function workerInstanceHeaders(path) {
  loadWorkerInstance();
  return workerInstance && path === '/browser-control' ? { 'x-extension-instance': workerInstance } : {};
}

/** Lets the app say plainly when the two halves are out of step. */
function versionHeaders() {
  let version = '0';
  try {
    version = chrome.runtime.getManifest().version;
  } catch {
    // Not worth failing a request over.
  }
  return {
    'x-extension-version': version,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    ...(workerStampValue ? { 'x-extension-build': workerStampValue } : {}),
    ...(browserId ? { 'x-extension-browser': browserId } : {}),
    // The app tells the person's own browser apart from the CoS browser's copy of this extension.
    'x-extension-host': globalThis.__cosBrowserWorker ? 'cos' : 'browser',
    // Firefox updates its add-on itself; the app neither offers its folder nor asks for a reload.
    ...(typeof chrome.runtime.getBrowserInfo === 'function' ? { 'x-extension-engine': 'gecko' } : {})
  };
}

/**
 * Finds the app, preferring the port that worked last time.
 *
 * A recent confirmation is believed rather than re-checked. The alternative was a
 * `/hello` in front of every authenticated request, which doubled the traffic of a poll
 * that already runs every two seconds in every open tab. Nothing is lost by it: a request
 * to a port the app has left fails, and a failure re-checks immediately.
 */
/** One unforced discovery at a time: requests arriving together share its answer. */
let discoveryFlight = null;
function discover(force = false) {
  if (force) return discoverNow(true);
  discoveryFlight ??= discoverNow(false).finally(() => { discoveryFlight = null; });
  return discoveryFlight;
}

async function discoverNow(force) {
  await load();
  if (port !== null && !force) {
    if (Date.now() - portCheckedAt < PORT_TRUST_MS) return { port, paired: token !== null, compatible: portCompatible !== false, version: appVersion, bridge: appProtocol };
    const body = await hello(port);
    if (body) {
      if (body.disconnected === true) await latchAppDisconnect();
      portCheckedAt = Date.now();
      portCompatible = body.compatible !== false && body.bridge === BRIDGE_PROTOCOL;
      appVersion = typeof body.version === 'string' ? body.version : null;
      appProtocol = Number.isFinite(Number(body.bridge)) ? Number(body.bridge) : null;
      return { port, paired: body.paired === true, compatible: portCompatible, version: appVersion, bridge: appProtocol };
    }
  }
  for (const candidate of PORTS) {
    const body = await hello(candidate);
    if (body) {
      if (body.disconnected === true) await latchAppDisconnect();
      port = candidate;
      portCheckedAt = Date.now();
      portCompatible = body.compatible !== false && body.bridge === BRIDGE_PROTOCOL;
      appVersion = typeof body.version === 'string' ? body.version : null;
      appProtocol = Number.isFinite(Number(body.bridge)) ? Number(body.bridge) : null;
      await persist();
      return { port: candidate, paired: body.paired === true, compatible: portCompatible, version: appVersion, bridge: appProtocol };
    }
  }
  port = null;
  portCheckedAt = 0;
  portCompatible = null;
  appVersion = null;
  appProtocol = null;
  await persist();
  return null;
}

/** Forgets that the app was ever confirmed, so the next call really looks. */
function forgetPort() {
  portCheckedAt = 0;
  portCompatible = null;
}

/**
 * Mirrors an explicit app-side Disconnect into this browser's own durable latch.
 *
 * `false` from the app is deliberately not authoritative here: this browser may itself have
 * been disconnected from the popup, and merely observing an app that is willing to pair is
 * not user intent to reconnect. Only an explicit successful pair clears the local latch.
 */
async function latchAppDisconnect() {
  clearDesktopInputRetries();
  closeWakeSocket();
  void getBrowserController().then(controller => controller?.revoke()).catch(() => undefined);
  token = null;
  disconnected = true;
  await renderingLeases(() => activeTabs?.revoke());
  await persist();
}

/** One authenticated request. Returns { ok, status, data } and never throws. */
async function call(path, init = {}, retried = false) {
  await load();
  const found = await discover();
  if (!found) return { ok: false, status: 0, error: 'app_not_found' };
  if (found.compatible === false) return { ok: false, status: 426, error: 'incompatible_extension' };
  if (!token) {
    // Somebody disconnected this browser on purpose. Quietly getting a new token here is
    // how "Disconnect" came to mean "disconnect until the next poll".
    if (disconnected) return { ok: false, status: 401, error: 'disconnected' };
    // First use. Ask the app for a token instead of asking the user for one — see
    // provision() for why that is not a downgrade.
    const got = await provision();
    if (!got.ok) return { ok: false, status: 401, error: got.error || 'not_paired' };
  }
  const { timeoutMs = REQUEST_TIMEOUT_MS, isCurrent, ...rest } = init;
  if (isCurrent && !isCurrent()) return { ok: false, status: 0, error: 'stale_document' };
  try {
    const response = await fetchBounded(
      `http://127.0.0.1:${found.port}${path}`,
      {
        ...rest,
        cache: 'no-store',
        headers: {
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...versionHeaders(),
          ...workerInstanceHeaders(path),
          authorization: `Bearer ${token}`
        }
      },
      timeoutMs
    );
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      if (data && data.error === 'browser_disconnected') {
        await latchAppDisconnect();
        return { ok: false, status: 401, error: 'disconnected', data };
      }
      // Our token no longer matches the app's — it was reset, or the app's storage was
      // rebuilt. Drop ours and provision a new one once, rather than retrying forever
      // with a credential that will never work again or making the user do it by hand.
      token = null;
      await persist();
      if (retried) return { ok: false, status: 401, error: 'not_paired' };
      return call(path, init, true);
    }
    // Any authenticated HTTP success proves the bridge is back. Reattach its wake
    // channel here, rather than making queued work wait for the 30-second alarm
    // to reach maintain(). The server sends current work immediately on auth.
    if (response.ok) {
      try { connectWakeSocket(); } catch { /* Wake availability cannot invalidate an HTTP delivery receipt. */ }
    }
    return { ok: response.ok, status: response.status, data };
  } catch (err) {
    const detail = String(err && err.message ? err.message : err);
    // A deadline disproves nothing about where the app is. It answered on this port, and the
    // request simply outlived the wait — so keep the port, and say so in a way the caller can
    // act on. Dropping it here made every slow answer cost a rediscovery as well.
    if (detail === TIMED_OUT) return { ok: false, status: 0, error: detail, retryable: true };
    // Anything else never reached anything, so the belief that the app is on this port is
    // exactly what has just been disproved. Next call looks properly.
    forgetPort();
    return { ok: false, status: 0, error: detail };
  }
}

/**
 * Gets this browser a bearer token, with nothing for the user to type.
 *
 * There used to be a six-digit code shown in the app and entered in the extension popup.
 * It bought nothing: the only callers that can reach the app at all are already on this
 * machine's loopback interface — the app refuses any web origin outright — so the code
 * was asking the user to prove something the network had already proved. What it did cost
 * was the first-run path, which failed until somebody found the popup.
 *
 * The token itself stays: it is what keeps a second local program from driving the bridge
 * by accident, and it is why the marker in a chat URL is harmless on its own.
 */
function provision(reconnect = false) {
  // Singleflight. Everything that wants a token waits on the same request. Current
  // apps honor automatic reuse across browser profiles; older apps rotate on every
  // /pair, so concurrent requests there would immediately revoke one another.
  // A pairing from an *older* connection intent is deliberately not shared: Disconnect may
  // have happened while it was in flight, and a later explicit Connect must be able to mint
  // under the new intent without waiting for/accepting that stale result.
  const intent = connectionEpoch;
  if (pairing && pairingEpoch === intent && pairingReconnect === reconnect) return pairing;
  const work = pairOnce(intent, reconnect).then((result) => {
    pairingError = result && result.ok
      ? null
      : {
          error: result && result.error ? String(result.error) : 'pair_failed',
          message: result && result.message ? String(result.message) : ''
        };
    return result;
  });
  const tracked = work.finally(() => {
    if (pairing === tracked) {
      pairing = null;
      pairingEpoch = -1;
      pairingReconnect = false;
    }
  });
  pairing = tracked;
  pairingEpoch = intent;
  pairingReconnect = reconnect;
  return tracked;
}

async function pairOnce(intent = connectionEpoch, reconnect = false) {
  const found = await discover(true);
  if (!found) return { ok: false, error: 'app_not_found' };
  if (found.compatible === false) return { ok: false, error: 'incompatible_extension' };
  try {
    const response = await fetchBounded(`http://127.0.0.1:${found.port}/pair`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', ...versionHeaders() },
      body: JSON.stringify(reconnect ? { reconnect: true } : { reuse: true })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || typeof data.token !== 'string') {
      if (data && data.error === 'browser_disconnected') {
        await latchAppDisconnect();
        return { ok: false, error: 'disconnected', message: data.message };
      }
      return { ok: false, error: data.error || `HTTP ${response.status}`, message: data.message };
    }
    // The response belongs to the connection state that launched it. A newer Disconnect is
    // authoritative and must not be undone just because the network answered out of order.
    if (intent !== connectionEpoch) return { ok: false, error: 'disconnected' };
    token = data.token;
    // Connecting is the counterpart of disconnecting, and the only thing that clears it.
    disconnected = false;
    await persist();
    scheduleRetry();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// -------------------------------------------------------------------- commands

/**
 * Fetches the one command a marked page was opened for.
 *
 * Redeeming by id is what replaced the single global "pending bootstrap" slot. That slot
 * was consumed by whichever fresh tab asked first, so a tab that came up before the slot
 * was filled got nothing and never asked again, while a later unrelated tab could take a
 * bootstrap meant for something else. An id in the URL cannot be taken by the wrong page,
 * survives the tab being reloaded, and can be asked for as many times as it takes.
 *
 * The app answers 404 for a command that has been cancelled, superseded, or already
 * sent, so a stale marker types nothing.
 */
async function redeemCommand(id, client, conversationId = null, projectEntry = false, exactPickerDispatch = false) {
  await load();
  if (!id || settled.includes(id)) return { ok: true, command: null };
  const body = { id, client };
  if (exactPickerDispatch) body.exactPickerDispatch = true;
  if (projectEntry === true) body.projectEntry = true;
  if (typeof conversationId === 'string' && conversationId) body.conversationId = conversationId;
  const result = await call('/commands/redeem', { method: 'POST', body: JSON.stringify(body) });
  if (result.status === 404) return { ok: true, command: null, gone: true };
  // Another page already owns this command. Not an error to report: this page simply is not
  // the one the app is talking to, and it must type nothing.
  if (result.status === 409) return { ok: true, command: null, gone: true };
  if (!result.ok) return {
    ok: false,
    error: result.error || `HTTP ${result.status}`,
    // A same-document redeem is idempotent until destinationAttempt. Surface only transport,
    // throttling and server failures as retryable; ownership/validation replies stay terminal.
    retryable: result.status === 0 || result.status === 429 || result.status >= 500
  };
  const command = result.data && result.data.command ? result.data.command : null;
  // A tab the app opened runs its command before its first status reply. Without this install's
  // names it would take the plain "Chat On Steroids Core" for its own, which on a computer with a
  // suffix is the other computer's, and mention that Core in the bootstrap.
  return { ok: true, command, ...(command ? { identity: { connectorNames, connectorApps, ownCoreApp } } : {}) };
}

function commandAckPayload(id, status, error, conversationId, agent, client, turnId, detail) {
  return {
    id,
    status,
    error: error || undefined,
    ...(typeof detail === 'string' && detail.length <= 160 ? { detail } : {}),
    conversationId: conversationId || undefined,
    agent: agent || undefined,
    client: client || undefined,
    ...(typeof turnId === 'string' && turnId.length <= 256 ? { turnId } : {})
  };
}

/**
 * Retries command ACKs independently of command redemption or page lifetime.
 *
 * 404/409 are terminal ownership answers from the current bridge contract: the command no
 * longer exists or another document owns it, so replaying the same result can never apply it.
 * Transport failures, throttling, auth repair and 426 incompatibility remain queued. A later
 * compatible app/extension pair can therefore finish an ACK that was already durable here.
 */
async function drainCommandAcks(targetId = null) {
  await load();
  if (ackingCommands || (!commandAckOutbox.length && !legacyProofOutbox.length) || !token) {
    return { ok: true, pending: commandAckOutbox.length, queued: commandAckOutbox.length > 0 };
  }
  ackingCommands = true;
  let targetResult = null;
  let changed = false;
  try {
    // Serve live traffic first; retry at most one delivered legacy proof per background drain.
    const replay = !targetId && legacyProofOutbox.find(entry => entry.proofRetryAfter <= Date.now());
    for (const entry of [...commandAckOutbox, ...(replay ? [replay] : [])]) {
      if (!entry || typeof entry.id !== 'string' || !entry.id) {
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      const inputReceipt = entry.kind === 'input';
      if (inputReceipt && entry.proofRetryAfter > Date.now()) continue;
      const payload = inputReceipt ? { id: entry.id, owner: entry.owner, conversationId: entry.conversationId, messageId: entry.messageId, ...(entry.pickerProof && {pickerProof:entry.pickerProof}) } : commandAckPayload(
        entry.id,
        entry.status === 'failed' ? 'failed' : 'sent',
        entry.error,
        entry.conversationId,
        entry.agent,
        entry.client,
        entry.turnId,
        entry.detail
      );
      const result = await call(inputReceipt ? '/input/ack' : '/commands/ack', { method: 'POST', body: JSON.stringify(payload) });
      if (entry.id === targetId) targetResult = result;

      // Older desktops acknowledge delivery without understanding picker evidence.
      // Keep that exact receipt for an upgraded desktop; never resend its text or
      // hold unrelated acknowledgements behind it. A current explicit refusal is terminal.
      if (inputReceipt && entry.pickerProof && result.ok && result.data?.ok === true &&
          typeof result.data.pickerProofStored !== 'boolean') {
        entry.proofRetryAfter = Date.now() + 5 * 60_000;
        commandAckOutbox = commandAckOutbox.filter(candidate => candidate !== entry);
        legacyProofOutbox = [...legacyProofOutbox.filter(candidate => candidate.id !== entry.id), entry].slice(-LEGACY_PROOF_LIMIT);
        changed = true;
        continue;
      }
      if (entry === replay && (result.ok || (result.status >= 400 && result.status < 500 && ![401,408,426,429].includes(result.status)))) {
        legacyProofOutbox = legacyProofOutbox.filter(candidate => candidate !== entry);
        changed = true;
        continue;
      }
      if (result.ok || result.status === 404 || result.status === 409) {
        if (!inputReceipt && result.ok && result.data?.outcome === 'terminal-failure' && payload.status === 'failed' && !payload.conversationId && entry.source) {
          await retireFailedCommandTab(entry);
        }
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        if (!inputReceipt && result.ok && result.data?.committed !== false && payload.status === 'sent' && !payload.agent) {
          // The app is authoritative. Settling before its ACK made a transient rejection
          // blacklist a valid superseding resume command for the rest of the browser session.
          settled = [...new Set([...settled, payload.id])].slice(-40);
        }
        continue;
      }

      // A normalized current payload should not get a permanent 4xx other than the ownership
      // answers above. Do not spin forever if the bridge explicitly rejects one, but preserve
      // the statuses that can become valid after auth/version/backoff recovery.
      if (result.status >= 400 && result.status < 500 && ![401, 408, 426, 429].includes(result.status)) {
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      if (entry === replay) {
        // A temporary failure for one historic receipt must not monopolize every retry.
        entry.proofRetryAfter = Date.now() + 5 * 60_000;
        legacyProofOutbox = [...legacyProofOutbox.filter(candidate => candidate !== entry), entry];
        changed = true;
      }
      scheduleRetry();
      break;
    }
    if (changed) await persistLive();
    if (commandAckOutbox.length > 0 || legacyProofOutbox.length > 0) scheduleRetry();
    else clearRetryIfIdle();
    if (targetResult) return { ...targetResult, pending: commandAckOutbox.length };
    return { ok: true, pending: commandAckOutbox.length, queued: commandAckOutbox.length > 0 };
  } finally {
    ackingCommands = false;
  }
}

async function ackCommand(id, status, error, conversationId, agent, client, source = null, turnId, detail) {
  await load();
  if (!id) return { ok: false, status: 400, error: 'bad_command_id' };
  const payload = commandAckPayload(id, status, error, conversationId, agent, client, turnId, detail);
  const queued = {
    ...payload,
    provisional: payload.conversationId ? null : tabKey(source),
    ...(status === 'failed' && !payload.conversationId && ownsDocument(source) ? { source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } } : {}),
    queuedAt: Date.now()
  };
  // One command has one terminal page result. Replace an earlier replay copy rather than
  // allowing duplicate storage entries to race each other after a worker restart.
  const retained = commandAckOutbox.filter((entry) => entry && (entry.kind === 'input' || entry.id !== id));
  if (retained.length >= 200) return { ok: false, error: 'receipt_journal_full' };
  commandAckOutbox = [...retained, queued];
  // Durability is established before any network attempt. If storage itself fails the message
  // handler rejects and the page is told truthfully that this worker did not take custody.
  await persistLive();
  scheduleRetry();
  return drainCommandAcks(id);
}

/** Terminal failure owns this exact pre-send document, even though no conversation
 * was created. Reuse the ACK journal's durable custody and ordinary close proof. */
async function retireFailedCommandTab(entry) {
  const source = entry.source;
  if (!ownsDocument(source)) return;
  try {
    const tab = await chrome.tabs.get(source.tab);
    if (!tab || tab.pinned || tab.pendingUrl || !ownsDocument(source)) return;
    // The only chat a failed command's tab may show is the source the app opened to follow its
    // Project link (?clf=<id>&clf_project=1); a failed Project entry left that tab open every time.
    const conversation = conversationFromUrl(tab.url) || null;
    const marked = new URL(tab.url);
    if (conversation && !(marked.searchParams.get('clf') === entry.id && marked.searchParams.get('clf_project') === '1')) return;
    const url = tab.url;
    const proof = await tabReply(source.tab, { type: 'clf-tab-close-check', conversationId: conversation,
      failedCommand: { id: entry.id, client: entry.client } }, { documentId: source.documentId });
    const latest = await chrome.tabs.get(source.tab);
    if (proof?.safe === true && proof.conversationId === conversation && proof.navigationEpoch === source.navigationEpoch &&
        latest && !latest.pinned && !latest.pendingUrl && latest.url === url && ownsDocument(source)) await chrome.tabs.remove(source.tab);
  } catch { /* A busy, edited, replaced or unreadable page stays open. */ }
}

/** A proven browser send hands only its receipt to the existing durable ACK journal.
 * Replays never read the current tab or send text: the captured owner and conversation
 * remain authoritative after navigation, MV3 suspension and browser/app restart. */
async function ackDesktopInput(id, owner, conversationId, messageId, pickerProof) {
  await load();
  if (!conversationId || typeof messageId !== 'string' || !messageId || messageId.length > 256) return { ok: false, error: 'missing_send_receipt' };
  const previous = commandAckOutbox.find(entry => entry.kind === 'input' && entry.id === id) || legacyProofOutbox.find(entry => entry.id === id);
  if (previous && (previous.owner !== owner || previous.conversationId !== conversationId || previous.messageId !== messageId)) return { ok: false, error: 'conflicting_send_receipt' };
  // Retries can replay the original native receipt, never replace its model
  // evidence. A proofless legacy retry leaves the original receipt unchanged.
  if (previous?.pickerProof && pickerProof && ['row', 'model', 'effort'].some(k => previous.pickerProof[k] !== pickerProof[k])) {
    return { ok: false, error: 'conflicting_send_receipt' };
  }
  if (!previous) {
    if (commandAckOutbox.length >= 200) return { ok: false, error: 'receipt_journal_full' };
    commandAckOutbox.push({ kind: 'input', id, owner, conversationId, messageId, ...(pickerProof && {pickerProof}), queuedAt: Date.now() });
  }
  await persistLive();
  scheduleRetry();
  const result = await drainCommandAcks(id);
  if (result.ok && result.data?.ok === false) return result;
  if (!result.ok && !commandAckOutbox.some(entry => entry.kind === 'input' && entry.id === id)) return result;
  // Custody, not a network response, is the page's completion boundary.
  return { ok: true, data: { ok: true }, queued: commandAckOutbox.some(entry => entry.kind === 'input' && entry.id === id) };
}

/**
 * Bounded app command identity, shared by every marker this worker handles.
 *
 * Inert on its own: a command id names a row in the app's queue and proves nothing. Redeeming
 * it still requires the pairing bearer token, which is why a marker may travel in a URL.
 */
function commandMarkerId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id.length <= 128 ? id : null;
}

/**
 * Requested ChatGPT model slug for a worker's fresh chat, or null for the account default.
 *
 * Same vocabulary the app enforces: anything shaped like a slug passes through to the open
 * URL, anything else is dropped here rather than typed into a URL. An unknown slug is
 * ChatGPT's to ignore — the chat then opens with the default.
 */
function commandModelSlug(value) {
  const model = typeof value === 'string' ? value.trim() : '';
  return model && /^[A-Za-z0-9._-]{1,80}$/.test(model) ? model : null;
}

/**
 * Requested reasoning level for a worker's fresh chat, or null to inherit.
 *
 * Canonical vocabulary; the app's broker is the authority and this mirrors its list.
 * Anything outside it is dropped here rather than typed into a URL. Forwarded
 * independently of model: a level never selects or changes the model.
 */
const COMMAND_REASONING_EFFORTS = ['pro', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function commandReasoningEffort(value) {
  const effort = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return effort && COMMAND_REASONING_EFFORTS.includes(effort) ? effort : null;
}
/**
 * The query parameters that choose a chat's model and reasoning level at open. A reasoning level
 * rides alone: when the opening address also names a model, ChatGPT puts the level back to the
 * default as the picker closes (#2085, #2287). The page selects and verifies the model itself in
 * the picker, so the address only has to carry the level. With no level, the model rides as before.
 */
function openingModelParams(model, effort) {
  if (effort) return [`reasoning_effort=${encodeURIComponent(effort)}`];
  return model && !/^cos-row-[0-9a-f]{8}(?:-[a-zA-Z0-9._-]+)?$/.test(model) ? [`model=${encodeURIComponent(model)}`] : [];
}

function deferredRevivalId(value) {
  return commandMarkerId(value);
}

async function rememberDeferredRevival(idValue, conversationValue, openingSpent = false) {
  await load();
  const id = deferredRevivalId(idValue);
  const conversationId = cleanConversationId(conversationValue);
  if (!id || !conversationId) return false;
  const existing = deferredRevivals.find((entry) => entry?.id === id && cleanConversationId(entry.conversationId) === conversationId);
  if (existing) {
    if (openingSpent) existing.openingSpent = true;
    await persistLive();
    return true;
  }
  // There can only be one not-yet-redeemed wake for one existing conversation. Seeing a newer
  // marker for the same chat is app-side proof that an older extension-only recovery marker is
  // obsolete. Keeping both is worse than redundant: recoverDeferredRevivals() can put the old
  // marker into the exact document's pre-redeem wait and make the current wake bounce off `busy`.
  const retiredIds = deferredRevivals
    .filter((entry) => entry && entry.id !== id && cleanConversationId(entry.conversationId) === conversationId)
    .map((entry) => deferredRevivalId(entry.id))
    .filter(Boolean);
  for (const retiredId of retiredIds) {
    deferredRevivalOffers.delete(retiredId);
  }
  deferredRevivals = [
    ...deferredRevivals.filter(
      (entry) =>
        entry &&
        entry.id !== id &&
        cleanConversationId(entry.conversationId) !== conversationId
    ),
    { id, conversationId, queuedAt: Date.now(), openingSpent }
  ].slice(-100);
  await persistLive();
  return true;
}

async function forgetDeferredRevival(idValue) {
  await load();
  const id = deferredRevivalId(idValue);
  if (!id) return false;
  const before = deferredRevivals.length;
  deferredRevivals = deferredRevivals.filter((entry) => entry && entry.id !== id);
  deferredRevivalOffers.delete(id);
  if (deferredRevivals.length !== before) await persistLive();
  return deferredRevivals.length !== before;
}

/**
 * A stable key for the tab an observation came from.
 *
 * The tab id, not the page: it survives a reload, which is exactly the window where an
 * un-bound observation would otherwise be lost. Falls back to a per-worker constant if
 * Chrome does not name the sender, which only costs precision when several fresh chats
 * are opened at once and never misfiles anything that already has a conversation id.
 */
function tabKey(source) {
  return source && Number.isInteger(source.tab) && source.documentId
    ? `tab-${source.tab}:${source.documentId}`
    : 'tab-unknown';
}

function reloadProvisionalKey(tab) {
  return Number.isInteger(tab) ? `reload-tab-${tab}` : null;
}

async function carryFreshReloadProvisional(tab, documentId) {
  if (!Number.isInteger(tab) || !documentId) return 0;
  const from = `tab-${tab}:${documentId}`;
  const to = reloadProvisionalKey(tab);
  if (!to) return 0;
  let moved = 0;
  for (const entry of journal) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    sizeCache.delete(entry);
    moved++;
  }
  let ackMoved = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    ackMoved++;
  }
  if (moved > 0) await persistJournal();
  if (ackMoved > 0) await persistLive();
  return moved + ackMoved;
}

async function adoptFreshReloadProvisional(tab, documentId) {
  if (!Number.isInteger(tab) || !documentId) return 0;
  const from = reloadProvisionalKey(tab);
  if (!from) return 0;
  const to = `tab-${tab}:${documentId}`;
  let moved = 0;
  for (const entry of journal) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    sizeCache.delete(entry);
    moved++;
  }
  let ackMoved = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    ackMoved++;
  }
  if (moved > 0) await persistJournal();
  if (ackMoved > 0) await persistLive();
  return moved + ackMoved;
}

function tabId(sender) {
  return sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
}

function senderDocument(sender) {
  if (!sender || (sender.frameId !== undefined && sender.frameId !== 0)) return null;
  return typeof sender.documentId === 'string' && sender.documentId.length > 0 ? sender.documentId : null;
}

function messageEpoch(message) {
  const value = Number(message && message.navigationEpoch);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Whether a terminal lease was a wrong prediction about a document that is still running.
 *
 * `markTerminal` is speculative by construction: it fires from `chrome.tabs.onUpdated`
 * the moment Chrome says a navigation is *starting*, and stamps whichever document the tab
 * currently holds. The design then assumed a replacement document would always arrive and
 * clear the stamp. When one does not — an aborted navigation, a redirect that reports a
 * second `loading` after the replacement has already registered, a soft route change, a
 * prerender that never commits — the stamp lands on the tab's own live document, and from
 * then on `authorizeDocument` answers `tab_closed` to every message it sends while
 * `registerDocument` answers `tab_closed` to its attempt to re-register. Nothing in the
 * browser could clear it, so the tab kept reading ChatGPT perfectly and delivered none of
 * it until the user happened to reload. That is the 2026-08-21 blackout: a live tab whose
 * request-id evidence never reached the app, so `agents action=spawn` was refused with
 * UNIDENTIFIED_CALLER while the popup showed the request id it had already read.
 *
 * A message arriving here is itself the disproof. Chrome does not deliver `runtime.sendMessage`
 * from a document that no longer exists, so an inbound message from the tab's *current*
 * document means that document is alive; a tab that really went away fails `tabs.get`, and a
 * document that really was replaced is barred by `retiredDocuments`, which this never touches.
 * Only the speculative half of the lease is given up.
 */
async function terminalPredictionWrong(id, key, documentId) {
  if (!Object.prototype.hasOwnProperty.call(terminalDocuments, key)) return false;
  if (typeof tabDocuments[key] !== 'string' || tabDocuments[key] !== documentId) return false;
  let tab = null;
  try {
    tab = await chrome.tabs.get(id);
  } catch {
    return false;
  }
  if (!tab || !isChatGptUrl(tab.url)) return false;
  // A document can still send extension IPC during the overlap between navigation starting
  // and Chrome replacing that document. In that window tabs.get() may already describe the
  // destination ChatGPT URL, so the message proves only that the old document is *dying*, not
  // that the loading event was a false terminal prediction. Reopen the lease only after
  // Chrome itself says the tab is settled and has no destination still pending.
  if (tab.status === 'loading') return false;
  if (typeof tab.pendingUrl === 'string' && tab.pendingUrl !== '') return false;
  return true;
}

/**
 * Establishes one current browser document per tab from Chrome's MessageSender authority.
 *
 * A body field would be page-controlled and is not accepted. A different document can take
 * over a live tab (reload/update) and retires the old id permanently. A terminal lease still
 * rejects delayed IPC from a dying document and a document that was actually superseded;
 * what it no longer does is outlive the live document it was wrongly stamped on — see
 * `terminalPredictionWrong`.
 */
async function authorizeDocument(sender, message) {
  await load();
  const id = tabId(sender);
  const documentId = senderDocument(sender);
  if (id === null || !documentId) return { ok: false, error: 'document_identity_missing' };
  const key = String(id);
  const retired = Array.isArray(retiredDocuments[key]) ? retiredDocuments[key] : [];
  if (retired.includes(documentId)) return { ok: false, error: 'stale_document' };
  const current = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  const requestedEpoch = messageEpoch(message);
  const currentEpoch = Number.isSafeInteger(tabEpochs[key]) ? tabEpochs[key] : 0;
  let terminal = Object.prototype.hasOwnProperty.call(terminalDocuments, key);
  if (terminal && (await terminalPredictionWrong(id, key, documentId))) {
    delete terminalDocuments[key];
    terminal = false;
    await persistLive();
  }
  if (terminal) {
    return { ok: false, error: !current || current === documentId ? 'tab_closed' : 'document_unregistered' };
  }
  if (current === documentId && !terminal) {
    if (requestedEpoch < currentEpoch) return { ok: false, error: 'stale_navigation' };
    if (requestedEpoch > currentEpoch) {
      tabEpochs[key] = requestedEpoch;
      await persistLive();
    }
    return { ok: true, tab: id, documentId, navigationEpoch: requestedEpoch };
  }
  if (current && current !== documentId) {
    retiredDocuments[key] = [...new Set([...retired, current])].slice(-8);
  }
  tabDocuments[key] = documentId;
  tabEpochs[key] = requestedEpoch;
  delete terminalDocuments[key];
  const opening = discardProtectedTabs[key];
  if (opening && opening !== true && !opening.documentId) opening.documentId = documentId;
  await persistLive();
  // A tab this extension opened for a command (a worker, a handoff) gets its rendering lease now,
  // not at the next status pass up to 40 s later: until then the hidden page loaded, chose its model
  // and waited for ChatGPT's composer so slowly that workers missed their start deadline (#1086).
  if (opening && opening !== true && opening.commandId) void maintain(true).catch(() => undefined);
  return { ok: true, tab: id, documentId, navigationEpoch: requestedEpoch };
}

async function registerDocument(sender, message) {
  await load();
  const id = tabId(sender);
  const documentId = senderDocument(sender);
  if (id === null || !documentId) return { ok: false, error: 'document_identity_missing' };
  const key = String(id);
  const retired = Array.isArray(retiredDocuments[key]) ? retiredDocuments[key] : [];
  if (retired.includes(documentId)) return { ok: false, error: 'stale_document' };
  const current = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  const requestedEpoch = messageEpoch(message);
  const terminal = Object.prototype.hasOwnProperty.call(terminalDocuments, key);
  // Same rule as authorizeDocument, and it matters more here: this is the one message type
  // that bypasses authorization, so it is the only way a live document that was wrongly
  // retired can ever come back. Refusing it on the lease alone is what made the blackout
  // permanent — content.js re-sends `register_document` on every failure and simply got the
  // same `tab_closed` forever.
  if (terminal && current === documentId && !(await terminalPredictionWrong(id, key, documentId))) {
    return { ok: false, error: 'tab_closed' };
  }
  if (current && current !== documentId) await adoptFreshReloadProvisional(id, documentId);
  if (current && current !== documentId) retiredDocuments[key] = [...new Set([...retired, current])].slice(-8);
  tabDocuments[key] = documentId;
  tabEpochs[key] = requestedEpoch;
  delete terminalDocuments[key];
  const opening = discardProtectedTabs[key];
  if (opening && opening !== true && !opening.documentId) opening.documentId = documentId;
  await persistLive();
  // A tab this extension opened for a command (a worker, a handoff) gets its rendering lease now,
  // not at the next status pass up to 40 s later: until then the hidden page loaded, chose its model
  // and waited for ChatGPT's composer so slowly that workers missed their start deadline (#1086).
  if (opening && opening !== true && opening.commandId) void maintain(true).catch(() => undefined);
  return { ok: true, tab: id, documentId, navigationEpoch: requestedEpoch };
}

function ownsDocument(source) {
  if (!source || !Number.isInteger(source.tab) || !source.documentId) return false;
  const key = String(source.tab);
  return (
    tabDocuments[key] === source.documentId &&
    (!Number.isSafeInteger(source.navigationEpoch) || tabEpochs[key] === source.navigationEpoch) &&
    !Object.prototype.hasOwnProperty.call(terminalDocuments, key) &&
    !(Array.isArray(retiredDocuments[key]) && retiredDocuments[key].includes(source.documentId))
  );
}

async function markTerminal(id) {
  await load();
  const key = String(id);
  const documentId = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  terminalDocuments[key] = documentId;
  // Do not purge provisional fresh-chat observations here. A full ChatGPT reload is a document
  // boundary too, and onUpdated deliberately calls markTerminal() before it knows whether the
  // replacement document is the same chat. releaseTab() owns the destructive purge because it
  // runs only after the tab actually closes or concretely leaves ChatGPT.
  await persistLive();
  return documentId;
}

function cleanConversationId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[0-9a-f-]{8,64}$/i.test(id) ? id : null;
}

/**
 * The mode a goal was written under, as a body fragment or nothing at all.
 *
 * Two words are legal and everything else is silently absent rather than passed on, because
 * the app pins whatever arrives here as a durable per-chat switch. Absent is a real answer:
 * it means "this page named no mode", which leaves the standing switch deciding exactly as
 * it did before the two buttons existed.
 */
function goalMode(message) {
  const mode = message && typeof message.mode === 'string' ? message.mode : '';
  return mode === 'goal' || mode === 'loop' ? { mode } : {};
}

/** Records a tab's current conversation without writing storage on every poll. */
async function noteTabConversation(source, value) {
  const id = source && Number.isInteger(source.tab) ? source.tab : null;
  const conversationId = cleanConversationId(value);
  if (id === null || !conversationId) return false;
  if (!ownsDocument(source)) return false;
  const key = String(id);
  if (tabConversations[key] === conversationId) return false;
  const previous = cleanConversationId(tabConversations[key]);
  tabConversations[key] = conversationId;
  await persistLive();
  scheduleRetry();
  if (!ownsDocument(source)) return false;
  // A same-tab full navigation is not a close until the replacement document proves it is
  // a different conversation. This keeps ordinary reloads alive while still retiring A
  // when the new document eventually binds B.
  if (previous && previous !== conversationId && !conversationStillOpen(previous)) {
    await drain();
    await enqueueClose(previous);
    await drainCloses();
  }
  return true;
}

/**
 * Asks the app whether one of the chats this browser is holding needs putting back together.
 *
 * The app can prove that a chat's local tool calls have stopped being attributable to it —
 * usually that document's own reporting died mid-turn — but it cannot do anything about it:
 * the page it would instruct is the page that stopped listening, and opening the url would
 * make a second tab of a chat that is still on screen. This worker can, because the tab
 * registry here is the authority on which tab that chat is in, so the app hands out the
 * conversation id and nothing else and this decides whether there is a tab to reload.
 *
 * A match reloads, and never more than one tab of a chat exists afterwards: several copies are
 * resolved to the one this registry binds, not left alone. None opens the exact conversation.
 * The scan
 * happens immediately before the action; the content-script registry alone is too stale to
 * prevent duplicates. Only a browser action that actually happened is reported, because only
 * that is worth placing behind the app's per-chat cooldown.
 */
let backgroundWindowFlight = null;
let backgroundWindowBounds = { width: 800, height: 600 };
/**
 * Where background tabs go (#128): the app's own minimized window, or a collapsed tab group in the
 * user's last-focused window. The app publishes it in `/status`; it is kept in local storage so a
 * wake that arrives before this worker's first status pass already places tabs the chosen way.
 * Anything but 'group', including an app that does not send it, means the window.
 */
let backgroundPlacement = 'window';
function setBackgroundPlacement(value) {
  const next = value === 'group' ? 'group' : 'window';
  const changed = next !== backgroundPlacement;
  backgroundPlacement = next;
  return changed;
}
async function rememberBackgroundPlacement(value) {
  if (!setBackgroundPlacement(value)) return;
  try { await chrome.storage.local.set({ backgroundPlacement }); } catch { /* Kept in memory for this worker. */ }
}
/** Group mode needs the setting and the browser's tab-group API; anything else uses the window. */
function groupsAvailable() {
  return backgroundPlacement === 'group' && typeof chrome.tabs?.group === 'function' &&
    typeof chrome.tabGroups?.get === 'function' && typeof chrome.tabGroups?.update === 'function' &&
    typeof chrome.tabGroups?.query === 'function' && typeof chrome.windows?.getLastFocused === 'function' &&
    typeof chrome.windows?.getAll === 'function';
}
/** One serialized owner for window adoption, consolidation and new tab placement. */
function inBackgroundWindow(work) {
  const flight = (backgroundWindowFlight || Promise.resolve()).catch(() => undefined).then(work);
  backgroundWindowFlight = flight;
  return flight.finally(() => { if (backgroundWindowFlight === flight) backgroundWindowFlight = null; });
}
/**
 * The app's Background chats window. Session storage loses it whenever the extension reloads,
 * which every self-update does, so it is mirrored to local storage. Window ids are only valid
 * for one browser session: onStartup drops the mirror, and the mirror is adopted only while
 * that window still holds nothing but ChatGPT tabs, never one of the user's own windows.
 */
const BACKGROUND_WINDOW_MIRROR = 'chatBackgroundWindowMirror';
async function rememberBackgroundWindow(id) {
  await chrome.storage.session.set({ chatBackgroundWindow: id });
  await chrome.storage.local.set({ [BACKGROUND_WINDOW_MIRROR]: id });
}
async function forgetBackgroundWindow() {
  await chrome.storage.session.remove('chatBackgroundWindow');
  await chrome.storage.local.remove(BACKGROUND_WINDOW_MIRROR);
}
async function storedBackgroundWindow() {
  const { chatBackgroundWindow: current } = await chrome.storage.session.get('chatBackgroundWindow');
  const mirrored = Number.isInteger(current) ? null : (await chrome.storage.local.get(BACKGROUND_WINDOW_MIRROR))[BACKGROUND_WINDOW_MIRROR];
  const id = Number.isInteger(current) ? current : mirrored;
  if (!Number.isInteger(id)) return null;
  try {
    const window = await chrome.windows.get(id, { populate: !Number.isInteger(current) });
    if (!Number.isInteger(current)) {
      const tabs = Array.isArray(window?.tabs) ? window.tabs : [];
      if (window?.type !== 'normal' || !tabs.length || tabs.some(tab => !isChatGptUrl(tab.pendingUrl || tab.url || ''))) {
        await chrome.storage.local.remove(BACKGROUND_WINDOW_MIRROR);
        return null;
      }
      await chrome.storage.session.set({ chatBackgroundWindow: id });
    }
    return window;
  }
  catch { await forgetBackgroundWindow(); return null; }
}
/**
 * The app's tab group in tab-group mode (#128). Like the window, its id is kept in session storage
 * and mirrored to local storage, because every self-update reloads this worker. A mirrored id is
 * only trusted while the group still carries the app's title: group ids are per browser session,
 * onStartup drops the mirror, and a group the user renamed is theirs now.
 */
const BACKGROUND_GROUP_TITLE = 'Chat On Steroids';
const BACKGROUND_GROUP_MIRROR = 'chatBackgroundGroupMirror';
async function rememberBackgroundGroup(id) {
  await chrome.storage.session.set({ chatBackgroundGroup: id });
  await chrome.storage.local.set({ [BACKGROUND_GROUP_MIRROR]: id });
}
async function forgetBackgroundGroup() {
  await chrome.storage.session.remove('chatBackgroundGroup');
  await chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR);
}
async function storedBackgroundGroup() {
  const { chatBackgroundGroup: current } = await chrome.storage.session.get('chatBackgroundGroup');
  const id = Number.isInteger(current) ? current : (await chrome.storage.local.get(BACKGROUND_GROUP_MIRROR))[BACKGROUND_GROUP_MIRROR];
  if (!Number.isInteger(id)) return null;
  try {
    const group = await chrome.tabGroups.get(id);
    if (!Number.isInteger(group?.windowId)) throw new Error('group_without_window');
    if (!Number.isInteger(current)) {
      if (group.title !== BACKGROUND_GROUP_TITLE) { await chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR); return null; }
      await chrome.storage.session.set({ chatBackgroundGroup: id });
    }
    return group;
  } catch { await forgetBackgroundGroup(); return null; }
}
/**
 * Where a new group or a chat for the user goes: the user's last-focused normal window, never the app's own background
 * window and never an incognito one. Chrome can name the app's own window as last-focused
 * (measured on macOS), so the fallback is the eligible window whose tab was used most recently,
 * then the lowest id; with none, window mode.
 */
async function groupTargetWindow() {
  const excluded = (await storedBackgroundWindow())?.id;
  const eligible = window => Number.isInteger(window?.id) && window.type === 'normal' && window.incognito !== true && window.id !== excluded;
  try {
    const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (eligible(last)) return last.id;
  } catch { /* No focused window yet; fall through to any eligible one. */ }
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const candidates = (Array.isArray(all) ? all : []).filter(eligible);
  if (!candidates.length) return null;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const used = id => Math.max(0, ...(Array.isArray(tabs) ? tabs : [])
    .filter(tab => tab.windowId === id && Number.isFinite(tab.lastAccessed)).map(tab => tab.lastAccessed));
  const [first] = candidates.sort((a, b) => used(b.id) - used(a.id) || a.id - b.id);
  return first.id;
}
/**
 * A chat the user should see goes into their own window, never an incognito one (#1524): with the
 * extension allowed in incognito, Chrome put it in whichever window was last focused, and ChatGPT
 * is signed out there. Without a regular window it opens one.
 */
async function createUserWindowTab(url, active) {
  // Firefox for Android has no windows to choose from (and no incognito window beside them).
  if (typeof chrome.windows?.getLastFocused !== 'function' || typeof chrome.windows?.getAll !== 'function') {
    return chrome.tabs.create({ url, active });
  }
  const windowId = await groupTargetWindow();
  if (Number.isInteger(windowId)) return chrome.tabs.create({ url, windowId, active });
  const window = await chrome.windows.create({ url, type: 'normal', incognito: false, focused: active });
  if (!Number.isInteger(window?.id) || !window.tabs?.[0]) throw new Error('chat_window_not_ready');
  return window.tabs[0];
}
/**
 * One inactive tab in the app's group, creating the group collapsed the first time. Only a group
 * made here is collapsed: collapsing one that holds the window's active tab would switch the
 * user's tab. Null hands the tab to window mode before anything was created.
 */
async function createGroupedTab(url) {
  let group = await storedBackgroundGroup();
  const windowId = group ? group.windowId : await groupTargetWindow();
  if (!Number.isInteger(windowId)) return null;
  const members = group ? await chrome.tabs.query({ groupId: group.id }).catch(() => []) : [];
  const indexes = (Array.isArray(members) ? members : []).filter(tab => tab.windowId === windowId && Number.isInteger(tab.index)).map(tab => tab.index);
  const tab = await chrome.tabs.create({ url, windowId, active: false, ...(indexes.length ? { index: Math.max(...indexes) + 1 } : {}) });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (group) {
        await chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] });
        return { ...tab, windowId: group.windowId };
      }
      const created = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId ?? windowId } });
      await rememberBackgroundGroup(created);
      const titled = await chrome.tabGroups.update(created, { title: BACKGROUND_GROUP_TITLE, color: 'grey', collapsed: true });
      return { ...tab, windowId: titled?.windowId ?? tab.windowId ?? windowId };
    } catch {
      // The group vanished or moved under us. Start one fresh in the tab's window, once.
      await forgetBackgroundGroup().catch(() => undefined);
      group = null;
    }
  }
  return moveToBackgroundWindow(tab);
}
/** Last resort for a tab grouping could not place: the app's minimized window, never the user's strip. */
async function moveToBackgroundWindow(tab) {
  const existing = await storedBackgroundWindow();
  if (existing) {
    await chrome.tabs.move(tab.id, { windowId: existing.id, index: -1 });
    return { ...tab, windowId: existing.id };
  }
  const window = await chrome.windows.create({ tabId: tab.id, type: 'normal', ...backgroundWindowBounds, focused: false });
  if (!Number.isInteger(window?.id)) throw new Error('background_window_not_ready');
  await rememberBackgroundWindow(window.id);
  await chrome.windows.update(window.id, { state: 'minimized', focused: false });
  return { ...tab, windowId: window.id };
}
/** Reconstruct ownership from the app's existing tab policy after extension reload or
 * OS browser startup. A cached window id alone never survives a browser restart. */
async function reconcileBackgroundWindow(policy) {
  const grouped = groupsAvailable();
  // Helper tabs (model catalog, successor chats) are background even with Background chats off,
  // so group mode re-finds its group either way. Window mode keeps today's gate.
  if (policy.background !== true && !grouped) return;
  const managed = new Set((Array.isArray(policy.managedConversations) ? policy.managedConversations : []).map(cleanConversationId).filter(Boolean));
  const inputIds = new Set((Array.isArray(policy.inputs) ? policy.inputs : []).map(input => input?.id).filter(id => typeof id === 'string'));
  const owns = tab => {
    if (managed.has(conversationForTab(tab))) return true;
    try {
      const url = new URL(tab.pendingUrl || tab.url || '');
      if (url.origin !== 'https://chatgpt.com') return false;
      const inputId = url.searchParams.get('cos-input') || new URLSearchParams(url.hash.slice(1)).get('cos-input');
      // Catalog markers retain ownership across browser restart so the warm empty
      // document can be handed to the first authored input without another window.
      const catalogHelper = url.pathname === '/' && /^[a-f0-9-]{36}$/i.test(url.searchParams.get('cos-model-catalog') || '');
      return (inputId && inputIds.has(inputId)) || catalogHelper;
    } catch { return false; }
  };
  // #128: group mode never moves tabs. Tabs the user dragged out stay out, and nothing is pulled
  // into or out of the user's own window; only the group itself is re-found.
  if (grouped) return inBackgroundWindow(() => adoptBackgroundGroup(owns));
  return inBackgroundWindow(async () => {
    let window = await storedBackgroundWindow();
    const tabs = await chrome.tabs.query({});
    const owned = tabs.filter(tab => Number.isInteger(tab.id) && Number.isInteger(tab.windowId) && !tab.pinned && owns(tab));
    if (!window) {
      // Only adopt a window made entirely of app-owned tabs. A personal window
      // containing one managed conversation is not authority over its other tabs.
      const ids = [...new Set(owned.map(tab => tab.windowId))].sort((a, b) => a - b);
      for (const id of ids) {
        if (tabs.some(tab => tab.windowId === id && !owns(tab))) continue;
        try { window = await chrome.windows.get(id); } catch { continue; }
        await rememberBackgroundWindow(id);
        break;
      }
    }
    if (!window || !Number.isInteger(window.id)) return false;
    for (const tab of owned) {
      if (tab.windowId === window.id) continue;
      // The app's policy is conversation/command scoped; re-read after every
      // async boundary so navigation cannot move an unrelated replacement tab.
      try {
        const current = await chrome.tabs.get(tab.id);
        if (current.pinned || !owns(current) || current.windowId === window.id) continue;
        await chrome.tabs.move(current.id, { windowId: window.id, index: -1 });
      } catch { /* A closing/navigating tab is reconsidered by the next ordinary status pass. */ }
    }
    return true;
  });
}
/** Re-finds the app's group after an extension reload or a browser restart that restored it. */
async function adoptBackgroundGroup(owns) {
  if (await storedBackgroundGroup()) return true;
  let groups = [];
  try { groups = await chrome.tabGroups.query({ title: BACKGROUND_GROUP_TITLE }); } catch { return false; }
  const tabs = await chrome.tabs.query({});
  // Chrome matches the title as a pattern; only the exact title counts, and the oldest group wins.
  for (const group of (Array.isArray(groups) ? groups : []).filter(group => group?.title === BACKGROUND_GROUP_TITLE).sort((a, b) => a.id - b.id)) {
    const members = tabs.filter(tab => tab.groupId === group.id);
    // Any tab the app does not own makes it the user's group.
    if (!members.length || members.some(tab => tab.incognito === true || !owns(tab))) continue;
    const window = await chrome.windows.get(group.windowId).catch(() => null);
    if (window?.type !== 'normal' || window.incognito === true) continue;
    await rememberBackgroundGroup(group.id);
    return true;
  }
  return false;
}
/** Whether this tab sits in the app's own tab group, where Chrome pauses it once collapsed (#128). */
async function inAppGroup(tab) {
  if (!groupsAvailable() || !Number.isInteger(tab?.groupId) || tab.groupId < 0) return false;
  return (await storedBackgroundGroup())?.id === tab.groupId;
}
/** Only app-owned windows are sized; no tab placement changes window focus/state. */
async function createChatTab(url, background = false, active = !background) {
  if (!background) return createUserWindowTab(url, active);
  return inBackgroundWindow(async () => {
    if (groupsAvailable()) {
      // A grouped tab is always inactive: selecting it would switch the user's own window.
      const grouped = await createGroupedTab(url);
      if (grouped) return grouped;
    }
    const existing = await storedBackgroundWindow();
    if (existing) {
      return chrome.tabs.create({ url, windowId: existing.id, active });
    }
    // Chrome forbids geometry together with minimized state. Establish a small,
    // unfocused restore size first, then minimize only this newly owned window.
    const window = await chrome.windows.create({ url, type: 'normal', ...backgroundWindowBounds, focused: false });
    if (!Number.isInteger(window?.id) || !window.tabs?.[0]) throw new Error('background_window_not_ready');
    await rememberBackgroundWindow(window.id);
    await chrome.windows.update(window.id, { state: 'minimized', focused: false });
    return window.tabs[0];
  });
}

/**
 * Holds discard defence for an app-opened chat until its conversation binds and the app's
 * policy set takes over.
 *
 * A tab created for an input has no conversation yet, so the policy pass in maintainOnce
 * cannot see it; a background-window chat under memory pressure could otherwise be discarded
 * before its first Send. The maintenance pass owns release once the conversation exists.
 */
async function protectCreatedTab(tab, commandId = null) {
  if (!Number.isInteger(tab?.id)) return;
  // Keep the opening identity even if Chrome temporarily refuses the policy update.
  if (commandId) {
    discardProtectedTabs[String(tab.id)] = { commandId, at: Date.now(), conversationId: null, url: tab.pendingUrl || tab.url,
      ...(tabDocuments[String(tab.id)] ? { documentId: tabDocuments[String(tab.id)] } : {}) };
    await persistLive();
  }
  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
    if (!commandId) discardProtectedTabs[String(tab.id)] = true;
    await persistLive();
  } catch { /* The tab changed under creation; the next maintenance pass reconciles it. */ }
}

/** Bound waiting for a page; a missing reply never grants action or replay authority. */
/** How long a status pass waits for the rendering leases before it goes on to its repairs. */
const RENDERING_LEASE_WAIT_MS = 3000;
/** A rendering lease change, waited for a bounded time and never failing its caller; it goes on by itself. */
function renderingLeases(change) {
  return browserReply(async () => { await change(); return null; }, RENDERING_LEASE_WAIT_MS);
}

async function browserReply(read, timeoutMs = 3000) {
  let timer;
  try {
    return await Promise.race([
      read(),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })
    ]);
  } catch { return null; } finally { clearTimeout(timer); }
}

function tabReply(tabId, message, options, timeoutMs = 3000) {
  return browserReply(() => chrome.tabs.sendMessage(tabId, message, options), timeoutMs);
}

function inputReuseProbe(tabId, documentId) {
  return tabReply(tabId, { type: 'clf-input-reuse-state' }, { documentId });
}

function prepareDesktopInputReceipt(tabId, id, documentId) {
  // The content-side maximum is 13s: sidebar, New Chat, then Work -> Chat.
  // Timeout keeps `preparing` custody; it never authorizes another tab or Send.
  return tabReply(tabId, { type: 'clf-prepare-desktop-input', id }, { documentId }, 15000);
}

const DESKTOP_INPUT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
const desktopInputOfferRetries = new Map();

function clearDesktopInputRetry(id, expectedTabId) {
  const state = desktopInputOfferRetries.get(id);
  if (!state) return;
  if (expectedTabId !== undefined && state.tabId !== expectedTabId) return;
  if (state.timer !== null) clearTimeout(state.timer);
  desktopInputOfferRetries.delete(id);
}

function clearDesktopInputRetries() {
  for (const id of [...desktopInputOfferRetries.keys()]) clearDesktopInputRetry(id);
}

function resumeDeferredDesktopInputRetries() {
  if (!token || disconnected || extensionReloadPending) return;
  let resume = false;
  for (const [id, state] of [...desktopInputOfferRetries.entries()]) {
    if (!state.deferredWhileReloading) continue;
    state.deferredWhileReloading = false;
    if (inputOpenings[id]?.tab !== state.tabId) {
      clearDesktopInputRetry(id, state.tabId);
      continue;
    }
    resume = true;
  }
  if (resume) void maintain(true).catch(() => undefined);
}

function scheduleDesktopInputRetry(id, tabId, reason) {
  if (!token || disconnected) return;
  if (inputOpenings[id]?.tab !== tabId) { clearDesktopInputRetry(id, tabId); return; }
  const existing = desktopInputOfferRetries.get(id);
  const state = existing && existing.tabId === tabId
    ? existing
    : { tabId, attempts: 0, timer: null, exhaustedLogged: false, deferredWhileReloading: false };
  if (existing && existing !== state && existing.timer !== null) clearTimeout(existing.timer);
  if (state.timer !== null) return;
  if (state.attempts >= DESKTOP_INPUT_RETRY_DELAYS_MS.length) {
    if (!state.exhaustedLogged) {
      state.exhaustedLogged = true;
      console.info(`desktop input ${id}: fast retries exhausted on tab ${tabId} (${reason}); waiting for next alarm or page event`);
    }
    desktopInputOfferRetries.set(id, state);
    return;
  }
  const delayMs = DESKTOP_INPUT_RETRY_DELAYS_MS[state.attempts];
  state.attempts += 1;
  state.deferredWhileReloading = false;
  console.info(`desktop input ${id}: retry ${state.attempts} scheduled in ${delayMs} ms (tab ${tabId} ${reason})`);
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!token || disconnected) return;
    if (inputOpenings[id]?.tab !== tabId) { clearDesktopInputRetry(id, tabId); return; }
    if (extensionReloadPending) {
      state.deferredWhileReloading = true;
      return;
    }
    void maintain(true).catch(() => undefined);
  }, delayMs);
  desktopInputOfferRetries.set(id, state);
}

function offerDesktopInput(tabId, message) {
  const election = inputOpenings[message.id];
  // The reply is not a delivery receipt: the content script synchronously owns
  // one desktopInputBusy slot, then the app's durable browser claim and one-time
  // sendAuthorizedAt fence every later offer. Waiting here only starves repairs.
  // If the page is still hydrating or busy, schedule a bounded fast retry instead
  // of leaving the message unclaimed until the 30-second maintenance alarm.
  void chrome.tabs.sendMessage(tabId, message).then(
    reply => {
      if (!election || inputOpenings[message.id] !== election || election.tab !== tabId) return;
      if (reply?.ok === true) { clearDesktopInputRetry(message.id, tabId); return; }
      if (reply?.ok === false) scheduleDesktopInputRetry(message.id, tabId, 'declined');
    },
    () => {
      if (!election || inputOpenings[message.id] !== election || election.tab !== tabId) return;
      scheduleDesktopInputRetry(message.id, tabId, 'unreachable');
    }
  );
}

// Missing-tab reports only expose a pre-claim failure in main; they never
// authorize a new tab or Send. Keep their slow bridge requests off the single
// maintenance flight, with a small bound shared across consecutive passes.
// A failed report leaves the durable election intact for the next normal pass.
const openingUnavailableReports = new Map();
const MAX_OPENING_UNAVAILABLE_REPORTS = 3;
function reportUnavailableOpening(id, tab, stage) {
  if (openingUnavailableReports.has(id) || openingUnavailableReports.size >= MAX_OPENING_UNAVAILABLE_REPORTS) return;
  const pending = call('/input/opening-unavailable', { method: 'POST',
    body: JSON.stringify({ id, tab, stage }) }).then(async reply => {
    // The app proved nothing reached the lost tab and grants a fresh one: forget the old election,
    // so the next pass opens a new tab for this new chat (#1950 follow-up). Only then.
    if (reply?.ok && reply.data?.reopen === true && inputOpenings[id]?.tab === tab) {
      delete inputOpenings[id];
      await persistLive();
    }
    return reply;
  });
  openingUnavailableReports.set(id, pending);
  void pending.catch(() => undefined).finally(() => {
    if (openingUnavailableReports.get(id) === pending) openingUnavailableReports.delete(id);
  });
}

async function deliverDesktopInputs(inputs, background, reusableConversations = [], activeIds, refreshRendering = async () => {}) {
  if (!Array.isArray(inputs)) return;
  // A reload into a new build is under way: no tab is elected or message started now; the app offers
  // them again to the reloaded extension (and refuses claims meanwhile).
  if (extensionReloadPending) return;
  // Only the app's complete outbox projection retires spent opening authority.
  if (Array.isArray(activeIds)) {
    const active = new Set(activeIds);
    for (const id of Object.keys(inputOpenings)) if (!active.has(id)) delete inputOpenings[id];
    for (const id of [...desktopInputOfferRetries.keys()]) if (!active.has(id)) clearDesktopInputRetry(id);
    await persistLive();
  } else {
    const offered = new Set(inputs.map(input => input?.id).filter(Boolean));
    for (const id of [...desktopInputOfferRetries.keys()]) if (!offered.has(id)) clearDesktopInputRetry(id);
  }
  if (!inputs.length) {
    clearDesktopInputRetries();
    return;
  }
  let tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
  const elections = inputOpenings;
  const elect = async (id, record) => {
    elections[id] = record;
    await persistLive();
    // Native preparation needs rendering before it can wait for a frame.
    // Refresh the ordinary policy from this just-persisted election.
    await refreshRendering();
  };
  const matchesInput = (input, tab) => {
    if (!input || !/^[a-f0-9-]{36}$/i.test(input.id)) return false;
    const target = cleanConversationId(input.conversationId);
    if (target) return conversationForTab(tab) === target;
    try {
      const url = new URL(tab.pendingUrl || tab.url || '');
      if (url.searchParams.get('cos-input') === input.id || new URLSearchParams(url.hash.slice(1)).get('cos-input') === input.id) return true;
      // A branch (#482) leaves its marker behind with the source chat: the tab elected for it now
      // shows the local draft ChatGPT made, which only that same tab can be.
      return !!input.branch && elections[input.id]?.tab === tab.id && url.origin === 'https://chatgpt.com' &&
        /^\/c\/local-chatgpt(?::|%3A)/i.test(url.pathname);
    } catch { return false; }
  };
  for (const input of inputs.slice(0, 50)) {
    if (!input || !/^[a-f0-9-]{36}$/i.test(input.id)) continue;
    const target = cleanConversationId(input.conversationId);
    const marker = `cos-input=${encodeURIComponent(input.id)}`;
    const candidates = tabs.filter(tab => matchesInput(input, tab));
    let tab = candidates.sort((a, b) => a.id - b.id)[0];
    // A new chat's first message cancelled before Send: the tab the app opened for it shows only
    // ChatGPT's start page and stayed open for good (2.1.40 release round). Only that exact, still
    // owned page closes, and only when it proves nothing was typed or sent there. This entry never
    // opens, elects or reuses a tab.
    if (input.close === true && input.opening === true) {
      if (!tab || target || tab.pinned || tab.pendingUrl || conversationFromUrl(tab.url)) continue;
      const documentId = tabDocuments[String(tab.id)];
      const source = { tab: tab.id, documentId, navigationEpoch: tabEpochs[String(tab.id)] };
      try {
        const proof = await tabReply(tab.id, { type: 'clf-close-cancelled-opening', id: input.id }, { documentId });
        const current = await chrome.tabs.get(tab.id);
        if (proof?.safe === true && ownsDocument(source) && !current.pinned && !current.pendingUrl &&
            matchesInput(input, current) && !conversationFromUrl(current.url)) await chrome.tabs.remove(tab.id);
      } catch { /* only the exact, still-owned, untouched opening page closes */ }
      continue;
    }
    let elected = elections[input.id];
    let recoveredReuse = null;
    // A fresh app offer can follow a session rebind or the user's actual return.
    // Transfer to an existing exact-chat document only. Opening authority stays
    // spent, and main still owns the exclusive claim and final Send permission.
    const returned = target && elected?.conversationId === target &&
      !candidates.some(candidate => candidate.id === elected.tab);
    if (target && elected && tab && (returned || (cleanConversationId(input.supersededConversationId) &&
        input.supersededConversationId !== target && elected.conversationId !== target))) {
      await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target });
      elected = elections[input.id];
    }
    const projectInput = !target && typeof input.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(input.project) ? input.project : null;
    // Branch in new chat (#482): its first message is sent from ChatGPT's own branch of the source chat.
    const branchInput = !target && input.branch && /^[0-9a-f-]{36}$/i.test(input.branch.conversationId) &&
      /^[0-9a-f-]{36}$/i.test(input.branch.messageId) ? input.branch : null;
    // An opening made for another Project (the person retried after the earlier one was gone)
    // is spent on that one; this Project gets its own tab.
    if (projectInput && elected && elected.project !== projectInput) {
      delete elections[input.id];
      await persistLive();
      elected = null;
    }
    if (elected?.tab != null) tab = candidates.find(candidate => candidate.id === elected.tab);
    // The tab opened on this linked Project's page for this new chat finished on ChatGPT's home,
    // its marker gone: ChatGPT sends a deleted or unavailable Project there (measured 2026-10-10).
    // Say so instead of leaving the message waiting with nothing on screen.
    if (projectInput && !tab && elected?.stage === 'ready' && elected.project === projectInput && Number.isInteger(elected.tab)) {
      const landed = tabs.find(row => row.id === elected.tab);
      let home = false;
      try { const url = new URL(landed?.url || ''); home = url.origin === 'https://chatgpt.com' && url.pathname === '/' && !url.search && !url.hash; } catch {}
      if (landed && !landed.pendingUrl && landed.status === 'complete' && home) {
        await call('/project-create', { method: 'POST', body: JSON.stringify({ action: 'gone', inputId: input.id, chatgptId: projectInput }) });
        continue;
      }
    }
    // A prepare receipt can be lost after its exact document changes nothing. Do
    // not replay from elapsed time: only the still-elected, still-owned document
    // can prove that it is idle again and therefore no old preparation is live.
    if (!tab && !target && elected?.stage === 'preparing' && Number.isInteger(elected.tab)) {
      const candidate = tabs.find(row => row.id === elected.tab);
      const reusable = new Set(reusableConversations);
      // A completed conversation registry entry can survive New Chat and an
      // extension reload. Only a concrete current/pending /c URL may protect a
      // different conversation here; an unmarked home must reach the exact
      // document/epoch/idle probe instead of deadlocking on stale metadata.
      const concreteConversation = conversationFromUrl(candidate?.url) || conversationFromUrl(candidate?.pendingUrl);
      if (candidate) {
        if (candidate.pinned || candidate.pendingUrl || modelCatalogTarget?.tab === candidate.id ||
            (concreteConversation && !reusable.has(concreteConversation))) continue;
        const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
        if (!ownsDocument(source)) continue;
        const proof = await inputReuseProbe(candidate.id, source.documentId);
        const current = await chrome.tabs.get(candidate.id).catch(() => null);
        if (proof?.safe !== true || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
            !current || current.pinned || current.pendingUrl || current.url !== candidate.url) continue;
        // Logically clear this pass for one same-tab retry while the durable row
        // remains custody if the document changes before preparation begins.
        elected = null;
        recoveredReuse = source;
      }
    }
    if (input.close === true && input.lifetime === 'temporary-planner') {
      if (!tab || tab.pinned) continue;
      const documentId = tabDocuments[String(tab.id)];
      const source = { tab: tab.id, documentId, navigationEpoch: tabEpochs[String(tab.id)] };
      try {
        const proof = await tabReply(tab.id, { type: 'clf-close-temporary-planner', id: input.id, owner: input.owner }, { documentId });
        const current = await chrome.tabs.get(tab.id);
        const currentUrl = new URL(current.url);
        const helperUrl = currentUrl.searchParams.get('temporary-chat') === 'true' &&
          (currentUrl.searchParams.get('cos-input') === input.id || /^\/c\/[0-9a-f-]{36}$/i.test(currentUrl.pathname));
        if (proof?.safe === true && ownsDocument(source) && !current.pinned && !current.pendingUrl && helperUrl) await chrome.tabs.remove(tab.id);
      } catch { /* only the exact still-owned temporary document may close */ }
      continue;
    }
    // An existing target spends the same opening authority as a newly created tab.
    // Losing it never authorizes another creation or a transfer to a different chat.
    if (tab && !elected) await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target });
    if (!tab) {
      clearDesktopInputRetry(input.id);
      // Handout is opening authority, not a missing delivery receipt. A closed or
      // unresponsive elected document never grants another opening attempt.
      if (elections[input.id] && !recoveredReuse) {
        // Chrome tab ids do not survive every close/restart. Keep spent opening
        // authority, but let main expose a safe pre-claim failure instead of waiting
        // forever. A successful all-tab scan must prove absence, not just navigation
        // away from ChatGPT; another marked tab or an unreadable scan stays ambiguous.
        if (!target && !branchInput && !input.lifetime && Number.isInteger(elected?.tab) &&
            ['ready', 'preparing'].includes(elected.stage)) {
          const currentTabs = await chrome.tabs.query({}).catch(() => null);
          if (Array.isArray(currentTabs) && !currentTabs.some(row => row.id === elected.tab || matchesInput(input, row)))
            reportUnavailableOpening(input.id, elected.tab, elected.stage);
        }
        continue;
      }
      if (Object.keys(elections).length >= 1000) continue;
      // A new chat of a project with a native ChatGPT Project opens on that Project's own page;
      // borrowing another tab would go through ChatGPT's New chat, which is the root.
      const project = projectInput;
      const url = target ? `https://chatgpt.com/c/${encodeURIComponent(target)}`
        : branchInput ? `https://chatgpt.com/c/${encodeURIComponent(branchInput.conversationId)}?${marker}#${marker}`
        : project ? `https://chatgpt.com/g/${project}/project?${marker}#${marker}`
        : `https://chatgpt.com/?${input.lifetime === 'temporary-planner' ? 'temporary-chat=true&' : ''}${marker}#${marker}`;
      if (!target && !project && !branchInput && input.lifetime !== 'temporary-planner') {
        const reusable = new Set(reusableConversations);
        const choices = tabs.filter(candidate => !candidate.pinned && !candidate.pendingUrl && modelCatalogTarget?.tab !== candidate.id &&
          (recoveredReuse ? candidate.id === recoveredReuse.tab :
            (!conversationForTab(candidate) || reusable.has(conversationForTab(candidate)))))
          .sort((a, b) => Number(!!conversationForTab(a)) - Number(!!conversationForTab(b)) || a.id - b.id);
        for (const candidate of choices) {
          const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
          if (!ownsDocument(source)) continue;
          const proof = recoveredReuse?.tab === source.tab && recoveredReuse.documentId === source.documentId && recoveredReuse.navigationEpoch === source.navigationEpoch
            ? { safe: true, navigationEpoch: source.navigationEpoch }
            : await inputReuseProbe(candidate.id, source.documentId);
          const current = await chrome.tabs.get(candidate.id).catch(() => null);
          if (proof?.safe !== true || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
              !current || current.pinned || current.pendingUrl || current.url !== candidate.url) continue;
          const borrowed = conversationForTab(candidate);
          if (borrowed) tabReuses[String(candidate.id)] = { documentId: source.documentId, conversationId: borrowed, at: Date.now() };
          await elect(input.id, { ...source, url: current.url, stage: 'preparing' });
          const leased = await chrome.tabs.get(candidate.id).catch(() => null);
          if (!ownsDocument(source) || !leased || leased.pinned || leased.pendingUrl || leased.url !== current.url || !token || disconnected) break;
          const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
          if (owner?.tab === candidate.id) await chrome.storage.session.set({ modelCatalogOwner: { ...owner, handedToInput: input.id } });
          const prepared = await prepareDesktopInputReceipt(candidate.id, input.id, source.documentId);
          const latest = await chrome.tabs.get(candidate.id).catch(() => null);
          if (!latest || latest.pendingUrl || tabDocuments[String(candidate.id)] !== source.documentId) break;
          if (prepared?.ready === true && matchesInput(input, latest)) {
            await elect(input.id, { tab: candidate.id, stage: 'ready' });
            tab = latest;
            offerDesktopInput(tab.id, { type: 'clf-desktop-input', id: input.id, conversationId: null });
          } else if (prepared?.fallback === true && prepared.preSend === true) {
            // Explicit native transition failure, before claim/insertion/send, owns
            // exactly one replacement. Persist that expenditure before Chrome awaits.
            await elect(input.id, { tab: null, stage: 'opening', fallbackUsed: true });
            tab = await createChatTab(url, background);
            await protectCreatedTab(tab);
            await elect(input.id, { tab: tab.id, stage: 'ready', fallbackUsed: true });
            tabs.push(tab);
            // A failed New Chat transition can leave the borrowed managed page
            // empty. Its conversation ownership is gone, so ordinary pruning can
            // never retire it. The same preparation owns this exact one-hop home;
            // close it only after the replacement exists and a fresh draft check.
            if (reusable.has(conversationFromUrl(candidate.url)) && latest.url === 'https://chatgpt.com/' &&
                tabEpochs[String(candidate.id)] === source.navigationEpoch + 1) {
              const abandoned = { ...source, navigationEpoch: source.navigationEpoch + 1 };
              try {
                const proof = await tabReply(candidate.id, { type: 'clf-tab-close-check', conversationId: null }, { documentId: source.documentId });
                const current = await chrome.tabs.get(candidate.id);
                if (proof?.safe === true && proof.conversationId === null && proof.navigationEpoch === abandoned.navigationEpoch &&
                    ownsDocument(abandoned) && current && !current.pinned && !current.pendingUrl && current.url === 'https://chatgpt.com/') {
                  await chrome.tabs.remove(candidate.id);
                  tabs = tabs.filter(row => row.id !== candidate.id);
                }
              } catch { /* A draft, navigation or missing proof keeps the document. */ }
            }
          }
          break;
        }
        if (elections[input.id]) continue;
      }
      await elect(input.id, { tab: null, stage: 'opening', conversationId: target, ...(project ? { project } : {}) });
      tab = await createChatTab(url, background);
      await protectCreatedTab(tab);
      await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target, ...(project ? { project } : {}) });
      tabs.push(tab);
      continue;
    }
    offerDesktopInput(tab.id, { type: 'clf-desktop-input', id: input.id, conversationId: target,
      ...(!target && typeof input.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(input.project) ? { project: input.project } : {}),
      ...(input.recovery ? { recovery: input.recovery } : {}),
      ...(input.silenceTurnId ? { silenceTurnId: input.silenceTurnId } : {}),
      ...(input.directTurn ? { directTurn: input.directTurn } : {}), ...(input.lifetime ? { lifetime: input.lifetime } : {}),
      ...(branchInput ? { branch: { conversationId: branchInput.conversationId, messageId: branchInput.messageId } } : {}),
      // Edit & resubmit (#365): the question in this chat that ChatGPT's own edit replaces.
      ...(target && input.edit && /^[0-9a-f-]{36}$/i.test(input.edit.messageId) ? { edit: { messageId: input.edit.messageId } } : {}) });
  }
}

// A read-only catalog inspection must never hold the recovery maintenance flight.
const stopOffers = new Set();
async function offerStopTurns(requests, background = false) {
  if (!Array.isArray(requests)) return;
  await load();
  for (const [id, row] of Object.entries(stopOpenings)) if (row.expiresAt <= Date.now()) delete stopOpenings[id];
  const offers = [];
  for (const request of requests.slice(0, 40)) {
    if (!request || !commandMarkerId(request.id) || !cleanConversationId(request.conversationId) ||
        typeof request.turnId !== 'string' || !request.turnId || request.turnId.length > 256 || stopOffers.has(request.id)) continue;
    stopOffers.add(request.id);
    offers.push((async () => {
      const current = () => !Number.isFinite(request.expiresAt) || request.expiresAt > Date.now();
      if (!current()) return;
      const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
      if (!current()) return;
      let election = stopOpenings[request.id];
      if (election && (election.conversationId !== request.conversationId || election.turnId !== request.turnId)) return;
      const matches = tab => conversationFromUrl(tab.pendingUrl || tab.url) === request.conversationId;
      let tab = election ? tabs.find(candidate => candidate.id === election.tab && matches(candidate)) : tabs.find(matches);
      if (!election) {
        // Old app versions may offer an existing document without an absolute lifetime.
        // They cannot authorize an opening that would outlive the owning Stop command.
        if (!Number.isFinite(request.expiresAt)) {
          if (!tab) return;
        } else {
          if (Object.keys(stopOpenings).length >= 1000) return;
          election = { tab: tab?.id ?? null, conversationId: request.conversationId, turnId: request.turnId, expiresAt: request.expiresAt };
          stopOpenings[request.id] = election;
          await persistLive();
          if (!current()) return;
          if (!tab) {
            // Spend before Chrome awaits; a lost creation reply must not open another tab.
            const opened = await createChatTab(`https://chatgpt.com/c/${encodeURIComponent(request.conversationId)}`, background);
            election.tab = opened.id;
            await persistLive();
            return; // the new document must register and adopt its exact native turn first
          }
        }
      }
      if (!tab) return;
      const key = String(tab.id), documentId = tabDocuments[key], navigationEpoch = tabEpochs[key];
      if (!documentId || tabConversations[key] !== request.conversationId) return;
      const source = { tab: tab.id, documentId, navigationEpoch };
      const latest = await chrome.tabs.get(tab.id);
      if (!current() || !ownsDocument(source) || latest.pendingUrl || conversationFromUrl(latest.url) !== request.conversationId) return;
      await chrome.tabs.sendMessage(tab.id, { type: 'clf-stop-turn', id: request.id,
        conversationId: request.conversationId, turnId: request.turnId }, { documentId });
    })().catch(() => undefined).finally(() => stopOffers.delete(request.id)));
  }
  await Promise.all(offers);
}

let modelCatalogFlight = null;
let modelCatalogTarget = null;
let pluginRefreshFlight = null;
const MODEL_CATALOG_TARGET_KEY = 'modelCatalogTarget';
function validModelCatalogTarget(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    /^[a-f0-9-]{36}$/i.test(value.nonce || '') && Number.isInteger(value.tab) && value.tab > 0 &&
    typeof value.url === 'string' && value.url.length > 0 && value.url.length <= 4096 &&
    (value.documentId === undefined || (typeof value.documentId === 'string' && value.documentId.length > 0 && value.documentId.length <= 200)) &&
    (value.navigationEpoch === undefined || (Number.isSafeInteger(value.navigationEpoch) && value.navigationEpoch >= 0));
}
/** holzhaker1's #251: the exact picker observation survives MV3 suspension. */
async function holdModelCatalogTarget(target) {
  modelCatalogTarget = target;
  try { await chrome.storage.session.set({ [MODEL_CATALOG_TARGET_KEY]: target }); }
  catch { /* A live worker still owns its in-memory observation; app nonce remains authority. */ }
}
async function currentModelCatalogTarget(nonce) {
  if (modelCatalogTarget) return modelCatalogTarget.nonce === nonce ? modelCatalogTarget : null;
  try {
    const stored = (await chrome.storage.session.get(MODEL_CATALOG_TARGET_KEY))[MODEL_CATALOG_TARGET_KEY];
    // Another request may have acquired custody while storage was read.
    if (modelCatalogTarget) return modelCatalogTarget.nonce === nonce ? modelCatalogTarget : null;
    if (!validModelCatalogTarget(stored) || stored.nonce !== nonce) return null;
    modelCatalogTarget = stored;
    return stored;
  } catch { return null; }
}
async function releaseModelCatalogTarget(nonce) {
  if (modelCatalogTarget?.nonce === nonce) modelCatalogTarget = null;
  try {
    const stored = (await chrome.storage.session.get(MODEL_CATALOG_TARGET_KEY))[MODEL_CATALOG_TARGET_KEY];
    if (validModelCatalogTarget(stored) && stored.nonce === nonce) await chrome.storage.session.remove(MODEL_CATALOG_TARGET_KEY);
  } catch { /* Stale observations still require the app's current nonce and exact document. */ }
}
/**
 * ChatGPT's Plugins settings, under either route. The older shell kept them in a hash
 * (`/#settings/Plugins/plugin_<app>`); the newer one redirects that to a real path
 * (`/settings/plugins-settings/plugin_<app>`), keeping our query, and in English reloads it as
 * `/plugins/plugin_<app>`. Reading only the old form made
 * every helper tab unrecognisable once it landed: measured 2026-09-26, five helper tabs for one
 * request, one more per extension restart, none ever reused or closed.
 */
function pluginSettingsRoute(url) {
  return url.origin === 'https://chatgpt.com' && (
    (url.pathname === '/' && /^#settings\/Plugins(?:\/plugin_asdk_app_[a-zA-Z0-9_-]+)?$/.test(url.hash)) ||
    /^\/(?:settings\/plugins-settings(?:\/plugin_asdk_app_[a-zA-Z0-9_-]+)?|plugins\/plugin_asdk_app_[a-zA-Z0-9_-]+)$/.test(url.pathname));
}
function pluginRefreshMarker(tab) {
  try { const url = new URL(tab?.pendingUrl || tab?.url || ''); return pluginSettingsRoute(url) ? url.searchParams.get('cos-plugin-refresh') : null; } catch { return null; }
}
/**
 * A new CoS project's native ChatGPT Project, created in one helper tab through ChatGPT's own
 * dialog. The tab is in the foreground: the dialog needs a laid-out page, and the person has just
 * added the project. One request at a time; the tab is closed once its request is no longer
 * pending and the page proves it holds nothing of the person's.
 */
let projectCreateFlight = null;
/** A helper the person closed is opened again, but not more often than this. */
const PROJECT_CREATE_REOPEN_MS = 120_000;
function inspectProjectCreates(requests) {
  // An unavailable catalog is not an empty/completed list. Keep the current helper and owner.
  if (!Array.isArray(requests)) return;
  if (projectCreateFlight) return projectCreateFlight;
  // A page that just finished a creation answers after the app has already asked for the next pass,
  // which this flight then turned away; so a flight that asked a page runs one more pass itself, or a
  // second project added right after the first waited for an unrelated wake (measured 2026-10-10).
  let asked = false;
  projectCreateFlight = (async () => {
    const list = requests
      .filter(request => request && /^[a-f0-9-]{36}$/i.test(String(request.id)) && typeof request.name === 'string' && request.name);
    const owner = (await chrome.storage.session.get('projectCreateOwner')).projectCreateOwner;
    if (owner && !list.some(request => request.id === owner.id)) {
      const tab = await chrome.tabs.get(owner.tab).catch(() => null);
      if (tab && !tab.pinned && !tab.pendingUrl) {
        let timer;
        const proof = await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-project-create-state', id: owner.id }).catch(() => null),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]).finally(() => clearTimeout(timer));
        if (proof?.safe === true) await chrome.tabs.remove(tab.id).catch(() => undefined);
      }
      await chrome.storage.session.remove('projectCreateOwner');
    }
    // Not maintenance: the person just added the project, so this opens its helper even when
    // maintenance may not open tabs (browserOnly).
    if (!list.length) return;
    // One at a time: the helper's own request while its page works on it, otherwise the first
    // one nobody holds. A claim whose page is gone (no helper here) does not block the others;
    // it comes back as `requested` when it lapses.
    const owned = owner ? list.find(request => request.id === owner.id) : null;
    if (owned && owned.state !== 'requested') return;
    const request = owned || list.find(candidate => candidate.state === 'requested');
    if (!request) return;
    const mine = owner && owner.id === request.id ? owner : null;
    const tab = mine ? await chrome.tabs.get(mine.tab).catch(() => null) : null;
    if (!tab) {
      // A helper the person closed comes back, at most every two minutes: never a tab on every
      // status pass, and never a request left waiting for good.
      if (mine && Date.now() - (mine.openedAt ?? 0) < PROJECT_CREATE_REOPEN_MS) return;
      const created = await createChatTab(`https://chatgpt.com/projects?cos-project-create=${request.id}`, false);
      await chrome.storage.session.set({ projectCreateOwner: { id: request.id, tab: created.id, openedAt: Date.now() } });
      return;
    }
    let timer;
    try {
      asked = true;
      await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-project-create', request: { id: request.id, name: request.name } }).catch(() => undefined),
        new Promise(resolve => { timer = setTimeout(resolve, 30000); })]);
    } finally { clearTimeout(timer); }
  })().catch(() => undefined).finally(() => { projectCreateFlight = null; if (asked) void maintain(); });
  return projectCreateFlight;
}

function inspectRequestedPluginRefresh(publications, background, browserOnly = false) {
  if (pluginRefreshFlight || !Array.isArray(publications) || !publications.length) return pluginRefreshFlight;
  pluginRefreshFlight = (async () => {
    const pending = await call('/plugin-refresh', { method: 'POST', body: JSON.stringify({ action: 'pending' }) });
    if (!pending.ok || !Array.isArray(pending.data?.requests)) return;
    const requests = pending.data.requests.slice(0, 2);
    const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    const saved = (await chrome.storage.session.get('pluginRefreshOwner')).pluginRefreshOwner;
    const owner = saved && typeof saved.id === 'string' && Number.isInteger(saved.tab) ? saved : null;
    // A provider SPA transition strips our query. The operation still owns the same
    // tab: preserve that identity across MV3 suspension before inspecting its URL.
    if (owner && requests.some(request => request.id === owner.id)) {
      const current = await chrome.tabs.get(owner.tab).catch(() => null);
      if (!current) return; // A user-closed helper is not permission to reopen it every poll.
      if (pluginRefreshMarker(current) !== owner.id) {
        const url = new URL(current.pendingUrl || current.url || '');
        if (!pluginSettingsRoute(url)) return;
        url.searchParams.set('cos-plugin-refresh', owner.id);
        await chrome.tabs.update(current.id, { url: url.href });
        return;
      }
    }
    for (const tab of tabs) {
      const id = pluginRefreshMarker(tab);
      if (!id || tab.pinned || requests.some(request => request.id === id)) continue;
      let timer;
      const proof = await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-plugin-refresh-state', id }).catch(() => null), new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]).finally(() => clearTimeout(timer));
      if (proof?.safe !== true) return;
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (current && !current.pinned && !current.pendingUrl && pluginRefreshMarker(current) === id) await chrome.tabs.remove(tab.id);
    }
    if (!requests.length) return;
    const held = tabs.find(tab => requests.some(request => request.id === pluginRefreshMarker(tab)));
    const request = requests.find(request => request.id === pluginRefreshMarker(held)) || requests[0];
    if (!held) {
      if (browserOnly) return;
      try {
        const tab = await createChatTab(request.appId && request.observeOnly !== true
          // Open the native route directly: the retired hash can land on ChatGPT's home page
          // instead of this app's settings, leaving the elected helper unable to inspect it.
          ? `https://chatgpt.com/settings/plugins-settings/plugin_${request.appId}?cos-plugin-refresh=${request.id}`
          // An observation first proves that its enrolled App Id is still visibly installed.
          : `https://chatgpt.com/settings/plugins-settings?cos-plugin-refresh=${request.id}`, background);
        await chrome.storage.session.set({ pluginRefreshOwner: { id: request.id, tab: tab.id } });
      }
      catch {
        // Preserve the pre-claim obligation and expose the failed browser boundary.
        // Swallowing this error made a due request look as if its wake never arrived.
        await call('/plugin-refresh', { method: 'POST', body: JSON.stringify({ action: 'fail', id: request.id, error: 'The background plugin refresh tab could not be created' }) });
      }
      return;
    }
    await chrome.storage.session.set({ pluginRefreshOwner: { id: request.id, tab: held.id } });
    let timer;
    try {
      await Promise.race([chrome.tabs.sendMessage(held.id, { type: 'clf-plugin-refresh', request }), new Promise(resolve => { timer = setTimeout(resolve, 25000); })]);
    } finally { clearTimeout(timer); }
  })().catch(() => undefined).finally(() => { pluginRefreshFlight = null; });
  return pluginRefreshFlight;
}
async function catalogProbe(tabId, nonce) {
  let timer;
  try {
    return await Promise.race([chrome.tabs.sendMessage(tabId, { type: 'clf-model-catalog-state', nonce }), new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]);
  } catch { return null; } finally { clearTimeout(timer); }
}
function catalogTabNonce(tab) {
  try {
    const url = new URL(tab?.pendingUrl || tab?.url || '');
    const nonce = url.searchParams.get('cos-model-catalog');
    return url.origin === 'https://chatgpt.com' && url.pathname === '/' && /^[a-f0-9-]{36}$/i.test(nonce || '') ? nonce : null;
  } catch { return null; }
}

/** A command-owned opening is authored work, never an idle model-catalog surface. */
function catalogCandidateTab(tab) {
  const custody = discardProtectedTabs[String(tab?.id)];
  return !(custody && custody !== true && commandMarkerId(custody.commandId));
}

function inspectRequestedModels(request) {
  if (modelCatalogFlight) return modelCatalogFlight;
  const intent = connectionEpoch;
  const wanted = request && /^[a-f0-9-]{36}$/i.test(request.nonce) && Number.isFinite(request.expiresAt) && Date.now() < request.expiresAt ? request : null;
  const current = () => wanted && intent === connectionEpoch && token && !disconnected && Date.now() < wanted.expiresAt;
  const waiting = async reason => {
    if (!current()) return;
    // Bounded machine reasons, never page text. Progress cannot publish model choices.
    const known = ['generating', 'input_busy', 'draft', 'attachments', 'composer_missing', 'composer_hidden',
      'inspection_busy', 'page_unreachable', 'page_changed', 'opening', 'inspecting', 'inspection_failed', 'result_unconfirmed', 'picker_unreadable'];
    try { await call('/models', { method: 'POST', body: JSON.stringify({ nonce: wanted.nonce, waiting: known.includes(reason) ? reason : 'inspection_failed' }) }); }
    catch { /* The original app deadline still owns a broken transport. */ }
  };
  let targetNonce = null;
  modelCatalogFlight = (async () => {
    // A worker/resume tab gets command custody before it has a provider conversation. A passive
    // catalog refresh can arrive in the same maintenance pass that created that tab; borrowing
    // its still-loading composer races the bootstrap that owns it. Keep command-owned openings
    // out of discovery until their command custody is released.
    const observed = (await chrome.tabs.query({ url: CHATGPT_TAB_URLS })).filter(catalogCandidateTab);
    const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
    if (wanted && !current()) return;
    if (wanted && owner?.nonce === wanted.nonce && owner.opening) { await waiting('opening'); return; }
    // One request retains its elected tab through MV3 suspension. A missing or
    // navigated-away tab is an unfinished request, never another create instruction.
    if (owner?.nonce === wanted?.nonce && Number.isInteger(owner?.tab) &&
        (owner.handedToInput || !observed.some(tab => tab.id === owner.tab))) { await waiting('page_changed'); return; }
    const tabs = wanted ? observed : observed.filter(tab => catalogTabNonce(tab));
    if (!wanted && !tabs.length) return;
    // Reuse a loaded idle document without navigation. A dedicated helper marker
    // identifies cleanup ownership if its prior request ended before safe retirement.
    tabs.sort((a, b) => Number(!!catalogTabNonce(b)) - Number(!!catalogTabNonce(a)) || a.id - b.id);
    const proofs = await Promise.all(tabs.map(candidate => catalogProbe(candidate.id, catalogTabNonce(candidate))));
    let tab = tabs.find((candidate, index) => proofs[index]?.ready === true &&
      (!owner || owner.nonce !== wanted?.nonce || candidate.id === owner.tab));
    if (wanted && !current()) return;
    if (!wanted && !tab) return;
    if (!tab) {
      // A chat on a model the account no longer lists cannot be read; Refresh opens a fresh page instead.
      const blocked = ['generating', 'input_busy', 'draft', 'attachments', 'composer_hidden', 'picker_unreadable'];
      const proof = owner?.nonce === wanted.nonce ? proofs[tabs.findIndex(candidate => candidate.id === owner.tab)] : proofs[0];
      await waiting(proof?.reason || 'page_unreachable');
      // Only an explicit Refresh may bypass positively identified busy user pages.
      // A missing recorder, hydrating page, retained helper or spent election never
      // grants another tab. One persisted reservation survives repeated clicks/MV3.
      const bypassBusy = wanted.allowOpen === true && tabs.length > 0 &&
        tabs.every((candidate, index) => !catalogTabNonce(candidate) && proofs[index]?.ready === false && blocked.includes(proofs[index]?.reason));
      if (!current() || wanted.allowOpen === false || owner?.nonce === wanted.nonce || (tabs.length && !bypassBusy)) return;
      await chrome.storage.session.set({ modelCatalogOwner: { nonce: wanted.nonce, opening: true } });
      if (!current()) return;
      tab = await createChatTab(`https://chatgpt.com/?cos-model-catalog=${wanted.nonce}`, true);
      await chrome.storage.session.set({ modelCatalogOwner: { nonce: wanted.nonce, tab: tab.id } });
      await chrome.tabs.update(tab.id, { autoDiscardable: false });
      await waiting('opening');
      return;
    }
    // Keep the elected warm document for another discovery or the first authored
    // input. Only redundant empty helpers retire; borrowed user documents never do.
    const retireCatalogTabs = async () => {
      for (const candidate of tabs) {
        if (candidate.id === tab.id || candidate.pinned || !catalogTabNonce(candidate) || candidate.pendingUrl) continue;
        const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
        if (!ownsDocument(source)) continue;
        try {
          let timer;
          const proof = await Promise.race([
            chrome.tabs.sendMessage(candidate.id, { type: 'clf-tab-close-check', conversationId: null }, { documentId: source.documentId }),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })
          ]).finally(() => clearTimeout(timer));
          const latest = await chrome.tabs.get(candidate.id);
          if (proof?.safe !== true || proof.conversationId !== null || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
            latest.pinned || latest.pendingUrl || latest.url !== candidate.url) continue;
          await chrome.tabs.remove(candidate.id);
        } catch { /* Busy, drafting or changed documents keep their tab for ordinary maintenance. */ }
      }
    };
    if (!wanted) { await retireCatalogTabs(); return; }
    const held = { ...(owner?.nonce === wanted.nonce ? owner : {}), nonce: wanted.nonce, tab: tab.id };
    await chrome.storage.session.set({ modelCatalogOwner: held });
    const send = async (message, documentId) => {
      let timer;
      try {
        return await Promise.race([
          documentId ? chrome.tabs.sendMessage(tab.id, message, { documentId }) : chrome.tabs.sendMessage(tab.id, message),
          // The app's deadline already bounds this non-blocking flight. A separate
          // 35-second cutoff discarded exact observation custody while a slow native
          // version scan was still running, making its later valid result unreceivable.
          new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, wanted.expiresAt - Date.now())); })
        ]);
      } finally { clearTimeout(timer); }
    };
    targetNonce = wanted.nonce;
    const key = String(tab.id);
    await holdModelCatalogTarget({ tab: tab.id, nonce: wanted.nonce, url: tab.url || tab.pendingUrl,
      ...(typeof tabDocuments[key] === 'string' ? { documentId: tabDocuments[key] } : {}),
      ...(Number.isSafeInteger(tabEpochs[key]) ? { navigationEpoch: tabEpochs[key] } : {}) });
    if (intent !== connectionEpoch || !token || disconnected || Date.now() >= wanted.expiresAt) return;
    // Bounded and never failing, like every lease change: another tab's pending release must not end this
    // inspection (CodeRabbit on #2027).
    await renderingLeases(() => activeTabs?.set(`catalog:${wanted.nonce}`, [tab]));
    await waiting('inspecting');
    if (!current()) return;
    const inspected = await send({ type: 'clf-model-catalog', nonce: wanted.nonce, expiresAt: wanted.expiresAt, ...(wanted.catalogVersion === 2 ? { catalogVersion: 2 } : {}) });
    // Work->Chat is an in-document transition owned by the content script.
    // Failure never grants navigation to New Chat or a replacement helper tab.
    if (inspected === true || inspected?.ok === true) await retireCatalogTabs();
    else await waiting(inspected?.reason || 'result_unconfirmed');
  })().catch(() => waiting('inspection_failed')).finally(async () => {
    if (targetNonce) await renderingLeases(() => activeTabs?.set(`catalog:${targetNonce}`, []));
    if (targetNonce) await releaseModelCatalogTarget(targetNonce);
    modelCatalogFlight = null;
  });
  return modelCatalogFlight;
}

let maintenanceFlight = null;
let maintenanceAgain = false;
let wakeSocket = null;
// MV3 service workers require static imports; import() rejects before registration.
// Instantiate the backend only on hosts exposing Chrome's debugger API.
// Credentials stay in call(); pages/content scripts cannot submit browser commands.
let browserController;
function getBrowserController() {
  if (!globalThis.chrome?.debugger) return Promise.resolve(null);
  browserController ||= Promise.resolve(createBrowserControl(chrome, call,
    (tabId, url, caller) => {
      const conversation = conversationFromUrl(url);
      return activeTabs?.owns(tabId) || Boolean(conversation && (conversation === caller || discardProtectedTabs[String(tabId)]));
    }));
  return browserController;
}
function pumpBrowserControl() { return getBrowserController().then(controller => controller?.pump()); }
globalThis.chrome?.debugger?.onEvent.addListener((source, method, params) => {
  void getBrowserController().then(controller => controller?.event(source, method, params)).catch(() => undefined);
});
globalThis.chrome?.debugger?.onDetach.addListener(source => {
  void activeTabs?.detached(source).catch(() => undefined);
  void getBrowserController().then(controller => controller?.detached(source)).catch(() => undefined);
});
const ACTIVITY_WAKE_BURST = 6;
const ACTIVITY_WAKE_INTERVAL_MS = 200;
const ACTIVITY_WAKE_QUEUE_CAP = 64;
let activityWakeTokens = ACTIVITY_WAKE_BURST;
let activityWakeLastRefillAt = 0;
let activityWakeDrainTimer = null;
let activityWakeEpoch = 0;
const pendingActivityWakeTabs = new Map();

function resetActivityWakeLimiter() {
  activityWakeEpoch += 1;
  if (activityWakeDrainTimer !== null) {
    clearTimeout(activityWakeDrainTimer);
    activityWakeDrainTimer = null;
  }
  pendingActivityWakeTabs.clear();
  activityWakeTokens = ACTIVITY_WAKE_BURST;
  activityWakeLastRefillAt = 0;
}

function closeWakeSocket() {
  resetActivityWakeLimiter();
  const previous = wakeSocket; wakeSocket = null;
  if (previous) previous.close();
}

function takeActivityWakeToken(now = Date.now()) {
  if (activityWakeLastRefillAt === 0) activityWakeLastRefillAt = now;
  else if (now > activityWakeLastRefillAt) {
    const gained = Math.floor((now - activityWakeLastRefillAt) / ACTIVITY_WAKE_INTERVAL_MS);
    if (gained > 0) {
      activityWakeTokens = Math.min(ACTIVITY_WAKE_BURST, activityWakeTokens + gained);
      activityWakeLastRefillAt += gained * ACTIVITY_WAKE_INTERVAL_MS;
    }
  }
  if (activityWakeTokens <= 0) return false;
  activityWakeTokens -= 1;
  return true;
}

function dispatchActivityWakeToTab(id, target) {
  if (disconnected || typeof chrome.tabs?.sendMessage !== 'function') return;
  const message = target ? { type: 'clf-activity-wake', conversationId: target } : { type: 'clf-activity-wake' };
  try {
    void chrome.tabs.sendMessage(id, message).catch(() => undefined);
  } catch {
    // Tab may be navigating/unloading; ordinary fallback polling still delivers.
  }
}

function drainActivityWakeTabs() {
  activityWakeDrainTimer = null;
  if (disconnected || typeof chrome.tabs?.sendMessage !== 'function') {
    resetActivityWakeLimiter();
    return;
  }
  while (pendingActivityWakeTabs.size > 0 && takeActivityWakeToken()) {
    const next = pendingActivityWakeTabs.entries().next().value;
    if (!next) break;
    const [tabId, target] = next;
    pendingActivityWakeTabs.delete(tabId);
    dispatchActivityWakeToTab(tabId, target);
  }
  if (pendingActivityWakeTabs.size > 0) {
    const now = Date.now();
    const waitMs = activityWakeLastRefillAt === 0
      ? ACTIVITY_WAKE_INTERVAL_MS
      : Math.max(1, ACTIVITY_WAKE_INTERVAL_MS - (now - activityWakeLastRefillAt));
    activityWakeDrainTimer = setTimeout(drainActivityWakeTabs, waitMs);
  }
}

function queueActivityWakeTab(id, target) {
  if (pendingActivityWakeTabs.size === 0 && takeActivityWakeToken()) {
    dispatchActivityWakeToTab(id, target);
    return;
  }
  if (pendingActivityWakeTabs.has(id)) {
    const prev = pendingActivityWakeTabs.get(id);
    pendingActivityWakeTabs.set(id, prev === target ? target : null);
  } else {
    if (pendingActivityWakeTabs.size >= ACTIVITY_WAKE_QUEUE_CAP) {
      const oldest = pendingActivityWakeTabs.keys().next().value;
      if (oldest !== undefined) pendingActivityWakeTabs.delete(oldest);
    }
    pendingActivityWakeTabs.set(id, target);
  }
  if (activityWakeDrainTimer === null) {
    const now = Date.now();
    const waitMs = activityWakeLastRefillAt === 0
      ? ACTIVITY_WAKE_INTERVAL_MS
      : Math.max(1, ACTIVITY_WAKE_INTERVAL_MS - (now - activityWakeLastRefillAt));
    activityWakeDrainTimer = setTimeout(drainActivityWakeTabs, waitMs);
  }
}

/** Unions registry-known tab IDs with matching open ChatGPT tabs (discovering unregistered tabs). */
async function unionQueriedChatGptTabs(knownIds, target = null) {
  let queried = [];
  if (typeof chrome.tabs?.query === 'function') {
    try {
      const discovered = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
      queried = discovered
        .filter((tab) => tab && typeof tab.id === 'number' && Number.isInteger(tab.id) &&
          (!target || conversationFromUrl(tab.url) === target))
        .map((tab) => tab.id);
    } catch {
      queried = [];
    }
  }
  return [...new Set([...knownIds, ...queried])];
}

/** Wakes matching open ChatGPT tab(s) so `/activity` reacts without waiting for the poll timer. */
async function notifyActivityTabs(conversationId) {
  const epoch = activityWakeEpoch;
  await load();
  if (disconnected || epoch !== activityWakeEpoch || typeof chrome.tabs?.sendMessage !== 'function') return;
  const target = conversationId ? cleanConversationId(conversationId) : null;
  if (conversationId && !target) return;
  const known = Object.entries(tabConversations)
    .filter(([, value]) => !target || cleanConversationId(value) === target)
    .map(([key]) => Number(key))
    .filter((id) => Number.isInteger(id));
  const tabIds = await unionQueriedChatGptTabs(known, target);
  if (disconnected || epoch !== activityWakeEpoch || typeof chrome.tabs?.sendMessage !== 'function') return;
  for (const id of tabIds) queueActivityWakeTab(id, target);
}
function connectWakeSocket() {
  if (!token || disconnected || !port || typeof WebSocket === 'undefined') return;
  // Which copy this is, never a credential: the token goes in the first message, below.
  const url = `ws://127.0.0.1:${port}/wake?host=${globalThis.__cosBrowserWorker ? 'cos' : 'browser'}`;
  if (wakeSocket?.url === url && wakeSocket.readyState <= 1) return;
  closeWakeSocket();
  const connection = new WebSocket(url);
  wakeSocket = connection;
  connection.onopen = () => {
    if (wakeSocket !== connection || !token || disconnected) { connection.close(); return; }
    // Pairing credentials never enter a URL, content script or page.
    connection.send(token);
  };
  connection.onmessage = (event) => {
    if (wakeSocket !== connection) return;
    if (event.data === 'ping') connection.send('pong');
    else if (event.data === 'browser-control') void pumpBrowserControl().catch(() => undefined);
    else if (event.data === 'wake') {
      void pumpBrowserControl().catch(() => undefined);
      void maintain(true).catch(() => undefined);
    } else if (event.data === 'activity') {
      void notifyActivityTabs(null).catch(() => undefined);
    } else if (typeof event.data === 'string' && event.data.startsWith('activity:')) {
      void notifyActivityTabs(event.data.slice('activity:'.length)).catch(() => undefined);
    }
  };
  connection.onerror = () => connection.close();
  connection.onclose = () => {
    if (wakeSocket === connection) {
      wakeSocket = null;
      resetActivityWakeLimiter();
      void activeTabs?.revoke().catch(() => undefined);
    }
  };
  // Existing startup/maintenance reconnects after app/browser restart. No retry timer.
}
async function applyRequestedBrowserPreferences(request) {
  if (!request || !/^[a-f0-9-]{36}$/i.test(request.nonce) || !Number.isFinite(request.expiresAt) ||
      request.expiresAt <= Date.now() || request.expiresAt > Date.now() + 70000 || !request.patch ||
      Object.keys(request.patch).some(key => !['overwrite', 'durations'].includes(key) || typeof request.patch[key] !== 'boolean')) return;
  const key = 'browserPreferenceReceipt';
  const stored = await chrome.storage.session.get(key);
  let receipt = stored[key];
  if (!receipt || receipt.nonce !== request.nonce) {
    // Reserve before the write: a worker crash must not replay an ambiguous change
    // over a newer popup choice. Report uncertainty through this same request.
    receipt = { nonce: request.nonce, values: null, error: 'The previous preference write was not confirmed. Refresh before changing it again.' };
    await chrome.storage.session.set({ [key]: receipt });
    try {
      const patch = {};
      if (typeof request.patch.overwrite === 'boolean') patch.renderStreamEnabled = request.patch.overwrite;
      if (typeof request.patch.durations === 'boolean') patch.showStreamTimes = request.patch.durations;
      if (Object.keys(patch).length) await chrome.storage.local.set(patch);
      const actual = await chrome.storage.local.get(['renderStreamEnabled', 'showStreamTimes']);
      receipt = { nonce: request.nonce, values: { overwrite: actual.renderStreamEnabled !== false, durations: actual.showStreamTimes === true } };
      await chrome.storage.session.set({ [key]: receipt });
      if (request.patch.overwrite === true) await HANDLERS.overwriteNow();
    } catch {
      receipt = { nonce: request.nonce, values: null, error: 'The extension could not confirm its saved preferences. Refresh before retrying.' };
      await chrome.storage.session.set({ [key]: receipt });
    }
  }
  await call('/browser/preferences', { method: 'POST', body: JSON.stringify(receipt) });
}

/** A marked start page this old, for a message or command the app no longer lists, is left over. */
const LEFTOVER_OPENING_MS = 5 * 60_000;
/**
 * Closes a start page this extension opened for a new chat's first message, or for a worker or
 * handoff command, once the app no longer lists that message or command at all. The cancel path
 * closes a message's page through its own entry, but a claim that outlived a change of ChatGPT
 * browser and an app restart left one on ChatGPT's start page for 13 hours, and a worker that
 * failed before its first message left its page behind (2.1.41 bug hunt). Only an old, inactive,
 * unpinned page closes, and only when the page proves it untouched: its own marker, no chat,
 * nothing typed, attached or sent.
 */
async function closeLeftoverOpenings(tabs, listed, handed, liveCommands = null) {
  for (const tab of tabs) {
    if (!Number.isInteger(tab.id) || tab.pinned || tab.active || tab.pendingUrl || conversationFromUrl(tab.url)) continue;
    if (!Number.isFinite(tab.lastAccessed) || Date.now() - tab.lastAccessed < LEFTOVER_OPENING_MS) continue;
    let id = null, command = null;
    try {
      const url = new URL(tab.url || '');
      if (url.origin !== 'https://chatgpt.com') continue;
      const hash = new URLSearchParams(url.hash.slice(1));
      id = url.searchParams.get('cos-input') || hash.get('cos-input');
      command = url.searchParams.get('clf') || hash.get('clf');
    } catch { continue; }
    const leftoverInput = !!id && /^[a-f0-9-]{36}$/i.test(id) && !listed.has(id) && !handed.has(id);
    // A command page closes only against the app's own command list, never by its absence.
    const leftoverCommand = !id && !!command && /^[a-f0-9]{8,64}$/i.test(command) && liveCommands !== null && !liveCommands.has(command);
    if (!leftoverInput && !leftoverCommand) continue;
    const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
    if (!ownsDocument(source)) continue;
    try {
      const proof = await tabReply(tab.id, leftoverInput ? { type: 'clf-close-cancelled-opening', id } : { type: 'clf-close-cancelled-opening', command },
        { documentId: source.documentId });
      const current = await chrome.tabs.get(tab.id);
      if (proof?.safe === true && ownsDocument(source) && current && !current.pinned && !current.active &&
          !current.pendingUrl && current.url === tab.url) await chrome.tabs.remove(tab.id);
    } catch { /* only the exact, still-owned, untouched start page closes */ }
  }
}

/** Retire idle app-owned documents and redundant copies, preserving exact unsent drafts. */

async function pruneManagedTabs(tabs, policy, protectedChats, closable) {
  const retired = new Set((Array.isArray(policy.retiredConversations) ? policy.retiredConversations : []).map(cleanConversationId).filter(Boolean));
  const managed = new Set((Array.isArray(policy.managedConversations) ? policy.managedConversations : []).map(cleanConversationId).filter(Boolean));
  for (const id of closable) managed.add(id);
  const owned = tab => managed.has(conversationForTab(tab));
  // Keep the selected/recent copy. The oldest surplus goes first, independent of query order.
  const ordered = [...tabs].sort((a, b) => Number(b.active === true) - Number(a.active === true) || (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.id - b.id);
  const keeper = new Map();
  for (const tab of ordered) if (owned(tab) && !keeper.has(conversationForTab(tab))) keeper.set(conversationForTab(tab), tab.id);
  const activity = policy.conversationActivityAt || {};
  // Order by model work. Recent user access separately vetoes ordinary idle closure;
  // reading an old chat must not make its model work look active or change reuse policy.
  // Chats the person chose to have closed after a longer quiet time (#2303) keep a page they
  // read within that time, not only within the app-owned five minutes.
  const userIdle = new Set((Array.isArray(policy.userIdleConversations) ? policy.userIdleConversations : []).map(cleanConversationId).filter(Boolean));
  const userIdleAfterMs = Number.isFinite(policy.userIdleCloseAfterMs) && policy.userIdleCloseAfterMs > 0 ? policy.userIdleCloseAfterMs : 0;
  const reading = tab => {
    if (tab.active) return true;
    const age = Date.now() - tab.lastAccessed;
    const veto = Math.max(Number.isFinite(policy.idleCloseAfterMs) ? policy.idleCloseAfterMs : 0,
      userIdle.has(conversationForTab(tab)) ? userIdleAfterMs : 0);
    return Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 && age >= 0 && veto > 0 && age < veto;
  };
  const candidates = ordered.filter(owned).sort((a, b) =>
    Number(keeper.get(conversationForTab(b)) !== b.id) - Number(keeper.get(conversationForTab(a)) !== a.id) ||
    (activity[conversationForTab(a)] || 0) - (activity[conversationForTab(b)] || 0) || a.id - b.id);
  let remaining = [...tabs];
  for (const tab of candidates) {
    const conversationId = conversationForTab(tab);
    if (!Number.isInteger(tab.id) || tab.pinned) continue;
    const duplicate = keeper.get(conversationId) !== tab.id && remaining.some(other => other.id !== tab.id && conversationForTab(other) === conversationId);
    if (protectedChats.has(conversationId)) continue;
    // App policy can release an idle page without retiring its durable worker/chat.
    // Keep a selected or recently read page; terminal/duplicate cleanup keeps its own rules.
    if (!duplicate && !retired.has(conversationId) && !closable.has(conversationId)) continue;
    const idlePage = !duplicate && !retired.has(conversationId);
    if (idlePage && reading(tab)) continue;
    const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
    if (!ownsDocument(source) || journalCountForConversation(conversationId) > 0) continue;
    const cancelledClaims = (Array.isArray(policy.cancelledDecisionClaims) ? policy.cancelledDecisionClaims : [])
      .filter(claim => claim.conversationId === conversationId);
    const cancelledDecisions = cancelledClaims.filter(claim => claim.owner === `${source.tab}:${source.documentId}:${source.navigationEpoch}`);
    // Cancellation names a document, not every future tab that happens to reopen its chat.
    if (cancelledClaims.length && !cancelledDecisions.length) continue;
    try {
      const current = await chrome.tabs.get(tab.id);
      if (current.pinned || (idlePage && reading(current)) || conversationFromUrl(current.url) !== conversationId || current.pendingUrl) continue;

      const proof = await tabReply(tab.id, { type: 'clf-tab-close-check', conversationId,
        ...(cancelledDecisions.length ? { cancelledDecisions } : {}) }, { documentId: source.documentId });
      if (proof?.safe !== true || proof.conversationId !== conversationId || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source)) continue;
      // Tidying is this extension's decision, not the user's: report it as such, so the app does
      // not pause the chat's recovery as if its owner had closed it (2026-09-26: a stopped prime
      // was pruned four times and each close read as "closed deliberately", which blocked its
      // automatic restart for good).
      // Queue onRemoved behind the actual API result (the Internal host may emit it
      // before remove resolves). An attempted/rejected removal is not origin proof.
      const removed = await serializeTab(tab.id, async () => {
        const latest = await chrome.tabs.get(tab.id);
        if (latest.pinned || (idlePage && reading(latest)) || latest.pendingUrl || conversationFromUrl(latest.url) !== conversationId || !ownsDocument(source) || journalCountForConversation(conversationId) > 0) return false;
        await chrome.tabs.remove(tab.id);
        tabRemovals[String(tab.id)] = { ...source, conversationId };
        tabRemovals = Object.fromEntries(Object.entries(tabRemovals).slice(-1000));
        await persistLive();
        return true;
      });
      if (removed) remaining = remaining.filter(other => other.id !== tab.id);
    } catch { /* Missing document, navigation or unreadable draft state is not close permission. */ }
  }
  return remaining;
}

/**
 * Pairs a worker that has no token yet, unless the user disconnected it on purpose.
 *
 * Nothing else pairs on its own: `/pair` used to run only from the popup or from a request a
 * ChatGPT page triggered. A freshly loaded extension (new id, empty storage) therefore stayed
 * unpaired until someone opened the popup (#568). Once paired, the open ChatGPT pages get their
 * recorders back, since they had nothing to report to until now.
 */
async function ensurePaired() {
  if (token !== null || disconnected) return false;
  const result = await provision();
  if (!result || !result.ok) return false;
  // Attach the wake channel now rather than on the next 30-second maintenance pass.
  try { connectWakeSocket(); } catch { /* The next maintenance pass attaches it. */ }
  await restoreOpenChatgptTabs().catch(() => undefined);
  return true;
}

function maintain(woken = false) {
  // Alarm, observation-drain and startup can arrive while tabs.create is awaiting Chrome.
  // Share the whole scan/create pass so one outbox UUID cannot acquire two tabs before ACK.
  if (maintenanceFlight) { maintenanceAgain ||= woken; return maintenanceFlight; }
  maintenanceFlight = (async () => {
    do { maintenanceAgain = false; await maintainOnce(); } while (maintenanceAgain);
  })().finally(() => { maintenanceFlight = null; });
  return maintenanceFlight;
}

/**
 * Reloads this extension into the newer build the app ships, when nothing would be cut off.
 *
 * Chrome keeps running the old service worker after the folder changes, so an app update used to
 * leave every user on the old extension until they found Reload in chrome://extensions. The app
 * now offers the newer build in `/status`; this waits until the app runs no tool call, no input
 * or command is in flight and every ChatGPT page answers that it is idle, then has the app update
 * the folder and reloads at once. `onInstalled` re-injects the open ChatGPT tabs afterwards.
 * One attempt per (running build, offered build): an extension loaded from some other folder
 * would come back as the same old build, and must not reload again and again.
 */
/**
 * The extension follows the app it is paired with.
 *
 * Its texts use the app's interface language (i18n.js reads `appLanguage`), not Chrome's. And a
 * reinstalled extension, whose new id starts with empty storage, takes back the preferences the
 * app kept for it; values stored here always win over the app's copy.
 */
const APP_LANGUAGE_KEY = 'appLanguage';
const APP_LANGUAGES = new Set(['en', 'de', 'es', 'fr', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'ja', 'ko', 'zh-CN', 'zh-TW']);
/*
 * 2026-10-30: the extension in one Chrome never stored the app's language in weeks (the same build
 * stored it at once elsewhere) and showed Chrome's language until its worker restarted. Nothing said
 * why: a storage read that never answers, or a refused write, was swallowed. So the read is bounded,
 * the language is written once per worker and again on a change rather than trusted to the stored copy,
 * and the outcome is kept for the diagnostics report (`appLanguageState`).
 */
const FOLLOW_READ_MS = 5_000;
let appLanguageApplied = null;
let appLanguageError = null;
/** A write that failed or timed out may still land later, so the next status writes again (CodeRabbit on #1940). */
let appLanguageUnconfirmed = false;
function appLanguageState() {
  return { applied: appLanguageApplied, error: appLanguageError };
}
/** A storage call that gives up after FOLLOW_READ_MS instead of waiting for good. */
async function boundedStorage(call, what) {
  let timer = null;
  try {
    return await Promise.race([
      call,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`storage ${what} did not answer within ${FOLLOW_READ_MS / 1000} s`)), FOLLOW_READ_MS); })
    ]);
  } finally { clearTimeout(timer); }
}
function boundedStorageGet(keys) {
  return boundedStorage(chrome.storage.local.get(keys), 'read');
}
// Statuses are applied one at a time, so a slow older read can never write its language after a
// newer one. While one runs, only the newest waiting status is kept: a burst of statuses must not
// queue a read each and hold a newer language back (CodeRabbit on #1940). A status without a
// language or kept preferences keeps the waiting one's.
let followWaiting = null;
let followRunning = null;
function followApp(data) {
  followWaiting = {
    language: data?.language ?? followWaiting?.language,
    browserPreferences: data?.browserPreferences ?? followWaiting?.browserPreferences
  };
  followRunning ??= (async () => {
    try {
      while (followWaiting) {
        const next = followWaiting;
        followWaiting = null;
        await followAppNow(next).catch(() => undefined);
      }
    } finally { followRunning = null; }
  })();
  return followRunning;
}
/**
 * Settles once no status is being applied, at most after two bounded storage calls and a little: a
 * diagnostics snapshot read just after a language change otherwise saw the old stored language,
 * and the app logged a mismatch that was not one (CodeRabbit on #1940).
 */
function followSettled() {
  let timer = null;
  return Promise.race([followRunning ?? Promise.resolve(), new Promise(resolve => { timer = setTimeout(resolve, 2 * FOLLOW_READ_MS + 1_000); })])
    .catch(() => undefined).finally(() => clearTimeout(timer));
}
async function followAppNow(data) {
  const language = APP_LANGUAGES.has(data?.language) ? data.language : null;
  const kept = data?.browserPreferences;
  const keptValid = kept && typeof kept.overwrite === 'boolean' && typeof kept.durations === 'boolean';
  if ((!language || (language === appLanguageApplied && !appLanguageUnconfirmed)) && !keptValid) return;
  let readFailed = null;
  const stored = await boundedStorageGet([APP_LANGUAGE_KEY, RENDER_STREAM_KEY, SHOW_TIMES_KEY])
    .catch(error => { readFailed = String(error?.message || error).slice(0, 200); return null; });
  const patch = {};
  // Unread storage still gets the language: it is the app's, not a preference the person set here.
  if (language && (language !== appLanguageApplied || appLanguageUnconfirmed) && (!stored || stored[APP_LANGUAGE_KEY] !== language)) patch[APP_LANGUAGE_KEY] = language;
  // Kept preferences only fill an extension that provably has none, so they need the read.
  if (keptValid && stored && !(RENDER_STREAM_KEY in stored) && !(SHOW_TIMES_KEY in stored)) {
    patch[RENDER_STREAM_KEY] = kept.overwrite;
    patch[SHOW_TIMES_KEY] = kept.durations;
  }
  // The worker takes the app's language at once, whatever storage does: a page that asks
  // (`i18n_catalog` with `current`) gets it even while the write below fails (CodeRabbit on #1940).
  // A failed write stays unconfirmed, so the next status writes again.
  if (language) appLanguageApplied = language;
  try {
    // A write that never answers is bounded too: it must not hold every later status (CodeRabbit on #1940).
    if (Object.keys(patch).length) await boundedStorage(chrome.storage.local.set(patch), 'write');
    if (language) appLanguageApplied = language;
    // Confirmed only by writing the language, or by reading it already stored: a status with kept
    // preferences alone proves nothing about it (CodeRabbit on #1940).
    if (patch[APP_LANGUAGE_KEY] || (language && stored?.[APP_LANGUAGE_KEY] === language)) appLanguageUnconfirmed = false;
    // An unconfirmed language keeps the error that left it unsaved (CodeRabbit on #1940).
    if (!appLanguageUnconfirmed) appLanguageError = readFailed;
  } catch (error) {
    if (patch[APP_LANGUAGE_KEY]) appLanguageUnconfirmed = true;
    // A failed preferences-only write does not replace the reason the language is still unsaved (CodeRabbit on #1940).
    if (patch[APP_LANGUAGE_KEY] || !appLanguageUnconfirmed) appLanguageError = String(error?.message || error).slice(0, 200);
  }
}

/**
 * The popup paints with the app's colors and theme (the app's extension-appearance.ts sends them with
 * every status). Stored when they change, so a popup opened while the app is closed keeps the last look.
 */
const APP_APPEARANCE_KEY = 'appAppearance';
const APPEARANCE_THEMES = new Set(['light', 'dark', 'system']);
// Every color the app sends (main/extension-appearance.ts); a palette missing one is no palette.
const APPEARANCE_TOKENS = ['--page', '--card', '--ink', '--soft', '--faint', '--line', '--edge', '--hover', '--track',
  '--accent', '--accent-wash', '--accent-fill', '--on-accent', '--knob-off', '--knob-on', '--green', '--green-wash',
  '--red', '--red-wash'];
let appAppearanceApplied = null;
let appAppearanceWriting = null;
let appAppearancePending = null;
function validAppearanceTokens(tokens) {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return false;
  const entries = Object.entries(tokens);
  return entries.length > 0 && entries.length <= 40 && entries.every(([name, value]) => /^--[a-z-]{2,30}$/.test(name) && /^#[0-9a-f]{6}$/i.test(value)) &&
    APPEARANCE_TOKENS.every(name => Object.hasOwn(tokens, name));
}
function followAppearance(value) {
  if (!value || !APPEARANCE_THEMES.has(value.theme) || !validAppearanceTokens(value.light) || !validAppearanceTokens(value.dark)) return;
  writeAppearance(JSON.stringify({ theme: value.theme, light: value.light, dark: value.dark }));
}
function writeAppearance(json) {
  // One write at a time. Colors that arrive meanwhile wait, and only the newest of them is written
  // after it: a theme changed during a slow write is not lost if no status follows.
  if (appAppearanceWriting) { appAppearancePending = json; return; }
  appAppearancePending = null;
  if (json === appAppearanceApplied) return;
  appAppearanceWriting = boundedStorage(chrome.storage.local.set({ [APP_APPEARANCE_KEY]: JSON.parse(json) }), 'write')
    .then(() => { appAppearanceApplied = json; })
    // A write that failed or timed out may still land later: nothing is known to be stored, so the
    // next colors are written even when they equal the last ones written (CodeRabbit on #2013).
    .catch(() => { appAppearanceApplied = null; })
    .finally(() => {
      appAppearanceWriting = null;
      if (appAppearancePending) writeAppearance(appAppearancePending);
    });
}

/**
 * "Open in ChatGPT" from the app, shown in this browser: the chat's tab if it has one, else a new
 * one. The app asks here rather than the OS, which can pick another browser or account (#882).
 */
/** Exports this worker has already handed to a page, so the next /status does not hand them out twice. */
const imageExportsInFlight = new Set();
/** How long a page may take to fetch and encode one original image. */
const IMAGE_EXPORT_PAGE_MS = 45_000;

/**
 * A generated image's original for the app's image export (#889): the tab showing the chat fetches
 * the image its own page shows, and this worker posts the bytes, or the page's refusal, to the app.
 */
async function runImageExports(jobs) {
  if (!Array.isArray(jobs)) return;
  for (const job of jobs.slice(0, 4)) {
    const nonce = typeof job?.nonce === 'string' && /^[0-9a-f-]{36}$/i.test(job.nonce) ? job.nonce : null;
    const conversationId = cleanConversationId(job?.conversationId);
    const messageId = typeof job?.messageId === 'string' ? job.messageId.slice(0, 200) : '';
    const assetId = typeof job?.assetId === 'string' ? job.assetId.slice(0, 200) : '';
    if (!nonce || !conversationId || !messageId || !assetId || imageExportsInFlight.has(nonce)) continue;
    imageExportsInFlight.add(nonce);
    void (async () => {
      let answer = null;
      try {
        const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
        const [tab] = tabs.filter(candidate => conversationForTab(candidate) === conversationId).sort((a, b) => a.id - b.id);
        answer = tab
          ? await tabReply(tab.id, { type: 'clf-image-export', conversationId, messageId, assetId }, undefined, IMAGE_EXPORT_PAGE_MS)
          : { error: 'not_open' };
      } catch { answer = null; }
      const body = answer && typeof answer.data === 'string'
        ? { nonce, data: answer.data }
        : { nonce, error: typeof answer?.error === 'string' ? answer.error.slice(0, 40) : 'not_rendered' };
      await call('/image-export', { method: 'POST', body: JSON.stringify(body) });
    })().catch(() => undefined).finally(() => setTimeout(() => imageExportsInFlight.delete(nonce), 120_000));
  }
}

/**
 * Keeps the app's grouped pages from being paused (#128).
 *
 * Chrome freezes the tabs of a collapsed tab group within seconds, and a frozen page neither
 * sends nor records. A page told to keep awake holds a Web Lock, which Chrome's freezing rules
 * exempt. This pass tells each ChatGPT page in the app's group to hold it and each page that
 * left the group (or a placement switched back to the window) to let go, once per document.
 * A page Chrome froze before it could take the lock cannot hear anything, so the group is opened
 * for it (which unfreezes it); once every grouped page holds its lock, a group opened that way
 * is collapsed again unless the user is reading one of its tabs.
 */
let keepAwakeTabs = null;
let groupOpenedForWake = null;
async function keepAwakeState() {
  if (!keepAwakeTabs) {
    const stored = (await chrome.storage.session.get('keepAwakeTabs')).keepAwakeTabs;
    keepAwakeTabs = stored && typeof stored === 'object' ? stored : {};
  }
  return keepAwakeTabs;
}
async function noteKeepAwake(tabId, documentId, on) {
  const told = await keepAwakeState();
  if (on) told[String(tabId)] = documentId;
  else delete told[String(tabId)];
  await chrome.storage.session.set({ keepAwakeTabs: told });
}
async function syncKeepAwake(tabs, everyTab = true) {
  const told = await keepAwakeState();
  const group = groupsAvailable() ? await storedBackgroundGroup() : null;
  let waiting = false;
  for (const tab of tabs) {
    if (!Number.isInteger(tab?.id)) continue;
    const key = String(tab.id);
    const documentId = tabDocuments[key];
    const want = Boolean(group) && tab.groupId === group.id;
    if (want && (!documentId || told[key] !== documentId)) {
      if (tab.frozen === true || !documentId) {
        waiting = true;
        if (tab.frozen === true && group.collapsed === true && groupOpenedForWake === null) {
          await chrome.tabGroups.update(group.id, { collapsed: false }).then(() => { groupOpenedForWake = group.id; }, () => undefined);
        }
        continue;
      }
      const reply = await tabReply(tab.id, { type: 'clf-keep-awake', on: true }, { documentId });
      if (reply?.ok === true) await noteKeepAwake(tab.id, documentId, true);
      else waiting = true;
    } else if (!want && told[key] !== undefined) {
      if (documentId && told[key] === documentId) await tabReply(tab.id, { type: 'clf-keep-awake', on: false }, { documentId });
      await noteKeepAwake(tab.id, null, false);
    }
  }
  if (everyTab) {
    for (const key of Object.keys(told)) if (!tabs.some(tab => String(tab.id) === key)) await noteKeepAwake(key, null, false);
  }
  if (everyTab && groupOpenedForWake !== null && !waiting) {
    const id = groupOpenedForWake;
    groupOpenedForWake = null;
    if (group?.id === id && !tabs.some(tab => tab.groupId === id && tab.active === true)) {
      await chrome.tabGroups.update(id, { collapsed: true }).catch(() => undefined);
    }
  }
}

async function revealChats(ids) {
  if (!Array.isArray(ids)) return;
  for (const raw of ids.slice(0, 5)) {
    const conversationId = cleanConversationId(raw);
    if (!conversationId) continue;
    try {
      const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
      const [tab] = tabs.filter(candidate => conversationForTab(candidate) === conversationId).sort((a, b) => a.id - b.id);
      const shown = tab
        ? await chrome.tabs.update(tab.id, { active: true })
        : await createUserWindowTab(`https://chatgpt.com/c/${conversationId}`, true);
      const windowId = shown?.windowId ?? tab?.windowId;
      if (!Number.isInteger(windowId)) throw new Error('no window');
      // A worker tab can sit in the app's minimized background window; the user asked to see it.
      const window = await chrome.windows.get(windowId).catch(() => null);
      await chrome.windows.update(windowId, window?.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true });
    } catch {
      // Taking the chat is not showing it: say so, so the app does not count it as shown (CodeRabbit on #2027).
      await call('/reveal/failed', { method: 'POST', body: JSON.stringify({ conversationId }) }).catch(() => undefined);
    }
  }
}

/**
 * The chat selected in the app becomes the selected tab of the app's Background chats window
 * (#1249). Selecting a tab never focuses its window, and nothing is opened or moved: a chat
 * without a tab there, or a tab in the user's own windows, is left as it is.
 */
async function followChat(raw) {
  // #128: in tab-group mode a selection in the app never changes the user's window.
  if (backgroundPlacement === 'group') return;
  const conversationId = cleanConversationId(raw);
  if (!conversationId) return;
  const window = await storedBackgroundWindow();
  if (!Number.isInteger(window?.id)) return;
  const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS, windowId: window.id });
  const [tab] = tabs.filter(candidate => candidate.windowId === window.id && conversationForTab(candidate) === conversationId)
    .sort((a, b) => a.id - b.id);
  if (tab && !tab.active) await chrome.tabs.update(tab.id, { active: true });
}

let extensionReloadPending = false;
/**
 * Why an offered extension update has not happened yet, reported with the next `/status` so the
 * app can log it once. Without it, an update that never ran left no trace anywhere: on 2026-10-03
 * an idle browser kept the old build after the app updated, and nothing said which check held it.
 */
let extensionUpdateHold = null;
/**
 * Firefox runs the signed add-on installed from its .xpi and updates it through its own update
 * manifest; the folder the app keeps for Chromium is not what Firefox loads, so reloading would
 * only reload the same build. `runtime.getBrowserInfo` exists only in Firefox.
 */
function updatedByBrowser() {
  return typeof chrome.runtime.getBrowserInfo === 'function';
}

/** How long an offered update waits only for answering ChatGPT pages before it goes ahead anyway. */
const CHAT_BUSY_UPDATE_AFTER_MS = 30 * 60_000;
/** Since when this update attempt has waited for answering pages, kept across worker restarts. */
let chatBusySince = null;
async function chatBusyWait(attempt) {
  const key = 'extensionUpdateBusySince';
  if (!chatBusySince) {
    const stored = await chrome.storage.session?.get?.(key).catch(() => null);
    const saved = stored?.[key];
    if (saved && saved.attempt === attempt && Number.isFinite(saved.at)) chatBusySince = saved;
  }
  if (!chatBusySince || chatBusySince.attempt !== attempt) {
    chatBusySince = { attempt, at: Date.now() };
    await chrome.storage.session?.set?.({ [key]: chatBusySince }).catch(() => undefined);
  }
  return Math.max(0, Date.now() - chatBusySince.at);
}

async function reloadForExtensionUpdate(offer, liveOpenings, liveCommands, liveSending = null) {
  if (extensionReloadPending) return;
  if (updatedByBrowser()) { extensionUpdateHold = offer ? 'browser-updates-itself' : null; return; }
  if (!offer || typeof offer.build !== 'string' || !/^[0-9a-f]{12}$/.test(offer.build)) { extensionUpdateHold = null; return; }
  await workerStampReady;
  if (!workerStampValue || workerStampValue === offer.build) { extensionUpdateHold = null; return; }
  // A chat with an agent or an active Goal is usually just waiting; only running work counts.
  if (offer.busy !== false) { extensionUpdateHold = 'app-busy'; return; }
  // Only a message being sent holds the update: one the browser claimed, or one whose tab this browser is
  // still preparing. A message that only waits in the queue (a blocked chat can keep one for hours) is
  // offered again after the reload. An app that does not list the ones being sent keeps the old rule.
  // A tab only kept for a message (`ready`, the send check holding it) prepares nothing (CodeRabbit).
  const sending = liveSending
    ? liveSending.size > 0 || [...liveOpenings].some(id => ['opening', 'preparing'].includes(inputOpenings[id]?.stage))
    : liveOpenings.size > 0;
  if (sending) { extensionUpdateHold = 'sending'; return; }
  if (liveCommands.size) { extensionUpdateHold = 'commands'; return; }
  const attempt = `${workerStampValue}>${offer.build}`;
  if ((await chrome.storage.local.get('extensionReloadAttempt')).extensionReloadAttempt === attempt) { extensionUpdateHold = 'already-tried'; return; }
  let busyFor = 0;
  for (const tab of await chrome.tabs.query({ url: CHATGPT_TAB_URLS })) {
    if (!Number.isInteger(tab.id) || tab.discarded === true) continue;
    const ping = await tabReply(tab.id, { type: 'clf-recorder-ping' }).catch(() => null);
    // A page that cannot answer has nothing running here. One that answers without `busy` runs an
    // older recorder that cannot say, so it is treated as busy.
    if (ping && ping.busy !== false) {
      // Long Goal and Loop chats answer almost without a pause, so an update that waits for every
      // page to be idle could wait for days (2026-10-31, the maintainer's Mac). After waiting this
      // long only for answering pages, it goes ahead at a moment when no tool call runs and nothing
      // is being sent: the reload re-injects the pages, and the app recovers an answer in progress.
      busyFor = await chatBusyWait(attempt);
      if (busyFor < CHAT_BUSY_UPDATE_AFTER_MS) { extensionUpdateHold = 'chat-busy'; return; }
      break;
    }
  }
  extensionReloadPending = true;
  let reloading = false;
  try {
    const prepared = await call('/extension/update', { method: 'POST',
      body: JSON.stringify(busyFor ? { pastBusyChatsMs: busyFor } : {}) });
    // The app saw a message go out since the last status: that holds the update, as one listed would.
    if (prepared.ok && prepared.data?.hold === 'sending') { extensionUpdateHold = 'sending'; return; }
    // A tool call started after the last status: the app holds the update at the last moment too.
    if (prepared.ok && prepared.data?.hold === 'app-busy') { extensionUpdateHold = 'app-busy'; return; }
    if (!prepared.ok || prepared.data?.ready !== true || prepared.data.build !== offer.build) { extensionUpdateHold = 'folder-not-ready'; return; }
    extensionUpdateHold = null;
    await chrome.storage.local.set({ extensionReloadAttempt: attempt });
    if (typeof clearDesktopInputRetries === 'function') clearDesktopInputRetries();
    reloading = true;
    chrome.runtime.reload();
  } finally {
    extensionReloadPending = false;
    if (!reloading && typeof resumeDeferredDesktopInputRetries === 'function') resumeDeferredDesktopInputRetries();
  }
}

let webChatRenameOwner = null;

async function matchingWebChatTabs(conversationId) {
  return (await chrome.tabs.query({ url: CHATGPT_TAB_URLS })).filter(tab =>
    Number.isInteger(tab.id) && !tab.incognito && conversationFromUrl(tab.url) === conversationId);
}

function readyWebChatTitleTab(tab) {
  return tab && !tab.pendingUrl && !tab.discarded && !tab.frozen && tab.status === 'complete';
}

async function checkWebChatTitle(request) {
  const id = request?.id;
  const conversationId = cleanConversationId(request?.conversationId);
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id) || !conversationId) return;
  const intent = connectionEpoch;
  let title = null;
  let accountKey;
  let reason = 'no-matching-tab';
  try {
    const tabs = await matchingWebChatTabs(conversationId);
    const [tab] = tabs;
    if (tabs.length > 1) {
      reason = 'multiple-matching-tabs';
    } else if (tab && !readyWebChatTitleTab(tab)) {
      reason = 'tab-unavailable';
    } else if (tab) {
      const documentId = tabDocuments[String(tab.id)];
      const source = { tab: tab.id, documentId, navigationEpoch: tabEpochs[String(tab.id)] };
      reason = 'document-unregistered';
      if (ownsDocument(source)) {
        if (request.rename) webChatRenameOwner = { id, conversationId, source, intent };
        let answer;
        try {
          answer = await tabReply(tab.id, request.rename
            ? { type: 'clf-rename-web-chat', id, conversationId, ...request.rename }
            : { type: 'clf-check-web-chat-title', conversationId, ...(request.accountProof ? { accountProof: true } : {}) },
          { documentId }, request.rename ? 9000 : 3000);
        } finally {
          if (request.rename && webChatRenameOwner?.id === id) webChatRenameOwner = null;
        }
        const currentTabs = await matchingWebChatTabs(conversationId);
        const [current] = currentTabs;
        reason = 'document-changed';
        if (currentTabs.length === 1 && readyWebChatTitleTab(current) && current.id === tab.id && current.url === tab.url &&
            ownsDocument(source)) {
          reason = answer ? 'title-unconfirmed' : 'page-unresponsive';
          if (typeof answer?.title === 'string' && answer.title.length <= 200) title = answer.title.trim() || null;
          if ((request.accountProof || request.rename) && ['account-unconfirmed', 'account-mismatch', 'workspace-chat'].includes(answer?.reason))
            reason = answer.reason;
          if (request.accountProof) {
            if (typeof answer?.accountKey === 'string' && /^[a-f0-9]{64}$/.test(answer.accountKey)) accountKey = answer.accountKey;
            else title = null;
          }
          if (request.rename && ['title-changed', 'native-rename-unavailable', 'native-rename-unconfirmed', 'rename-canceled',
            'native-trigger-unavailable', 'native-menu-unavailable', 'native-editor-unavailable', 'native-input-rejected'].includes(answer?.reason)) {
            reason = answer.reason;
          }
        }
      }
    }
  } catch { reason = 'browser-error'; }
  if (intent !== connectionEpoch || !token || disconnected) return;
  await call('/browser/web-chat-title', { method: 'POST', body: JSON.stringify({
    id, conversationId, title, ...(title === null ? { reason } : accountKey ? { accountKey } : {})
  }) });
}

async function maintainOnce() {
  // The app decides whether there is recovery work; a worker holding no tabs is not a worker
  // with nothing to do, it is the one that has to open the chat the app is owed.
  if (token === null) {
    await renderingLeases(() => activeTabs?.revoke());
    if (!(await ensurePaired().catch(() => false)) || token === null) return;
  }
  const intent = connectionEpoch;
  let observedTabs = [];
  try { observedTabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS }); } catch { /* Status/recovery still runs; no unobserved tab is pruned. */ }
  const openConversations = [...new Set(observedTabs.map(conversationForTab).filter(Boolean))];
  // Observe login in an existing regular-profile page; extension pairing alone is not login.
  const loginTab = observedTabs.find(tab => !tab.incognito && !tab.discarded && !tab.frozen && tab.status !== 'loading' &&
    typeof tab.id === 'number' && typeof tabDocuments[String(tab.id)] === 'string' && signInStage(tab.url) === 'done');
  const loginEpoch = loginTab ? tabEpochs[String(loginTab.id)] : undefined;
  const loginDocument = loginTab ? tabDocuments[String(loginTab.id)] : undefined;
  const loginResult = !globalThis.__cosBrowserWorker && loginTab
    ? await chatGptSignedIn(loginTab.id).catch(() => null) : null;
  const chatGptSignedInState = loginTab && loginDocument && tabDocuments[String(loginTab.id)] === loginDocument &&
    tabEpochs[String(loginTab.id)] === loginEpoch ? loginResult : null;
  if (intent !== connectionEpoch || !token || disconnected) return;
  // A discarded or frozen tab still answers the query with its URL, but its page is gone or
  // suspended: nothing the app owes that chat — recording, input, a wake — can arrive until
  // it is reloaded, and no close or silence path will ever say so. Report the shells
  // separately so the app can tell "open" from "alive". (`frozen` exists on Chrome 132+;
  // older versions simply report undefined.)
  const stalledConversations = [...new Set(observedTabs
    .filter((tab) => tab && (tab.discarded === true || tab.frozen === true))
    .map(conversationForTab)
    .filter(Boolean))];
  // Without access to chatgpt.com no content script runs, so nothing on a page could ever answer:
  // a revoked Firefox permission, or Chrome's site access "On click". The app says so in Setup.
  const chatgptAccess = typeof chrome.permissions?.contains === 'function'
    ? await chrome.permissions.contains({ origins: ['https://chatgpt.com/*'] }).catch(() => undefined) : undefined;
  if (intent !== connectionEpoch || !token || disconnected) return;
  const reply = await call('/status', { method: 'POST', body: JSON.stringify({ openConversations, stalledConversations, canReveal: true, canExportImages: true,
    chatGptSignedIn: chatGptSignedInState, ...(typeof chatgptAccess === 'boolean' ? { chatgptAccess } : {}),
    ...(extensionUpdateHold ? { updateHold: extensionUpdateHold } : {}) }) });
  if (intent !== connectionEpoch || !token || disconnected) return;
  if (!reply.ok || !reply.data) { await renderingLeases(() => activeTabs?.revoke()); return; }
  await rememberBackgroundPlacement(reply.data.backgroundPlacement);
  const liveChats = new Set(Array.isArray(reply.data.nonDiscardableConversations) ? reply.data.nonDiscardableConversations : []);
  const liveOpenings = new Set(Array.isArray(reply.data.inputOpeningIds) ? reply.data.inputOpeningIds : []);
  const liveCommands = new Set(Array.isArray(reply.data.commandIds) ? reply.data.commandIds : []);
  const liveSending = Array.isArray(reply.data.inputSendingIds) ? new Set(reply.data.inputSendingIds) : null;
  void reloadForExtensionUpdate(reply.data.extensionUpdate, liveOpenings, liveCommands, liveSending).catch(() => undefined);
  void followApp(reply.data).catch(() => undefined);
  followAppearance(reply.data.appearance);
  void revealChats(reply.data.reveals).catch(() => undefined);
  void followChat(reply.data.follow).catch(() => undefined);
  void runImageExports(reply.data.imageExports).catch(() => undefined);
  if (reply.data.webChatTitleCheck) void checkWebChatTitle(reply.data.webChatTitleCheck).catch(() => undefined);
  // Only the app's own list of open messages may call a marked page left over; an older app sends none.
  if (Array.isArray(reply.data.inputOpeningIds)) void closeLeftoverOpenings(observedTabs, liveOpenings,
    new Set((Array.isArray(reply.data.inputs) ? reply.data.inputs : []).map(input => input?.id)),
    Array.isArray(reply.data.commandIds) ? liveCommands : null).catch(() => undefined);
  const renderingWanted = tab => {
    if (intent !== connectionEpoch || !token || disconnected) return false;
    if (liveChats.has(conversationForTab(tab))) return true;
    try {
      const url = new URL(tab.url);
      // A worker/resume owns a command before it owns a provider conversation.
      // Discard protection alone does not let a minimized page paint its editor.
      // Reuse the created-tab custody and the app's current command publication.
      const custody = discardProtectedTabs[String(tab.id)];
      const queryCommand = url.searchParams.get('clf'), hashCommand = new URLSearchParams(url.hash.slice(1)).get('clf');
      if (custody && custody !== true && liveCommands.has(custody.commandId) &&
          Date.now() >= custody.at && Date.now() - custody.at < COMMAND_TAB_PROTECTION_MS &&
          !Object.prototype.hasOwnProperty.call(terminalDocuments, String(tab.id)) &&
          (!custody.documentId || custody.documentId === tabDocuments[String(tab.id)])) {
        // Once the provider conversation is bound, its ordinary live-chat grant
        // takes over. A manual move to another chat cannot borrow this opening.
        const start = custody.url ? new URL(custody.url) : null;
        if (!conversationFromUrl(tab.url) && url.origin === 'https://chatgpt.com' &&
            url.pathname === (start?.pathname || '/') &&
            (!queryCommand || !hashCommand || queryCommand === hashCommand) &&
            (queryCommand || hashCommand) === custody.commandId) return true;
      }
      const id = url.searchParams.get('cos-input') || new URLSearchParams(url.hash.slice(1)).get('cos-input');
      if (liveOpenings.has(id) && inputOpenings[id]?.tab === tab.id) return true;
      // Reuse has no input marker until native New Chat/Work -> Chat finishes.
      // Its elected document owns that one transition, including the home render.
      return Object.entries(inputOpenings).some(([inputId, opening]) =>
        liveOpenings.has(inputId) && opening.stage === 'preparing' && opening.tab === tab.id &&
        opening.documentId === tabDocuments[String(tab.id)] &&
        !Object.prototype.hasOwnProperty.call(terminalDocuments, String(tab.id)) &&
        (tab.url === opening.url && tabEpochs[String(tab.id)] === opening.navigationEpoch ||
          conversationFromUrl(opening.url) && url.origin === 'https://chatgpt.com' && url.pathname === '/' && !id &&
          tabEpochs[String(tab.id)] >= opening.navigationEpoch && tabEpochs[String(tab.id)] <= opening.navigationEpoch + 1));
    } catch { return false; }
  };
  const refreshRendering = async (tabs) => {
    if (!activeTabs || intent !== connectionEpoch || !token || disconnected) return;
    tabs ||= await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    // Bounded, and never fatal to the pass: a lease is a debugger command to each background chat tab,
    // and one that never answered, or failed to release, kept every later pass from reaching its repairs
    // (2026-11-01: a Loop chat's repairs were handed out ten times and never claimed, twice).
    if (intent === connectionEpoch && token && !disconnected)
      await renderingLeases(() => activeTabs.set('policy', tabs.filter(renderingWanted), renderingWanted));
  };
  // Reuse the app's current work policy. Old history, pins and tab presence do not qualify.
  await refreshRendering(observedTabs);
  // Diagnostic page reads share one bounded flight and never delay recovery or input.
  publishCompanionDiagnostics();
  connectWakeSocket();
  void pumpBrowserControl().catch(() => undefined);
  // Quoted back exactly as they arrived. A token names the handout being answered, so that a
  // receipt this pass sends late cannot close a repair the app has since raised for a different
  // turn. An entry missing either half is not actionable and is dropped rather than guessed at.
  const repairs = (Array.isArray(reply.data.repairs) ? reply.data.repairs : [])
    .map((entry) => ({
      conversationId: cleanConversationId(entry && entry.conversationId),
      token: entry && typeof entry.token === 'string' ? entry.token : '',
      reason: typeof entry?.reason === 'string' ? entry.reason : '',
      requiresClaim: entry?.requiresClaim === true,
      continueFollows: entry?.continueFollows === true,
      suspended: entry?.reason === 'stalled',
      focus: Boolean(entry && entry.focus === true),
      // The app's own automatic sends in this chat, with their message ids (#2074): bounded, well-formed only.
      ...(Array.isArray(entry?.ownSent) ? { ownSent: entry.ownSent
        .filter((sent) => sent && typeof sent.text === 'string' && sent.text.length <= 100_000 &&
          typeof sent.messageId === 'string' && sent.messageId.length <= 200)
        .map((sent) => ({ text: sent.text, messageId: sent.messageId })).slice(0, 10) } : {})
    }))
    .filter((entry) => entry.conversationId && entry.token);
  // Fulfilling a due repair must not wait behind window layout, input preparation
  // or serial idle-tab probes. Keep the same single maintenance owner and receipt.
  await performBrowserRepairs(repairs, reply.data);
  // Reuse this maintenance scan/cadence; recorder repair must never delay owed actions.
  void restoreSilentRecorders(observedTabs, intent).catch(() => undefined);
  await applyRequestedBrowserPreferences(reply.data.browserPreferenceRequest);
  void offerStopTurns(reply.data.stopTurns, reply.data.background === true);
  const bounds = reply.data.browserWindowBounds;
  if (bounds && Number.isInteger(bounds.width) && bounds.width > 0 && bounds.width <= 800 &&
      Number.isInteger(bounds.height) && bounds.height > 0 && bounds.height <= 600) {
    backgroundWindowBounds = { width: bounds.width, height: bounds.height,
      ...(Number.isInteger(bounds.left) && Number.isInteger(bounds.top) ? { left: bounds.left, top: bounds.top } : {}) };
  }
  const backgroundReady = await reconcileBackgroundWindow(reply.data);
  await syncKeepAwake(observedTabs).catch(() => undefined);
  if (reply.data.placement) {
    await placeSuccessorChat(reply.data.placement, null);
    await refreshRendering();
  }
  inspectRequestedModels(reply.data.modelCatalogRequest);
  await rememberConnectorNames(reply.data.connectorNames);
  await rememberConnectorApps(reply.data.connectorApps);
  inspectRequestedPluginRefresh(reply.data.pluginRefreshRequests, reply.data.background === true, reply.data.browserOnly === true);
  void inspectProjectCreates(reply.data.projectCreateRequests);
  const repairConversations = new Set(repairs.map(entry => entry.conversationId));
  // Reloading the same document races its final input offer. Repair it now; the
  // still-durable app row is offered on the next status pass after the reload.
  const inputs = Array.isArray(reply.data.inputs)
    ? reply.data.inputs.filter(input => !repairConversations.has(cleanConversationId(input?.conversationId)))
    : reply.data.inputs;
  await deliverDesktopInputs(inputs, reply.data.background === true, reply.data.reusableConversations, reply.data.inputOpeningIds, refreshRendering);
  if (!backgroundReady) await reconcileBackgroundWindow(reply.data);
  const monitoring = reply.data.recoveryMonitoring === true;
  if (monitoring !== recoveryMonitoring) {
    recoveryMonitoring = monitoring;
    await persistLive().catch(() => undefined);
  }
  if (await acceptBrowserRevivals(reply.data)) await recoverDeferredRevivals();
  const nonDiscardable = new Set(
    (Array.isArray(reply.data.nonDiscardableConversations) ? reply.data.nonDiscardableConversations : [])
      .map(cleanConversationId)
      .filter(Boolean)
  );
  const protectionWork = nonDiscardable.size > 0 || Object.keys(discardProtectedTabs).length > 0;
  // Chats the app has finished with: compacted source chats and stopped worker chats beyond
  // the ones the prime is likely to come back to. Their tabs are memory and nothing else.
  const closable = new Set(
    (Array.isArray(reply.data.closableConversations) ? reply.data.closableConversations : [])
      .map(cleanConversationId)
      .filter((conversationId) => conversationId && !nonDiscardable.has(conversationId))
  );
  const managedWork = Array.isArray(reply.data.managedConversations) && reply.data.managedConversations.length > 0;
  if (!protectionWork && !managedWork && closable.size === 0 && repairs.length === 0) return clearRetryIfIdle();
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
  } catch {
    return;
  }
  // Include this pass's newly elected input tab. The outbox projection, not its old marker,
  // keeps the opening eligible until the conversation's normal activity grant takes over.
  await refreshRendering(tabs);
  tabs = await pruneManagedTabs(tabs, reply.data, nonDiscardable, closable);
  if (protectionWork) {
    let changed = false;
    for (const tab of tabs) {
      if (!Number.isInteger(tab && tab.id)) continue;
      const key = String(tab.id);
      const custody = discardProtectedTabs[key];
      const ours = Boolean(custody);
      const conversation = conversationForTab(tab);
      const carrying = custody && custody !== true && Array.isArray(reply.data.commandIds) &&
        reply.data.commandIds.includes(custody.commandId) && Date.now() >= custody.at &&
        Date.now() - custody.at < COMMAND_TAB_PROTECTION_MS &&
        (!custody.conversationId || custody.conversationId === conversation) &&
        (!tab.pendingUrl || tab.pendingUrl === tab.url ||
          !conversation && tab.pendingUrl === custody.url);
      if (carrying && conversation && !custody.conversationId) {
        custody.conversationId = conversation;
        changed = true;
      }
      // Legacy input openings still use their marker; a retired command cannot borrow it.
      const opening = custody === true && !conversation && /[?&#](?:clf|cos-input)=/.test(tab.pendingUrl || tab.url || '');
      const protect = opening || carrying || nonDiscardable.has(conversation);
      if (custody && custody !== true && !carrying && protect) {
        discardProtectedTabs[key] = true;
        changed = true;
      }
      if (protect && tab.autoDiscardable !== false) {
        try {
          await chrome.tabs.update(tab.id, { autoDiscardable: false });
          if (!ours) {
            discardProtectedTabs[key] = true;
            changed = true;
          }
        } catch {
          // The tab changed after the scan. Its lifecycle event or the next pass reconciles it.
        }
      } else if (!protect && ours) {
        try {
          await chrome.tabs.update(tab.id, { autoDiscardable: true });
          delete discardProtectedTabs[key];
          changed = true;
        } catch {
          // Keep ownership so a transient failure cannot leave the tab protected forever.
        }
      }
    }
    if (changed) await persistLive().catch(() => undefined);
  }
  if (repairs.length === 0) return clearRetryIfIdle();
}

/** "changed-progress:app-progress" from a second repair check that saw the page move. */
function repairChangeDetail(latest) {
  const part = ['turn', 'question', 'progress'].includes(latest.changed) ? latest.changed : 'unknown';
  const by = part === 'progress' && typeof latest.progressBy === 'string' && /^[a-z_-]{1,32}$/.test(latest.progressBy)
    ? `:${latest.progressBy}` : '';
  return `changed-${part}${by}`;
}

async function performBrowserRepairs(repairs, policy) {
  for (const { conversationId, token, reason, focus, requiresClaim, continueFollows, suspended, ownSent } of repairs) {
    // Re-scanned per repair rather than reused from above. Earlier entries in this same batch
    // may have created a tab, and the scan has to be the state immediately before the action or
    // the duplicate rule below is deciding on a tab list that no longer exists.
    let live = [];
    try {
      live = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    } catch {
      return;
    }
    const candidates = live.filter((tab) => conversationForTab(tab) === conversationId &&
      (!suspended || tab.discarded === true || tab.frozen === true));
    // One chat is one tab. Bailing out on two copies left the chat broken *and* left the
    // duplicate sitting there, so the ambiguity is resolved instead: reload the copy this
    // worker's registry already binds to the conversation, falling back to the lowest tab id so
    // two passes never pick differently. A tab is only ever created when the chat has none.
    const owned = candidates.filter((tab) => tabConversations[tab.id] === conversationId);
    const [target] = (owned.length > 0 ? owned : candidates).sort((a, b) => a.id - b.id);
    const repairAction = target ? 'reloaded' : 'reopened';
    try {
      const documentId = target ? tabDocuments[String(target.id)] : null;
      // Suspension grants a reload of a still-suspended shell, never a new tab.
      if (suspended) {
        if (!target) continue;
        const documentId = tabDocuments[String(target.id)];
        const current = await chrome.tabs.get(target.id);
        if (current.pendingUrl || conversationForTab(current) !== conversationId ||
            (current.discarded !== true && current.frozen !== true) ||
            tabDocuments[String(target.id)] !== documentId) continue;
      }
      if (!target && policy.browserOnly === true) continue;
      // Select the working tab within Chrome without stealing OS focus from the
      // desktop app. Tab selection and window activation are separate operations.
      // In tab-group mode the tab sits in the user's own window, where selecting it would switch
      // what they are looking at (#128); only the app's background window is ours to select in.
      if (target && focus && (backgroundPlacement !== 'group' ||
          target.windowId === (await storedBackgroundWindow().catch(() => null))?.id)) {
        await chrome.tabs.update(target.id, { active: true });
      }
      // The tab scan can yield while attribution recovers or a final/new question
      // retires an interrupted-response repair. Claim only at the action boundary.
      if (requiresClaim) {
        // A responsive document flushes native progress and manual Stop before
        // main revalidates its original grant. An unresponsive page contributes
        // no evidence; main still owns its existing bounded repair authority.
        // A compaction pickup is authorized by its exact WAL token/phase. Its
        // own busy page is what it may recover, not an ordinary turn to keep idle.
        const inspectTurn = target && !suspended;
        const draftOnly = reason === 'compaction';
        // The exact texts the app sent into this chat by itself: one restored into the box is its own
        // leftover, not the person's draft (#2074).
        const own = Array.isArray(ownSent) ? { ownSent } : {};
        const check = inspectTurn ? await tabReply(target.id,
          { type: 'clf-repair-check', conversationId, draftOnly, ...own }, documentId ? { documentId } : undefined) : null;
        if (check?.cleared === 'own-sent') await call(`/status?repairCleared=${encodeURIComponent(token)}`);
        if (check?.safe === false) {
          // The repair stays handed for the next pass; the app logs once why the page held it.
          await call(`/status?repairHeld=${encodeURIComponent(token)}&why=${encodeURIComponent(check.why || 'unknown')}`);
          continue;
        }
        const claim = await call('/repairs/claim', { method: 'POST', body: JSON.stringify({ token }) });
        if (!claim.ok || claim.data?.allowed !== true) continue;
        if (target && !suspended) {
          const latest = inspectTurn ? await tabReply(target.id, { type: 'clf-repair-check', conversationId, draftOnly, ...own,
            ...(check?.safe === true ? { expected: { revision: check.revision, turnId: check.turnId, questionId: check.questionId } } : {}) },
            documentId ? { documentId } : undefined) : null;
          const tab = await chrome.tabs.get(target.id);
          // What exactly stopped the action, so the app's log can say it (#1086): the second
          // check's own reason, a first check the page never answered, or the tab itself.
          const changed = tab.pendingUrl ? 'navigating'
            : conversationForTab(tab) !== conversationId ? 'other-chat'
            : tabDocuments[String(target.id)] !== documentId ? 'new-document'
            : !inspectTurn ? null
            : latest?.safe === false ? (latest.why === 'changed' ? repairChangeDetail(latest) : latest.why || 'unknown')
            : !check?.safe && latest?.safe === true ? 'first-unanswered' : null;
          if (changed) {
            // No browser action occurred. Release only this exact claim; a
            // concurrently retired episode cannot be reconstructed by this ACK.
            await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=${encodeURIComponent(changed)}`);
            continue;
          }
        }
      }
      if (target && suspended && requiresClaim) {
        const tab = await chrome.tabs.get(target.id);
        const changed = tab.pendingUrl ? 'navigating' : conversationForTab(tab) !== conversationId ? 'other-chat'
          : tab.discarded !== true && tab.frozen !== true ? 'woke-up'
          : tabDocuments[String(target.id)] !== documentId ? 'new-document' : null;
        if (changed) {
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=${encodeURIComponent(changed)}`);
          continue;
        }
      }
      if (target && reason === 'compaction' && requiresClaim) {
        // A responsive source already owns the durable compaction ticket. Reloading that exact
        // document destroys an in-progress settle/Stop attempt and can create a two-minute loop
        // where the watchdog keeps interrupting the recovery it is meant to help. Ask the current
        // document to retry its own ticket first; only an unavailable/stale page falls through to
        // the reload path below. The content script still has to pass every source Stop/Send fence.
        // The page may wait up to four seconds for its in-flight activity request, then read the feed once (#2245).
        const resumed = await tabReply(target.id,
          { type: 'clf-resume-compaction', conversationId }, documentId ? { documentId } : undefined, 8000);
        if (resumed?.accepted === true) {
          await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=resumed`);
          continue;
        }
        // That wait can be seconds long: the person may have moved this tab since the check above, and
        // the reload below must not land on another chat.
        const afterAsk = await chrome.tabs.get(target.id);
        const movedOn = afterAsk.pendingUrl ? 'navigating' : conversationForTab(afterAsk) !== conversationId ? 'other-chat'
          : tabDocuments[String(target.id)] !== documentId ? 'new-document' : null;
        if (movedOn) {
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=${encodeURIComponent(movedOn)}`);
          continue;
        }
      }
      if (target && (reason === 'unattributed' || reason === 'blind' || reason === 'assistant-error')) {
        // An attribution refresh exists to make a live page report again, not to rescue a
        // broken one, and a reload in the middle of a stream ends that stream: ChatGPT answers
        // it with "Resume stream unavailable" or "could not be loaded", and the turn is lost.
        // Reported in #393 and measured on 2026-09-26. Interrupted-response recovery has the
        // same destructive edge once ChatGPT has already recovered: keep a resumed stream queued
        // for another pass, and retire the episode without navigation only after its exact
        // transport error has disappeared. A still-visible error keeps the existing reload path.
        const status = await tabReply(target.id, { type: 'clf-page-status' },
          documentId ? { documentId } : undefined);
        if (status?.ok === true && status.conversationId !== conversationId) {
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=other-chat`);
          continue;
        }
        if (status?.ok === true && status.streaming === true &&
            (reason !== 'assistant-error' || status.assistantError === false)) {
          // Not a failure: ChatGPT is answering, and the app says so instead of "Reload failed".
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=streaming${status.approval === true ? '&approval=1' : ''}`);
          continue;
        }
        if (reason === 'assistant-error' && status?.ok === true && status.assistantError === false) {
          await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=preserved`);
          continue;
        }
      }
      if (target && reason === 'silence' && continueFollows) {
        // A silent chat whose page still shows ChatGPT's own transport error ("Connection
        // interrupted. Waiting for the complete answer", a delivery timeout) is not helped by a
        // reload: on 2026-10-12 each such reload left the prime on the same card or ran into
        // ChatGPT's history limit ("this conversation could not be loaded"), while Stop and a
        // Continue got it working at once. The app files that Continue when this repair is
        // confirmed, and its delivery presses Stop first when ChatGPT still shows it, so the
        // page is left as it is. Only when the app says that Continue will follow: with automatic
        // recovery off and no Goal nothing is filed, and the reload stays the chat's one chance.
        const status = await tabReply(target.id, { type: 'clf-page-status' },
          documentId ? { documentId } : undefined);
        if (status?.ok === true && status.assistantError === true) {
          await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=preserved`);
          continue;
        }
      }
      if (target && reason === 'no-tab') {
        // A no-tab repair exists to give the chat a tab. When it has one again by now, it is
        // usually the tab a worker wake or another command just opened for it, and reloading that
        // tab cut its page off in the middle of the send (#864, #882). A tab that is still loading
        // or answers is the repair; only a silent one is reloaded.
        const tab = await chrome.tabs.get(target.id);
        const loading = tab.status === 'loading' || Boolean(tab.pendingUrl);
        const status = loading ? null : await tabReply(target.id, { type: 'clf-page-status' },
          documentId ? { documentId } : undefined);
        if (loading || status?.ok === true) {
          await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=present`);
          continue;
        }
      }
      // The scan is older than the page replies above, which can take seconds each: read the tab again
      // for the reload and for the temporary-chat rule, so neither acts on where the tab used to be.
      // A tab that cannot be read now is gone or unreadable: the scan's view stands, as the reload will say.
      const fresh = target ? await chrome.tabs.get(target.id).catch(() => null) : null;
      const seen = fresh ?? target;
      if (seen && [seen.pendingUrl, seen.url].some(url => /[?&]temporary-chat=true(?:[&#]|$)/.test(url || ''))) {
        await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=preserved&preservedFor=temporary-chat`);
        continue;
      }
      // conversationForTab falls back to the registry for a page without a chat in its address: a tab the
      // scan saw in a chat and that now shows another route (the new-chat page) is not that chat any more.
      const scannedInChat = Boolean(target && /\/c\/[^/?#]+/.test(target.url || ''));
      const movedOn = !fresh ? null : fresh.pendingUrl ? 'navigating'
        : (scannedInChat && conversationFromUrl(fresh.url) !== conversationId) || conversationForTab(fresh) !== conversationId ? 'other-chat'
        : documentId && tabDocuments[String(target.id)] !== documentId ? 'new-document' : null;
      if (movedOn) {
        await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=${encodeURIComponent(movedOn)}`);
        continue;
      }
      if (target) await chrome.tabs.reload(target.id);
      else {
        await createChatTab(`https://chatgpt.com/c/${encodeURIComponent(conversationId)}`, policy.background === true, focus);
      }
    } catch {
      // A tab changed between the scan and action, or Chrome refused it. Report the exact failed
      // handout so the app can show the failure while keeping the same repair retryable. The
      // rest of the batch is unaffected: these are separate chats and separate failures.
      await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=error`);
      continue;
    }
    await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=${repairAction}`);
  }
}

function conversationStillOpen(conversationId) {
  return Object.values(tabConversations).some((value) => value === conversationId);
}

/**
 * The persisted tab-to-chat cache is an optimization, not proof that a user closed a tab.
 * After a worker restart or a document reload, the cache can be temporarily empty even
 * while Chrome still has the conversation open. Never file a deliberate close from that
 * absence alone. A failed tab query must defer the close rather than assert departure.
 */
async function verifiedConversationGone(conversationId) {
  if (conversationStillOpen(conversationId)) return 'present';
  let tabs;
  try { tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS }); }
  catch { return 'unknown'; }
  if (!Array.isArray(tabs)) return 'unknown';
  // A navigation in progress still carries its *old* committed tab.url. The
  // pending URL is authoritative for departure so we do not keep a chat open
  // merely because the tab is on its way to a different page.
  if (tabs.some(tab => conversationFromUrl(tab.pendingUrl || tab.url) === conversationId)) return 'present';
  // A fresh content-script bind may have arrived while tabs.query was pending.
  return conversationStillOpen(conversationId) ? 'present' : 'gone';
}

// Each pending close is a distinct attempt. Repeated drains may see the same
// reason hundreds of times while a tab stays open; the activity log only needs
// the transition. Weak keys disappear with completed/replaced outbox entries and
// add no fields to persisted closeOutbox records.
const closeDecisionByEntry = new WeakMap();
function noteCloseDecision(entry, action, reason) {
  const previous = closeDecisionByEntry.get(entry);
  if (previous?.action === action && previous?.reason === reason) return;
  closeDecisionByEntry.set(entry, { action, reason });
  // Keep the reason finite and data-free. The app's existing diagnostics report
  // logs one actionable line; the worker console also shows it immediately.
  closeOutboxDecision = { at: Math.max(Date.now(), (closeOutboxDecision?.at || 0) + 1), action, reason };
  console.info(`close outbox: ${action} close; ${reason}`);
  if (typeof publishCompanionDiagnostics === 'function') void publishCompanionDiagnostics(true);
}

async function enqueueClose(conversationId, byExtension = false) {
  const id = cleanConversationId(conversationId);
  if (!id) return false;
  // Publish the final departure and let the existing maintenance pass revoke its protection.
  // The close itself never grants a replacement tab.
  recoveryMonitoring = true;
  const previous = closeOutbox.find((entry) => entry && entry.conversationId === id);
  if (!previous || (!byExtension && previous.byExtension === true)) {
    // A later user close must supersede an unacknowledged automatic departure.
    // Replace the entry so an older in-flight response cannot retire the new fact.
    closeOutbox = closeOutbox.filter((entry) => entry !== previous);
    closeOutbox.push({ conversationId: id, queuedAt: Date.now(), ...(byExtension ? { byExtension: true } : {}) });
    closeOutbox = closeOutbox.slice(-200);
    await persistLive();
  }
  scheduleRetry();
  return true;
}

async function drainCloses() {
  await load();
  if (closing || closeOutbox.length === 0 || !token) return { ok: true, pending: closeOutbox.length };
  closing = true;
  let changed = false;
  try {
    for (const entry of [...closeOutbox]) {
      const conversationId = cleanConversationId(entry && entry.conversationId);
      if (!conversationId) {
        closeOutbox = closeOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      // An extension-owned navigation already has exact authority for this
      // departure. Its old tab URL may still be visible while Chrome navigates;
      // checking it would incorrectly suppress the close (#1086).
      if (entry.byExtension !== true) {
        const presence = await verifiedConversationGone(conversationId);
        if (presence === 'present') {
          if (conversationStillOpen(conversationId)) {
            // A new binding proves this queued close was superseded.
            noteCloseDecision(entry, 'discarded', 'conversation_binding_open');
            closeOutbox = closeOutbox.filter((candidate) => candidate !== entry);
            changed = true;
          } else {
            // A close can be queued before Chrome finishes the navigation.
            // Keep it for the next pass rather than discard the only departure.
            noteCloseDecision(entry, 'deferred', 'chrome_tab_open');
          }
          continue;
        }
        if (presence === 'unknown') {
          noteCloseDecision(entry, 'deferred', 'chrome_inventory_unavailable');
          continue;
        }
      }
      const result = await call('/closed', {
        method: 'POST',
        // Only a proven managed removal is non-manual; legacy/unknown departures stay conservative.
        body: JSON.stringify({ conversationId, manual: entry.byExtension !== true })
      });
      if (!result.ok) {
        scheduleRetry();
        break;
      }
      closeOutbox = closeOutbox.filter((candidate) => candidate !== entry);
      changed = true;
    }
    if (changed) await persistLive();
    clearRetryIfIdle();
    return { ok: true, pending: closeOutbox.length };
  } finally {
    closing = false;
  }
}

/**
 * Removes one tab's ownership and closes the app-side conversation only if it was last.
 *
 * `expected` protects an old page's delayed close from deleting a mapping that the same
 * tab has already replaced with a new conversation.
 */
/** A borrowed page leaves its chat within seconds; an older record belongs to a borrow that was abandoned. */
const TAB_REUSE_MS = 2 * 60_000;
/**
 * Whether this chat leaving this exact document was the borrow recorded in `tabReuses`. Spent on
 * first use: once the chat has left, any later departure of it is the user's again.
 */
function spendTabReuse(tab, conversationId, documentId) {
  const key = String(tab), row = tabReuses[key];
  if (!row || !documentId || row.documentId !== documentId || row.conversationId !== cleanConversationId(conversationId)) return false;
  delete tabReuses[key];
  void persistLive().catch(() => undefined);
  if (!(Date.now() - row.at < TAB_REUSE_MS)) return false;
  return true;
}

async function releaseTab(tab, expected = null, expectedDocument = null, expectedEpoch = null, byExtension = false) {
  await load();
  if (typeof tab !== 'number') return { ok: true, closed: false };
  const key = String(tab);
  const stillOwned = () =>
    (!expectedDocument || tabDocuments[key] === expectedDocument) &&
    (!Number.isSafeInteger(expectedEpoch) || tabEpochs[key] === expectedEpoch);
  if (!stillOwned()) return { ok: true, closed: false };
  // A fresh chat can have durable provisional observations before ChatGPT assigns /c/<id>.
  // Once this browser tab concretely leaves ChatGPT (or closes), those observations cannot be
  // safely rebound to a later unrelated chat that happens to reuse the same tab id.
  const provisional = expectedDocument ? `tab-${tab}:${expectedDocument}` : null;
  const reloadProvisional = reloadProvisionalKey(tab);
  const beforeJournal = journal.length;
  journal = journal.filter(
    (entry) =>
      (!provisional || entry.provisional !== provisional) &&
      (!reloadProvisional || entry.provisional !== reloadProvisional)
  );
  if (journal.length !== beforeJournal) await persistJournal();
  if (!stillOwned()) return { ok: true, closed: false };
  const current = cleanConversationId(tabConversations[key]);
  const wanted = cleanConversationId(expected);
  const protectedHere = Boolean(discardProtectedTabs[key]);
  if (current && (!wanted || current === wanted)) {
    delete tabConversations[key];
  }
  if (protectedHere) {
    try {
      await chrome.tabs.update(tab, { autoDiscardable: true });
    } catch {
      // A closed tab needs no restoration; navigation races are reconciled on the next pass.
    }
    delete discardProtectedTabs[key];
  }
  if ((current && (!wanted || current === wanted)) || protectedHere) await persistLive();
  if (!stillOwned()) return { ok: true, closed: false };
  const conversationId = wanted || current;
  if (!conversationId || conversationStillOpen(conversationId)) {
    return { ok: true, closed: false };
  }
  // Deliver anything still queued before telling the app the final browser view is gone.
  await drain();
  if (!stillOwned() || conversationStillOpen(conversationId)) return { ok: true, closed: false };
  await enqueueClose(conversationId, byExtension);
  const delivered = await drainCloses();
  // Closing runs inside this tab's ownership queue. Maintenance can offer input to
  // the same document and await its claim through that queue: awaiting it here
  // deadlocks New Chat reuse. Request the existing flight's next pass, then release
  // tab ownership so the elected document can claim its queued input.
  if (delivered.pending === 0) void maintain(true).catch(() => undefined);
  return { ok: true, closed: delivered.pending === 0, pendingClose: delivered.pending };
}

function conversationFromUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || (url.hostname !== 'chatgpt.com' && url.hostname !== 'chat.openai.com')) return null;
    // Matches chatgpt-dom.js: a Project conversation is `/g/<project>/c/<id>`, while
    // `/share/c/<id>` is a public snapshot the service worker must never bind a tab to.
    const match = /^\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{8,64})(?:\/|$)/i.exec(url.pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * The ChatGPT Project a URL belongs to, or null.
 *
 * Matches src/main/session/continuation.ts's
 * normalizeProjectId: only `g-p-` plus 32 hex digits counts. A Project chat's path appends the
 * Project's display name to that id, so the name is stripped here rather than carried into an
 * address that a rename would invalidate. Custom GPTs are also served from `/g/`, and their
 * slugs do not have this shape, so they are correctly not Projects.
 */
function projectFromUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || (url.hostname !== 'chatgpt.com' && url.hostname !== 'chat.openai.com')) return null;
    if (url.pathname.length > 512) return null;
    const match = /^\/g\/(g-p-[0-9a-f]{32})(?:-[^/]*)?\//i.exec(url.pathname);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

const CHATGPT_PROJECT_ID = /^g-p-[0-9a-f]{32}$/;

/**
 * The ChatGPT Project the recording tab shows this chat in (#1744), from the tab's own URL: the
 * chat's own Project route (`/g/g-p-…/c/<id>`) or, for a fresh chat's first observations before
 * ChatGPT names it, the Project home it was started on. Null when the tab is on another chat,
 * on a route without a chat for a named one, outside any Project, or cannot be read.
 */
async function tabChatgptProject(source, conversationId) {
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  if (!tab || tab.pendingUrl) return null;
  const shown = conversationFromUrl(tab.url);
  // A named chat counts only on its own route; a route without a chat (the Project home) only
  // for a fresh chat's first observations, so a late batch never takes the Project shown by then.
  if (shown ? shown !== conversationId : Boolean(conversationId)) return null;
  return projectFromUrl(tab.url);
}

function isChatGptUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && (url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com');
  } catch {
    return false;
  }
}

/** Serializes every ownership transition and owned side effect for one browser tab. */
const tabOperationQueues = new Map();

/**
 * Which checkpoint fields may cross to the app, and what each one has to look like.
 *
 * Named in one list rather than eight hand-copied ternaries, because this body is rebuilt
 * field by field and a field nobody remembered to list is dropped in silence with both ends
 * of the feature looking correct. `destinationLost` did exactly that: content.js sends it and
 * bridge.ts acts on it, so the page could prove a brief never left it and the app would have
 * retired the lease and re-offered the brief at once — but the relay never carried the field,
 * so that path could not run and the chat waited out the whole lease instead.
 *
 * Still an allowlist, not a passthrough: nothing reaches the app unless it is named here, and
 * every field stays token-paired, because the field only says anything about the transaction
 * the token names.
 */
const COMPACT_CHECKPOINT_FLAGS = [
  'sourceAttempt',
  'sourceDispatch',
  'sourceUndelivered',
  'sourceLost',
  'sourceDeferred',
  'destinationAttempt',
  'destinationDispatch',
  'destinationLost'
];
const COMPACT_CHECKPOINT_TEXT = ['summary', 'sourceMessageId', 'destinationMessageId', 'sourceError', 'sourceErrorCode', 'before', 'newestUserMessage'];
// Not a checkpoint of its own: it qualifies `sourceMessageId` by saying how far that exact
// marked response has grown. Sent only alongside the field it describes, so a bare count can
// never move a deadline by itself. `documentSince` likewise only qualifies the newest message a
// document reports for `sourceUndelivered`.
const COMPACT_CHECKPOINT_COUNTS = { sourceProgress: 'sourceMessageId', documentSince: 'newestUserMessage' };

function compactCheckpointFields(message) {
  if (!message || typeof message.token !== 'string') return {};
  const fields = {};
  for (const flag of COMPACT_CHECKPOINT_FLAGS) {
    if (message[flag] === true) fields[flag] = true;
  }
  for (const name of COMPACT_CHECKPOINT_TEXT) {
    if (typeof message[name] === 'string') fields[name] = message[name];
  }
  for (const [name, requires] of Object.entries(COMPACT_CHECKPOINT_COUNTS)) {
    if (Number.isSafeInteger(message[name]) && typeof fields[requires] === 'string') fields[name] = message[name];
  }
  return Object.keys(fields).length > 0 ? { token: message.token, ...fields } : {};
}

function serializeTab(tab, operation) {
  if (!Number.isInteger(tab)) return operation();
  const prior = tabOperationQueues.get(tab) || Promise.resolve();
  const current = prior.then(operation, operation);
  const tracked = current.finally(() => {
    if (tabOperationQueues.get(tab) === tracked) tabOperationQueues.delete(tab);
  });
  tabOperationQueues.set(tab, tracked);
  return tracked;
}

/** Best-effort telemetry: one HTTP flight and one coalesced successor per tab, never tab-queue I/O. */
const modelDiagnosticFlights = new Map();
function queueModelDiagnostic(body, source) {
  if (!ownsDocument(source)) return false;
  const report = { body, source, intent: connectionEpoch }, active = modelDiagnosticFlights.get(source.tab);
  if (active) {
    const prior = active.next || active.current, before = prior.body.modelSelection, after = body.modelSelection;
    if (prior.intent === report.intent && prior.source.documentId === source.documentId &&
        prior.source.navigationEpoch === source.navigationEpoch && prior.body.id === body.id && prior.body.client === body.client &&
        before && after && (before.attempt > after.attempt ||
          (before.attempt === after.attempt && before.outcome !== 'pending' && after.outcome === 'pending'))) return true;
    active.next = report;
    return true;
  }
  const flight = { current: null, next: report };
  modelDiagnosticFlights.set(source.tab, flight);
  void (async () => {
    try {
      while (flight.next) {
        const next = flight.current = flight.next;
        flight.next = null;
        const isCurrent = () => next.intent === connectionEpoch && !disconnected && ownsDocument(next.source);
        if (!isCurrent()) continue;
        await call('/commands/step', { method: 'POST', body: JSON.stringify(next.body), isCurrent });
      }
    } finally { modelDiagnosticFlights.delete(source.tab); }
  })().catch(() => undefined);
  return true;
}

async function currentConversationDocument(source, conversationId) {
  if (!conversationId || !ownsDocument(source)) return false;
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  return Boolean(tab && !tab.pendingUrl && ownsDocument(source) && conversationFromUrl(tab.url) === conversationId);
}

/** Bind the exact accepted opening before any path can publish its first recorder evidence. */
async function bindPendingInputProject(message, source, conversationId) {
  const claim = message.projectInput;
  if (!claim) return { ok: true, projectBound: undefined };
  const ownerPrefix = `${source.tab}:${source.documentId}:`;
  if (!conversationId || !/^[a-f0-9-]{36}$/i.test(String(claim.id || '')) ||
      typeof claim.owner !== 'string' || !claim.owner.startsWith(ownerPrefix)) {
    return { ok: false, error: 'project_binding_pending' };
  }
  // A fresh Send legitimately promotes the same document from no route to /c/<id> and its
  // navigation epoch can advance. The stable document plus the input ledger's exact owner is
  // the authority; re-read Chrome around the app await so a later document/route cannot inherit it.
  if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'project_binding_pending' };
  const bound = await call('/input/bind', {
    method: 'POST', body: JSON.stringify({ id: claim.id, owner: claim.owner, conversationId })
  });
  if (!bound.ok || bound.data?.ok !== true || !(await currentConversationDocument(source, conversationId))) {
    return { ok: false, error: 'project_binding_pending' };
  }
  return { ok: true, projectBound: claim.id };
}

/**
 * The approval card's words and an answer's outcome, as this document reported them (2.1.38): the
 * person answers ChatGPT's card in the app, and only the page that shows the card presses it.
 * Bounded and reshaped here, so a page can send nothing else through these two parameters.
 */
function approvalQuery(message) {
  let query = '';
  const card = message.approvalCard;
  if (card && typeof card === 'object' && typeof card.id === 'string' && Array.isArray(card.lines)) {
    const lines = card.lines.filter(line => typeof line === 'string').slice(0, 8).map(line => line.slice(0, 300));
    query += `&approvalCard=${encodeURIComponent(JSON.stringify({ id: card.id.slice(0, 64), lines, allow: card.allow === true, ...(typeof card.more === 'boolean' ? { more: card.more } : {}) }))}`;
  }
  const result = message.approvalResult;
  if (result && typeof result === 'object' && typeof result.token === 'string' && typeof result.outcome === 'string')
    query += `&approvalResult=${encodeURIComponent(JSON.stringify({ token: result.token.slice(0, 64), outcome: result.outcome.slice(0, 20) }))}`;
  return query;
}

const HANDLERS = {
  async web_chat_rename_commit(message, _sender, source) {
    const owner = webChatRenameOwner;
    if (!owner || owner.id !== message.id || owner.intent !== connectionEpoch ||
        owner.source.tab !== source.tab || owner.source.documentId !== source.documentId ||
        owner.source.navigationEpoch !== source.navigationEpoch || !ownsDocument(owner.source)) return { ok: false };
    const tabs = await matchingWebChatTabs(owner.conversationId);
    const [tab] = tabs;
    if (webChatRenameOwner !== owner || owner.intent !== connectionEpoch || !ownsDocument(owner.source) ||
        tabs.length !== 1 || tab.id !== source.tab || !readyWebChatTitleTab(tab)) return { ok: false };
    const result = await call('/browser/web-chat-title', { method: 'POST',
      body: JSON.stringify({ id: owner.id, conversationId: owner.conversationId, commit: true }) });
    return { ok: result.ok && result.data?.ok === true && webChatRenameOwner === owner &&
      owner.intent === connectionEpoch && ownsDocument(owner.source) };
  },
  // Only the tab this worker opened for that exact request may report on it. Creating the Project
  // navigates that tab to the Project's own page, which drops the marker, so the owner is kept.
  async project_create(message, _sender, source) {
    if (!ownsDocument(source) || !/^[a-f0-9-]{36}$/i.test(String(message.id || '')) || !source.documentId) return { ok: false };
    if (!['claim', 'arm', 'done', 'fail'].includes(message.action)) return { ok: false };
    const owner = (await chrome.storage.session.get('projectCreateOwner')).projectCreateOwner;
    if (!owner || owner.id !== message.id || owner.tab !== source.tab || !ownsDocument(source)) return { ok: false };
    const body = JSON.stringify({ action: message.action, id: message.id, client: String(source.documentId).slice(0, 64),
      ...(typeof message.chatgptId === 'string' ? { chatgptId: message.chatgptId } : {}),
      ...(typeof message.error === 'string' ? { error: message.error.slice(0, 500) } : {}) });
    const result = await call('/project-create', { method: 'POST', body });
    if (['done', 'fail'].includes(message.action) && result.ok && result.data?.ok) void maintain();
    return result;
  },
  async plugin_refresh(message, _sender, source) {
    if (!ownsDocument(source) || !/^[a-f0-9-]{36}$/i.test(String(message.id || ''))) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || pluginRefreshMarker(tab) !== message.id) return { ok: false };
    if (!['claim', 'current', 'manual', 'complete', 'fail'].includes(message.action)) return { ok: false };
    // `tunnelId` is the connector's own tunnel from ChatGPT's plugin page; the app accepts it as
    // enrollment proof only when it equals the tunnel it serves for that surface.
    const tunnelId = typeof message.tunnelId === 'string' && /^tunnel_[a-zA-Z0-9]{8,80}$/.test(message.tunnelId) ? message.tunnelId : undefined;
    const diagnostic = message.action === 'fail' && ['schema_bound', 'schema_shape', 'schema_accessor'].includes(message.diagnostic) ? message.diagnostic : undefined;
    const body = JSON.stringify({ action: message.action, id: message.id, appId: message.appId, connectorName: message.connectorName, tools: message.tools, versionId: message.versionId, error: message.error, tunnelId, diagnostic });
    if (body.length > 310000) return { ok: false };
    const result = await call('/plugin-refresh', { method: 'POST', body });
    if (!ownsDocument(source) || pluginRefreshMarker(await chrome.tabs.get(source.tab)) !== message.id) return { ok: false };
    if (['current', 'manual', 'complete', 'fail'].includes(message.action) && result.ok && result.data?.ok) void maintain();
    return result;
  },
  /** The Projects a ChatGPT page's sidebar lists (#1756), for linking a project to one of them. */
  async project_catalog(message, _sender, source) {
    if (!ownsDocument(source) || !Array.isArray(message.projects) || message.projects.length > 400) return { ok: false };
    const projects = message.projects
      .filter((project) => project && typeof project.id === 'string' && /^g-p-[0-9a-f]{32}$/.test(project.id) && typeof project.name === 'string')
      .map((project) => ({ id: project.id, name: project.name.slice(0, 200) }));
    // Rows that were all invalid say nothing; an empty sidebar still names the workspace in use.
    if (message.projects.length && !projects.length) return { ok: false };
    const workspace = typeof message.workspace === 'string' && message.workspace.length <= 200 ? message.workspace : null;
    const result = await call('/chatgpt-projects', { method: 'POST', body: JSON.stringify({ projects, workspace }) });
    return { ok: result.ok === true };
  },
  async model_catalog(message, _sender, source) {
    if (!ownsDocument(source) || typeof message.nonce !== 'string' || !/^[a-f0-9-]{36}$/i.test(message.nonce)) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    const target = await currentModelCatalogTarget(message.nonce);
    const latest = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || !target || target.tab !== source.tab || target.url !== (tab.url || tab.pendingUrl) ||
        target.url !== (latest.url || latest.pendingUrl) ||
        (target.documentId !== undefined && target.documentId !== source.documentId) ||
        (target.navigationEpoch !== undefined && target.navigationEpoch !== source.navigationEpoch)) return { ok: false };
    const body = JSON.stringify({ nonce: message.nonce, models: message.models, error: message.error, ...(message.instantFallback === true ? { instantFallback: true } : {}) });
    if (body.length > 256 * 1024) return { ok: false };
    const result = await call('/models', { method: 'POST', body });
    return result;
  },
  /**
   * This page shows ChatGPT's "could not be loaded" surface for its chat. Its Retry (pressed by the
   * page's own recovery or by the user) can take the tab to ChatGPT's home page; that chat leaving
   * this document is then not the user deciding to close it (#1086, 2026-10-06). Recorded like a
   * borrowed tab, so the departure reaches the app as non-manual and recovery is not paused.
   */
  async load_failure(message, _sender, source) {
    await load();
    const conversationId = cleanConversationId(message.conversationId);
    const key = String(source.tab);
    if (!conversationId || !ownsDocument(source) || tabConversations[key] !== conversationId) return { ok: false };
    tabReuses[key] = { documentId: source.documentId, conversationId, at: Date.now() };
    tabReuses = Object.fromEntries(Object.entries(tabReuses).slice(-200));
    void persistLive().catch(() => undefined);
    return { ok: true };
  },
  async core_plugin(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false };
    // The complete plugins list without this install's Core: the app takes its proof back.
    if (message.missing === true) {
      await rememberOwnCoreApp(null);
      return call('/core-plugin', { method: 'POST', body: JSON.stringify({ missing: true }) });
    }
    if (typeof message.appId !== 'string' || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(message.appId)) return { ok: false };
    // The page reports only the app listed under this install's own Core name.
    if (connectorNames?.core) await rememberOwnCoreApp({ appId: message.appId, name: connectorNames.core });
    return call('/core-plugin', { method: 'POST', body: JSON.stringify({ appId: message.appId }) });
  },
  // A page read ChatGPT's own `conversation_deleted` answer for this chat (usage.js).
  // A new chat's tab for a linked Project found that Project gone (#1759): ChatGPT now keeps such a
  // page on "loading" instead of sending it home, which the outbox loop above reports. Only the tab
  // opened for that message, still on that Project's page, may say so.
  async project_unavailable(message, _sender, source) {
    const id = String(message.id || '');
    const project = String(message.project || '');
    if (!ownsDocument(source) || !/^[a-f0-9-]{36}$/i.test(id) || !/^g-p-[0-9a-f]{32}$/.test(project)) return { ok: false };
    const opening = inputOpenings[id];
    if (opening?.tab !== source.tab || opening.project !== project) return { ok: false };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    // The document may have been replaced while asking, or the tab may already be leaving.
    if (!tab || !ownsDocument(source) || tab.pendingUrl) return { ok: false };
    let home = null;
    try { home = /^\/g\/(g-p-[0-9a-f]{32})(?:-[^/]+)?\/project\/?$/i.exec(new URL(tab.url).pathname)?.[1]?.toLowerCase() ?? null; } catch {}
    if (home !== project) return { ok: false };
    return call('/project-create', { method: 'POST', body: JSON.stringify({ action: 'gone', inputId: id, chatgptId: project }) });
  },
  async conversation_deleted(message, _sender, source) {
    const conversationId = String(message.conversationId || '').toLowerCase();
    if (!ownsDocument(source) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(conversationId)) return { ok: false };
    return call('/conversation-deleted', { method: 'POST', body: JSON.stringify({ conversationId }) });
  },
  async usage_observation(message, _sender, source) {
    if (!ownsDocument(source) || !Array.isArray(message.rows) || message.rows.length > 80) return { ok: false };
    const body = JSON.stringify({ rows: message.rows, observedAt: message.observedAt });
    if (body.length > 24000) return { ok: false };
    return call('/usage', { method: 'POST', body });
  },
  async desktop_input(message, sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const id = String(message.id || '');
    if (!/^[a-f0-9-]{36}$/i.test(id)) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    const conversationId = conversationFromUrl(tab.url);
    const prefix = `${source.tab}:${sender.documentId}:`;
    const completed = message.ack === true || message.fail === true || typeof message.response === 'string' || typeof message.partial === 'string';
    const owner = completed ? String(message.owner || '') : `${prefix}${source.navigationEpoch}`;
    if (completed) {
      if (!owner.startsWith(prefix) || !ownsDocument(source)) return { ok: false };
      if (message.lifetime === 'temporary-planner' && (owner !== `${prefix}${source.navigationEpoch}` ||
          new URL(tab.url).searchParams.get('temporary-chat') !== 'true')) return { ok: false };
    } else {
      // A branch's draft (#482) can lose its marker when ChatGPT rewrites the URL after moving
      // there; the tab elected for this message still owns it.
      const branchDraft = () => { try { return inputOpenings[id]?.tab === tab.id && /^\/c\/local-chatgpt(?::|%3A)/i.test(new URL(tab.url).pathname); } catch { return false; } };
      if (!conversationId && !String(tab.url || '').includes(`cos-input=${id}`) && !branchDraft()) return { ok: false };
      if (message.conversationId !== conversationId || !ownsDocument(source)) return { ok: false };
    }
    if (message.ack === true && message.lifetime !== 'temporary-planner') {
      if (message.conversationId !== conversationId || !ownsDocument(source)) return { ok: false, error: 'stale_send_receipt' };
      return ackDesktopInput(id, owner, conversationId, message.messageId, message.pickerProof);
    }
    if (typeof message.attachmentId === 'string') {
      if (message.owner !== owner || !ownsDocument(source)) return { ok: false };
      const result = await call('/input/attachment', { method: 'POST', body: JSON.stringify({ id, owner, conversationId, attachmentId: message.attachmentId, offset: message.offset }) });
      return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
    }
    if (message.recoveryAction && message.owner !== owner) return { ok: false };
    const catalogSource = message.authorize === true && message.owner === owner && !conversationId && !tab.incognito && ownsDocument(source);
    const selectionCatalog = catalogSource && Array.isArray(message.selectionCatalog) && JSON.stringify(message.selectionCatalog).length <= 256 * 1024
      ? message.selectionCatalog : undefined;
    const selectionCatalogStatus = catalogSource && ['passive', 'picker_without_enumeration', 'incomplete'].includes(message.selectionCatalogStatus)
      ? message.selectionCatalogStatus : undefined;
    const result = await call(typeof message.partial === 'string' ? '/input/progress' : typeof message.response === 'string' ? '/input/answer' : message.fail === true ? '/input/fail' : message.ack === true ? '/input/ack' : '/input/claim', {
      method: 'POST', body: JSON.stringify({ id, owner, conversationId, selectionCatalog, selectionCatalogStatus, recoveryAction: ['stop', 'stopped'].includes(message.recoveryAction) ? message.recoveryAction : undefined, silenceBusyTurnId: typeof message.silenceBusyTurnId === 'string' ? message.silenceBusyTurnId : undefined, recoveryVeto: message.recoveryVeto === 'page-final' ? 'page-final' : undefined, requiresAuthorization: message.requiresAuthorization === true, authorize: message.authorize === true, partial: typeof message.partial === 'string' ? message.partial.slice(-8000) : undefined, messageId: typeof message.messageId === 'string' ? message.messageId : undefined, error: message.error, detail: typeof message.detail === 'string' && RELEASE_DETAIL.test(message.detail) ? message.detail : undefined, response: typeof message.response === 'string' ? message.response.slice(0, 16001) : undefined, project: typeof message.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(message.project) ? message.project : undefined })
    });
    if (typeof message.response === 'string' && message.lifetime === 'temporary-planner' && result.ok && result.data?.ok === true && ownsDocument(source)) {
      // Acceptance retires this exact helper immediately. Fresh page proof still
      // protects generation, a user draft, pinning and document/navigation changes.
      try {
        const current = await chrome.tabs.get(source.tab);
        if (!current.pinned && !current.pendingUrl && ownsDocument(source) && current.url === tab.url) {
          const proof = await tabReply(source.tab, { type: 'clf-close-temporary-planner', id, owner }, { documentId: source.documentId });
          const latest = await chrome.tabs.get(source.tab);
          // The page proved it still holds this exact decision; after Send ChatGPT has usually
          // moved it to /c/<id>?temporary-chat=true, which no longer carries cos-input.
          const latestUrl = new URL(latest.url);
          const helperUrl = latestUrl.searchParams.get('cos-input') === id ||
            (latestUrl.searchParams.get('temporary-chat') === 'true' && /^\/c\/[0-9a-f-]{36}$/i.test(latestUrl.pathname));
          if (proof?.safe === true && ownsDocument(source) && !latest.pinned && !latest.pendingUrl && latest.url === tab.url &&
              helperUrl) await chrome.tabs.remove(source.tab);
        }
      } catch { /* terminal outbox maintenance can retry the same exact safe close */ }
    }
    if (typeof message.response === 'string' && message.lifetime !== 'temporary-planner' && result.ok && result.data?.ok === true && ownsDocument(source)) {
      // Accepting the answer retires the helper's work, not the user's tab or draft.
      // Use the same live page proof as maintenance before the final physical close.
      try {
        const current = await chrome.tabs.get(source.tab);
        if (!current.pinned && !current.pendingUrl && ownsDocument(source) && conversationFromUrl(current.url) === conversationId) {
          const proof = await tabReply(source.tab, { type: 'clf-tab-close-check', conversationId,
            completedDecision: { id, owner } }, { documentId: source.documentId });
          const latest = await chrome.tabs.get(source.tab);
          if (proof?.safe === true && proof.conversationId === conversationId && proof.navigationEpoch === source.navigationEpoch &&
              !latest.pinned && !latest.pendingUrl && ownsDocument(source) && conversationFromUrl(latest.url) === conversationId &&
              journalCountForConversation(conversationId) === 0) await chrome.tabs.remove(source.tab);
        }
      } catch { /* already closed; the accepted app-side answer remains authoritative */ }
    }
    return result;
  },
  async i18n_catalog(message) {
    // `current`: the language this worker applied from the app's last status (see followApp), so a
    // page whose own storage read hangs still shows it.
    const language = message?.current === true ? appLanguageApplied : String(message?.language || '');
    if (!language) return { ok: false };
    const messages = await globalThis.CLF_I18N?.catalogFor?.(language).catch(() => null);
    return messages ? { ok: true, ...(message?.current === true ? { language } : {}), messages } : { ok: false };
  },
  async register_document(_message, sender) {
    let result = await registerDocument(sender, _message);
    if (result?.ok === true) {
      // A page in the app's tab group holds its keep-awake lock from the start (#128).
      const tab = await chrome.tabs.get(result.tab).catch(() => null);
      const keepAwake = await inAppGroup(tab).catch(() => false);
      if (keepAwake) await noteKeepAwake(result.tab, result.documentId, true);
      result = { ...result, keepAwake };
    }
    if (result?.ok === true) void maintain(true).catch(() => undefined);
    if (result && result.ok === true) void recoverDeferredRevivals().catch(() => undefined);
    return result;
  },
  async cos_sign_in_transfer(message, sender) {
    // A website's content script cannot request this disclosure. The popup reads no cookies
    // itself; the worker retains them only across this one authenticated POST.
    if (sender?.id !== chrome.runtime.id || sender.tab || sender.url !== chrome.runtime.getURL('popup.html') || globalThis.__cosBrowserWorker) {
      return { ok: false, error: 'forbidden_transfer' };
    }
    if (!await chrome.permissions.contains({ permissions: ['cookies'] })) return { ok: false, error: 'permission_denied' };
    if (typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(message.id)) return { ok: false, error: 'transfer_expired' };
    try {
      const [tab] = await signInTabs();
      if (!tab || new URL(tab.url).origin !== 'https://chatgpt.com') {
        return { ok: false, error: 'chatgpt_tab_required' };
      }
      const stores = await chrome.cookies.getAllCookieStores();
      const store = stores.filter(store => store.tabIds.includes(tab.id));
      if (store.length !== 1) return { ok: false, error: 'chatgpt_tab_required' };
      const source = await chrome.cookies.getAll({ url: 'https://chatgpt.com/', storeId: store[0].id });
      const cookies = source.filter(cookie => /^__Secure-next-auth\.session-token(?:\.\d+)?$/.test(cookie.name));
      if (!cookies.length || cookies.length > 16 || cookies.some(cookie => cookie.partitionKey || cookie.value.length > 4096)) {
        return { ok: false, error: 'invalid_session' };
      }
      const latest = await chrome.tabs.get(tab.id);
      if (latest.incognito || latest.pendingUrl || new URL(latest.url).origin !== 'https://chatgpt.com') return { ok: false, error: 'chatgpt_tab_required' };
      const result = await call('/cos-browser/sign-in', { method: 'POST', timeoutMs: 30_000,
        body: JSON.stringify({ id: message.id, cookies: cookies.map(cookie => ({
          name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path,
          secure: cookie.secure, httpOnly: cookie.httpOnly, hostOnly: cookie.hostOnly,
          sameSite: cookie.sameSite, ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate })
        })) }) });
      if (!result.ok) return { ok: false, error: result.data?.error || 'transfer_failed' };
      void closeSignInTab(tab.id).catch(() => undefined);
      return { ok: true, imported: true };
    } catch { return { ok: false, error: 'transfer_failed' }; }
  },
  async status() {
    await load();
    const found = await discover();
    // Provisioning here as well as in call() is what makes the popup show "Connected"
    // the first time it is opened, rather than a truthful but useless "not paired".
    // Not after a deliberate disconnect: opening the popup to check is not a request to
    // undo the thing the popup was opened to check.
    if (found && !token && !disconnected) await provision();
    if (found && token) {
      void drainCommandAcks()
        .then(() => drain())
        .then(() => drainCloses())
        .catch(() => undefined);
    }
    // This read runs only while a person has the popup open, never in maintenance. The app owns
    // the expiring offer, so suspension/restart cannot restore an old transfer grant.
    const signIn = found && token && !disconnected && !globalThis.__cosBrowserWorker
      ? await call('/cos-browser/sign-in') : null;
    // The transfer button is for a finished login only: the active tab must be ChatGPT, and
    // ChatGPT itself must confirm an account there. An offer alone does not show it.
    const offer = signIn?.ok ? signIn.data?.offer ?? null : null;
    const ready = offer ? await (async () => {
      for (const tab of await signInTabs()) {
        if (signInStage(tab.url || '') !== 'done') continue;
        if (await chatGptSignedIn(tab.id, { fresh: true }).catch(() => null) === true) return true;
      }
      return false;
    })().catch(() => false) : false;
    return {
      connected: found !== null,
      port: found ? found.port : null,
      paired: token !== null,
      disconnected,
      connectorNames,
      connectorApps,
      ownCoreApp,
      pending: journal.length,
      pendingCommandAcks: commandAckOutbox.length,
      compatible: found ? found.compatible !== false : null,
      appVersion: found ? found.version : null,
      appProtocol: found ? found.bridge : null,
      extensionVersion: chrome.runtime.getManifest().version,
      extensionProtocol: BRIDGE_PROTOCOL,
      signInOffer: ready ? offer : null,
      ...(pairingError ? { pairError: pairingError } : {})
    };
  },
  async pair() {
    await load();
    // This message exists only behind the popup's Connect/Retry control. Advance the intent
    // generation so an older silent provision already on the wire cannot win after this
    // explicit reconnect, then tell the app this /pair is allowed to clear its durable latch.
    connectionEpoch++;
    const result = await provision(true);
    if (result && result.ok) {
      void drainCommandAcks()
        .then(() => drain())
        .then(() => drainCloses())
        .catch(() => undefined);
    }
    return result;
  },
  async unpair() {
    await load();
    closeWakeSocket();
    if (browserController) await (await browserController).revoke();
    clearDesktopInputRetries();
    // Invalidate any `/pair` already on the wire before changing the visible/persisted state.
    connectionEpoch++;
    token = null;
    // Remembered, not just cleared. Otherwise the next request — two seconds away in any
    // open tab — provisions a new token and the browser is connected again.
    disconnected = true;
    await renderingLeases(() => activeTabs?.revoke());
    pairingError = null;
    await persist();
    return { ok: true };
  },
  /** Ask every eligible ChatGPT tab to rebuild its Chat On Steroids activity stream now. */
  async overwriteNow() {
    await load();
    const known = Object.keys(tabConversations)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value));
    // The registry is authoritative for session lifetime, but it is populated only after a
    // page has bound/observed something. A valid ChatGPT tab can therefore be absent at the
    // exact moment the user turns Overwrite on. Discover the same host allowlist used by
    // extension-reload recovery and union it with the durable registry. Host permissions in
    // manifest.json already authorize URL-filtered tabs.query on these origins.
    const tabs = await unionQueriedChatGptTabs(known);
    let applied = 0;
    for (const id of tabs) {
      try {
        const result = await chrome.tabs.sendMessage(id, { type: 'clf-overwrite-now' });
        if (result && result.ok === true) applied += 1;
      } catch {
        // A tab may be between navigations/reloads and temporarily have no receiver. The
        // registry is tab-lifetime state, so do not retire it merely because one send raced.
      }
    }
    return { ok: true, tabs: applied, attempted: tabs.length };
  },
  /**
   * Everything this worker and the visible page know about the chat in front of the user.
   *
   * Read-only and popup-only. It exists because the three questions people actually have
   * — did it pick up this chat, what is the chat called, is anything reaching the app —
   * were previously unanswerable without opening the app's log next to the browser's.
   */
  async tabStatus() {
    await load();
    let active = null;
    try {
      const found = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      active = found && found.length > 0 ? found[0] : null;
    } catch {
      active = null;
    }
    const tab = active && typeof active.id === 'number' ? active.id : null;
    const key = tab === null ? null : String(tab);
    const isChat = isChatGptUrl(active && active.url);
    const bound = key ? cleanConversationId(tabConversations[key]) : null;
    const documentId = key && typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
    const navigationEpoch = key ? tabEpochs[key] : null;
    const provisional = tab !== null && documentId ? `tab-${tab}:${documentId}` : null;
    const terminal = key ? Object.prototype.hasOwnProperty.call(terminalDocuments, key) : false;

    let page = null;
    if (tab !== null && isChat) {
      try {
        page = await tabReply(tab, { type: 'clf-page-status' }, documentId ? { documentId } : undefined);
        if (key && ((documentId !== null && tabDocuments[key] !== documentId) ||
            tabEpochs[key] !== navigationEpoch || terminalDocuments[key])) page = null;
      } catch {
        // No live recorder in that document: an unreloaded tab from before this extension
        // was loaded, or a page still starting up. Reported as such rather than as an error.
        page = null;
      }
    }

    let chatTabs = 0;
    try {
      chatTabs = (await chrome.tabs.query({ url: CHATGPT_TAB_URLS })).length;
    } catch {
      chatTabs = 0;
    }

    const conversationId = bound || (page && cleanConversationId(page.conversationId)) || conversationFromUrl(active && active.url);
    return {
      tab,
      isChat,
      url: isChat ? String((active && active.url) || '') : null,
      conversationId,
      bound: bound !== null,
      documentId,
      epoch: key && Number.isSafeInteger(tabEpochs[key]) ? tabEpochs[key] : null,
      terminal,
      recorder: page !== null,
      page,
      chatTabs,
      pending: journal.filter(
        (entry) =>
          (conversationId && entry.conversationId === conversationId) ||
          (provisional && entry.provisional === provisional)
      ).length,
      pendingAll: journal.length,
      pendingCloses: closeOutbox.length,
      pendingCommandAcks: commandAckOutbox.length,
      delivery
    };
  },
  /**
   * Takes observations off a content script's hands.
   *
   * Answering ok means "journalled here", not "the app has it". That is the point: the
   * page can be reloaded a moment later, and this worker will keep retrying delivery.
   * Entries with no conversation id yet are journalled too, under the tab that saw
   * them, so the very first message of a fresh chat is durable before ChatGPT has
   * decided what to call the conversation.
   */
  async events(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    const key = tabKey(source);
    const chatgptProject = await tabChatgptProject(source, conversationId);
    const entries = (Array.isArray(message.entries) ? message.entries : []).map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const placed = chatgptProject ? { ...entry, chatgptProject } : entry;
      return placed.conversationId ? placed : { ...placed, provisional: key };
    });
    enqueue(entries);
    let ackBound = 0;
    if (message.conversationId) {
      bindProvisional(key, message.conversationId);
      ackBound = bindCommandAckProvisional(key, message.conversationId);
    }
    const stored = await persistJournal();
    if (ackBound > 0) await persistLive();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    if (ackBound > 0) await drainCommandAcks();
    const result = await drain();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    return { ok: true, pending: result.pending, durable: stored, projectBound: binding.projectBound };
  },

  /**
   * The tab now knows which conversation it is in.
   *
   * Everything it observed beforehand belongs to that conversation, including anything
   * journalled during a page load that happened before the id existed — the tab key
   * survives a reload, which is the whole reason it is the tab and not the page.
   */
  async bind(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    const key = tabKey(source);
    const bound = bindProvisional(key, String(message.conversationId || ''));
    const ackBound = bindCommandAckProvisional(key, String(message.conversationId || ''));
    if (bound > 0) {
      await persistJournal();
    }
    if (ackBound > 0) await persistLive();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    if (ackBound > 0) await drainCommandAcks();
    if (bound > 0) await drain();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    return { ok: true, bound, ackBound, projectBound: binding.projectBound };
  },
  async drain() {
    return drain();
  },
  /**
   * Registers exact request-id ownership for the currently live ChatGPT turn.
   *
   * Unlike normal transcript events this is an acknowledged identity operation: the app
   * creates/reuses the conversation session, stores the request-id join, reads it back, and
   * tells the page which ids are actually confirmed. content.js retries unconfirmed ids on a
   * later Fiber scan, so a sleeping worker/app can delay attribution but cannot silently turn a
   * known request into a permanent Unattributed call.
   */
  async correlate(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, error: 'bad_conversation_id' };
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, conversationId);
    if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'stale_document' };
    const calls = Array.isArray(message.calls) ? message.calls : [];
    if (calls.length === 0) return { ok: false, error: 'bad_request_evidence' };
    const agent = typeof message.agent === 'string' && /^[a-z0-9-]{1,40}$/i.test(message.agent) ? message.agent : null;
    const agentCommandId = agent && typeof message.agentCommandId === 'string' && message.agentCommandId.length <= 200
      ? message.agentCommandId
      : null;
    const result = await call('/correlations', {
      method: 'POST',
      body: JSON.stringify({ conversationId, calls, ...(agent && agentCommandId ? { agent, agentCommandId } : {}) })
    });
    if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'stale_document' };
    return binding.projectBound && result.data && typeof result.data === 'object'
      ? { ...result, data: { ...result.data, projectBound: binding.projectBound } }
      : result;
  },
  async activity(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // Goal drafts are conversation-scoped in the app but browser writes are tab-scoped. Tell
    // the app which tab is polling so two tabs showing the same chat cannot both receive and
    // submit one ready Goal draft.
    const query =
      `?conversationId=${encodeURIComponent(message.conversationId)}` +
      `&since=${Number(message.since) || 0}` +
      `&goalClient=${encodeURIComponent(String(source.tab))}` +
      // Forward only the helper states this document may report; these are diagnostics.
      (['absent', 'empty', 'ok'].includes(message.fiber) ? `&fiber=${message.fiber}` : '') +
      (typeof message.generating === 'boolean' ? `&generating=${message.generating ? 1 : 0}` : '') +
      (typeof message.approval === 'boolean' ? `&approval=${message.approval ? 1 : 0}` : '') +
      approvalQuery(message);
    const result = await call(`/activity${query}`);
    if (ownsDocument(source) && result.ok && result.data && await acceptBrowserRevivals(result.data)) {
      await recoverDeferredRevivals();
    }
    // A fresh chat the app wants opened beside this one. Offered only to the home chat's own
    // poll, so the window this tab is in is the window its successor is created in.
    if (ownsDocument(source) && result.ok && result.data && result.data.placement) {
      await placeSuccessorChat(result.data.placement, source.tab);
    }
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /** Reads one already-recorded call only for the exact currently bound page document. */
  async activity_detail(message, _sender, source) {
    await load();
    const conversationId = cleanConversationId(message.conversationId);
    const callId = typeof message.callId === 'string' && message.callId.length > 0 && message.callId.length <= 200
      ? message.callId
      : null;
    const detailRevision = Number.isSafeInteger(message.detailRevision) && message.detailRevision > 0
      ? message.detailRevision
      : null;
    if (!conversationId || !callId || detailRevision === null) {
      return { ok: false, status: 400, error: 'bad_activity_detail' };
    }
    const current = async () => {
      if (!ownsDocument(source) || cleanConversationId(tabConversations[String(source.tab)]) !== conversationId) return false;
      const tab = await chrome.tabs.get(source.tab).catch(() => null);
      return Boolean(
        tab && !tab.pendingUrl && tab.status !== 'loading' && ownsDocument(source) &&
        cleanConversationId(tabConversations[String(source.tab)]) === conversationId &&
        conversationFromUrl(tab.url) === conversationId
      );
    };
    if (!(await current())) return { ok: false, error: 'stale_document' };
    const result = await call('/activity/detail', {
      method: 'POST',
      body: JSON.stringify({ conversationId, callId, detailRevision })
    });
    return await current() ? result : { ok: false, error: 'stale_document' };
  },
  /** Repair both sides of the reader protocol in this exact browser document. */
  async repair_fiber(_message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // An unpacked extension can retain a cached recorder while executeScript reads
    // a newer helper from disk. Repairing only MAIN repeats that protocol mismatch
    // forever, so Continue never obtains its required fresh native-final check.
    const repaired = await restoreChatgptTab(source.tab, () => ownsDocument(source), source.documentId);
    return !ownsDocument(source) ? { ok: false, error: 'stale_document' } :
      repaired ? { ok: true } : { ok: false, error: 'fiber_repair_failed' };
  },
  async closed(message, _sender, source) {
    // releaseTab drains the queue and posts /closed itself, and only when this was the
    // last live tab on the conversation.
    return releaseTab(source.tab, message.conversationId, source.documentId, source.navigationEpoch,
      spendTabReuse(source.tab, message.conversationId, source.documentId));
  },
  async compact(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // MessageSender.url can still name the document's initial New Chat address after
    // ChatGPT assigns /c/B through an SPA transition. Read Chrome's current tab and
    // retain the exact document/epoch lease across that await before accepting its route.
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!ownsDocument(source) || !tab || !isChatGptUrl(tab.url))
      return { ok: false, error: 'stale_document' };
    const named = cleanConversationId(message.conversationId);
    // Destination permits precede the first Send and therefore have no chat route.
    // Loading that same leased document is normal; leaving it for another route is not.
    // Named source checkpoints still require a fully settled matching conversation.
    if (named
      ? (tab.pendingUrl || tab.status === 'loading' || conversationFromUrl(tab.url) !== named)
      : (conversationFromUrl(tab.url) !== null ||
          (tab.pendingUrl && tab.pendingUrl !== tab.url)))
      return { ok: false, error: 'stale_document' };
    const sourceUrl = tab.url;
    const result = await call('/compact', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: message.conversationId,
        ...(sourceUrl ? { project: projectFromUrl(sourceUrl) } : {}),
        resume: message.resume !== false,
        cancel: message.cancel === true,
        ticket: message.ticket === true,
        automatic: message.automatic === true,
        ...((message.destinationAttempt === true || message.destinationDispatch === true || message.destinationLost === true)
          ? { commandId: String(message.commandId || ''), client: String(message.client || '') } : {}),
        // The capture. `token` names the transaction the page was given when it marked the
        // compaction turn, and `summary` is that turn's own answer. Both are forwarded
        // verbatim and only together: the app refuses a brief whose token does not name an
        // open continuation for this chat, which is what keeps some other tab's text from
        // ever becoming this session's handoff.
        ...(message.destinationDispatch === true && message.pickerProof ? {pickerProof: message.pickerProof} : {}),
        ...compactCheckpointFields(message)
      })
    });
    // Chat B, for this window. The app produced it inside this very request precisely so that
    // the browser holding chat A is the browser that opens its successor — see
    // placeSuccessorChat for what the operating system does with the URL instead.
    if (ownsDocument(source) && result.ok && result.data && result.data.placement) {
      await placeSuccessorChat(result.data.placement, source.tab);
    }
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The goal loop: this page saw its turn genuinely finish and wants the next user message.
   *
   * The API key never comes near this worker. The app is handed the conversation id and the
   * generation id and answers with a draft — which is also why `turnId` is forwarded
   * verbatim: it is the app's idempotency key, and a retried send must not become a second
   * message in somebody's chat.
   */
  async goal_draft(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // Goal builds its prompt from the app's durable session transcript. The final assistant
    // row that caused this request can still be only in this worker's storage.session journal
    // when an earlier /events call was delayed or failed. Spend no OpenRouter request until
    // that row has crossed the same /events boundary normal transcript delivery uses.
    if (!(await deliverConversationJournal(conversationId))) {
      return { ok: false, status: 503, error: 'transcript_not_delivered', retryable: true };
    }
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/draft', {
      method: 'POST',
      body: JSON.stringify({
        conversationId,
        turnId: String(message.turnId || ''),
        clientId: String(source.tab),
        ...(message.nativeBusy === true ? { nativeBusy: true } : {}),
        ...(message.terminalRequired === true ? { terminalRequired: true } : {})
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * Selects the exact tab whose owned document is about to act on its own — a Goal draft, an
   * automatic Compact & Resume.
   *
   * The sender is the locator. Never search by conversation and never open a fallback: focus is
   * only presentation after the content script has independently decided to act. That keeps
   * background visibility out of completion/draft/compaction authority and makes a duplicate
   * tab impossible on this path.
   */
  async focus_tab(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    const key = String(source.tab);
    const registeredConversation = cleanConversationId(tabConversations[key]);
    if (registeredConversation && registeredConversation !== conversationId) {
      return { ok: false, error: 'stale_conversation' };
    }
    if (!registeredConversation) {
      await noteTabConversation(source, conversationId);
      if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    }
    // A page in the app's tab group sits in the user's own window (#128): selecting it would
    // switch what they are looking at, so the courtesy is skipped there.
    const placed = await chrome.tabs.get(source.tab).catch(() => null);
    if (await inAppGroup(placed).catch(() => false)) {
      return ownsDocument(source) ? { ok: true, focused: false } : { ok: false, error: 'stale_document' };
    }
    try {
      await chrome.tabs.update(source.tab, { active: true });
    } catch {
      // Focus is a courtesy. The page owns Goal regardless, so browser/UI refusal must not turn
      // a valid hidden completion into a failed continuation.
      return ownsDocument(source) ? { ok: false, error: 'focus_failed' } : { ok: false, error: 'stale_document' };
    }
    return ownsDocument(source) ? { ok: true, focused: true } : { ok: false, error: 'stale_document' };
  },
  /** Typed, or given up on. Either way that draft is spent. */
  async goal_ack(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/ack', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: message.conversationId,
        token: String(message.token || ''),
        ...(message.nativeBusy === true ? { nativeBusy: true } : {}),
        clientId: String(source.tab)
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * This chat's specific goal, set or cleared from the settings sheet.
   *
   * The text is the user's own and goes straight through; the app trims it and answers with
   * what it actually stored, which is what the sheet then draws.
   *
   * `mode` is the button the goal was written under — "add specific goal" or "add specific
   * loop" — and the app pins it as this chat's own switch in the same write. Only those two
   * words cross; anything else is dropped rather than passed on, so a malformed sheet cannot
   * put a third mode into a durable file.
   */
  async goal_objective(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/objective', {
      method: 'POST',
      body: JSON.stringify({ conversationId, text: String(message.text || ''), ...goalMode(message) })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The opening message for a chat ChatGPT has not named yet.
   *
   * No conversation id, because there is none to send: this is the request whose answer
   * becomes the message that causes ChatGPT to issue one. Everything else about it is an
   * ordinary goal draft, and the key stays in the app exactly as it does for those.
   */
  async goal_open(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/open', {
      method: 'POST',
      timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ text: String(message.text || ''), ...goalMode(message) })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The same two settings, for a chat that has no feed to read them from.
   *
   * `/activity` carries them otherwise, and it needs a conversation id. A New Chat has none
   * and is still somewhere a goal can be written, so the sheet above that composer asks for
   * them directly. Read-only, and conversation-free by construction.
   */
  async settings_get(_message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/settings', { method: 'GET' });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /** The composer's settings menu, which owns exactly two switches. */
  async settings_set(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const requestedConversation = cleanConversationId(message.conversationId);
    const key = String(source.tab);
    const registeredConversation = cleanConversationId(tabConversations[key]);
    if (requestedConversation && registeredConversation && requestedConversation !== registeredConversation) {
      return { ok: false, error: 'stale_conversation' };
    }
    if (requestedConversation && !registeredConversation) {
      await noteTabConversation(source, requestedConversation);
      if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    }
    // A named chat's auto-compaction switch is not anonymous global authority. Pass the
    // document's proven conversation to the app so worker-role policy is enforced there even
    // if stale UI state somehow reaches this handler.
    const conversationId = cleanConversationId(tabConversations[key]) ?? requestedConversation;
    const body = {};
    if (typeof message.autoCompact === 'boolean') body.autoCompact = message.autoCompact;
    if (typeof message.loopAfterTurn === 'boolean') body.loopAfterTurn = message.loopAfterTurn;
    // Goal and Loop are one setting behind two switches, and the app refuses a body carrying
    // both. Pass through whichever one the sheet actually moved.
    if (typeof message.goal === 'boolean') body.goal = message.goal;
    else if (typeof message.loop === 'boolean') body.loop = message.loop;
    // The conversation, whichever switch moved. Auto-compaction needs it so worker-role policy
    // is enforced in the app; Goal and Loop need it because they are now that chat's own setting,
    // and a sheet drawn beside one conversation is answering about that conversation. A New Chat
    // has none, and moves the app-wide default it would have inherited.
    if (conversationId) body.conversationId = conversationId;
    const result = await call('/settings', { method: 'POST', body: JSON.stringify(body) });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async stop_redeem(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || conversationFromUrl(tab.url) !== message.conversationId) return { ok: false, error: 'wrong_conversation' };
    const result = await redeemCommand(String(message.id || ''), String(message.client || ''), message.conversationId);
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async stop_ack(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || conversationFromUrl(tab.url) !== message.conversationId ||
        typeof message.turnId !== 'string' || !message.turnId || message.turnId.length > 256) return { ok: false, error: 'wrong_turn' };
    return ackCommand(String(message.id || ''), message.status === 'sent' ? 'sent' : 'failed', message.error,
      message.conversationId, null, message.client, source, message.turnId);
  },
  /**
   * How far a redeemed command's page got: a step name only, never its text. The app keeps the
   * last one so a command that runs out of time can say where it stopped. Best effort.
   */
  /** A ChatGPT announcement the page closed (CLF_DOM.dismissAnnouncements), for one app log line. */
  async page_note(message) {
    const conversationId = cleanConversationId(message?.conversationId);
    let body = null;
    if (message?.note === 'announcement-closed') {
      const heading = typeof message.heading === 'string' ? message.heading.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
      body = { note: 'announcement-closed', heading, conversationId };
    } else if (message?.note === 'history-retry') {
      // #2364: why a history Retry was pressed without a fresh word from the app: a fixed case and an age, nothing of the page.
      if (!['stale', 'no-reply', 'pull-failed', 'no-word'].includes(message.basis) || !Number.isFinite(message.ageSec) ||
          message.ageSec < 0 || message.ageSec > 31_536_000) return { ok: false };
      body = { note: 'history-retry', basis: message.basis, ageSec: Math.floor(message.ageSec), conversationId };
    } else if (message?.note === 'input-held' && ['page-moved', 'chat-moved-on', 'question-gone', 'still-answering', 'turn-held', 'tool-running', 'no-composer', 'composer-hidden', 'recovery-question-changed',
        'recovery-question-unreadable', 'recovery-not-ready'].includes(message.reason) &&
        typeof message.inputId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(message.inputId)) {
      // Only the question-changed hold names the question the page read, and when its document loaded (#2184).
      const named = message.reason === 'recovery-question-changed' && typeof message.newestUser === 'string' &&
        message.newestUser.length > 0 && message.newestUser.length <= 256 && !/[\u0000-\u001f\u007f]/.test(message.newestUser) &&
        Number.isFinite(message.documentSince) && message.documentSince > 0;
      body = { note: 'input-held', reason: message.reason, inputId: message.inputId, conversationId,
        ...(named ? { newestUser: message.newestUser, documentSince: Math.floor(message.documentSince) } : {}) };
    }
    if (!body) return { ok: false };
    // Best effort, and never in the tab's queue: a claim or receipt behind it must not wait on a log line.
    void call('/page-note', { method: 'POST', body: JSON.stringify(body) }).catch(() => undefined);
    return { ok: true };
  },
  async command_step(message, _sender, source) {
    const id = typeof message.id === 'string' ? message.id.slice(0, 128) : '';
    const step = typeof message.step === 'string' ? message.step.slice(0, 32) : '';
    if (!id || !step) return { ok: false };
    const body = { id, client: String(message.client || '').slice(0, 64), step,
      // The app validates the fixed diagnostic shape; old apps ignore this optional field.
      ...(message.modelSelection && typeof message.modelSelection === 'object' && JSON.stringify(message.modelSelection).length <= 8192
        ? { modelSelection: message.modelSelection } : {}) };
    if (step === 'model-diagnostic') return { ok: queueModelDiagnostic(body, source) };
    const result = await call('/commands/step', { method: 'POST', body: JSON.stringify(body) });
    // A worker's later stage can move its deadline; the page needs the new one (older apps send none).
    const expiresAt = result.data?.expiresAt;
    return { ok: result.ok === true, ...(Number.isFinite(expiresAt) && expiresAt > 0 ? { expiresAt } : {}) };
  },
  /** The marked page asking for the one command it was opened for. */
  async redeem(message) {
    return redeemCommand(
      String(message.id || ''),
      String(message.client || ''),
      typeof message.conversationId === 'string' ? message.conversationId : null,
      message.projectEntry === true,
      message.exactPickerDispatch === true
    );
  },
  /**
   * A revival page has positively identified the exact target chat but it is not submit-ready
   * yet. Persist only its inert correlation marker so a service-worker/browser restart can put
   * the same durable app command back in front of that conversation. No command text is copied.
   */
  async defer_revival(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const id = deferredRevivalId(message.id);
    if (!id) return { ok: false, error: 'bad_command_id' };
    const senderTabId = Number.isInteger(source?.tab) ? source.tab : null;
    const remembered = await rememberDeferredRevival(id, conversationId, true);
    if (remembered && senderTabId !== null) deferredRevivalOffers.set(id, senderTabId);
    return remembered ? { ok: true, deferred: true } : { ok: false, error: 'bad_command_id' };
  },
  async forget_revival(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    await forgetDeferredRevival(message.id);
    return { ok: true };
  },
  async ack(message, _sender, source) {
    const result = await ackCommand(
      String(message.id || ''),
      message.status === 'failed' ? 'failed' : 'sent',
      message.error,
      message.conversationId,
      message.agent,
      message.client,
      source,
      undefined,
      message.detail
    );
    // ackCommand first made this irreversible page result durable in the browser-owned outbox.
    // From that point recovery must never reopen the pre-send marker, even if the bridge HTTP
    // response itself was lost; the outbox is now the sole retry path.
    await forgetDeferredRevival(message.id);
    return result;
  }
};

/** This browser's own name and version, for the diagnostics report; nothing else about it. */
async function browserIdentity() {
  const clean = (name, version) => /^[A-Za-z0-9 ._-]{1,40}$/.test(String(name || '')) && /^[0-9][0-9.]{0,30}$/.test(String(version || ''))
    ? { name: String(name), version: String(version) } : null;
  try {
    // Firefox answers for itself; Chrome-family browsers have no such call.
    if (typeof browser !== 'undefined' && typeof browser.runtime?.getBrowserInfo === 'function') {
      const info = await browser.runtime.getBrowserInfo();
      const named = clean(info?.name, info?.version);
      if (named) return named;
    }
  } catch { /* Fall through to the Chrome-family brands. */ }
  try {
    const data = navigator.userAgentData;
    const values = data && typeof data.getHighEntropyValues === 'function' ? await data.getHighEntropyValues(['fullVersionList']) : null;
    const brands = (Array.isArray(values?.fullVersionList) ? values.fullVersionList : Array.isArray(data?.brands) ? data.brands : [])
      .filter(entry => !/not.?a.?brand/i.test(String(entry?.brand || '')));
    // "Chromium" is listed by every Chrome-family browser; the other brand says which one it is.
    const entry = brands.find(item => item.brand !== 'Chromium') || brands[0];
    const named = entry && clean(entry.brand, entry.version);
    if (named) return named;
  } catch { /* Unknown below. */ }
  return { name: 'unknown', version: null };
}

/**
 * Browser and ChatGPT tab facts for the diagnostics report (2026-10-15): the browser's name and
 * version, ChatGPT tabs counted by state, and which of ChatGPT's controls the most recently used
 * awake tab still has. Counts and booleans only.
 */
async function environmentDiagnostics() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS }); } catch { tabs = []; }
  if (!Array.isArray(tabs)) tabs = [];
  const backgroundWindow = await storedBackgroundWindow().catch(() => null);
  const count = test => tabs.filter(test).length;
  const awake = tabs.filter(tab => Number.isInteger(tab.id) && tab.status === 'complete' && tab.discarded !== true && tab.frozen !== true && tab.incognito !== true)
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  let page = null;
  if (awake.length) {
    try {
      // A structural picker miss is read again after five seconds, so this answer may take a little longer.
      const reply = await tabReply(awake[0].id, { type: 'clf-page-checks' }, undefined, 9000);
      if (reply && typeof reply === 'object') {
        page = {
          composer: reply.composer === true, sendArea: reply.sendArea === true, modelMenu: reply.modelMenu === true, plusMenu: reply.plusMenu === true,
          ...(typeof reply.modelPicker === 'string' && /^(?:ok|not-shown|hydrating|unknown|drift:(?:no-owner|no-models-data|over-bounds|no-version|no-choice|selection-mismatch|invalid-reply))$/.test(reply.modelPicker) ? { modelPicker: reply.modelPicker } : {}),
          ...(typeof reply.modelPickerEpisode === 'string' && /^[0-9a-f]{8}\.[1-9][0-9]{0,5}$/.test(reply.modelPickerEpisode) ? { modelPickerEpisode: reply.modelPickerEpisode } : {}),
          ...(typeof reply.renameControl === 'boolean' ? { renameControl: reply.renameControl } : {}),
          language: typeof reply.language === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(reply.language) ? reply.language : null
        };
      }
    } catch { page = null; }
  }
  return {
    browser: await browserIdentity(),
    tabs: {
      open: tabs.length,
      discarded: count(tab => tab.discarded === true),
      frozen: count(tab => tab.frozen === true),
      loading: count(tab => tab.status === 'loading'),
      grouped: count(tab => Number.isInteger(tab.groupId) && tab.groupId >= 0),
      inBackgroundWindow: Number.isInteger(backgroundWindow?.id) ? count(tab => tab.windowId === backgroundWindow.id) : 0
    },
    page
  };
}

/** The snapshot is published on every maintenance pass; a page is asked at most once a minute. */
let environmentCache = null;
async function cachedEnvironmentDiagnostics() {
  if (environmentCache && Date.now() - environmentCache.at < 60_000) return environmentCache.value;
  const value = await environmentDiagnostics().catch(() => null);
  environmentCache = { at: Date.now(), value };
  return value;
}

/** Snapshot sent only to the current paired bridge; it does not grant work or recovery. */
async function companionDiagnosticSnapshot(found) {
  // Bounded like followApp's read: a storage that never answers must not hold every later report back.
  await followSettled();
  let readFailed = null;
  const preferences = await boundedStorageGet([RENDER_STREAM_KEY, SHOW_TIMES_KEY, APP_LANGUAGE_KEY])
    .catch(error => { readFailed = String(error?.message || error).slice(0, 200); return {}; });
  const languageState = appLanguageState();
  return {
    capturedAt: Date.now(),
    ...(closeOutboxDecision ? { closeOutboxDecision } : {}),
    language: { ...languageState, error: languageState.error ?? readFailed,
      stored: typeof preferences[APP_LANGUAGE_KEY] === 'string' ? preferences[APP_LANGUAGE_KEY] : null },
    status: {
      connected: found !== null,
      port: found ? found.port : null,
      paired: token !== null,
      disconnected,
      pending: journal.length,
      pendingCommandAcks: commandAckOutbox.length,
      compatible: found ? found.compatible !== false : null,
      appVersion: found ? found.version : null,
      appProtocol: found ? found.bridge : null,
      extensionVersion: chrome.runtime.getManifest().version,
      extensionProtocol: BRIDGE_PROTOCOL,
      pairError: pairingError
        ? { error: String(pairingError.error || ''), message: String(pairingError.message || '') }
        : null
    },
    preferences: { overwrite: preferences[RENDER_STREAM_KEY] !== false, durations: preferences[SHOW_TIMES_KEY] === true },
    // Defaults on a fresh install are not choices; the app keeps only values someone stored.
    preferencesStored: RENDER_STREAM_KEY in preferences || SHOW_TIMES_KEY in preferences,
    tab: await HANDLERS.tabStatus(),
    environment: await cachedEnvironmentDiagnostics(),
    errorPageReloads: await loadErrorPageReloads().then(() => ({ count: errorPageReloadCount, lastAt: lastErrorPageReloadAt,
      ...(errorPageSkip ? { skipped: errorPageSkip } : {}) }))
  };
}

// A change that must reach the app (an error-page reload) while a report is already under way:
// that report may have taken its snapshot before the change, so one more follows it.
let companionDiagnosticsDirty = false;
function publishCompanionDiagnostics(changed = false) {
  if (companionDiagnosticsFlight && changed) companionDiagnosticsDirty = true;
  if (companionDiagnosticsFlight || !token || disconnected) return companionDiagnosticsFlight;
  const intent = connectionEpoch, credential = token, endpoint = port;
  const work = (async () => {
    const found = await discover();
    if (!found) return;
    const snapshot = await companionDiagnosticSnapshot(found);
    if (intent !== connectionEpoch || credential !== token || endpoint !== port || disconnected) return;
    await call('/diagnostics', { method: 'POST', body: JSON.stringify(snapshot) });
  })().catch(() => undefined).finally(() => {
    if (companionDiagnosticsFlight === work) companionDiagnosticsFlight = null;
    if (companionDiagnosticsDirty) { companionDiagnosticsDirty = false; void publishCompanionDiagnostics(); }
  });
  companionDiagnosticsFlight = work;
  return work;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = message && typeof message.type === 'string' ? HANDLERS[message.type] : null;
  if (!handler) {
    sendResponse({ ok: false, error: 'unknown_message' });
    return false;
  }
  const owned = new Set([
    'stop_redeem',
    'stop_ack',
    'desktop_input',
    'page_note',
    'model_catalog',
    'project_catalog',
    'plugin_refresh',
    'project_create',
    'web_chat_rename_commit',
    'core_plugin',
    'load_failure',
    'conversation_deleted',
    'project_unavailable',
    'usage_observation',
    'events',
    'bind',
    'activity',
    'activity_detail',
    'correlate',
    'closed',
    'compact',
    'goal_draft',
    'focus_tab',
    'goal_ack',
    'goal_objective',
    'goal_open',
    'settings_set',
    'settings_get',
    'repair_fiber',
    'redeem',
    'command_step',
    'defer_revival',
    'forget_revival',
    'ack'
  ]);
  const run = async () => {
    let source = null;
    if (owned.has(message.type)) {
      source = await authorizeDocument(sender, message);
      if (!source.ok) return source;
    }
    return handler(message, sender, source);
  };
  const id = tabId(sender);
  const operation = owned.has(message.type) || message.type === 'register_document' ? serializeTab(id, run) : run();
  operation.then(sendResponse, (err) =>
    sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
  );
  return true;
});

/**
 * Best current conversation identity for one ChatGPT tab.
 *
 * A concrete `/c/<id>` URL wins. During full reload/startup Chrome can temporarily expose only
 * the ChatGPT root, a pending URL, or no URL at all while our tab registry still durably knows
 * which conversation this numeric tab represents. That transient shape must count as "the exact
 * worker tab is present" for revival routing, otherwise recovery creates a duplicate tab ~at
 * random depending on which lifecycle event won the race.
 *
 * The registry is deliberately ignored when a concrete *different* conversation is in the URL;
 * that is a real A->B navigation and stale registry state must not keep A artificially present.
 */
function conversationForTab(tab) {
  if (!tab || typeof tab.id !== 'number') return null;
  const current = conversationFromUrl(tab.url);
  if (current) return current;
  const pending = conversationFromUrl(tab.pendingUrl);
  if (pending) return pending;
  const urls = [tab.url, tab.pendingUrl].filter((value) => typeof value === 'string' && value);
  if (urls.some((value) => !isChatGptUrl(value))) return null;
  return cleanConversationId(tabConversations[String(tab.id)]);
}

// Document unload is not conversation lifetime. A real tab close is: reload keeps the
// same tab id, while closing it wakes the service worker and retires only that tab's claim.
chrome.tabs.onRemoved.addListener((id) => {
  void activeTabs?.navigation(id).catch(() => undefined);
  clearDeferredRevivalOffersForTab(id);
  if (discardProtectedTabs[String(id)]) {
    delete discardProtectedTabs[String(id)];
    void persistLive().catch(() => undefined);
  }
  void serializeTab(id, async () => {
    await load();
    const key = String(id), removal = tabRemovals[key];
    const byExtension = Boolean(removal && removal.documentId === tabDocuments[key] &&
      removal.navigationEpoch === tabEpochs[key] && removal.conversationId === tabConversations[key]);
    const documentId = await markTerminal(id);
    const result = await releaseTab(id, null, documentId, null, byExtension);
    if (removal && tabRemovals[key] === removal) {
      delete tabRemovals[key];
      await persistLive();
    }
    return result;
  }).catch(() => undefined);
});

// A tab can survive while its ChatGPT document does not: navigating it to another site kills
// the content script, so neither pagehide nor any later observer can retire this conversation.
// onRemoved never fires because the tab itself still exists. A URL outside ChatGPT is terminal
// here, and so is a full document load of any ChatGPT URL that is concretely not chat A's own:
// the root, another chat, a project page. The user typing chatgpt.com into a Prime's tab used to
// leave A bound to that tab until some later chat happened to be given an id there, so the app
// never heard that A's page was gone and never reopened it (2026-09-03). A same-chat reload
// carries A's own URL and stays ambiguous until the replacement document binds. Chrome also
// emits loading+URL for history.replaceState; only its exact document can prove that route.
chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => {
  if (!changeInfo) return;
  const documentId = tabDocuments[String(id)];
  // Chrome's InjectionResult owns document identity. Reading the new location in
  // that exact document distinguishes SPA routing from a dying page or reload,
  // without relying on tab loading/focus or running any provider handlers.
  const sameDocument = typeof changeInfo.url === 'string' && isChatGptUrl(changeInfo.url) &&
    documentId && tab?.url === changeInfo.url && !tab.pendingUrl
    ? browserReply(() => chrome.scripting.executeScript({ target: { tabId: id, documentIds: [documentId] },
      injectImmediately: true, func: () => location.href })).then(results =>
      ownsDocument({ tab: id, documentId }) && Array.isArray(results) && results.some(result => result.frameId === 0 &&
        result.documentId === documentId && result.result === changeInfo.url)).catch(() => false)
    : Promise.resolve(false);
  if (changeInfo.status === 'loading' || typeof changeInfo.url === 'string') {
    const rendering = activeTabs?.owns(id);
    void sameDocument.then(async same => {
      if (documentId && tabDocuments[String(id)] !== documentId) return;
      // The page's own once-a-second check can run far less often in a hidden tab (Firefox's
      // minimized window for app-opened chats, 2026-10-15); a Send waiting there on its new
      // chat's address learns it now. Messages reach such a page at once; its timers do not.
      if (same) void tabReply(id, { type: 'clf-route-changed' }, { documentId }).catch(() => undefined);
      await renderingLeases(() => activeTabs?.navigation(id, same ? tab : null));
      if (rendering && same) return maintain(true);
    }).catch(() => undefined);
  }
  const fullNavigation = changeInfo.status === 'loading';
  const completedNavigation = changeInfo.status === 'complete';
  const leftChatGpt = typeof changeInfo.url === 'string' && !isChatGptUrl(changeInfo.url);
  if (!fullNavigation && !completedNavigation && !leftChatGpt) return;
  // An unproved loading transition conservatively retires the old document.
  // A replacement must register its own MessageSender.documentId before IPC.
  if (completedNavigation && !leftChatGpt) {
    // Registration can offer input before this page is usable. Loading completion
    // must re-read the outbox instead of leaving that unclaimed offer until the
    // 30-second alarm. Reuse the elected tab and single maintenance flight; the
    // app's current claim/receipt still decides whether anything may be sent.
    void load().then(async () => {
      if (Object.values(inputOpenings).some(opening => opening.tab === id) ||
          discardProtectedTabs[String(id)]?.commandId) return maintain(true);
      const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
      if (owner?.tab === id && !owner.handedToInput) return maintain(true);
    }).catch(() => undefined);
    void (async () => {
      const key = String(id);
      const { documentId, epoch, conversation } = await serializeTab(id, async () => ({
        documentId: tabDocuments[key], epoch: tabEpochs[key],
        conversation: cleanConversationId(tabConversations[key])
      }));
      // With ChatGPT-only host permission Chrome hides an external destination's URL.
      // Loading alone is ambiguous. A completed tab absent from a successful ChatGPT
      // query proves departure without requesting access to the user's other sites.
      const stillDeparting = () => Boolean(documentId) && tabDocuments[key] === documentId &&
        tabEpochs[key] === epoch && terminalDocuments[key] === documentId;
      if (!conversation || !stillDeparting()) return;
      try {
        const tab = await chrome.tabs.get(id);
        const targetUrl = tab?.pendingUrl || tab?.url;
        if (tab?.status !== 'complete' || (targetUrl && isChatGptUrl(targetUrl))) return;
        const present = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
        if (!Array.isArray(present) || present.some((tab) => tab.id === id) || !stillDeparting()) return;
      } catch {
        // Query failure is unknown presence, never permission to detach a live chat.
        return;
      }
      // Let replacement-document registration proceed while the browser query is pending.
      // Re-enter the tab's mutation queue only to commit the still-current departure.
      return serializeTab(id, () => stillDeparting() ?
        releaseTab(id, conversation, documentId, epoch) : undefined);
    })().catch(() => undefined);
    return;
  }
  void serializeTab(id, async () => {
    if (await sameDocument || (documentId && tabDocuments[String(id)] !== documentId)) return;
    if (fullNavigation || leftChatGpt) clearDeferredRevivalOffersForTab(id);
    // A brand-new chat can be reloaded before ChatGPT has assigned /c/<id>. Keep only that
    // id-less root reload's provisional journal across the document swap. It is parked under
    // a reload-only key and adopted by the replacement document when it registers. Known-chat
    // navigations do not use this path, so chat A cannot hand its provisional observations to B.
    // The known chat this tab is concretely leaving for another ChatGPT URL, or null.
    let departed = null;
    if (fullNavigation && !leftChatGpt) {
      const key = String(id);
      const knownConversation = cleanConversationId(tabConversations[key]);
      let targetUrl = typeof changeInfo.url === 'string' ? changeInfo.url : '';
      if (!targetUrl) {
        try {
          const tab = await chrome.tabs.get(id);
          targetUrl = typeof tab?.pendingUrl === 'string' && tab.pendingUrl ? tab.pendingUrl :
            typeof tab?.url === 'string' ? tab.url : '';
        } catch {
          targetUrl = '';
        }
      }
      let rootReload = false;
      try {
        const url = new URL(targetUrl);
        rootReload = isChatGptUrl(targetUrl) && (url.pathname === '/' || url.pathname === '');
      } catch {
        rootReload = false;
      }
      const documentId = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
      // Not an ambiguous reload: Chrome is replacing known chat A's document with a URL that is
      // not A's. releaseTab() below retires A here and now — its provisional observations are
      // too old to be adopted by whatever loads next, and its final tab leaving is the app's
      // cue to bring it back if a turn is still running in it.
      if (knownConversation && targetUrl && (!isChatGptUrl(targetUrl) || conversationFromUrl(targetUrl) !== knownConversation)) {
        departed = knownConversation;
      } else if (!knownConversation && rootReload && documentId) {
        await carryFreshReloadProvisional(id, documentId);
      }
    }
    const departedDocument = await markTerminal(id);
    // A full ChatGPT navigation may be a normal reload of the same conversation. Block the
    // dying document immediately, but preserve the conversation until the replacement page
    // binds and proves whether it is the same chat or a different one.
    if (fullNavigation && !leftChatGpt && !departed) return { ok: true, closed: false };
    return releaseTab(id, departed, departedDocument, null, spendTabReuse(id, departed, departedDocument));
  }).catch(() => undefined);
});

// -------------------------------------------------------------------- recovery

/**
 * Restores the page half of the bridge after this extension itself is updated/reloaded.
 *
 * Chrome invalidates an extension's isolated content-script world when the extension is
 * reloaded, but it does not reload the user's already-open ChatGPT document. The dead
 * content.js then cannot send observations, request-id evidence or even the conversation's
 * first /events batch, while fiber.js can remain visibly alive in the page's MAIN world.
 * That exact split produces a healthy MCP tunnel plus a permanently growing Unattributed
 * session and no session at all for the ChatGPT tab.
 *
 * runtime.onInstalled fires for unpacked Reload as an update, so repair only at that real
 * lifecycle boundary — never from the service worker's ordinary wake/sleep cycle. The
 * isolated content script has its own one-instance guard because a newly loading page can
 * receive both its static manifest injection and this recovery injection.
 */
const CHATGPT_TAB_URLS = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];
const PAGE_RECORDER_VERSION = 22;

let deferredRecoveryWork = null;

function clearDeferredRevivalOffersForTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  for (const [id, offeredTab] of [...deferredRevivalOffers.entries()]) {
    if (offeredTab === tabId) deferredRevivalOffers.delete(id);
  }
}

function offerDeferredRevivalToTab(entry, tab) {
  if (!entry || !tab || typeof tab.id !== 'number') return false;
  const id = deferredRevivalId(entry.id);
  const conversationId = cleanConversationId(entry.conversationId);
  if (!id || !conversationId) return false;
  if (deferredRevivalOffers.get(id) === tab.id) return true;
  deferredRevivalOffers.set(id, tab.id);
  try {
    const offered = chrome.tabs.sendMessage(tab.id, {
      type: 'clf-run-command',
      id,
      conversationId,
      // This is browser-restart recovery of a marker that may already have been superseded by a
      // later app wake. content.js may abandon it only while it is still pre-redeem; a fresh
      // reuse handoff is never allowed to preempt an already redeeming/owned command.
      deferredRecovery: true
    });
    void Promise.resolve(offered).then(
      (reply) => {
        // A claimed response means this document crossed the durable bridge lease and remains
        // the sole owner until ACK. Every other response means this offer did not take custody;
        // allow a later document-registration/recovery signal to retry the same existing tab.
        if (!reply || reply.ok !== true || reply.claimed !== true) {
          if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
        }
      },
      () => {
        if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
      }
    );
    return true;
  } catch {
    if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
    return false;
  }
}

function deferredRevivalUrl(entry) {
  if (!entry || !deferredRevivalId(entry.id) || !cleanConversationId(entry.conversationId)) return null;
  const url = new URL(`https://chatgpt.com/c/${entry.conversationId}`);
  url.searchParams.set('clf', entry.id);
  url.hash = `clf=${encodeURIComponent(entry.id)}`;
  return url.toString();
}

/**
 * Opens a fresh ChatGPT chat in the window of the chat it succeeds.
 *
 * The app can name which chat a resume's chat B — or a worker's first chat — belongs beside,
 * but it cannot open a tab there. Handing the URL to the operating system resolves to whichever
 * Chrome instance the platform picks, which is the one that last had focus. With two instances
 * running, the successor of a chat that had just finished in the background one was created in
 * the foreground one instead — a browser this extension was not even loaded in, so nothing ever
 * redeemed the command and the handoff died with nothing connected to it.
 *
 * Only the browser holding the home tab can put the successor in the same window, and a tab
 * this worker creates is by construction in a browser that has the extension. That is the whole
 * reason this decision lives here rather than in the app.
 *
 * The offer is spent by the app on handout, so this runs once per command; a second poll, from
 * this tab or another tab of the same chat, is never given the same id. Missing redemption
 * ends at the command deadline; it never grants another browser-opening attempt.
 */
/** Only the continuation's captured Project chooses a successor's scope. */
function successorChatBase(offered, source) {
  const project = typeof offered === 'string' && /^g-p-[0-9a-f]{32}$/.test(offered) ? offered : null;
  const conversation = cleanConversationId(source);
  return project && conversation ? `https://chatgpt.com/c/${conversation}` : 'https://chatgpt.com/';
}

async function placeSuccessorChat(raw, tabId) {
  const id = commandMarkerId(raw && raw.id);
  const placementError = error => error && typeof error.message === 'string' && error.message
    ? error.message
    : String(error);
  const failPlacement = async reason => {
    if (!id) return;
    try {
      await ackCommand(id, 'failed', reason, null, null, null);
    } catch {
      // ackCommand journals before transport. If local persistence itself fails, the command
      // deadline remains the only truthful fallback; do not mint another opening attempt.
    }
  };
  if (id && raw.background === true) {
    const marker = `clf=${encodeURIComponent(id)}`;
    const model = commandModelSlug(raw.model);
    const effort = commandReasoningEffort(raw.reasoningEffort);
    const query = [marker];
    query.push(...openingModelParams(model, effort));
    let created;
    try {
      created = await createChatTab(`https://chatgpt.com/?${query.join('&')}#${marker}`, true);
    } catch (error) {
      await failPlacement(`successor_tab_create_failed: ${placementError(error)}`);
      return;
    }
    // The tab exists and loads its marker: its page redeems the command, or the deadline reports it.
    await protectCreatedTab(created, id);
    return;
  }
  if (!id) return;
  if (typeof tabId !== 'number') {
    /*
     * A successor with nowhere to be placed is still a successor that was asked for.
     *
     * Everything below arranges the new tab *beside* its predecessor: the home conversation's
     * own tab decides the window and the index, so a handoff reads as one piece of work rather
     * than a tab appended to the far end of a long strip. That is placement, not permission —
     * and when it cannot be worked out, this used to return without opening anything and without
     * saying so. The app then waited out `WORKER_REDEEM_MS` and reported "the chat this app
     * opened did not report back in time" about a chat it had never opened.
     *
     * Two ordinary situations reach that: a command from a caller with no ChatGPT conversation
     * of its own — an unattributed MCP client spawning a worker, where the run starts "by
     * conversation null" — and a home conversation whose tab the user has since closed. Both
     * were reported from a live machine on 2026-09-25 with Background chats off, where no new
     * tab appeared at all and the only trace was the timeout twenty seconds later.
     *
     * So the fallback opens it where a person would get one: the ordinary current window. The
     * command is redeemed the same way wherever its page lands, and a tab in the wrong place is
     * something a person can see and move — unlike one that was never opened.
     */
    const conversationId = cleanConversationId(raw.homeConversationId);
    if (conversationId) {
      try {
        const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
        tabId = tabs.filter(tab => conversationForTab(tab) === conversationId).sort((a, b) => a.id - b.id)[0]?.id;
      } catch { /* Fall through to the placeless open below. */ }
    }
    if (typeof tabId !== 'number') {
      const base = successorChatBase(raw.project, raw.homeConversationId);
      const marker = `clf=${encodeURIComponent(id)}${base !== 'https://chatgpt.com/' ? '&clf_project=1' : ''}`;
      const model = commandModelSlug(raw && raw.model);
      const reasoningEffort = commandReasoningEffort(raw && raw.reasoningEffort);
      const query = [marker];
      query.push(...openingModelParams(model, reasoningEffort));
      let created;
      try {
        created = await createChatTab(`${base}?${query.join('&')}#${marker}`, false, raw.active !== false);
      } catch (error) {
        await failPlacement(`successor_tab_create_failed: ${placementError(error)}`);
        return;
      }
      try {
        await protectCreatedTab(created, id);
      } catch {
        // The tab exists and loads its marker: its page redeems the command, or the deadline reports it.
      }
      return;
    }
  }
  let home = null;
  try {
    home = await chrome.tabs.get(tabId);
  } catch (error) {
    await failPlacement(`successor_home_tab_unavailable: ${placementError(error)}`);
    return;
  }
  if (!home || typeof home.windowId !== 'number') {
    await failPlacement('successor_home_window_missing');
    return;
  }
  // Both a query and a fragment, matching the app's commandUrl(): ChatGPT rewrites its own URL
  // during boot and which of the two survives has changed between builds.
  const base = successorChatBase(raw.project, raw.homeConversationId);
  const marker = `clf=${encodeURIComponent(id)}${base !== 'https://chatgpt.com/' ? '&clf_project=1' : ''}`;
  const model = commandModelSlug(raw && raw.model);
  const reasoningEffort = commandReasoningEffort(raw && raw.reasoningEffort);
  const query = [marker];
  query.push(...openingModelParams(model, reasoningEffort));
  // A chat in the app's own tab group sits in the user's window (#128): its successor joins that
  // group without being selected, since selecting it would switch what the user is looking at.
  const grouped = await inAppGroup(home).catch(() => false);
  const create = { url: `${base}?${query.join('&')}#${marker}`, windowId: home.windowId, active: !grouped && raw.active !== false };
  // Directly after the chat it continues, so a handoff reads as one piece of work instead of a
  // tab appended to the far end of a long strip.
  if (typeof home.index === 'number') create.index = home.index + 1;
  let created;
  try {
    created = await chrome.tabs.create(create);
  } catch (error) {
    await failPlacement(`successor_tab_create_failed: ${placementError(error)}`);
    return;
  }
  if (grouped && Number.isInteger(created?.id)) {
    // A group gone in between leaves the tab beside its home, inactive; nothing else changes.
    await chrome.tabs.group({ groupId: home.groupId, tabIds: [created.id] }).catch(() => undefined);
  }
  try {
    await protectCreatedTab(created, id);
  } catch {
    // The tab exists and loads its marker: its page redeems the command, or the deadline reports it.
  }
}

/** Accepts only the inert app command identity; the browser still decides the target tab. */
async function acceptBrowserRevival(raw) {
  const id = deferredRevivalId(raw?.id);
  const conversationId = cleanConversationId(raw?.conversationId);
  return id && conversationId ? rememberDeferredRevival(id, conversationId) : false;
}

/**
 * Takes every wake an app reply hands out (#882). An app older than 2.1.27 sends only the oldest
 * one as `revival`; taking just that one held the others behind it until their deadline.
 */
async function acceptBrowserRevivals(data) {
  const list = Array.isArray(data?.revivals) ? data.revivals.slice(0, 16) : data?.revival ? [data.revival] : [];
  let accepted = false;
  for (const raw of list) if (await acceptBrowserRevival(raw)) accepted = true;
  return accepted;
}

/**
 * Reconciles browser-persisted wake markers with the app before recovery can create a tab.
 *
 * The marker deliberately survives a browser restart, while the corresponding app command can
 * be cancelled, committed, superseded or retired during the same interval. Treating the marker
 * itself as proof of live work lets a dead id reopen its old ChatGPT conversation on every
 * browser startup. The app owns command truth, so ask it once for the whole bounded set and fail
 * closed on transport/version errors: keeping an inert marker for a later retry is harmless;
 * opening an unproven tab is not.
 */
async function reconcileDeferredRevivalsWithApp() {
  if (deferredRevivals.length === 0) return true;
  const entries = deferredRevivals
    .map((entry) => ({ id: deferredRevivalId(entry?.id), conversationId: cleanConversationId(entry?.conversationId) }))
    .filter((entry) => entry.id && entry.conversationId)
    .slice(-100);
  const result = await call('/commands/revivals/pending', {
    method: 'POST',
    body: JSON.stringify({ entries })
  });
  if (!result.ok || !Array.isArray(result.data?.pending)) return false;

  const pending = new Set(result.data.pending.filter((id) => typeof id === 'string'));
  const before = deferredRevivals.length;
  deferredRevivals = deferredRevivals.filter((entry) => pending.has(entry?.id));
  if (deferredRevivals.length !== before) await persistLive();
  return true;
}

/**
 * Re-presents deferred revival markers after MV3/document/browser lifetime loss.
 *
 * There is deliberately no command text here and no local "sent" decision. An existing exact
 * conversation gets first chance to install the content-side readiness waiter. A marked exact
 * chat is created only after the app confirms a live command and the scan proves absence.
 * Either path still has to win `/commands/redeem`, so several recovery
 * triggers cannot duplicate or cross-deliver text.
 */
function recoverDeferredRevivals() {
  if (deferredRecoveryWork) return deferredRecoveryWork;
  const work = (async () => {
    await load();
    // A durable terminal page result supersedes its pre-send recovery marker. This matters on a
    // browser restart between ChatGPT accepting the message and the app accepting the ACK.
    const ackIds = new Set(commandAckOutbox.map((entry) => deferredRevivalId(entry?.id)).filter(Boolean));
    const before = deferredRevivals.length;
    deferredRevivals = deferredRevivals.filter(
      (entry) => deferredRevivalId(entry?.id) && cleanConversationId(entry?.conversationId) && !ackIds.has(entry.id)
    );
    if (deferredRevivals.length !== before) await persistLive();
    if (deferredRevivals.length === 0) return;

    if (!(await reconcileDeferredRevivalsWithApp()) || deferredRevivals.length === 0) return;

    let tabs = [];
    try {
      tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    } catch {
      return;
    }

    for (const entry of [...deferredRevivals]) {
      const exact = tabs
        .filter((tab) => tab && typeof tab.id === 'number' && conversationForTab(tab) === entry.conversationId)
        .sort((a, b) => a.id - b.id);
      if (!entry.openingSpent) {
        entry.openingSpent = true;
        await persistLive();
      } else if (!exact.length) continue;
      // A discarded tab still answers for its conversation URL, but its page is gone: the
      // ping and the injection in restoreChatgptTab both fail on it, and reading that failure
      // as "the exact tab is still there" parked the revival until its deadline. Reload the
      // shell back to life instead; the reloaded document's registration re-enters this flow
      // for the offer, and the exact conversation remains the only target.
      let reloaded = false;
      for (const tab of exact) {
        if (tab.discarded !== true) continue;
        reloaded = true;
        try {
          const current = await chrome.tabs.get(tab.id);
          if (!current.pendingUrl && current.discarded === true && conversationForTab(current) === entry.conversationId)
            await chrome.tabs.reload(tab.id);
        } catch { /* The tab changed under the scan; the next pass re-reads it. */ }
      }
      if (reloaded) continue;
      let routed = false;
      for (const tab of exact) {
        if (await restoreChatgptTab(tab.id)) {
          offerDeferredRevivalToTab(entry, tab);
          routed = true;
          break;
        }
      }
      // A failed receiver/injection is not proof that its tab is absent. Keep the exact
      // conversation as the only target, including complete but temporarily inaccessible pages.
      if (routed || exact.length) continue;

      const url = deferredRevivalUrl(entry);
      if (!url) continue;
      try {
        // A worker revival is background work; do not select its tab in the user's window. In
        // tab-group mode it joins the app's group like every other background tab (#128).
        const created = groupsAvailable() ? await createChatTab(url, true) : await createUserWindowTab(url, false);
        if (created && typeof created.id === 'number') tabs.push({ ...created, url });
      } catch {
        // Opening authority stays spent even if Chrome rejects creation. The app's command
        // deadline reports failure; a browser/service-worker restart cannot mint another tab.
      }
    }
  })();
  const tracked = work.finally(() => {
    if (deferredRecoveryWork === tracked) deferredRecoveryWork = null;
  });
  deferredRecoveryWork = tracked;
  return tracked;
}

// A chat tab that loaded while offline shows Chrome's own error page, where nothing can be injected.
// Chrome reloads such a page by itself only in a visible tab, and the app's chat tabs usually are not
// (2.1.47 round: every send to that chat expired). It holds no draft and no answer, so once the
// browser is online again it is reloaded, at most every 1, 2, 4 … 15 minutes per tab.
// The backoff and the counter live in session storage: Chrome stops the worker between passes, and a
// fresh worker must neither reload at once again nor report old reloads as new (CodeRabbit on #1911).
const ERROR_PAGE_RELOADS_KEY = 'errorPageReloads';
const errorPageReloads = new Map();
// For the app's log (via the diagnostics snapshot): how many, and when the last one was.
let errorPageReloadCount = 0, lastErrorPageReloadAt = 0, errorPageReloadsLoaded = null;
// The last reload skipped, and why, for the app's log; a new key reports once more.
let errorPageSkip = null, errorPageSkipKey = '';
/** True once the saved backoff is read. A failed read is retried by the next call, never taken for none. */
function loadErrorPageReloads() {
  errorPageReloadsLoaded ??= chrome.storage.session.get(ERROR_PAGE_RELOADS_KEY).then(stored => {
    const saved = stored?.[ERROR_PAGE_RELOADS_KEY];
    if (!saved || typeof saved !== 'object') return;
    for (const entry of Array.isArray(saved.tabs) ? saved.tabs.slice(-64) : []) {
      const [id, state] = Array.isArray(entry) ? entry : [];
      if (Number.isInteger(id) && Number.isFinite(state?.tries) && Number.isFinite(state?.nextAt) && !errorPageReloads.has(id))
        errorPageReloads.set(id, { tries: state.tries, nextAt: state.nextAt });
    }
    if (Number.isFinite(saved.count)) errorPageReloadCount = Math.max(errorPageReloadCount, saved.count);
    if (Number.isFinite(saved.lastAt)) lastErrorPageReloadAt = Math.max(lastErrorPageReloadAt, saved.lastAt);
  }).then(() => true, () => { errorPageReloadsLoaded = null; return false; });
  return errorPageReloadsLoaded;
}
function noteErrorPageSkip(id, reason, nextAt = 0) {
  const key = `${id}:${reason}:${nextAt}`;
  if (key === errorPageSkipKey) return;
  errorPageSkipKey = key;
  errorPageSkip = { reason, at: Date.now(), ...(nextAt ? { nextAt } : {}) };
  void publishCompanionDiagnostics(true);
}
function saveErrorPageReloads() {
  return chrome.storage.session.set({ [ERROR_PAGE_RELOADS_KEY]: { tabs: [...errorPageReloads], count: errorPageReloadCount, lastAt: lastErrorPageReloadAt } })
    .catch(() => undefined);
}
async function forgetErrorPage(id) {
  if (!await loadErrorPageReloads()) return;
  if (errorPageReloads.delete(id)) await saveErrorPageReloads();
}
async function reloadErrorPage(id) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return noteErrorPageSkip(id, 'offline');
  // Unread is not "never reloaded": reloading now could skip the backoff, and saving would overwrite it.
  if (!await loadErrorPageReloads()) return noteErrorPageSkip(id, 'unreadable');
  const now = Date.now(), prior = errorPageReloads.get(id);
  if (prior && now < prior.nextAt) return noteErrorPageSkip(id, 'backoff', prior.nextAt);
  const tries = (prior?.tries ?? 0) + 1;
  errorPageReloads.delete(id);
  errorPageReloads.set(id, { tries, nextAt: now + Math.min(15 * 60_000, 60_000 * 2 ** (tries - 1)) });
  if (errorPageReloads.size > 64) errorPageReloads.delete(errorPageReloads.keys().next().value);
  try {
    await chrome.tabs.reload(id);
    errorPageReloadCount += 1; lastErrorPageReloadAt = now;
    await saveErrorPageReloads();
    void publishCompanionDiagnostics(true);
  } catch { await saveErrorPageReloads(); /* The tab went away; nothing to reload. */ }
}

async function restoreChatgptTab(id, current = () => true, documentId = null) {
  if (!current()) return false;
  const target = { tabId: id, ...(documentId ? { documentIds: [documentId] } : {}) };
  try {
    // A failed helper round-trip requests the matching pair even if its recorder
    // still pings. The recorder's own version guard retains a healthy equal peer.
    const live = documentId ? null : await tabReply(id, { type: 'clf-recorder-ping' });
    if (!current()) return false;
    if (live && live.ok === true && live.recorderVersion === PAGE_RECORDER_VERSION) {
      // Healthy content.js does not prove the independently running MAIN-world helper is
      // still present. Request-id ownership depends on fiber.js, and re-executing it is
      // idempotent because the helper keeps one listener per protocol version.
      try {
        await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['usage.js', 'fiber.js'] });
      } catch {
        // The tab can navigate between the ping and repair. Static injection covers it.
      }
      await forgetErrorPage(id);
      return true;
    }
  } catch {
    // No receiver is the expected signature of an already-open tab whose isolated world
    // was invalidated by an extension reload. Fall through to deterministic recovery.
  }
  try {
    if (!current()) return false;
    // Rebuild localization before the isolated-world DOM adapter and recorder that consume it.
    // Static manifest injection has the same ordering. Keeping recovery identical matters after
    // an extension reload, when the old isolated world (including its i18n helper) is invalidated.
    await chrome.scripting.executeScript({ target, files: ['i18n.js'] });
    if (!current()) return false;
    // Rebuild the isolated-world DOM adapter before the recorder that consumes it.
    await chrome.scripting.executeScript({ target, files: ['chatgpt-dom.js'] });
    if (!current()) return false;
    // The app's colors for the CoS parts of the page, before content.js, as the manifest loads them
    // (CodeRabbit on #2038): a restored tab otherwise keeps the defaults until it reloads.
    await chrome.scripting.executeScript({ target, files: ['app-palette.js'] });
    if (!current()) return false;
    // Keep the React/Fiber reader in ChatGPT's own world, exactly like the static manifest
    // declaration. An older helper may still answer too; the nonce/version gate in
    // content.js makes those replies harmless, and a future version bump rejects them.
    await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['usage.js', 'fiber.js'] });
    if (!current()) return false;
    await chrome.scripting.executeScript({ target, files: ['content.js'] });
    if (!current()) return false;
    await chrome.scripting.insertCSS({ target, files: ['overlay.css'] });
    await forgetErrorPage(id);
    // Successful injection means this exact tab is recovering. Its document registration will
    // re-run revival routing; opening a second tab during that handoff recreates the race.
    return current();
  } catch (error) {
    if (/showing error page/i.test(String(error?.message ?? ''))) await reloadErrorPage(id);
    // Injection failure does not transfer ownership to a replacement tab.
    return false;
  }
}

// The existing maintenance owner repairs missing observers without reloading or opening pages.
const RECORDER_CHECK_EVERY_MS = 60_000;
let lastRecorderCheckAt = 0;
let recorderCheckRunning = false;
async function restoreSilentRecorders(tabs, intent) {
  if (recorderCheckRunning || Date.now() - lastRecorderCheckAt < RECORDER_CHECK_EVERY_MS) return;
  lastRecorderCheckAt = Date.now();
  recorderCheckRunning = true;
  const current = () => intent === connectionEpoch && Boolean(token) && !disconnected;
  try {
    for (const tab of tabs.slice(0, 64)) {
      if (!current()) return;
      if (!Number.isInteger(tab?.id) || tab.pendingUrl || tab.status === 'loading' || tab.discarded || tab.frozen) continue;
      const latest = await chrome.tabs.get(tab.id).catch(() => null);
      if (!current()) return;
      if (!latest || latest.url !== tab.url || !isChatGptUrl(latest.url) || latest.pendingUrl ||
          latest.status === 'loading' || latest.discarded || latest.frozen) continue;
      // A healthy isolated recorder cannot prove that the separate MAIN helper survived.
      await restoreChatgptTab(tab.id, current);
    }
  } finally { recorderCheckRunning = false; }
}

/**
 * Brings the MAIN-world usage observer of an already-open tab up to the updated code.
 *
 * Re-injection replaces content.js and fiber.js, but usage.js keeps its running instance at the
 * same protocol version — on 2026-09-26 open tabs went on reading request ids with the code from
 * before the update that fixed that reader. usage.js now swaps itself when asked. Disposal
 * cancels the reader of a response in flight, so ask only while the page says it is not
 * streaming; a busy or silent page is asked again later, bounded, instead of being reloaded.
 */
const USAGE_REPLACE_RETRY_MS = 20_000;
const USAGE_REPLACE_ATTEMPTS = 90;
async function replaceUsageObserver(tabId, attempt = 0) {
  const later = () => {
    if (attempt + 1 < USAGE_REPLACE_ATTEMPTS) setTimeout(() => { void replaceUsageObserver(tabId, attempt + 1); }, USAGE_REPLACE_RETRY_MS);
    return false;
  };
  let status = null;
  try { status = await tabReply(tabId, { type: 'clf-page-status' }); } catch { status = null; }
  if (status?.ok !== true || status.streaming !== false) return later();
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => { window.__cosUsageReplace = true; } });
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['usage.js'] });
    return true;
  } catch {
    // A tab that closed or navigated gets a fresh usage.js from its own document start.
    return false;
  }
}

async function restoreOpenChatgptTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
  } catch {
    return;
  }
  for (const tab of tabs) {
    const id = tab && typeof tab.id === 'number' ? tab.id : null;
    if (id === null) continue;
    await restoreChatgptTab(id);
    void replaceUsageObserver(id);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void restoreOpenChatgptTabs().then(() => recoverDeferredRevivals()).catch(() => undefined);
  void load()
    .then(() => ensurePaired())
    .catch(() => undefined)
    .then(() => scheduleRetry());
});

if (chrome.runtime.onStartup && typeof chrome.runtime.onStartup.addListener === 'function') {
  chrome.runtime.onStartup.addListener(() => {
    // A new browser session numbers its windows afresh; an old background window id means nothing.
    void chrome.storage.local.remove(BACKGROUND_WINDOW_MIRROR).catch(() => undefined);
    // Tab-group ids are per browser session too (#128).
    void chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR).catch(() => undefined);
    void load()
      .then(() => drainCommandAcks())
      .then(() => drain())
      .then(() => drainCloses())
      .then(() => recoverDeferredRevivals())
      // The browser just came back; the app may have been waiting the whole time it was gone.
      .then(() => maintain())
      .catch(() => undefined)
      .then(() => scheduleRetry());
  });
}

/**
 * Archives one worker chat the app has queued (#1460), or restores one before its worker is woken
 * (#1701), from any ChatGPT page of this extension: both are account-level requests, so they need
 * no tab of that chat. At most one per pass. Without such a page the app hears `deferred`, which
 * costs no attempt.
 */
async function drainWorkerArchive() {
  await load();
  const next = await call('/worker-archive/next', { method: 'POST', body: '{}' });
  const unarchive = next.ok ? cleanConversationId(next.data?.unarchive) : null;
  const conversationId = unarchive || (next.ok ? cleanConversationId(next.data?.conversationId) : null);
  if (!conversationId) return;
  const archive = !unarchive;
  const done = archive ? 'archived' : 'unarchived';
  let outcome = 'deferred';
  for (const tab of await chrome.tabs.query({ url: ['https://chatgpt.com/*'] })) {
    const documentId = tab.id === undefined ? null : tabDocuments[String(tab.id)];
    if (!documentId) continue;
    let reply;
    try { reply = await chrome.tabs.sendMessage(tab.id, { type: 'clf-archive-chat', conversationId, archive }, { documentId }); }
    catch { continue; } // that document is gone; another page may still do it
    outcome = reply?.outcome === done ? done : 'failed';
    break;
  }
  await call('/worker-archive/result', { method: 'POST', body: JSON.stringify({ conversationId, outcome }) });
}

if (chrome.alarms && chrome.alarms.onAlarm && typeof chrome.alarms.onAlarm.addListener === 'function') {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== RETRY_ALARM) return;
    // Independent of the command passes below: a failure in either never holds up the other.
    void drainWorkerArchive().catch(() => undefined);
    void drainCommandAcks()
      .then(() => drain())
      .then(() => drainCloses())
      .then(() => maintain())
      .catch(() => undefined)
      .then(() => {
        // Re-armed here and nowhere else. Every other caller of scheduleRetry() finds the
        // alarm already standing and leaves it alone, which is what keeps a burst of failing
        // requests from pushing the next pass further and further away.
        retryAlarmScheduled = false;
        scheduleRetry();
      });
  });
}

// A Google sign-in the CoS browser handed to this browser runs through ChatGPT's auth pages and
// lands back on chatgpt.com. When a tab finishes that way and the app still has its transfer
// offer, the popup opens on the transfer button, so the person does not have to find the
// extension. Opening it transfers nothing: only the button does. Tabs in flight survive worker
// suspension in session storage, because 2FA easily outlasts an idle worker.
const SIGN_IN_FLOWS = 'cosSignInFlowTabs';
const SIGN_IN_FLOW_MS = 15 * 60_000;
/** Tabs whose watched login finished while the app waited: the only tabs a transfer may close. */
const SIGN_IN_FINISHED = 'cosSignInFinishedTabs';
/** Long enough to see the popup's receipt before its tab, and with it the popup, goes. */
const SIGN_IN_CLOSE_DELAY_MS = 1500;
/** One read-modify-write of the flows at a time: a URL change and its completion arrive together. */
let signInFlowQueue = Promise.resolve();

function signInStage(url) {
  try {
    const { protocol, hostname, pathname } = new URL(url);
    if (protocol !== 'https:') return null;
    if (hostname === 'auth.openai.com' || hostname === 'accounts.google.com') return 'auth';
    if (hostname === 'chatgpt.com') return /^\/(?:api\/)?auth\//.test(pathname) ? 'auth' : 'done';
  } catch { /* Not a URL this flow passes through. */ }
  return null;
}

/**
 * Whether ChatGPT in this tab has an account signed in, asked of ChatGPT itself with that tab's
 * own cookies. Landing on chatgpt.com proves nothing: a logout also ends there. null: unknown.
 *
 * One page load asks this from several places (the login watcher, Setup's presence report,
 * maintenance), and a sign-in passes through several loads in a row. They share one answer for
 * that load, for a few seconds at most; the popup passes fresh, because a person is looking.
 */
const SESSION_ANSWER_MS = 5000;
const sessionAnswers = new Map();
function chatGptSignedIn(tabId, { fresh = false } = {}) {
  const held = sessionAnswers.get(tabId);
  if (!fresh && held && Date.now() - held.at < SESSION_ANSWER_MS) return held.answer;
  const answer = askChatGptSignedIn(tabId);
  const entry = { at: Date.now(), answer };
  sessionAnswers.set(tabId, entry);
  // Unknown is not an answer to share: the next caller asks again.
  answer.then(result => { if (result === null && sessionAnswers.get(tabId) === entry) sessionAnswers.delete(tabId); },
    () => { if (sessionAnswers.get(tabId) === entry) sessionAnswers.delete(tabId); });
  return answer;
}

if (chrome.tabs?.onUpdated && typeof chrome.tabs.onUpdated.addListener === 'function') {
  // A navigation is a new page: whatever the last one said no longer holds.
  chrome.tabs.onUpdated.addListener((id, changeInfo) => {
    if (changeInfo.url || changeInfo.status === 'loading') sessionAnswers.delete(id);
  });
}
if (chrome.tabs?.onRemoved && typeof chrome.tabs.onRemoved.addListener === 'function') {
  chrome.tabs.onRemoved.addListener(id => sessionAnswers.delete(id));
}

async function askChatGptSignedIn(tabId) {
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: async () => {
    try {
      const response = await fetch('/api/auth/session', { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (!response.ok) return null;
      const session = await response.json();
      return Boolean(session && typeof session === 'object' && (session.accessToken || session.user));
    } catch { return null; }
  } });
  return typeof frame?.result === 'boolean' ? frame.result : null;
}

/**
 * The tabs a transfer may read from, best first: a login tab the watcher saw finish, then the
 * active tab of the last focused window. The CoS browser opens its login in a window of its own
 * that need not have focus, so the active tab alone can be some other page.
 */
async function signInTabs() {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  const ids = Object.entries(finished).filter(([, at]) => Date.now() - at < SIGN_IN_FLOW_MS).map(([id]) => Number(id));
  const tabs = (await Promise.all(ids.map(id => chrome.tabs.get(id).catch(() => null)))).filter(Boolean);
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active.length === 1 && !tabs.some(tab => tab.id === active[0].id)) tabs.push(active[0]);
  return tabs.filter(tab => Number.isInteger(tab.id) && !tab.incognito && !tab.pendingUrl &&
    /^https:\/\/chatgpt\.com\//.test(tab.url || ''));
}

async function signInFinished(tab) {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  await chrome.storage.session.set({ [SIGN_IN_FINISHED]: { ...finished, [String(tab.id)]: Date.now() } });
  try { await chrome.action.openPopup({ windowId: tab.windowId }); }
  catch {
    // Browsers before Chrome 127 cannot open it: mark the button on this tab instead.
    await chrome.action.setBadgeBackgroundColor({ color: '#1fbf75', tabId: tab.id }).catch(() => undefined);
    await chrome.action.setBadgeText({ text: '1', tabId: tab.id }).catch(() => undefined);
  }
}

/**
 * After a transfer, the login tab this worker watched has done its job: it was opened in a window
 * of its own by the CoS browser, so closing it closes that window. A tab the person signed in
 * from by hand was never recorded and stays open.
 */
async function closeSignInTab(tabId) {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  const at = finished[String(tabId)];
  if (!at) return;
  delete finished[String(tabId)];
  await chrome.storage.session.set({ [SIGN_IN_FINISHED]: finished });
  if (Date.now() - at > SIGN_IN_FLOW_MS) return;
  await new Promise(resolve => setTimeout(resolve, SIGN_IN_CLOSE_DELAY_MS));
  await chrome.tabs.remove(tabId);
}

if (!globalThis.__cosBrowserWorker) {
  chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => {
    const url = changeInfo.url || (changeInfo.status === 'complete' ? tab?.url : null);
    if (!url || tab?.incognito) return;
    const stage = signInStage(url);
    signInFlowQueue = signInFlowQueue.then(async () => {
      const flows = (await chrome.storage.session.get(SIGN_IN_FLOWS))[SIGN_IN_FLOWS] || {};
      const key = String(id);
      const flow = flows[key];
      const save = () => chrome.storage.session.set({ [SIGN_IN_FLOWS]: flows });
      if (stage === 'auth') {
        if (!flow) { flows[key] = { at: Date.now(), retried: false }; await save(); }
        return;
      }
      if (!flow || (stage === 'done' && changeInfo.status !== 'complete')) return;
      const drop = () => { delete flows[key]; return save(); };
      if (stage !== 'done' || Date.now() - flow.at >= SIGN_IN_FLOW_MS) return drop();
      const reply = await call('/cos-browser/sign-in');
      if (!reply.ok || !reply.data?.offer) return drop();
      const signedIn = await chatGptSignedIn(id).catch(() => null);
      if (signedIn === true) {
        await drop();
        void signInFinished(tab).catch(() => undefined);
      } else if (signedIn === false && !flow.retried) {
        // A stale session sends auth/login through auth/logout to ChatGPT's signed-out home.
        // The CoS browser asked for the login form, so go back to it, once.
        flows[key] = { ...flow, retried: true };
        await save();
        await chrome.tabs.update(id, { url: 'https://chatgpt.com/auth/login' });
      }
      // Otherwise keep watching: signing in from here passes through auth again.
    }).catch(() => undefined);
  });
}

// `chrome://extensions` Reload does not provide a dependable install/update event across
// development/reload paths. The service worker itself *must* start, though. Ping first, so
// ordinary worker wake-ups are one cheap message per ChatGPT tab and inject nothing; only a
// dead or stale recorder pays the scripting cost.
void restoreOpenChatgptTabs().then(() => recoverDeferredRevivals()).catch(() => undefined);
/**
 * Tells the app this browser has the extension, and whether ChatGPT is signed in here, without
 * asking for work. Setup waits for exactly this, and a browser that was just set up has no chat
 * for the bridge to hear about. The CoS browser's own copy never reports: it is not the person's
 * browser. Only a yes/no about the session leaves the page, never the session itself.
 */
let presenceFlight = null;
function reportPresence() {
  if (globalThis.__cosBrowserWorker) return Promise.resolve();
  presenceFlight ??= (async () => {
    let tabs = [];
    try { tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS }); } catch { /* Report presence without a login answer. */ }
    const tab = tabs.find(candidate => !candidate.incognito && !candidate.discarded && candidate.status === 'complete' &&
      typeof candidate.id === 'number' && signInStage(candidate.url || '') === 'done');
    const signedIn = tab ? await chatGptSignedIn(tab.id).catch(() => null) : null;
    await call('/browser/presence', { method: 'POST', body: JSON.stringify({ chatGptSignedIn: signedIn }) });
  })().catch(() => undefined).finally(() => { presenceFlight = null; });
  return presenceFlight;
}

if (!globalThis.__cosBrowserWorker) {
  chrome.tabs.onUpdated.addListener((_id, changeInfo, tab) => {
    if (changeInfo.status === 'complete' && signInStage(tab?.url || '') === 'done') void reportPresence();
  });
}
// A tab moved into or out of the app's tab group is told at once: Chrome pauses a collapsed
// group's tabs within seconds, long before the next maintenance pass (#128).
chrome.tabs.onUpdated.addListener((_id, changeInfo, tab) => {
  if (changeInfo.groupId === undefined || !tab || !isChatGptUrl(tab.pendingUrl || tab.url || '')) return;
  void load().then(() => syncKeepAwake([tab], false)).catch(() => undefined);
});

void load()
  .then(() => ensurePaired())
  .catch(() => undefined)
  .then(() => reportPresence())
  .then(() => scheduleRetry());
