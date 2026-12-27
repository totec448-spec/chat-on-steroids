/**
 * What runs on the ChatGPT page.
 *
 * Three jobs. Observation never changes the conversation; presentation may replace the
 * visible live activity stream when the user has Overwrite enabled:
 *
 *  1. Observe. Messages, turn boundaries, live progress lines and visible errors are
 *     reported to the local app. Nothing is inferred that the page does not show, and
 *     a turn that stops for no visible reason is reported as exactly that.
 *
 *  2. Relabel. The app knows what every MCP tool call actually did, because it ran it.
 *     Each recorded call is matched to one "Called tool" block and given the real thing.
 *     Matching is per call and incremental: a block that cannot be matched confidently
 *     keeps ChatGPT's own label, and — this is the part that used to be wrong — it no
 *     longer suppresses the blocks around it that *can* be matched.
 *
 *  3. Offer Compact & resume, as a control beside ChatGPT's own composer buttons that
 *     says what the job is doing rather than vanishing on the next React render.
 *
 * Every selector lives in chatgpt-dom.js. This file only deals in the shapes that
 * module returns, so a ChatGPT redesign cannot reach past it.
 */

(() => {
  'use strict';

  // Static content scripts are not re-run in an already-open tab when an unpacked
  // extension is reloaded/updated. background.js deliberately re-injects this file into
  // those tabs from runtime.onInstalled. The normal static injection can race that recovery
  // on a freshly loaded page, so one live isolated-world recorder stays the invariant.
  //
  // Reload invalidates chrome.runtime but can leave the old context's globals and observers
  // alive. This handle arbitrates reinjection within one context; Chrome can also create a
  // separate replacement context, which cannot stop an incumbent through its private global.
  // Every observer therefore checks its OWN runtime synchronously and retires through stop()
  // before touching the shared DOM. Otherwise old and new composer observers can continually
  // remove and reinsert each other's controls, starving transport/timers and freezing the tab.
  // A healthy incumbent in this context still wins the static/recovery injection race.
  const RECORDER_VERSION = 22;
  const recorderHandle = {
    version: RECORDER_VERSION,
    healthy: () => false,
    stop: () => undefined
  };
  {
    const incumbent = globalThis.__CLF_CONTENT_RECORDER__ || null;
    let incumbentHealthy = false;
    try {
      incumbentHealthy =
        !!incumbent && typeof incumbent.healthy === 'function' && incumbent.healthy() === true;
    } catch {
      // A handle that throws is not a working recorder.
      incumbentHealthy = false;
    }
    if (incumbentHealthy && (incumbent.version || 0) >= RECORDER_VERSION) return;
    if (incumbent && typeof incumbent.stop === 'function') {
      try {
        incumbent.stop();
      } catch {
        // Best effort. The orphan's loops are inert once its `chrome.runtime` is gone.
      }
    }
    globalThis.__CLF_CONTENT_RECORDER__ = recorderHandle;
    // Kept only so a recorder from before this handle existed is still visible as "a script
    // ran here". It is never read as a reason to bail out any more.
    globalThis.__CLF_CONTENT_RECORDER_ACTIVE__ = true;
  }

  const OBSERVE_MS = 1000;
  /** Streaming mutations are bursty; never run a transcript-wide pass per token. */
  const TRANSCRIPT_OBSERVE_MS = 250;
  /**
   * How long the stop button must stay gone before a turn is called finished.
   *
   * Measured on the clock and deliberately *not* counted in observations. observe() is not
   * only the OBSERVE_MS loop: watchTranscript() also runs it from a MutationObserver, via a
   * microtask, on every relevant transcript mutation. A React rerender that unmounts the
   * stop button is itself a burst of such mutations, so a counter of quiet observations can
   * run out inside the same millisecond as the dropout it exists to filter — measuring the
   * one thing that cannot be inflated by rerender churn is the whole point.
   *
   * Four seconds covers the dropouts the live sessions show — 400 ms to 2.7 s, see
   * `quietSince` — with headroom, while delaying an honest `turn_end` by a few seconds,
   * which nothing downstream reads as anything but the turn having taken that much longer.
   */
  const TURN_SETTLE_MS = 4000;
  /** How long a settled question's generation must hold, cleanly, before it counts as a regeneration. */
  const SETTLED_REGENERATION_MS = 20_000;
  // While ChatGPT is generating, keep the app-owned transcript close enough to feel like a
  // stream rather than a two-second slideshow. This does not create duplicate rows: /activity
  // is cursor-based, streamBySeq is keyed by canonical seq, and assistant messages additionally
  // supersede their previous revision through streamMessageSeq. Session reloads are therefore
  // allowed to make us poll sooner without being treated as new transcript content.
  const LIVE_ACTIVITY_MS = 750;
  const ACTIVITY_MS = 2000;
  const IDLE_ACTIVITY_MS = 10_000;
  const HIDDEN_ACTIVITY_MS = 30_000;
  /** Keep previously proven activity ownership through brief Fiber/feed disagreement. */
  const REPLACEMENT_GRACE_MS = 8000;
  /**
   * User-driven scrolling and ChatGPT's historical virtualization happen in the same burst.
   * Never change a turn's layout inside that burst; let the viewport settle first.
   */
  const PRESENTATION_SCROLL_IDLE_MS = 240;
  const STATUS_MS = 15_000;
  /** Longer than any honest tool call: past this a silent turn is called stalled. */
  const STALL_MS = 10 * 60 * 1000;
  /** How long the button says "Starting…" before believing something went wrong. */
  const PRESS_GRACE_MS = 12_000;
  /** Persistent popup preference. On by default as of 1.7.4; the popup can turn it off. */
  const RENDER_STREAM_KEY = 'renderStreamEnabled';
  /** Timestamps are useful for debugging, but too noisy for the normal transcript. */
  const SHOW_TIMES_KEY = 'showStreamTimes';
  /**
   * Production now starts with transcript overwrite enabled. Tests deliberately start off
   * and opt in case-by-case so renderer regressions do not contaminate unrelated capture
   * tests. The storage preference is loaded before the first production paint, avoiding a
   * one-frame flash when somebody has explicitly switched Overwrite off.
   */
  const TEST_MODE = typeof globalThis.CLF_TEST_HOOK === 'function';
  /**
   * Extension-owned UI strings use the shared page-local catalog when it is present.
   * Recovery/reinjection tests can execute this file before the helper is installed, so the
   * English fallback remains a complete, behavior-preserving path.
   */
  function t(key, fallback, substitutions) {
    let translated = '';
    try {
      const helper = globalThis.CLF_I18N;
      if (helper && typeof helper.t === 'function') {
        translated = helper.t(key, fallback, substitutions);
      }
    } catch {
      // A missing/stale helper must never take the recorder down with presentation.
    }
    if (typeof translated === 'string' && translated) return translated;
    let text = String(fallback || '');
    const values = Array.isArray(substitutions)
      ? substitutions
      : substitutions === undefined || substitutions === null
        ? []
        : [substitutions];
    for (let index = 0; index < values.length; index++) {
      text = text.split(`$${index + 1}`).join(String(values[index]));
    }
    return text;
  }
  /**
   * A count in the app language's plural form (CLF_I18N.tn). A helper without tn still gives the
   * key's own (plural) translation, and no helper the English form.
   */
  function tn(key, count, one, other, substitutions = [count]) {
    try {
      const helper = globalThis.CLF_I18N;
      if (helper && typeof helper.tn === 'function') {
        const translated = helper.tn(key, count, one, other, substitutions);
        if (typeof translated === 'string' && translated) return translated;
      }
    } catch {
      // Presentation only; the key's translation below still reads in the right language.
    }
    return t(key, count === 1 ? one : other, substitutions);
  }
  let RENDER_STREAM = TEST_MODE ? false : true;
  let SHOW_TIMES = false;
  let renderPreferenceReady = TEST_MODE;
  const renderStreamAllowed = () => RENDER_STREAM && renderPreferenceReady;
  let lastPresentationScrollInputAt = -Infinity;

  function editableScrollTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    const element = target;
    return Boolean(
      element.isContentEditable ||
      (element.closest && element.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'))
    );
  }

  function notePresentationScrollInput(event) {
    if (!alive || !event) return;
    if (event.type === 'keydown') {
      if (editableScrollTarget(event.target)) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar'].includes(event.key)) return;
    }
    lastPresentationScrollInputAt = Date.now();
  }

  function presentationScrollActive() {
    return Date.now() - lastPresentationScrollInputAt < PRESENTATION_SCROLL_IDLE_MS;
  }

  async function loadRenderPreference() {
    if (TEST_MODE || !globalThis.chrome || !chrome.storage || !chrome.storage.local) {
      renderPreferenceReady = true;
      return;
    }
    try {
      const stored = await chrome.storage.local.get([RENDER_STREAM_KEY, SHOW_TIMES_KEY]);
      if (typeof stored[RENDER_STREAM_KEY] === 'boolean') RENDER_STREAM = stored[RENDER_STREAM_KEY];
      SHOW_TIMES = stored[SHOW_TIMES_KEY] === true;
    } catch {
      // A storage failure must not leave the renderer permanently waiting. The explicit
      // production default is ON; the popup can write the preference again on its next use.
    }
    renderPreferenceReady = true;
  }
  let alive = true;
  /** DOM/window bindings owned by this recorder instance and removed on takeover. */
  const stopCleanups = [];
  function rememberCleanup(cleanup) {
    stopCleanups.push(cleanup);
  }
  // An identical attribute write still queues a mutation record for every observer on the page,
  // this script's and ChatGPT's own. The once-a-second render rewrote ~60 unchanged attributes a
  // second on an idle chat (measured 2026-10-09), so the hot paths write only on a change.
  function setAttr(node, name, value) { if (node.getAttribute(name) !== value) node.setAttribute(name, value); }
  function setData(node, key, value) { if (node.dataset[key] !== value) node.dataset[key] = value; }
  function setHidden(node, hidden) { if (node.hidden !== hidden) node.hidden = hidden; }

  /** When this page last became hidden, for the diagnostics status; null while it is visible. */
  let hiddenSince = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? Date.now() : null;

  function listen(target, type, listener, options) {
    target.addEventListener(type, listener, options);
    rememberCleanup(() => target.removeEventListener(type, listener, options));
  }
  let status = { connected: false, paired: false, disconnected: false };

  /**
   * Counters the popup reads and nothing else does.
   *
   * Deliberately inert: every field is written after the fact by code that would behave
   * identically if this object did not exist. It is here so the popup can say "this chat
   * is being observed, here is the last thing seen and the request id it carried" without
   * anyone having to read the app's log to find out.
   */
  const observed = {
    events: 0,
    lastKind: null,
    lastAt: 0,
    calls: 0,
    sends: 0,
    failures: 0,
    session: null,
    pulledAt: 0,
    lastError: null,
    /**
     * Why the service worker last refused to take anything from this document, or null.
     *
     * The popup's queue counter only ever showed the worker's own journal, so a document the
     * worker was rejecting outright reported "0 held" and the drawer concluded "Delivered —
     * the app has not opened a session for this chat yet". Everything was in fact still in
     * this script's own queue, and the one layer that knew said nothing.
     */
    blocked: null
  };

  /**
   * Where each ChatGPT request id got to, for the popup's pipeline view.
   *
   * A tool call has to survive four hand-offs before the app can label its row: this
   * script has to read the request id off the page, the service worker has to accept and
   * journal the observation carrying it, the app has to receive that observation, and the
   * app has to resolve the id to this conversation. Until now a failure at any one of them
   * looked identical from the browser — the row simply never got relabelled — so the only
   * way to tell them apart was to read the app's log beside the browser's. Each stage
   * stamps its own time here as it happens, which is enough to name the hand-off that did
   * not complete.
   *
   * Inert by construction: ids and timestamps only, written after the fact by code that
   * would behave identically if this map did not exist.
   */
  const TRACE_MAX = 12;
  const trace = new Map();

  function traceStage(requestId, stage, value) {
    if (!requestId) return;
    let row = trace.get(requestId);
    if (!row) {
      if (trace.size >= TRACE_MAX) trace.delete(trace.keys().next().value);
      row = { requestId, tool: null, read: 0, queued: 0, sent: 0, confirmed: 0, app: null, appAt: 0 };
      trace.set(requestId, row);
    }
    if (stage === 'tool') row.tool = value || row.tool;
    else if (stage === 'app') {
      row.app = typeof value === 'string' ? value : 'unattributed';
      row.appAt = Date.now();
    } else if (!row[stage]) row[stage] = Date.now();
  }

  let conversationId = null;
  /** Chats ChatGPT said it deleted (`cos-conversation-deleted`, below). The same text is in src/shared/chat-error.ts. */
  const CONVERSATION_DELETED = 'This chat was deleted in ChatGPT. Start a new chat to continue.';
  const deletedConversations = new Set();
  let agent = null;
  /** The worker this chat is, as the app's durable session origin names it; label only. */
  let bootstrapAgent = null;
  // Exact command paired with `agent`. Friendly worker ids are reused by later swarms, so the
  // app will only accept lost-ACK recovery when this full random id still names the leased worker
  // command that opened this document. It comes only from the extension's redeemed command.
  let agentCommandId = null;

  const queue = [];
  const queueSizes = new WeakMap();
  let queueBytes = 0;
  /** Keep page-local outage buffering small enough that it cannot crash the ChatGPT tab. */
  const MAX_PAGE_QUEUE_BYTES = 8 * 1024 * 1024;
  /** Page-local overflow markers, one per chat/agent bucket currently waiting for the worker. */
  const queueGaps = new Map();
  const queueGapKeys = new WeakMap();
  let flushing = false;
  let flushWork = null;

  /**
   * Which conversation this tab is on, counted rather than named.
   *
   * Every asynchronous thing this script starts belongs to the conversation that was
   * current when it started. ChatGPT is a single-page app, so `location.pathname` can
   * name a different chat before that work comes back, and a reply applied afterwards is
   * applied to the wrong chat. Comparing ids is not enough on its own — A → B → A returns
   * to the same id — so the counter is what makes "still the same conversation" exact.
   */
  let epoch = 0;

  /**
   * Messages already reported from this page load — each as an id *and what it said*.
   *
   * Not the id alone, and this is the producer half of a bug whose consumer half the app
   * already fixes. ChatGPT gives streaming assistant prose no id of its own, so an id is
   * derived from the section's turn id — and the page reuses those. Worse, the mapping
   * that would make the derived id unique (`settledGenerations`) lives in memory and is
   * empty after this content script reloads, which is exactly when the whole visible
   * transcript is offered again. Several genuinely different historical answers then
   * arrive under one id, and an id-only filter emitted the first and silently dropped the
   * rest *here*, before the recorder had anything to de-duplicate.
   *
   * Bounded, because a tab left open for days keeps reporting the same transcript.
   */
  const seenMessages = new Map(); // occurrence -> last observed native reaction
  // User message id -> the model its send request named (usage.js). Bounded; newest wins.
  const sendModels = new Map();
  // User messages already reported, so a late send-model report can complete them in place.
  const reportedUserMessages = new Map();
  let reportedConversationTitle = '';
  let reportedModelSelection = '';
  let bootstrapModelRestoreBusy = false;
  const MAX_SEEN_MESSAGES = 2000;

  /**
   * One reported occurrence: this id having said this.
   *
   * Four independent lanes, so the identity is 128 bits wide rather than 32. That is not
   * cryptographic and does not need to be — nobody is choosing these strings adversarially
   * — but the width matters, because of what a collision costs here. Two different answers
   * that hashed alike would make the second one look like the first already reported, and
   * this filter runs *before* the app sees anything: the message would not be de-duplicated,
   * it would be destroyed, and the log would be silently missing an answer with nothing to
   * say one was lost. A 32-bit hash reaches even odds of that at a few tens of thousands of
   * messages, which a long-lived tab genuinely produces. Length is kept alongside, so a
   * collision has to survive that too.
   */
  const HASH_LANES = [
    [0x811c9dc5, 0x01000193],
    [0x01234567, 0x01000197],
    [0xdeadbeef, 0x0100019d],
    [0x9e3779b9, 0x010001a5]
  ];

  function occurrenceKey(id, value) {
    const body = String(value || '');
    const lanes = [];
    for (const [offset, prime] of HASH_LANES) {
      let hash = offset;
      for (let i = 0; i < body.length; i++) {
        hash ^= body.charCodeAt(i);
        hash = Math.imul(hash, prime) >>> 0;
      }
      lanes.push(hash.toString(36));
    }
    return `${id} :: ${body.length}.${lanes.join('.')}`;
  }

  /** Records an occurrence as reported, oldest evicted first. */
  function markSeen(key, reaction = seenMessages.get(key)) {
    seenMessages.set(key, reaction);
    if (seenMessages.size > MAX_SEEN_MESSAGES) {
      seenMessages.delete(seenMessages.keys().next().value);
    }
  }
  /**
   * Turn ids observed while on the current conversation.
   *
   * Kept so that, at the moment the URL changes, this script can tell which of the
   * sections still on screen were rendered by the chat it is leaving. See retireVisible().
   */
  const seenTurns = new Set();
  /**
   * Nodes proven to belong to a conversation this tab has already left.
   *
   * A WeakSet, so holding onto them cannot keep detached DOM alive: once ChatGPT drops a
   * section, the entry goes with it.
   */
  const staleNodes = new WeakSet();
  /** Message ids of those nodes, bounded, for messages whose section is replaced but id reused. */
  const retiredMessages = new Set();
  /**
   * Error occurrences already emitted: which texts have been reported for which node.
   *
   * Per node rather than per text, because that is what an occurrence is. Weak, so a
   * dismissed banner stops being tracked when the page drops it.
   */
  const seenErrors = new WeakMap();
  /** The generation an error node was first seen in, so an old banner cannot fail a later turn. */
  const errorFirstSeen = new WeakMap();
  /** The navigation epoch in which each standing notice card was first seen (#2284). */
  const noticeSeenInEpoch = new WeakMap();
  /** The last label sent for each identified ChatGPT-native tool row of this generation. */
  const pageToolsReported = new Map();
  /** The last round outline sent for each local turn, newest last (`turnTraceOf`). */
  const tracesReported = new Map();
  /** When this document first showed each call of a turn it ran live, by ChatGPT's call id. */
  const traceCallsSeen = new Map();
  /** Last metadata ownership emitted for each exact provider-message/generated-asset tuple. */
  const nativeImagesReported = new Map();
  /** Disposable pixel-capture state. Durable receipt/storage remains in the browser journal/app. */
  const nativeImageCaptures = new Map();
  /** Source-ordered, document-local preview work. Metadata is emitted independently first. */
  const nativeImageCaptureQueue = new Map();
  const nativeImageCaptureActiveTasks = new Set();

  let generating = false;
  /**
   * When the stop button was first found missing while a turn was open. 0 while it is there.
   *
   * The stop button is the only signal ChatGPT gives for "a turn is running", and it is not
   * continuous: the page tears it down and remounts it across tool phases, streaming
   * reconnects and plain rerenders. Ending the turn on the first sample that misses it is
   * what session `2026-01-01-00000017` records again and again — `turn_start` at seq 342 and
   * `turn_end` at 343 four hundred milliseconds later with `outcome: "unknown"`, then the
   * same run reopened at 347 under a fresh generation id; the same shape at 357/358/360 with
   * a 2.7 s gap, and at 249/251. `unknown` is the signature: endOutcome() found no answer, no
   * error and no stall, because nothing had actually ended.
   *
   * The cost is not just a split log. The app clears `turnStartedAt`, the pending sightings
   * and the named-call evidence at `turn_end` (recorder.ts), so every connector call made in
   * the gap grades as `inferred` and is filed into "Unattributed activity" — 54 of that
   * session's own calls, the first of them 194 ms after a `turn_end` that closed a turn still
   * in flight.
   *
   * So a missing stop button opens a settle window instead of ending the turn, and the button
   * coming back closes the window with the generation intact. Anything stronger — the user
   * pressing stop — still ends the turn at once.
   */
  let quietSince = 0;
  /**
   * When ChatGPT's approval card was last seen. Right after the person answers it, the turn goes on,
   * but the last message's native final can still be on the page for a moment; closing on it lost
   * every later section (#1977, CodeRabbit on #1992). Finals wait out this window after the card.
   */
  let approvalSeenAt = -Infinity;
  const APPROVAL_SETTLE_MS = 10_000;
  function approvalHolding() {
    if (CLF_DOM.approvalWaiting()) { approvalSeenAt = Date.now(); return true; }
    return Date.now() - approvalSeenAt < APPROVAL_SETTLE_MS;
  }
  /**
   * How the turn looked when its stop button first went missing, and the turn it described.
   *
   * The outcome is read on the first quiet observation rather than at the close, because the
   * evidence endOutcome() reads is perishable: an error banner dismissed during the settle
   * window would turn a failed turn into an `unknown` one, and the assistant section can be
   * replaced under the turn entirely. Held here, the recorded outcome is exactly the one the
   * unsettled code would have recorded — only published later, and only if the turn really
   * did end.
   */
  let quietTurn = null;
  let quietOutcome = null;
  /**
   * Assistant sections that already had a completed-message action before this generation.
   *
   * Section ownership is deliberately stronger than remembering one HTMLElement. Retry can
   * reuse an assistant section and React can remount its old Copy button as a new DOM node; node
   * identity would call that stale action "fresh". Sampled from the previous observation, like
   * baselineSections below, so a genuinely new section/action mounted on the same tick Stop first
   * appears is not accidentally classified as history.
   */
  /**
   * The identity every event of the turn in flight carries.
   *
   * This is a *local* key — `g-<run>-<epoch>-<n>` — and not ChatGPT's `data-turn-id`, which is
   * what it used to be. The live page settled that question: `data-turn-id` on a streaming
   * turn has the form `request-<conversation>-<n>`, and the page reuses `…-0` for turn after
   * turn as it virtualises earlier ones out of the DOM. One recorded session has a
   * `turn_start` for `…-0` after the turns numbered 1 through 4 had all finished, tool rows
   * from three turns filed under `…-0`, and commentary from four turns folded into one row
   * because they all carried the same derived id. Nothing downstream could put that back in
   * order, because the information had already been destroyed at the point of observation.
   *
   * A counter minted here cannot go backwards and does not depend on the page agreeing with
   * itself. ChatGPT's own id is still read — as `pageTurnId`, a hint for later
   * reconciliation — but nothing is identified by it.
   *
   * The counter alone is not enough to make the key unique, which is the trap a first
   * version fell into. Both counters live in this document, so reinjecting the content
   * script into the same conversation — a reload, an extension update — restarts them at
   * zero and mints `gen-0-1` a second time for a different turn, recreating the reused-id
   * collision under a new name. `RUN_ID` is a random per-document namespace, so two
   * injections of the same page can never name the same generation.
   */
  const RUN_ID = (() => {
    try {
      const bits = new Uint32Array(2);
      (globalThis.crypto || window.crypto).getRandomValues(bits);
      return `${bits[0].toString(36)}${bits[1].toString(36)}`;
    } catch {
      return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    }
  })();
  let turnId = null;
  let genCount = 0;
  /**
   * What the last activity pull said this chat has open in the app.
   *
   * Read once, at boot, by resumeOpenTurn(). Reloading a ChatGPT page in the middle of an
   * assistant turn kills this script and every piece of state in it, `RUN_ID` included — and
   * `RUN_ID` is the random per-document namespace that makes a generation id unique, so the
   * new document cannot reconstruct the id the old one was using. Left alone it sees a stop
   * button, finds no generation of its own, and opens a second one: one assistant run
   * recorded as two, its progress and prose ids keyed off a name the first half never used,
   * and the app's live-turn evidence reset underneath the calls still in flight. Session
   * `2026-01-01-00000017` has that at seq 367/368.
   *
   * The app holds the durable half of that identity, so the new document asks for it before
   * it observes anything.
   */
  let appActiveTurnId = null;
  /** The question of the app's newest turn once it has ended — see claimUnrecordedGeneration. */
  let appSettledQuestionId = null;
  /**
   * When this document first saw ChatGPT generating a turn that nobody has recorded.
   *
   * A reloaded document normally adopts the app's `activeTurnId`. When the app has none — the
   * previous document never got its `turn_start` out before the reload, or the app was not
   * running when the message was sent — the page is the only witness: a rendered user message
   * and a Stop control that stays. Read once, that control is the hydration artifact described
   * at the open branch in observe(); kept for a whole settle window over a rendered transcript,
   * it is a generation. See claimUnrecordedGeneration.
   */
  let unrecordedGeneratingSince = 0;
  /** The native finals Fiber had reported when that generation was first seen (#1226). */
  let finalsBeforeUnrecorded = null;
  /**
   * This document has adopted an identified chat whose durable state the app has not answered
   * for yet: neither "is one of my turns still open?" nor "which user messages do I already
   * have?". Both boot and an SPA move into another chat land here — in each the transcript on
   * screen is entirely unknown to this document, so nothing in it can be told apart from a
   * send that has just happened. While true, observe() does not read the transcript at all —
   * not "reads it and declines to open a turn", which is what the first version did and which
   * is worse than useless: consuming a message marks it seen forever, so the one send that
   * really did just happen is spent before the answer that could have recognised it arrives,
   * and its turn can never be opened. Withholding the reading costs one observation and keeps
   * every message classifiable. The next successful /activity response resolves it exactly
   * once; no timeout guesses identity.
   */
  let resumeIdentityPending = false;
  /**
   * The assistant section this generation is writing into, held as a node.
   *
   * A node, not an id, for the reason above: the node is the thing with a lifecycle. React
   * reparenting it keeps it; React replacing it is exactly the event that should force a
   * rebind, and an id that is reused across turns can signal neither.
   */
  let genNode = null;
  /**
   * Assistant sections already on screen when this generation began.
   *
   * Sampled from the *previous* observation, never from the DOM at the moment the stop
   * button is first seen. By then ChatGPT has usually already mounted the new turn's
   * section, so enumerating the page here files the generation's own section under "was
   * already there" and the generation can then never bind to anything. That is not a
   * theoretical ordering: it is the common one, and it costs exactly the fast tool turns
   * whose activity this is all here to place.
   */
  let priorSections = new WeakSet();
  /**
   * What each of those sections said at that moment, as [node, mark] pairs.
   *
   * The evidence for the one case freshness cannot decide: ChatGPT writing a new turn into
   * a section that already existed. A prior section whose text has changed since the
   * generation began is demonstrably being written into now, which is a fact about the page
   * rather than a timer expiring, and a timer is what this replaced — the old fallback took
   * the newest assistant section after four seconds whether or not it had moved, which is
   * false attribution with a delay on it.
   */
  let priorMarks = [];
  /** Assistant sections present at the end of the last observation. See priorSections. */
  let baselineSections = [];
  /** Sections from the previous observation which already exposed a completed-message action. */
  /** What the newest of those said then, so a reused section can prove it has moved. */
  let baselineMarks = [];
  /**
   * Assistant section node → the local generation that finished writing into it.
   *
   * How a settled turn's prose gets the same identity as the rest of that turn, without
   * asking the page for an id it does not keep stable. Weak, so a section ChatGPT drops
   * takes its entry with it.
   */
  const settledGenerations = new WeakMap();
  /**
   * Local generation key → ChatGPT's own turn id for it, when the page had one.
   *
   * A hint, never an identity. Kept so a later reconciliation pass has something to line
   * the two models up by; bounded, because a tab left open all day would otherwise grow it.
   */
  const pageTurnIds = new Map();
  let turnStartedAt = 0;
  /**
   * The open generation was adopted from the app and this document has not yet seen ChatGPT
   * generating it.
   *
   * A document that watched the Stop control come and go has lifecycle evidence of its own,
   * whether it opened the generation or adopted it. A reloaded document that has seen neither
   * has none: only the app's word that a turn is open and whatever transcript ChatGPT
   * committed before the reload. Live 2026-09-02: that transcript was interim prose of a turn
   * still running, the Stop control had not come back yet, and the degraded DOM rule closed
   * the adopted turn as completed four seconds in while the same request id went on calling
   * tools for twenty-four minutes — after which Goal wrote the next user message against an
   * answer that had never been given. So until this document sees the turn running, visible
   * prose never closes it: only the page model, an error, a user stop, a new send or the stall
   * budget may. See endOutcome.
   */
  let unwitnessedGeneration = false;
  // Adoption restores identity, not fresh work. Keep its existing progress revision
  // so a recovery receipt can distinguish it from activity observed after reload.
  let adoptedProgressRevision = -1;
  let lastChangeAt = 0;
  let turnProgressRevision = 0; // Distinguish work received within the same millisecond.
  // What last moved turnProgressRevision, so a refused repair can name it (#1086).
  let turnProgressSource = null;
  function noteTurnProgress(owner = turnId, source = null) {
    if (stopRequestedAt) return;
    if (owner && turnId && owner !== turnId) return;
    // A failed view is terminal for input, but fresh work in that exact generation
    // can resume it. Keep the ordinary generation owner and activity clock.
    if (!generating && owner && fiberSettled?.localTurnId === owner && fiberSettled.reason === 'thinking_failed') {
      const pageTurn = fiberSettled.pageTurn;
      delete fiberSettled.reason;
      adoptOpenTurn(owner);
      genNode = pageTurn?.node || null;
    }
    lastChangeAt = Date.now();
    turnProgressRevision++;
    turnProgressSource = source;
    if (stagePanel?.root.dataset.clfStageKind === 'wait') removeStagePanel();
  }
  let stallReported = false;
  /**
   * Turns this document closed because a message was sent while ChatGPT kept working.
   *
   * ChatGPT now lets a message join the response that is running: the response keeps its
   * request id, so the app files its tool calls under the turn that request opened, while this
   * page has opened a turn for each new message. Measured 2026-10-02: four messages typed into a
   * working chat, 112 tool calls filed under the first turn, and the newest turn saw none of
   * that work, reported a stall at ten minutes, and earned a reload offer every thirty seconds.
   * Work on these turns is the current run's work. The chain ends with the run and the chat.
   */
  const steeredTurns = new Set();
  // Request custody is document-local and bounded. Only the generation held at fetch start
  // may receive its later 404; this is not replayed when a recorder is restored.
  const pendingResumes = new Map();
  let resumeOrder = 0, resumedOrder = 0;
  let streamGone = null;
  const latestQuestionId = () => CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id ?? null;
  function currentStreamGone() {
    return streamGone && streamGone.epoch === epoch && streamGone.turnId === turnId &&
      streamGone.questionId === latestQuestionId();
  }
  /**
   * The exact native model/effort of the open generation, keyed by its local turn id. Frozen at
   * that generation's first exact picker reading: a later picker change belongs to the next
   * turn and never rewrites the stall policy of this one (#786).
   */
  let turnSelection = null;
  // Intent only. Later exact MCP work can prove that this request did not stop the turn.
  let stopRequestedAt = 0;
  let recoveryStopping = false;
  /**
   * Final public ChatGPT message that already terminalised the local turn while the page's
   * Stop control was still mounted. A stale Stop must not reopen the same finished turn on
   * the next observer tick. Cleared only by concrete next-turn evidence (a new user message)
   * or the Stop control genuinely going away.
   */
  let fiberTerminalMessageId = null;
  // Native call identities from the last scan that could still bind the live section.
  let liveFiberClosingProof = null;
  /*
   * #746: native finals that were already settled before the current generation began. ChatGPT
   * can briefly hand a new answer's section the previous turn's React branch; its `end_turn`
   * then closed the new turn about 100 ms after turn_start, and hours of work had no owner.
   * A final this document already knew when it opened a turn, or one that already ended a turn,
   * ends no later turn. Adopted turns (reload, late ownership) open nothing here and keep their
   * own final.
   */
  const knownFinals = new Set();
  const settledFinals = new Set();

  /** App-owned render events, including calls ChatGPT never gave a native row. */
  const streamBySeq = new Map();
  /**
   * Stable response key -> its chunks, native anchors and completeness evidence.
   * Each chunk is a sibling of exact native prose; one owner retains disclosures
   * and tears down every chunk when the response identity is no longer proven.
   */
  const streamRootsByKey = new Map();
  /** Bounded, disclosure-only copies of exact already-redacted recorded calls. */
  const detailCache = new Map();
  const detailInflight = new Map();
  let detailCacheChars = 0;
  const DETAIL_CACHE_COUNT = 32;
  const DETAIL_CACHE_CHARS = 512_000;
  const DETAIL_INFLIGHT_COUNT = 16;
  // Recorder takeover starts a new presentation owner. Sibling roots cannot be adopted
  // through native section descendants, and an older recorder could leave unkeyed roots
  // outside its registry. Retire that projection once; the durable feed rebuilds it.
  for (const root of document.querySelectorAll('.clf-stream')) root.remove();
  /** Latest delivery seq for each canonical ChatGPT assistant message. */
  const streamMessageSeq = new Map();
  /**
   * One exact final website revision that has crossed the extension journal but has not yet
   * returned from the app-owned activity feed. Until that happens Overwrite is still showing
   * an older durable revision, so this is active presentation work even after generation ends.
   *
   * Bounded on purpose, in two independent ways, because this latch buys the live 750ms cadence
   * and an unreleasable one buys it for the life of the tab. The app releases it by echoing the
   * exact revision back, and that echo is not guaranteed: `upsertMessageEvent` answers an
   * unchanged observation with `changed:false`, which writes no new seq and therefore puts
   * nothing on the feed this page reads. A re-scan that re-emits an already durable final answer
   * is not rare — `resetConversation()` and the `messagesReported` overflow clear both make the
   * page re-report the whole visible transcript — so the unreleased case was reachable in
   * ordinary use, and every chat that hit it kept polling four times a minute at the live rate,
   * hidden or not, with a full Fiber walk and a 1200-event app read on every pass.
   *
   * So: `until` is the deadline, after which the obligation is simply over — one round trip is
   * all it was ever for — and the revision key is remembered past its release, so re-observing
   * the same exact answer can never re-arm it. A genuinely newer revision still arms a new one.
   */
  let pendingPresentation = null;
  /** One expedited round trip, and no more, for one final revision. */
  const PRESENTATION_GRACE_MS = 10_000;

  /** Whether an armed presentation obligation is still owed. Expiry is a fact about time. */
  function presentationPending(now = Date.now()) {
    return Boolean(pendingPresentation && pendingPresentation.until > now);
  }

  /**
   * Arms the obligation for one exact revision, or refuses because it is not a new one.
   *
   * Returns whether it armed, so the caller only expedites for a revision the app has not
   * already been told about. Settling and expiring both leave the key behind precisely so that
   * a later identical observation is refused rather than restarting the fast cadence.
   */
  function notePresentation(messageId, text, now = Date.now()) {
    if (pendingPresentation && pendingPresentation.messageId === messageId && pendingPresentation.text === text) {
      return false;
    }
    pendingPresentation = { messageId, text, until: now + PRESENTATION_GRACE_MS };
    return true;
  }

  /** The app is holding this exact revision. Kept, rather than dropped, as a settled key. */
  function settlePresentation() {
    if (pendingPresentation) pendingPresentation.until = 0;
  }
  /** Stable user-message id → durable event position, used only to anchor page responses. */
  const userAnchorByMessage = new Map();
  /**
   * The newest user message this document has already opened a turn for.
   *
   * A send opens exactly one turn, but the durable anchor that would say so arrives with the
   * app's next activity reply, and until it does the message is newest, unanchored, and read
   * as freshly authored on every observation. Each of those closed the turn just opened as
   * "replaced by a new user message" and opened the next one: thirty turns a second apart
   * for one send on 2026-09-01, in the prime and in every worker, and a real turn whose
   * calls were placed under whichever of them was open at the time. The answer is one fact
   * this document does hold about its own doing: which send it has already acted on.
   */
  let openedUserMessageId = null;
  // User rows already rendered when this generation opened. If an unanchored row
  // appears later, its position alone cannot prove which answer belongs to us.
  let questionsAtGenerationOpen = new Set();
  let since = 0;
  let streamEntries = [];
  /** Exact request id -> one durable local turn, null when the retained stream conflicts. */
  const streamRequestTurnOwners = new Map();
  let pulling = false;

  /**
   * `'resume' | 'worker' | null` — whether this chat was opened by the app, and how.
   *
   * From the session record, so it survives a reload of a chat opened days ago.
   */
  let bootstrap = null;
  let bootstrapOwner = null;

  /** The live state of this chat's Compact & resume job, straight from the app. */
  let job = null;
  /** Local tool calls the app still has running. Only ever a hint from /activity. */
  let pendingTools = 0;
  let operationProgress = null;
  let pressedAt = 0;
  let localError = '';
  let retirementHandledFor = null;

  /**
   * The one proof a zero-anchor conversation needs before its newest rendered user row may
   * open a turn.
   *
   * A durable anchor normally distinguishes a new send from transcript hydration. With no
   * anchors, an old chat opened for the first time and a genuinely new first send look the
   * same after rendering. The composer submission is the missing boundary: remember its exact
   * text and conversation before ChatGPT mutates either, then spend it on the matching newest
   * user row. Merely mounting history or a transient Stop control can never mint this receipt.
   *
   * Compared with the whitespace squeezed out entirely, which is the same normalization
   * `CLF_DOM.send()`, `insertPrompt` and `clearPromptExact` already use against this exact
   * composer, and for the same reason: it is a rich-text editor, a blank line in the text
   * becomes a paragraph break, and `textContent` stitches the paragraphs back together with
   * no separator at all. Collapsing runs to a single space instead left the receipt for every
   * multi-paragraph send unable to match the message it had just sent — so a Compact & Resume
   * bootstrap, which is always multi-paragraph and always lands in a brand-new zero-anchor
   * chat, opened no turn in the replacement chat. With no live generation there is no owned
   * page turn, the fresh chat's provisional client thread is then the only conversation its
   * Fiber branch names, and the request-id handshake that owns every tool call of that turn
   * never runs: the whole resumed turn's work fell into Unattributed activity.
   */
  const USER_SEND_RECEIPT_MS = 30_000;
  /** A worker page reports its Send for this long; the app takes a late start back for fifteen minutes (#1086). */
  const WORKER_RECEIPT_WAIT_MS = 10 * 60_000;
  /** Waits before asking the worker again for a send acknowledgement whose reply was lost. */
  const ACK_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
  let userSendReceipt = null;
  const pageViewChecks = new Set(); // Existing readiness waits also observe accepted MAIN-world snapshots.
  const sendText = (value) => String(value || '').replace(/\s+/g, '');
  /** Undo page-readback punctuation escapes only; never rewrite authored Send text. */
  // Two escapes, both measured: ASCII punctuation (2026-09-11), and a backslash before a line
  // break — ChatGPT stores the composer's hard breaks as Markdown `\<newline>`. The second made a
  // worker's 20k-character bootstrap unrecognisable to its own receipt (2026-09-26, #426): every
  // hard break kept its backslash, so the page never bound the worker until its turn had ended.
  // A third (#821): an indented line's first space reads back as `&#x20;`. A 96,000-character
  // opening never got its receipt, and the page held its input slot until it was reloaded.
  /**
   * The text of a user message as ChatGPT shows it. A message ChatGPT stored as Markdown (page-inserted
   * text: Goal replies, app sends with the Core mention) comes back escaped, `\\`code\\`` for `code`;
   * its flag says so. A plain copy is literal and stays exactly as typed.
   */
  const shownUserText = (text, markdown, rendered = null) => {
    if (markdown) return unescapeMarkdown(text);
    // ChatGPT's own rendering is the other proof: when the page shows exactly the unescaped text,
    // the backslashes were storage escapes. A person's literal backslash is shown and stays.
    if (typeof rendered === 'string' && rendered && text !== rendered && text.includes('\\')) {
      const unescaped = unescapeMarkdown(text);
      if (sendText(unescaped) === sendText(rendered)) return unescaped;
    }
    return text;
  };
  const unescapeMarkdown = (value) => String(value || '').replace(/\\\r?\n/g, '\n').replace(/\\([!-\/:-@\[-`{-~])/g, '$1')
    .replace(/(^|\n)&#x20;/g, '$1 ');
  /** The leading continuation marker, as typed or as the composer escaped it. */
  const markedAs = (value) => {
    const text = String(value || '');
    // Bounded to the marker's own neighbourhood: the brief behind it is prose the page may
    // legitimately escape, and nothing here has any business rewriting that.
    const match = text.match(CONTINUATION_MARKER) || text.slice(0, 200).match(CONTINUATION_MARKER_ESCAPED);
    if (match) match[2] = unescapeMarkdown(match[2]);
    return match;
  };
  /** Receipt, transcript and presentation share the same exact native user source. */
  function userMessageSource(message) {
    if (!message || message.role !== 'user' || !message.id || !message.node?.isConnected ||
        retiredMessages.has(message.id) || isStale(message.node)) return null;
    const turn = stampedFiberTurn({ node: message.node }, [...fiberTurns.values()], fiberScanToken);
    // MAIN may stamp a new frame before its reply arrives, or its descriptor may
    // be rejected as foreign. Neither case may fall back to the same visible text
    // and thereby turn a rejected owner into a successful bootstrap receipt.
    if (message.node.hasAttribute('data-clf-fiber-turn') && !turn) return null;
    const temporary = desktopDecision?.temporary && desktopDecision.onTarget() &&
      (!desktopDecision.messageId || desktopDecision.messageId === message.id);
    // A fresh shell exchange can expose exact native user ids before its provisional
    // client conversation resolves. Absence is not a conflicting owner: this same
    // mounted bubble was already readable before Fiber supplied its descriptor.
    // Send still requires the complete prepared text and its unchanged route/lifetime;
    // request ownership remains a separate exact handshake. Known foreign owners fail.
    if (turn && (turn.conversationConflict || (!temporary && turn.conversationId &&
        turn.conversationId !== CLF_DOM.conversationId()))) return null;
    const authored = (turn?.messages || []).filter(candidate => candidate.role === 'user' && candidate.stable === true &&
      (candidate.rawMessageId === message.id || candidate.messageId === message.id));
    if (authored.length > 1) return null;
    // A current exact-id provider object supersedes display text. If absent, an unchanged
    // plain-text bubble retains the existing exact-text receipt contract; no Markdown stripping.
    const actual = authored.length === 1 ? authored[0].rawText : message.text;
    return typeof actual === 'string' && actual.length <= 256000 ? { text: actual, canonical: authored.length === 1,
      markdown: authored.length === 1 && authored[0].markdown === true,
      ...(authored[0]?.attachments?.length ? { attachments: authored[0].attachments } : {}) } : null;
  }
  function userMessagePresent(message) {
    if (message.role !== 'user' || !message.id) return false;
    const source = userMessageSource(message);
    return Boolean(source && (source.text || source.attachments?.length));
  }
  function matchesSubmittedUser(message, expected) {
    if (typeof expected !== 'string' || expected.length > 240000) return false;
    const source = userMessageSource(message);
    return source !== null && sendText(source.text) === sendText(expected);
  }
  /** An app-owned bootstrap may return escaped. Ordinary input authorization keeps
   * matchesSubmittedUser; native message identity and document lifetime still own the receipt. */
  function matchesSubmittedBootstrap(message, expected) {
    if (matchesSubmittedUser(message, expected)) return true;
    if (typeof expected !== 'string' || expected.length > 240000) return false;
    const source = userMessageSource(message);
    if (source === null) return false;
    const actualMarker = markedAs(source.text), expectedMarker = expected.match(CONTINUATION_MARKER);
    // A marker-only escape must not consume literal path/glob backslashes in the brief.
    if (actualMarker && expectedMarker && actualMarker[1] === expectedMarker[1] && actualMarker[2] === expectedMarker[2] &&
        sendText(source.text.slice(actualMarker[0].length)) === sendText(expected.slice(expectedMarker[0].length))) return true;
    return sendText(unescapeMarkdown(source.text)) === sendText(expected);
  }
  /**
   * User messages named by ChatGPT's own Send requests in this document (#942), oldest first.
   * MAIN reads each id from `POST /backend-api/f/conversation` before the page can redraw a new
   * chat without its first question. A receipt may take only the first request after its own
   * click, and only soon after it: that request is the Send the click made.
   */
  const SENT_REQUEST_MS = 10_000;
  const sentRequests = [];
  // A Send started in this document's earlier epoch keeps its request when the first route of
  // the chat it opened advances the epoch (submittedSendLifetime holds that send through it).
  /** ChatGPT's own answer that no account is signed in on this page; null/false when unknown. */
  async function chatGptSignedOut() {
    try {
      if (typeof fetch !== 'function') return false;
      const response = await fetch('/api/auth/session', { credentials: 'include', cache: 'no-store',
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(4000) : undefined });
      if (!response?.ok) return false;
      const session = await response.json();
      return !!session && typeof session === 'object' && !Array.isArray(session) && !session.accessToken && !session.user;
    } catch { return false; }
  }
  function sentRequestSince(since, sendEpoch = epoch) {
    const sent = sentRequests.find(entry => entry.epoch === sendEpoch && entry.at >= since);
    return sent && sent.at - since <= SENT_REQUEST_MS ? { id: sent.id } : null;
  }
  /** Temporary-planner-only fallback for an accepted user row left on the immediately older Fiber scan. */
  function acceptedTemporaryDecisionUser(message, decision) {
    if (!decision?.temporary || !decision.onTarget() || !message || message.role !== 'user' ||
        message.id !== decision.messageId || !message.node?.isConnected || isStale(message.node) ||
        retiredMessages.has(message.id) || epoch !== decision.epoch) return false;
    const stampedNode = sectionOf(message.node) || message.node;
    const stamp = stampedNode.getAttribute?.('data-clf-fiber-turn') || '';
    const split = stamp.lastIndexOf(':');
    // Missing/current scan evidence still fails closed. This exception is only for a syntactically
    // valid older scan whose native Send receipt already froze the exact message id.
    if (split <= 0 || !/^\d+$/.test(stamp.slice(split + 1)) || stamp.slice(0, split) === fiberScanToken) return false;
    return sendText(message.text) === sendText(decision.text) ||
      sendText(unescapeMarkdown(message.text)) === sendText(decision.text);
  }
  // A first fresh route may await authored evidence. A second route (including an
  // observed return to New Chat) revokes this send; text proof is not its lifetime.
  function submittedSendLifetime(target, startedEpoch = epoch) {
    let elected = target || null;
    // A New Chat composer may live in A's existing document. The first concrete
    // route retires A and advances its observation epoch; that is the submitted
    // opening acquiring B, not a second navigation away from the send.
    const priorConversation = !target ? conversationId : null;
    let heldEpoch = startedEpoch;
    let revoked = false;
    return () => {
      const route = CLF_DOM.conversationId();
      if (!revoked && priorConversation && route && route !== priorConversation &&
          (!elected || elected === route) && conversationId === route && epoch === startedEpoch + 1) {
        heldEpoch = epoch;
      }
      if (!alive || epoch !== heldEpoch || (elected && route !== elected)) revoked = true;
      if (!elected && route) elected = route;
      return !revoked;
    };
  }
  /**
   * The Core app as this page's ChatGPT names it, or null (#861). On accounts where ChatGPT
   * attaches an app only to a message that mentions it, every prompt the app sends mentions
   * Core; on the others the mention is a visible chip and changes nothing else.
   */
  // Core/Plugins identities from the page's hint list. Proven app ids survive renames;
  // configured names (including the computer suffix) serve only before an id is known.
  let coreCandidates = [];
  // This install's Core as another tab of this browser last saw it listed (background `status`).
  let knownOwnCore = null;
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-core-mention') return;
    const valid = (path) => typeof path === 'string' && /^app:\/\/asdk_app_[A-Za-z0-9_-]{1,160}$/.test(path) ? path : null;
    coreCandidates = Array.isArray(event.data.candidates)
      ? event.data.candidates.slice(0, 16).filter(entry => typeof entry?.name === 'string' && entry.name.length <= 80)
        .map(entry => ({ name: entry.name, path: valid(entry.path) }))
      // An observer from before suffixes names only the plain Core.
      : event.data.name === 'Chat On Steroids Core' ? [{ name: event.data.name, path: valid(event.data.path) }] : [];
    corePluginList = event.data.pluginList === true;
    reportCorePlugin();
  });
  // The same list is the app's proof that this install's plugin exists in this account, so Setup
  // can call it done without a test message. Told once per state: the list comes again on every
  // load. Also asked once the app's names arrive, which can be after the list (checkStatus).
  // The complete plugins list without this install's Core takes that proof back, but only once the
  // names are known: until then a suffixed Core would look missing.
  let reportedCorePlugin = null;
  let corePluginList = false;
  let ownNamesKnown = false;
  function reportCorePlugin() {
    // What this page itself lists is the evidence; a remembered sighting is not a new report.
    const core = pageCoreMention();
    const report = core ? core.path : corePluginList && ownNamesKnown && !ownCoreCandidate() ? 'missing' : null;
    if (!report || report === reportedCorePlugin) return;
    reportedCorePlugin = report;
    const message = report === 'missing' ? { type: 'core_plugin', missing: true } : { type: 'core_plugin', appId: report.slice('app://'.length) };
    void ask(message).catch(() => { reportedCorePlugin = null; });
  }
  /** This install's proven Core apps (`app://asdk_app_…`), from the app's status; may be empty. */
  function provenCorePaths() {
    return CLF_DOM.connectorApps().filter(app => app.surface === 'core').map(app => `app://${app.appId}`);
  }
  /**
   * This install's Core in the page's app list: a proven app id first (it survives a rename in
   * ChatGPT), else the configured name. Once a Core app is proven, a same-named app with another
   * id is somebody else's. Until the app has said its names, the plain name stands in only as a
   * default: on a computer with a suffix it is the other computer's Core, so nothing matches by
   * name before then.
   */
  function ownCoreCandidate() {
    const proven = provenCorePaths();
    const byId = coreCandidates.find(entry => entry.path && proven.includes(entry.path));
    if (byId) return byId;
    if (!ownNamesKnown) return null;
    const own = CLF_DOM.connectorNames()[0];
    const byName = coreCandidates.find(entry => entry.name === own);
    return byName && (!proven.length || (byName.path && proven.includes(byName.path))) ? byName : null;
  }
  /** This install's Core app as this page itself lists it, or null when missing or ambiguous. */
  function pageCoreMention() {
    const match = ownCoreCandidate();
    return match?.path ? { path: match.path, name: match.name } : null;
  }
  function currentCoreMention() {
    if (ownCoreCandidate()) return pageCoreMention();
    // A fresh tab can send before its own plugin list arrives; then this browser's last sighting of
    // this install's Core stands in. Never once this page's complete list says the Core is missing,
    // and never against a proven Core id: a sighting is only as good as the names it was taken under.
    const own = CLF_DOM.connectorNames()[0];
    const proven = provenCorePaths();
    if (corePluginList || !knownOwnCore ||
        (proven.length ? !proven.includes(knownOwnCore.path) : !ownNamesKnown || knownOwnCore.name !== own)) return null;
    return { path: knownOwnCore.path, name: knownOwnCore.name };
  }
  /** This page's unique proven Plugins app; configured names are only a first-enrollment fallback. */
  function currentPluginsMention() {
    const proven = CLF_DOM.connectorApps().filter(app => app.surface === 'plugins').map(app => `app://${app.appId}`);
    const matches = proven.length
      ? coreCandidates.filter(entry => entry.path && proven.includes(entry.path))
      : ownNamesKnown ? coreCandidates.filter(entry => entry.name === CLF_DOM.connectorNames()[2]) : [];
    const match = matches.length === 1 ? matches[0] : null;
    return match?.path ? { path: match.path, name: match.name } : null;
  }
  /**
   * Whether ordinary app-owned prompts carry the Core mention (ui.mentionCore).
   *
   * Some accounts attach an app to a chat only when a message mentions it (#861), so the mention
   * stays on by default. On others ChatGPT reads it as "use this app now" and opens a plain
   * question with a probe call (#952); those users can switch it off. Workers and
   * Continue recovery, Goal and Loop always keep Core; only ordinary user's prompts
   * may select Plugins by explicit opt-in.
   * Goal's decision helper never gets an app token: it must not use tools.
   */
  let mentionCore = true;
  // Explicit opt-in: prefer Plugins instead of Core on ordinary COS-managed sends.
  // Goal, Loop, workers and recovery still need Core. A missing/ambiguous Plugins identity is
  // never replaced with another computer's app or an invented app id.
  let mentionPlugins = false;
  function sendSubmittedText(stillCurrent, clearAcceptedDraft = true, beforeSend = null, acceptUserReceipt = null,
                             matchesUser = matchesSubmittedUser, receiptTimeoutMs = null, explain = null, mention = currentCoreMention(), sentRequest = null,
                             whileGenerating = false, stillCurrentAfterClick = null, beforeClick = null) {
    return CLF_DOM.send({ stillCurrent, stillCurrentAfterClick, beforeClick, clearAcceptedDraft, beforeSend, acceptUserReceipt, matchesUser, receiptTimeoutMs, mention, explain, sentRequest, whileGenerating,
      observeEvidence: check => { pageViewChecks.add(check); return () => pageViewChecks.delete(check); } });
  }
  const GOAL_MARKER_INSTRUCTION = '\n\nFor this Goal session only: at the end of each final reply, write exactly one separate last line: [[COS_GOAL:COMPLETE]] if the entire requested task is finished, or [[COS_GOAL:CONTINUE]] if requested work remains. Do not claim completion for partial work. If user input is required, explain it and omit both markers.';
  function matchesUserSendReceipt(message, receipt) {
    if (!message || !receipt || (!desktopInputBusy && !commandAttempt && !receipt.accepted &&
        Date.now() - receipt.at > USER_SEND_RECEIPT_MS)) return false;
    const current = CLF_DOM.conversationId();
    const acceptedIdentity = receipt.accepted?.messageId === message.id &&
      receipt.accepted.conversationId === current && receipt.accepted.epoch === epoch;
    const attachmentsMatch = receipt.text || (receipt.attachmentNames?.length &&
      JSON.stringify(receipt.attachmentNames) === JSON.stringify((userMessageSource(message)?.attachments || []).map(file => file.name).sort()));
    // Text this page inserted (a Goal reply) comes back Markdown-escaped like any app insertion,
    // so it gets the bootstrap's raw-then-one-unescape comparison. A person's own typing stays raw.
    return (!receipt.conversationId || receipt.conversationId === current) &&
      (!receipt.previousMessageId || receipt.previousMessageId !== message.id) && !!attachmentsMatch &&
      (acceptedIdentity || (receipt.inserted ? matchesSubmittedBootstrap : matchesSubmittedUser)(message, receipt.text));
  }

  /** `edit`: a question resubmitted through ChatGPT's own editor (#365), not from the composer. */
  function rememberUserSend(inserted = false, edit = null) {
    if (!alive) return;
    // Only the explicitly selected offline Goal backend changes the user prompt.
    const composer = CLF_DOM.composer();
    if (!edit && goalConfig?.backend === 'templates' && (goalConfig?.enabled === true || (!goalConfig?.own && !!goalConfig?.objective)) && goalConfig?.mode !== 'loop' && !desktopDecision) {
      const raw = composer?.innerText || CLF_DOM.composerText(composer);
      if (raw.trim() && !raw.includes(GOAL_MARKER_INSTRUCTION.trim())) CLF_DOM.insertPrompt(raw + GOAL_MARKER_INSTRUCTION, true);
    }
    // The receipt is compared with the rendered message, which readers take without an app
    // mention chip (#861); capture the same authored text, never the chip (#900).
    const text = sendText(edit ? edit.text : CLF_DOM.composerAuthoredText());
    const attachmentNames = edit ? [] : CLF_DOM.composerAttachmentNames();
    if (!text && !attachmentNames.length) return;
    // The same Send is recorded again by the page's own click and submit listeners; they cannot
    // tell who inserted the text, so they keep what the inserting caller said about it.
    if (!inserted && userSendReceipt?.inserted && userSendReceipt.text === text && Date.now() - userSendReceipt.at < USER_SEND_RECEIPT_MS)
      inserted = true;
    let previousMessageId = null;
    for (const message of CLF_DOM.messages()) {
      // An edit's question takes the place of the one it replaces: the question before that one is its before-state.
      if (edit && message.id === edit.replaces) break;
      if (userMessagePresent(message)) previousMessageId = message.id;
    }
    // The submitted question owns its before-state. Identity/route hydration may delay
    // observing that question until its whole answer is already on screen; a rolling
    // observation baseline would then misclassify the answer as pre-existing history.
    const sections = assistantSections();
    userSendReceipt = {
      text,
      inserted,
      attachmentNames,
      conversationId: CLF_DOM.conversationId(),
      previousMessageId,
      // The finals that are history for this question (#746), taken now: a fast answer can finish
      // before ChatGPT shows its question again, and its own final must still close its turn (#1099).
      baseline: { sections, marks: sections.slice(-3).map(node => ({ node, mark: sectionMark(node) })), finals: new Set(knownFinals) },
      at: Date.now()
    };
  }
  listen(document, 'click', (event) => {
    const button = CLF_DOM.sendButton?.();
    if (button && event.target && button.contains(event.target)) rememberUserSend();
  }, true);
  listen(document, 'submit', (event) => {
    const composer = CLF_DOM.composer();
    if (composer && event.target && typeof event.target.contains === 'function' && event.target.contains(composer)) {
      rememberUserSend();
    }
  }, true);
  listen(document, 'keydown', (event) => {
    const composer = CLF_DOM.composer();
    if (
      composer &&
      event.target &&
      composer.contains(event.target) &&
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.isComposing
    ) rememberUserSend();
  }, true);

  /**
   * How full this conversation is, and what the app intends to do about it.
   *
   * `tokens` is the recorder's estimate of what has been said and returned so far;
   * `context` carries the lines it is measured against — the two the app already draws in
   * its own session view, and the automatic threshold with the provider that would write
   * the brief. All of them come from /activity rather than being decided here, so the bar
   * the user is watching and the number that acts are the same number.
   */
  let tokens = 0;
  let context = null;
  /**
   * The app's answer to "may this chat compact itself right now?", refreshed every poll.
   *
   * True while the chat is over the configured threshold and has a turn open. It is a live
   * reading rather than a remembered edge, so
   * it goes false again on its own the moment the answer lands.
   */

  /**
   * The goal loop, as this page sees it.
   *
   * `goalConfig` is the app's answer to "is it on, and can it work" — the switch plus
   * whether an OpenRouter key exists at all, because the second is the difference between a
   * feature that is off and one that is broken, and only the app knows it.
   *
   * `goalDraft` is whatever draft the app currently holds for this chat: its stage, the text
   * as it streams in, and — once, at `ready` — the message to type. Both arrive on the same
   * /activity poll as everything else.
   */
  let goalConfig = null;
  /** The app's word on this chat's Retry (#2076): null from an older app, which keeps the page's own rule. */
  let appHistoryRetry = null;
  /** The chat the app last answered about at all, with or without that word (CodeRabbit on #2080). */
  let appHistoryAnsweredFor = null;
  /** The chat whose latest activity pull failed outright (#2364): says why a Retry press had no fresh word. */
  let appHistoryPullFailedFor = null;
  let goalDraft = null;
  /**
   * The generation the goal loop has already acted on.
   *
   * One draft per finished turn, decided here rather than by the app alone: a page that asked
   * twice for one turn would be asking the app to be idempotent about a message it has
   * already sent. The app is idempotent anyway — that is what `turnId` is for on /goal/draft —
   * and this is the near-side half of the same rule.
   */
  let goalTurnId = null;
  /**
   * Retries already spent on the claimed turn, and the wait the next one was announced with.
   *
   * Each failed draft is a full request — the whole conversation, twenty thousand tokens on a
   * long chat — so asking again every fifteen seconds for as long as a provider keeps answering
   * badly is a key being emptied at four requests a minute (2026-09-03: three unreadable
   * answers in a row, then more). The wait doubles per failure of the same turn, up to four
   * minutes; a new turn starts at fifteen seconds again.
   */
  let goalRetries = 0;
  let goalRetryWaitMs = 0;
  // The durable pickup episode currently claimed by this document. A stable assistant reply
  // may deliberately be picked up again after Off -> On, so its turn id alone is not the
  // once-key. The app renews acceptedAt for every such episode and publishes it with pending.
  let goalTicketId = null;
  /** What this tab is doing about the goal loop right now. '' when it is doing nothing. */
  let goalPhase = '';
  /** Why the loop is where it is, in the app's own words. Empty unless something stopped. */
  let goalError = '';
  /**
   * Moves the goal loop to a step, says why, and shows it. The only way to do any of the three.
   *
   * The panel is drawn from these two fields, and the reason outranks the step: any non-empty
   * `goalError` draws "The goal loop stopped", whatever the phase says. So they are one fact
   * and not two, and starting a step clears the reason the previous one ended with - by
   * construction, rather than by every caller remembering to. Assigning them apart is what
   * froze the panel on a retryable OpenRouter failure: the retry did run and did set
   * `requesting`, but the stale reason kept the stopped card up until a message appeared
   * fifteen seconds later, so the loop looked dead while it was working.
   *
   * Redrawing here rather than at the call sites is the other half of that. A phase nobody can
   * see is a phase nobody has, and "remember to repaint" is a rule that need only be forgotten
   * once, at any one of twenty-odd assignments, to strand the user in front of a stale card.
   */
  function setGoalPhase(phase, reason = '') {
    if (goalPhase === phase && goalError === reason) return;
    goalPhase = phase;
    goalError = reason;
    // Phase changes must replace an already armed hidden-idle deadline. Computing
    // a faster delay only when that old timer fires adds up to 30 seconds per round.
    if (phase) expediteActivityPull();
    injectStage();
    renderControl();
  }

  /** Guards the settle watch and the send, so one finished turn produces one message. */
  let goalBusy = false;
  /**
   * A finished turn that `noteGoalTurn` had to refuse because the page was busy with another Goal step. Nothing
   * else looks at that turn again, so it is kept and offered once the page is free (#2283).
   */
  let goalOwedTurn = null;
  /** When this tab started trying to type a ready draft, so a held composer eventually gives up. */
  let goalTypingSince = 0;
  /** Terminal Goal card the user dismissed. Keyed to its chat + finished turn across repaints. */
  let dismissedGoalStage = null;
  /**
   * A goal saved for a chat ChatGPT has not named yet.
   *
   * The app keys a specific goal by conversation, and a New Chat has no conversation until
   * its first message has been sent. That first message is the one this very goal is about
   * to produce, so the goal waits here across exactly one gap — from Save until the id
   * arrives — and is handed to the app the moment there is something to key it to. See the
   * "same chat has just learned its own id" branch in observe().
   */
  let pendingObjective = '';
  /**
   * The mode that goal was written in, waiting across the same gap.
   *
   * It has to travel with the text and cannot be re-derived at the other end: the chat this
   * is about to become has no switch of its own yet, so anything asking "goal or loop?" once
   * the id arrives would be asking the app-wide default — which is exactly the answer that
   * turned an unattended Loop into a Goal that stopped at the second turn.
   */
  let pendingObjectiveMode = 'goal';
  // One opening send owns its route while exact authored-user evidence arrives. Acceptance
  // alone (for example a cleared composer) never binds the goal to a later sidebar chat.
  let pendingObjectiveSend = null;
  /** Set while a specific goal is being saved or its opening message written. */
  let objectiveBusy = false;
  let objectiveStopTask = null;
  let objectiveSaveOwner = null;
  /** The last specific-goal failure, in the app's words, until the next attempt replaces it. */
  let objectiveError = '';
  /**
   * Goal drafts that this tab has already sent or abandoned before Send.
   *
   * Sending and acknowledging are two different network hops. If ChatGPT accepts the message
   * and the following `/goal/ack` misses the app, `/activity` quite correctly offers the same
   * unacknowledged draft again. Treating that as permission to type again duplicates the user's
   * message. Keep a small receipt journal in sessionStorage so the same browser tab also
   * survives a content-script reload between those two hops; a re-offered spent token retries
   * only its acknowledgement, never the send. A `busy:` token retries the native-work
   * deferral instead of a delivery ACK, preserving the owed continuation after a lost reply.
   */
  const GOAL_SPENT_STORAGE = 'clf-goal-spent-v1';
  const goalSpent = new Set();
  try {
    const restored = JSON.parse(sessionStorage.getItem(GOAL_SPENT_STORAGE) || '[]');
    if (Array.isArray(restored)) {
      for (const item of restored.slice(-64)) {
        if (typeof item === 'string' && item.length > 0 && item.length <= 500) goalSpent.add(item);
      }
    }
  } catch {
    // A corrupt/blocked sessionStorage entry costs only the reload receipt; normal ACK still works.
  }

  function goalSpentKey(conversation, token) {
    return `${conversation}\u0000${token}`;
  }

  function goalWasSpent(conversation, token) {
    return goalSpent.has(goalSpentKey(conversation, token));
  }

  function rememberGoalSpent(conversation, token) {
    const key = goalSpentKey(conversation, token);
    goalSpent.delete(key);
    goalSpent.add(key);
    while (goalSpent.size > 64) goalSpent.delete(goalSpent.values().next().value);
    try {
      sessionStorage.setItem(GOAL_SPENT_STORAGE, JSON.stringify([...goalSpent]));
    } catch {
      // The in-memory receipt still closes the ordinary lost-ACK window for this document.
    }
  }


  // ---- Waiting without depending on the tab being in front ----------------------------------
  //
  // Chrome runs a hidden tab's timers once a minute once the page has been hidden for five
  // minutes and the timer is "chained": armed from another timer's callback, five deep. Every
  // periodic loop in this file is exactly that, and so is an `await sleep()` inside a retry loop,
  // because a timer promise's continuation still runs inside that timer's task. It is why the
  // worker chats behind the prime's game window on 2026-09-02 took two to three minutes to
  // report an answer that had long finished, and why their prime waited for nothing until the
  // user clicked through the tabs by hand.
  //
  // A message task is not a timer task. Firing the callback from a MessageChannel hop means the
  // timer it arms next starts a fresh chain at level one, which Chrome keeps on the ordinary
  // once-a-second schedule of any hidden tab. Every wait in this file goes through this one
  // helper, so no part of the recorder depends on the tab being visible. The harness keeps its
  // instant fake clock: there the hop is skipped and the stubbed setTimeout runs the callback.
  const hopQueue = new Map();
  let hopSeq = 0;
  const hop = (() => {
    if (TEST_MODE || typeof MessageChannel !== 'function') return null;
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      const fn = hopQueue.get(event.data);
      if (!fn) return;
      hopQueue.delete(event.data);
      fn();
    };
    return channel.port2;
  })();

  /** setTimeout whose callback never counts as a chained timer. Cancel with cancelLater(). */
  function later(fn, ms) {
    const id = ++hopSeq;
    hopQueue.set(id, fn);
    setTimeout(() => {
      if (!hopQueue.has(id)) return;
      if (hop) {
        hop.postMessage(id);
        return;
      }
      hopQueue.delete(id);
      fn();
    }, ms);
    return id;
  }

  function cancelLater(id) {
    hopQueue.delete(id);
  }

  const sleep = (ms) => new Promise((resolve) => later(resolve, ms));

  const utf8Bytes = (value) => {
    const text = typeof value === 'string' ? value : String(value ?? '');
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).byteLength;
    try {
      return new Blob([text]).size;
    } catch {
      return text.length * 4;
    }
  };

  const entryBytes = (entry) => {
    try {
      return utf8Bytes(JSON.stringify(entry));
    } catch {
      return MAX_PAGE_QUEUE_BYTES + 1;
    }
  };

  function accountQueueEntry(entry) {
    const previous = queueSizes.get(entry) || 0;
    const next = entryBytes(entry);
    queueSizes.set(entry, next);
    queueBytes += next - previous;
  }

  function removeQueueEntry(index) {
    const [entry] = queue.splice(index, 1);
    if (entry) {
      queueBytes = Math.max(0, queueBytes - (queueSizes.get(entry) || 0));
      queueSizes.delete(entry);
    }
    return entry;
  }

  let documentReady = null;

  async function sendToWorker(message) {
    if (!alive) return null;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      const text = String(err && err.message ? err.message : err);
      if (text.includes('Extension context invalidated')) recorderHandle.stop();
      return null;
    }
  }

  /**
   * Keeps this page from being paused while it sits in the app's own tab group (#128).
   *
   * Chrome freezes the tabs of a collapsed group, and a frozen page neither sends nor records:
   * measured on Chrome 154, 2 of 7 sends stalled for minutes. Chrome never freezes a page that
   * holds a Web Lock, so this page holds one, under a name nothing else uses, for exactly as
   * long as the worker says the tab is in that group. The worker turns it off when the tab
   * leaves the group or the mode changes; the browser drops it with the document.
   */
  let keepAwakeRelease = null;
  let keepAwakeRegistration = null;
  function setKeepAwake(on) {
    const locks = globalThis.navigator && globalThis.navigator.locks;
    if (on && !keepAwakeRelease && locks && typeof locks.request === 'function') {
      const name = `chat-on-steroids-keep-awake-${Math.random().toString(36).slice(2, 12).padEnd(8, '0')}`;
      let release = null;
      const held = new Promise((resolve) => { release = resolve; });
      keepAwakeRelease = release;
      Promise.resolve(locks.request(name, () => held)).catch(() => {
        if (keepAwakeRelease === release) keepAwakeRelease = null;
      });
    } else if (!on && keepAwakeRelease) {
      const release = keepAwakeRelease;
      keepAwakeRelease = null;
      release();
    }
    return Boolean(keepAwakeRelease);
  }

  const PROJECT_LIST_MS = 15_000;
  let reportedProjects = '';
  let reportedProjectsAt = 0;
  /** An unchanged list is sent again after a day, so a tab left open keeps its Projects from expiring in the app. */
  const PROJECT_LIST_RENEW_MS = 24 * 3_600_000;
  /**
   * Tells the app which Projects ChatGPT's sidebar lists (#1756) when that list changed, and once a day: the
   * app offers them when a project is linked. An empty list still names the workspace in use, so the
   * app stops offering another workspace's Projects; it removes none it already knows.
   */
  function reportProjectList() {
    if (globalThis.top !== globalThis) return;
    const projects = CLF_DOM.projectsShown();
    // The workspace these are listed in: ChatGPT opens a Project only in its own workspace, and
    // names the one in use in this cookie (absent for a personal account). Read, never sent elsewhere.
    const cookie = String(document.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('_account='));
    // A malformed escape must not throw on every pass and stop the reports: it counts as given.
    const raw = cookie ? cookie.slice('_account='.length) : '';
    let workspace = null;
    try { workspace = decodeURIComponent(raw) || null; } catch { workspace = raw || null; }
    const signature = JSON.stringify([workspace, projects]);
    if (signature === reportedProjects && Date.now() - reportedProjectsAt < PROJECT_LIST_RENEW_MS) return;
    reportedProjects = signature;
    reportedProjectsAt = Date.now();
    void ask({ type: 'project_catalog', projects, workspace }).then(reply => {
      if (!reply || reply.ok !== true) reportedProjects = '';
    }, () => { reportedProjects = ''; });
  }

  /** Talks to the service worker. Returns null once the extension is reloaded. */
  async function ask(message, current = null) {
    // A new/reloaded document claims its browser-supplied MessageSender.documentId before
    // any observation or mutation. This is what lets the worker retain a terminal tombstone
    // across external navigation and still admit the genuinely new page, without accepting
    // delayed IPC from the dead one merely because both share a numeric tab id.
    if (!documentReady) documentReady = sendToWorker({ type: 'register_document', navigationEpoch: epoch });
    const registration = documentReady;
    const registered = await registration;
    // A tab the app placed in its own tab group starts awake: Chrome pauses tabs in a collapsed
    // group within seconds, often before the worker's next pass could say so (#128). Once per
    // registration, so a later `clf-keep-awake` off is never undone by a cached reply.
    if (registered && registered.keepAwake === true && keepAwakeRegistration !== registration) {
      keepAwakeRegistration = registration;
      setKeepAwake(true);
    }
    if (!registered || registered.ok !== true) {
      // A sleeping/reloading service worker is transient. Keep the document unregistered
      // (and therefore fail closed) for this call, but let the next observer tick retry.
      documentReady = null;
      observed.blocked = (registered && registered.error) || 'worker_unreachable';
      return registered;
    }
    if (current && !current()) return null;
    observed.blocked = null;
    return sendToWorker({ ...message, navigationEpoch: epoch });
  }

  /**
   * Whether a worker reply is the app's actual answer, as opposed to "nobody answered".
   *
   * Two gates in this script wait on the app for an identity fact: which user messages it
   * already holds (`resumeIdentityPending`) and whether a marked continuation still exists
   * (`commandJournalGate`). Both may keep waiting only while the app or worker is genuinely
   * unreachable. A structured refusal — 409 `no_such_continuation`, a rejected commit, any other
   * application error — *is* the answer, and holding a gate on it froze this document for good.
   */
  function appAnswered(reply) {
    if (!reply) return false;
    if (reply.ok === true) return true;
    if (reply.retryable === true || (reply.data && reply.data.retryable === true)) return false;
    return reply.error !== 'app_not_found' && reply.error !== 'not_paired' && reply.error !== 'disconnected';
  }

  // ------------------------------------------------------------- observing

  /**
   * Records one observation, stamped with the conversation it was observed in.
   *
   * The conversation id is captured here rather than read at flush time. This tab can
   * navigate from chat A to chat B in the moment between the two, and labelling a
   * whole batch with whatever is current then files A's messages into B's history —
   * silently, permanently, and with no way to tell afterwards which entries were real.
   */
  function emit(observation) {
    if (temporaryPlannerPage()) return;
    const bounded = { ...observation };
    // One browser observation must fit the bridge's bounded HTTP body even when JavaScript
    // character counts badly understate UTF-8 (emoji/CJK). Share one byte budget between
    // prose and rendered HTML; otherwise a single 413 can never be halved and blocks every
    // later observation for this conversation.
    let wireBudget = 400 * 1024;
    const takeUtf8 = (value, budget) => {
      if (typeof value !== 'string') return value;
      if (utf8Bytes(value) <= budget) return value;
      const marker = '\n\n[Chat On Steroids: browser observation truncated to fit transport.]';
      const markerBytes = utf8Bytes(marker);
      let low = 0;
      let high = value.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (utf8Bytes(value.slice(0, middle)) + markerBytes <= budget) low = middle;
        else high = middle - 1;
      }
      return value.slice(0, low) + marker;
    };
    if (typeof bounded.text === 'string') {
      bounded.text = takeUtf8(bounded.text, wireBudget);
      wireBudget -= utf8Bytes(bounded.text);
    }
    if (typeof bounded.renderedHtml === 'string') {
      // Never a partial one: takeUtf8 cuts at a byte count and appends a plain-text notice,
      // which inside markup lands mid-tag — often inside a code block, whose chrome is far
      // larger than the code in it. The canonical text above is the message; this is only
      // ChatGPT's presentation of it, and half a presentation is worth less than none.
      const room = Math.max(0, wireBudget);
      bounded.renderedHtml = utf8Bytes(bounded.renderedHtml) <= room ? bounded.renderedHtml : '';
    }
    const queued = {
      conversationId,
      agent,
      agentCommandId,
      event: { time: Date.now(), ...bounded }
    };
    // Streaming canonical messages replace their older unsent snapshot. Keeping every
    // revision multiplies one growing answer into quadratic memory during an outage.
    const messageId = typeof queued.event.messageId === 'string' ? queued.event.messageId : '';
    if (queued.event.kind === 'assistant_message' && messageId) {
      const prior = queue.findIndex(
        (entry) =>
          !queueGapKeys.has(entry) &&
          entry.conversationId === queued.conversationId &&
          entry.agent === queued.agent &&
          entry.event?.kind === 'assistant_message' &&
          entry.event?.messageId === messageId
      );
      if (prior >= 0) removeQueueEntry(prior);
    }
    // Whole-turn snapshots (`turn_trace`, `turn_messages`) supersede prior unsent ones for the turn.
    if ((queued.event.kind === 'turn_trace' || queued.event.kind === 'turn_messages') && typeof queued.event.turnId === 'string') {
      const prior = queue.findIndex(
        (entry) =>
          !queueGapKeys.has(entry) &&
          entry.conversationId === queued.conversationId &&
          entry.event?.kind === queued.event.kind &&
          entry.event?.turnId === queued.event.turnId
      );
      if (prior >= 0) removeQueueEntry(prior);
    }
    queue.push(queued);
    observed.events += 1;
    if (queued.event.kind === 'chat_error' && typeof queued.event.text === 'string') {
      observed.lastError = { text: queued.event.text.slice(0, 300), at: queued.event.time };
    }
    observed.lastKind = typeof queued.event.kind === 'string' ? queued.event.kind : null;
    observed.lastAt = queued.event.time;
    accountQueueEntry(queued);
    // The service-worker journal already records an explicit gap when *its* durable queue has
    // to evict data. Do the same one layer earlier. Silently splicing the oldest observation
    // here made a long service-worker outage look like a complete transcript even though item
    // 401 had already erased item 1 before the durable journal ever saw it.
    while (queue.length > 400 || queueBytes > MAX_PAGE_QUEUE_BYTES) {
      // Diagnostic request traces (#1752) go first and leave no gap: they are not history.
      const trace = queue.findIndex((entry) => entry.event?.kind === 'request_trace' && !queueGapKeys.has(entry));
      if (trace >= 0) { removeQueueEntry(trace); continue; }
      const index = queue.findIndex((entry) => !queueGapKeys.has(entry));
      if (index < 0) break;
      const dropped = removeQueueEntry(index);
      const key = `${dropped.conversationId || ''}\u0000${dropped.agent || ''}\u0000${dropped.agentCommandId || ''}`;
      let held = queueGaps.get(key);
      if (!held) {
        held = {
          entry: {
            conversationId: dropped.conversationId,
            agent: dropped.agent,
            agentCommandId: dropped.agentCommandId,
            event: {
              time: dropped.event.time,
              kind: 'chat_error',
              text: ''
            }
          },
          count: 0,
          kinds: Object.create(null)
        };
        queueGaps.set(key, held);
        queueGapKeys.set(held.entry, key);
        queue.splice(Math.min(index, queue.length), 0, held.entry);
        accountQueueEntry(held.entry);
      }
      held.count += 1;
      const kind = typeof dropped.event.kind === 'string' ? dropped.event.kind : 'observation';
      held.kinds[kind] = (held.kinds[kind] || 0) + 1;
      const detail = Object.entries(held.kinds)
        .map(([name, count]) => `${count} ${name}`)
        .join(', ');
      held.entry.event.text =
        `⚠ ${held.count} observation(s) (${detail}) were lost before the extension service worker accepted them ` +
        'because the page-local queue hit its count or byte budget. This part of the history is incomplete.';
      accountQueueEntry(held.entry);
    }
  }

  /**
   * Hands everything observed so far to the service worker, immediately.
   *
   * The worker journals it durably and owns delivery to the app from there. That split
   * matters: this script dies with the page, and ChatGPT virtualises old turns, so
   * anything still held here when the tab reloads is usually unrecoverable.
   *
   * Observations with no conversation id are handed over too, not held back. On a
   * brand new chat the first user message is observed *before* ChatGPT has assigned an
   * id, and holding it here until one arrived meant a reload in that window took the
   * opening message of the session with it. The worker files those under this tab and
   * renames them when bindConversation() reports the real id.
   */
  async function flush() {
    if (temporaryPlannerPage()) { while (queue.length) removeQueueEntry(0); return true; }
    if (commandJournalGate) return false;
    if (queue.length === 0) return true;
    if (flushWork) return flushWork;
    flushing = true;
    const work = (async () => {
      const batch = queue.slice(0, 200);
      // Freeze overflow markers that enter this delivery attempt. New observations can
      // arrive while the service worker is answering. If they overflow too, they need a
      // new marker; mutating one already in flight and then removing that batch would erase
      // losses the service worker never received.
      for (const entry of batch) {
        const gapKey = queueGapKeys.get(entry);
        if (gapKey && queueGaps.get(gapKey)?.entry === entry) queueGaps.delete(gapKey);
      }
      const projectInput = desktopProjectInput;
      const reply = await ask({
        type: 'events',
        entries: batch,
        projectInput,
        conversationId: conversationId || undefined
      });
      // `ok` means the service worker handled the message, not necessarily that its journal
      // reached chrome.storage.session. Release page ownership only when the worker says the
      // batch is durable, or pending=0 proves the local app already accepted it all. Keeping
      // an ambiguous batch can replay it, which downstream is designed to tolerate; dropping
      // it here cannot be repaired after a service-worker restart.
      observed.sends += 1;
      if (!reply || reply.ok !== true) observed.failures += 1;
      if (reply && reply.ok === true && (reply.durable === true || reply.pending === 0)) {
        retireBoundProjectInput(projectInput, reply.projectBound);
        for (const entry of batch) {
          if (entry?.event?.kind !== 'tool_evidence') continue;
          for (const call of entry.event.calls || []) traceStage(call && call.requestId, 'queued');
        }
        const sent = new Set(batch);
        for (let index = queue.length - 1; index >= 0; index--) {
          if (sent.has(queue[index])) removeQueueEntry(index);
        }
        return true;
      }
      return false;
    })();
    const tracked = work.finally(() => {
      flushing = false;
      if (flushWork === tracked) flushWork = null;
      // A revival durability fence may be waiting for exact queue entries to leave. Wake it on
      // every flush completion; it inspects object identity and therefore cannot mistake an
      // unsuccessful transport attempt for durable custody.
      notifyCommandReadiness();
    }).then((durable) => {
      // Revisions can arrive while the journal acknowledges the previous snapshot. Drain
      // successful custody transfers here; the last revision must not wait for another page
      // timer (which Chrome may suspend in a hidden tab). Failed transfers retain the existing
      // retry cadence rather than spinning on an unavailable worker.
      return durable && alive && queue.length > 0 ? flush() : durable;
    });
    flushWork = tracked;
    return tracked;
  }

  /**
   * Tells the worker which conversation this tab turned out to be.
   *
   * Sent once per id, including after a reload, because the entries waiting to be
   * renamed may have been journalled by a previous page load of this same tab.
   */
  let boundId = null;
  let bindRetryAt = 0;
  async function bindConversation(id) {
    if (!id || boundId === id) return;
    // Latch on the worker's answer, never on the attempt. Marking the id bound up front made
    // a single refused `bind` permanent: the worker kept the tab pointed at the *previous*
    // conversation, and nothing ever asked again. That is what left the popup showing the
    // old chat's id beside the new chat's URL while the app had no session for either.
    const forEpoch = epoch, projectInput = desktopProjectInput;
    const current = () => alive && epoch === forEpoch && conversationId === id && CLF_DOM.conversationId() === id;
    // Route binding can release events journalled before Send. It must commit the
    // reserved opening just like events/correlate, before the recorder sees them.
    const reply = await ask({ type: 'bind', conversationId: id, projectInput }, current);
    if (current() && reply?.ok === true) {
      boundId = id;
      retireBoundProjectInput(projectInput, reply.projectBound);
    }
  }

  /**
   * Picks up a turn this conversation already had open, before anything is observed.
   *
   * The one thing a reloaded document cannot work out for itself. See `adoptTurnId` for why
   * the id has to come from the app, and note the ordering this depends on: the conversation
   * is adopted and *bound* here, ahead of the first observation, so nothing this page load
   * emits is journalled without an id and then filed as unattributed while the binding
   * catches up.
   *
   * What it deliberately does *not* do is decide, from this one moment, whether the turn is
   * still running. A reload lands mid-rerender as often as not, so a stop button missing at
   * the instant the script starts is the same unreliable sample the settle window exists to
   * discount — and here it would be worse than unreliable, because publishing the section
   * being written as the answer is what closes the turn on the app side. Against that, "the
   * app has this turn open" is real, durable evidence.
   *
   * So the generation is restored either way, with no `turn_start` — the app already has one
   * — and the ordinary lifecycle in observe() decides the rest from there. If the page is
   * still generating, work carries on under the same id. If it is not, the restored turn
   * enters the same quiet window as any other, its section stays live for the duration, and
   * only continuous silence closes it: one final answer under the resumed id, one `turn_end`.
   * A stop button that comes back inside the window simply cancels it.
   */
  /**
   * The newest rendered user message, once this document has watched ChatGPT generate for a
   * whole settle window without any turn — local or app-side — owning that generation.
   *
   * This is the only way a turn the app never heard of gets recorded, and it exists for the
   * 2026-09-02 failure: a tab reloaded mid-turn, the app holding no turn for the chat, and the
   * reloaded page filing the question as history. Without a turn the app never considered the
   * chat working, so automatic compaction, unattributed-call recovery and the reload repair all
   * stayed off for the rest of the run.
   *
   * Deliberately narrow. It fires only before this document has opened or adopted any
   * generation, only while the app reports no active turn and the identity gate is answered,
   * never during a bootstrap command, and only after Stop has stayed for TURN_SETTLE_MS — the
   * same window the lifecycle already uses to discount ChatGPT's control flicker. Everything
   * after the first generation keeps using send receipts and durable anchors.
   */
  function claimUnrecordedGeneration(nowGenerating, observedTurns) {
    // The provider's exact final outranks a stuck Stop control, including on a
    // fresh document with no local generation. Only the latest turn can veto:
    // an older answer must not hide the new question that follows it.
    const latest = observedTurns.at(-1);
    if (
      !nowGenerating ||
      (latest?.role === 'assistant' && fiberTurnFor(latest)?.endMessageId) ||
      generating ||
      genCount > 0 ||
      turnId ||
      resumeIdentityPending ||
      appActiveTurnId ||
      commandAttempt
    ) {
      unrecordedGeneratingSince = 0;
      return null;
    }
    let newest = null;
    for (const message of CLF_DOM.messages()) {
      if (message.role === 'user' && message.id && message.text) newest = message.id;
    }
    // A question whose turn the app has already ended is not a turn nobody recorded. After a
    // recovery reload ChatGPT can show Stop for seconds over a turn it has lost, and claiming it
    // minted a turn with no work that stalled, earned another reload and hid the dead turn from
    // the automatic Continue (measured 2026-09-26, three rounds in 41 minutes).
    //
    // A genuine regeneration of that same question — ChatGPT's own Retry after a lost stream —
    // is different: its Stop stays, with no failure banner, for as long as it writes. That
    // is how a Compact & Resume brief is rewritten after "Resume stream unavailable", and
    // refusing it left the rewritten brief unrecorded. So the settled question needs a clean
    // page and a much longer settle than an unrecorded question does.
    const settled = newest === appSettledQuestionId;
    if (!newest || newest === openedUserMessageId || (settled && CLF_DOM.errors().length > 0)) {
      unrecordedGeneratingSince = 0;
      return null;
    }
    if (!unrecordedGeneratingSince) {
      unrecordedGeneratingSince = Date.now();
      finalsBeforeUnrecorded = new Set(knownFinals);
      return null;
    }
    return Date.now() - unrecordedGeneratingSince >= (settled ? SETTLED_REGENERATION_MS : TURN_SETTLE_MS) ? newest : null;
  }

  /**
   * The finals that are history for a turn claimUnrecordedGeneration() opened for `questionId`,
   * or null when the question is not on the page and every known final stays history.
   *
   * A claimed turn has no Send baseline, and ChatGPT can finish inside the settle window: Fiber
   * then carries the turn's own final before its section mounts. Settling that final too left
   * the turn open until the ten-minute watchdog (#1226). History is what Fiber had reported
   * before the generation was first seen, plus every final drawn above the claimed question —
   * a reloaded page can receive its first Fiber reply only after the window began.
   */
  function claimedHistoryFinals(questionId) {
    const observed = CLF_DOM.turns();
    const at = observed.findIndex(turn => turn.role === 'user' && CLF_DOM.messagesIn(turn).some(message => message.id === questionId));
    if (at < 0) return null;
    const history = new Set(finalsBeforeUnrecorded ?? []);
    for (const turn of observed.slice(0, at)) {
      const final = fiberTurnFor(turn)?.endMessageId;
      if (final) history.add(final);
    }
    return history;
  }

  function adoptOpenTurn(open, questionId = null) {
    if (!open || generating || (stopRequestedAt && turnId === open)) return false;
    seedResumeBaseline();
    anchorAdoptedQuestion(questionId);
    // The app's exact question already opened this response. A still-retained
    // Send receipt in another document cannot open it a second time.
    if (questionId) openedUserMessageId = questionId;
    questionsAtGenerationOpen = new Set(CLF_DOM.messages().filter(message => message.role === 'user' && message.id)
      .map(message => message.id));
    generating = true;
    unwitnessedGeneration = true;
    turnId = open;
    genNode = null;
    priorSections = new WeakSet(baselineSections);
    priorMarks = baselineMarks;
    turnStartedAt = Date.now();
    noteTurnProgress(turnId, 'adopted');
    adoptedProgressRevision = turnProgressRevision;
    quietSince = 0;
    quietTurn = null;
    quietOutcome = null;
    stopRequestedAt = 0;
    stallReported = false;
    fiberTerminalMessageId = null;
    bindResumeGoalTurn(open);
    return true;
  }

  /**
   * The question the adopted turn is answering is, by construction, already asked.
   *
   * A turn the app holds open was opened by a send, and the newest user message on the page
   * *is* that send. Recording it as an anchor here says so, which closes the one race the
   * durable anchor set cannot: a reload that lands between ChatGPT accepting the message and
   * the app journalling it would otherwise find the message newest and unanchored, read the
   * question as freshly asked, and end the very turn this document just adopted in order to
   * keep. Only that one id, and only alongside an adoption — everything else on the page
   * still has to be recognised from what the app actually holds.
   */
  function anchorAdoptedQuestion(questionId = null) {
    let newest = questionId;
    for (const message of questionId ? [] : CLF_DOM.messages()) {
      if (userMessagePresent(message)) newest = message.id;
    }
    if (newest && !userAnchorByMessage.has(newest)) {
      userAnchorByMessage.set(newest, { seq: -1, time: Date.now(), messageId: newest });
    }
  }

  async function resumeOpenTurn() {
    const id = CLF_DOM.conversationId();
    // A chat with no id yet has no app-side record to resume: ChatGPT assigns the id when it
    // accepts the first message, so this is a fresh composer, not a reload into a live turn.
    if (!id) return;
    conversationId = id;
    // Set before either await. If the service worker/app is still waking up and this first
    // activity request fails, the ordinary 2s activity poll will resolve the same question
    // later. Until then observe() refuses to invent a replacement generation id.
    resumeIdentityPending = true;
    await bindConversation(id);
    // The boot pull, brought forward rather than added to: it is the request the start-up
    // sequence was going to make anyway, and it carries the answer.
    await pullActivity();
  }

  /**
   * Tells a resumed turn which of the sections on screen it did not write.
   *
   * `priorSections` is normally sampled from the previous observation, and on the first
   * observation of a page load there is no previous one — so every section on screen looks
   * new and the whole visible transcript would be treated as this generation's output.
   * Seeding it from the DOM here fixes that, with the live turn's own sections deliberately
   * left out: those are the ones still being written, and calling them history would publish
   * a half-written answer as the answer.
   */
  function seedResumeBaseline() {
    const turns = CLF_DOM.turns();
    // The adopted turn's own section, when the page shows one: the newest assistant section,
    // and only if it comes *after* the newest user message. A turn is the answer to the
    // question that opened it, so a section above that question is a previous answer — one
    // ChatGPT already finished, with the end-turn bit to prove it. Taking the newest section
    // regardless is how the 2026-09-03 prime was closed "completed" nine seconds after every
    // reload: the page came back showing only the question, the previous answer was bound to
    // the adopted turn, its terminal message closed it, and the request went on calling tools
    // behind a page that said the turn was over. With no section after the question, the
    // adopted turn has no evidence on this page yet and stays open until one appears.
    let newestUser = -1;
    let newestAssistant = -1;
    for (let index = 0; index < turns.length; index++) {
      if (turns[index].role === 'user') newestUser = index;
      else if (turns[index].role === 'assistant') newestAssistant = index;
    }
    const liveTurn = newestAssistant > newestUser ? turns[newestAssistant] : null;
    const liveNodes = liveTurn ? liveTurn.nodes || [liveTurn.node] : [];
    baselineSections = assistantSections(turns).filter((node) => liveNodes.indexOf(node) < 0);
    baselineMarks = baselineSections.slice(-3).map((node) => ({ node, mark: sectionMark(node) }));
  }

  /**
   * Forgets what belongs to the chat we just left.
   *
   * The observation queue is deliberately *not* cleared: every entry in it already
   * carries the conversation it was observed in, so anything still waiting for the app
   * is delivered to the right session rather than being thrown away because the tab
   * moved on.
   */
  /**
   * Marks what is on screen right now as belonging to the chat this tab is leaving.
   *
   * Called on a genuine move from chat A to chat B, before anything is attributed to B.
   * ChatGPT changes `/c/<id>` and replaces the transcript as two separate steps, and the
   * URL can win. In that window `resetConversation()` had cleared `seenMessages` while A's
   * messages were still rendered, so the very next pass through observe() — the same one,
   * in fact — saw them as unseen and emitted every one of them under B's id. A whole
   * conversation could be copied into the session of the chat the user opened next.
   *
   * The proof used here is neither a timeout nor an assumption about which step wins: a
   * section still on screen whose turn id this script already observed under A was, as a
   * matter of record, rendered by A. Those exact nodes are retired, and nothing else is.
   *
   * That also settles the opposite ordering safely. If ChatGPT had already replaced the
   * transcript before the URL changed, none of the visible turn ids would have been seen
   * under A, so nothing is retired and B's opening messages are recorded normally — which
   * is the behaviour that must not regress, since the first message of a fresh chat is the
   * one this whole pipeline exists to keep.
   */
  function retireVisible(turns = CLF_DOM.turns()) {
    for (const turn of turns) {
      if (!turn.id || !seenTurns.has(turn.id)) continue;
      for (const node of turn.nodes || [turn.node]) {
        if (node) staleNodes.add(node);
      }
      for (const message of CLF_DOM.messagesIn(turn)) {
        if (message.id) retiredMessages.add(message.id);
      }
    }
    // A tab that lives all day moving between chats must not grow without limit. Only the
    // ids matter here; the nodes themselves are held weakly.
    while (retiredMessages.size > 2000) retiredMessages.delete(retiredMessages.values().next().value);
  }

  /** True for anything rendered by a conversation this tab has already left. */
  function isStale(node) {
    for (let current = node; current; current = current.parentElement) {
      if (staleNodes.has(current)) return true;
    }
    return false;
  }

  function resetConversation() {
    pendingResumes.clear();
    resumedOrder = 0;
    streamGone = null;
    // Native suppression is document presentation, not conversation state. Give every mounted
    // row back before clearing the Fiber/stream proof that selected it; otherwise an SPA A -> B
    // transition can leave chat A's notification layout hidden until React happens to remount it.
    for (const turn of CLF_DOM.turns()) CLF_DOM.hideActivity(turn, []);
    // First-generation recovery belongs to this conversation. The navigation
    // epoch already keeps local turn ids distinct across SPA route changes.
    genCount = 0;
    unrecordedGeneratingSince = 0;
    seenMessages.clear();
    reportedConversationTitle = '';
    reportedModelSelection = '';
    seenTurns.clear();
    bootstrap = null;
    bootstrapOwner = null;
    bootstrapAgent = null;
    foldBootstrap();
    streamBySeq.clear();
    for (const root of streamRootsByKey.values()) {
      for (const chunk of root.chunks.values()) chunk.remove();
    }
    streamRootsByKey.clear();
    detailCache.clear();
    detailInflight.clear();
    detailCacheChars = 0;
    streamMessageSeq.clear();
    pendingPresentation = null;
    userAnchorByMessage.clear();
    openedUserMessageId = null;
    liveFiberClosingProof = null;
    questionsAtGenerationOpen.clear();
    streamEntries = [];
    streamRequestTurnOwners.clear();
    since = 0;
    job = null;
    pendingTools = 0;
    operationProgress = null;
    // An SPA move into another identified chat leaves this document facing a full transcript
    // it has never seen, exactly as a reload does. Until the app has said which of those user
    // messages it already holds, none of them can be read as a send — see resumeIdentityPending.
    resumeIdentityPending = Boolean(conversationId);
    // The journal gate belongs to the chat that raised it. It exists so a fresh app-opened chat
    // is not journalled before its A→B rebind commits; the chat this tab is moving to has no
    // such transaction. Carrying it across an SPA move silently unrecorded the next chat —
    // its first message, its title, its turn — until the tab was reloaded.
    continuationJournalPending = false;
    commandJournalGate = false;
    nativeBusy = false;
    nativePhase = '';
    pressedAt = 0;
    localError = '';
    retirementHandledFor = null;
    // The goal loop's state belongs to the chat it was watching. None of it was cleared
    // here, so opening a second chat inherited the first one's: its phase and its error were
    // drawn above the new composer — "The goal loop stopped", about a conversation that is no
    // longer on screen — and `goalTurnId` carried a finished turn's id across as the id this
    // chat must not draft twice. The watch loop itself notices the change on its own tick and
    // exits; what it leaves behind is what this clears.
    goalTurnId = null;
    goalRetries = 0;
    goalRetryWaitMs = 0;
    goalTicketId = null;
    goalConfig = null;
    goalDraft = null;
    setGoalPhase('');
    goalTypingSince = 0;
    dismissedGoalStage = null;
    // A specific goal belongs to the chat it was written for. Carrying a pending one into a
    // different conversation would attach it to whichever chat happened to be opened next.
    pendingObjective = '';
    pendingObjectiveMode = 'goal';
    pendingObjectiveSend = null;
    objectiveBusy = false;
    objectiveStopTask = null;
    objectiveSaveOwner = null;
    objectiveError = '';
    removeStagePanel();
    generating = false;
    quietSince = 0;
    quietTurn = null;
    quietOutcome = null;
    turnId = null;
    genNode = null;
    priorSections = new WeakSet();
    priorMarks = [];
    baselineSections = [];
    baselineMarks = [];
    stopRequestedAt = 0;
    stoppedEnd = null;
    resumedFromStop = null;
    stallReported = false;
    fiberTerminalMessageId = null;
    // The settle window names a turn in the conversation being left behind. Carrying it
    // across would re-read chat B's tree and attribute what it finds to chat A's turn.
    fiberSettleUntil = 0;
    fiberSettled = null;
    steeredTurns.clear();
    pageToolsReported.clear();
    nativeImagesReported.clear();
    nativeImageCaptures.clear();
    nativeImageCaptureQueue.clear();
    nativeImageCaptureActiveTasks.clear();
    callsReported.clear();
    requestOwnersConfirmed.clear();
    // Except ids that already name the conversation being entered: see flushStreamRequestOrigins.
    for (const [requestId, pending] of pendingStreamOrigins) {
      if (pending.conversationId !== conversationId) pendingStreamOrigins.delete(requestId);
    }
    requestOwnersPending.clear();
    requestOwnerRetryAt.clear();
    requestOwnerAttempts.clear();
    messagesReported.clear();
    turnStreamingIds.clear();
    turnMissingStreaming.clear();
    turnLastScanToken.clear();
    turnMessagesReported.clear();
    userAuthoredTimesReported.clear();
    // Fiber descriptors and per-call request evidence belong to the conversation whose
    // React tree they were read from. Never carry that cache across an SPA navigation.
    fiberRows = new Map();
    fiberTurns = new Map();
    fiberScanToken = null;
    fiberPresent = null;
  }

  const stoppedAppCommands = new Set();
  /**
   * The turn this document last ended as stopped, while it stays this document's turn.
   *
   * ChatGPT can still deliver a call it dispatched before it obeyed Stop, and recorder.ts then
   * reopens the turn because the same request kept calling tools after the page's end. Only
   * this page can tell whether ChatGPT is really running that turn again: see
   * resumeStoppedTurn() and the idle branch of stopAppTurn().
   */
  let stoppedEnd = null;
  /**
   * A stopped turn this document follows again because exact work proved it reopened. The
   * user's Stop still stands: ChatGPT going quiet without a final answer ends it as stopped
   * (endOutcome), while a final answer still completes it and running keeps it open.
   */
  let resumedFromStop = null;
  function resumeStoppedTurn(recordedQuestionId) {
    const resumed = turnId;
    stopRequestedAt = 0;
    if (!adoptOpenTurn(resumed, recordedQuestionId)) return false;
    resumedFromStop = resumed;
    return true;
  }
  function restateStoppedEnd() {
    if (!stoppedEnd || stoppedEnd.turnId !== turnId || generating) return false;
    emit({ kind: 'turn_end', turnId, outcome: 'stopped', ...(stoppedEnd.detail ? { detail: stoppedEnd.detail } : {}) });
    void flush();
    return true;
  }
  /**
   * A stopped turn the app holds open again although its live projection names no active turn:
   * its own feed carries this page's `turn_end` and still records the turn, which only a reopening
   * after that end produces. Follow it again as for a call started after Stop. Each reopening is
   * proven by a newer call of the turn, and is answered once, so an end the app does not take
   * cannot become a repeating stream of them.
   */
  function reconcileReopenedStop(data, recordedQuestionId) {
    if (generating || !stoppedEnd || stoppedEnd.turnId !== turnId || data.recordedTurnId !== turnId ||
        ![...streamBySeq.values()].some(entry => entry?.kind === 'turn_end' && entry.turnId === turnId)) return;
    let reopening = -1;
    for (const [seq, entry] of streamBySeq) {
      if (entry?.kind === 'tool_call' && entry.turnId === turnId && seq > reopening) reopening = seq;
    }
    if (stoppedEnd.resumedFor === reopening) return;
    stoppedEnd.resumedFor = reopening;
    resumeStoppedTurn(recordedQuestionId);
  }
  function stopQuestionMatches(userMessageId) {
    const users = CLF_DOM.messages().filter(message => message.role === 'user' && message.id);
    return typeof userMessageId === 'string' && !!userMessageId && users.at(-1)?.id === userMessageId;
  }
  function requestNativeStop(current) {
    if (!current()) return false;
    const previous = stopRequestedAt, stopEpoch = epoch;
    // Native click handlers can synchronously observe the now-idle page. Publish
    // the authorized request first, but roll it back if no click was possible.
    stopRequestedAt = Date.now();
    const clicked = CLF_DOM.stopGeneration(current);
    if (clicked) return true;
    // ChatGPT is already idle while this document still holds the turn open, because nothing
    // proved how it ended (#864). There is no control to click, and the open turn is exactly
    // what Stop asks to end: keep the request so the quiet path closes it as stopped.
    if (epoch === stopEpoch && current() && !CLF_DOM.generating()) return true;
    if (epoch === stopEpoch) stopRequestedAt = previous;
    return false;
  }
  async function stopAppTurn(request) {
    const expected = request?.turnId, target = request?.conversationId, commandId = request?.id;
    const heldEpoch = epoch;
    if (typeof expected !== 'string' || !expected || typeof commandId !== 'string' || !commandId) return false;
    // A background document may not have received its next rendering observation.
    // Refresh the existing lifecycle owner from the current DOM before using its
    // native-turn mapping; a stale paint cache is not a reason to ignore Stop.
    observe();
    const current = () => alive && epoch === heldEpoch && conversationId === target && CLF_DOM.conversationId() === target && turnId === expected;
    if (!current()) return false;
    if (stoppedAppCommands.has(commandId)) {
      await ask({ type: 'stop_ack', id: commandId, client: RUN_ID, conversationId: target, turnId: expected, status: 'sent' });
      return true;
    }
    // The app asks to stop a turn this page already ended as stopped and that late work reopened,
    // whether or not this page follows it again (see stoppedEnd). With ChatGPT idle there is
    // nothing to click: the answer is the end, said again or taken by the quiet path at once.
    const idleStopped = () => current() && !CLF_DOM.generating() &&
      (generating ? resumedFromStop === expected : stoppedEnd?.turnId === expected);
    if (idleStopped()) {
      const reply = await ask({ type: 'stop_redeem', id: commandId, client: RUN_ID, conversationId: target });
      observe();
      const command = reply?.command;
      if (!reply?.ok || command?.type !== 'stop' || command.turnId !== expected || command.conversationId !== target) return false;
      let stopped = false;
      if (idleStopped()) {
        if (generating) { stopRequestedAt = Date.now(); stopped = true; }
        else stopped = restateStoppedEnd();
      }
      if (stopped) {
        stoppedAppCommands.add(commandId);
        if (stoppedAppCommands.size > 100) stoppedAppCommands.delete(stoppedAppCommands.values().next().value);
      }
      await ask({ type: 'stop_ack', id: commandId, client: RUN_ID, conversationId: target, turnId: expected,
        status: stopped ? 'sent' : 'failed', error: stopped ? undefined : 'native_stop_unavailable_or_turn_changed' });
      return stopped;
    }
    // A turn this page still holds although ChatGPT shows neither Stop nor any answer of it, for
    // example when ChatGPT stopped loading the chat's history (2026-10-28): there is nothing to
    // click, and the page takes no message while it holds the turn. The person asked to stop it,
    // so this page ends it as stopped. Exact work that arrives later reopens it as usual.
    // An approval card also hides Stop; that turn waits for a person, it is not unseen. "Nothing of
    // it" is this generation's section as the page stands now, with or without an id, not an id
    // seen earlier: an answer can leave the page when its history stops loading (CodeRabbit).
    const unseenHeld = () => current() && generating && !CLF_DOM.generating() && !CLF_DOM.approvalWaiting() && !generationTurn();
    if (unseenHeld()) {
      const reply = await ask({ type: 'stop_redeem', id: commandId, client: RUN_ID, conversationId: target });
      observe();
      const command = reply?.command;
      if (!reply?.ok || command?.type !== 'stop' || command.turnId !== expected || command.conversationId !== target) return false;
      // Only for a turn the app itself no longer counts as running, and only if nothing of it shows
      // up for a few seconds: a remount can hide both the answer and ChatGPT's Stop for a moment
      // while the answer still runs (CodeRabbit).
      const expired = () => Number.isFinite(command.expiresAt) && Date.now() >= command.expiresAt;
      const stopped = command.held === true && unseenHeld() &&
        !(await waitUntil(() => { observe(); return !unseenHeld(); }, UNSEEN_STOP_SETTLE_MS)) && unseenHeld() && !expired();
      if (stopped) {
        stopRequestedAt = Date.now();
        finishGeneration(generationTurn(), { outcome: 'stopped', detail: t('content_turn_stop_unseen',
          'Stopped here: ChatGPT no longer showed this answer running.') });
        void flush();
        stoppedAppCommands.add(commandId);
        if (stoppedAppCommands.size > 100) stoppedAppCommands.delete(stoppedAppCommands.values().next().value);
        await ask({ type: 'stop_ack', id: commandId, client: RUN_ID, conversationId: target, turnId: expected, status: 'sent' });
        return true;
      }
      // Not for this path (a running turn, the answer or ChatGPT's Stop came back, or the command
      // expired): report no failure here. The command stays pending for ChatGPT's own Stop below or
      // a later delivery, as it did before this path existed (CodeRabbit).
    }
    const native = currentAssistantTurn();
    const nativeId = pageTurnIds.get(expected);
    const latestNative = () => CLF_DOM.turns().at(-1);
    if (!generating || !nativeId || native?.id !== nativeId || latestNative()?.id !== nativeId) return false;
    const reply = await ask({ type: 'stop_redeem', id: commandId, client: RUN_ID, conversationId: target });
    observe();
    const command = reply?.command;
    if (!reply?.ok || command?.type !== 'stop' || command.turnId !== expected || command.conversationId !== target) return false;
    const canStop = () => current() && generating && (!unwitnessedGeneration || stopQuestionMatches(command.userMessageId)) && latestNative()?.role === 'assistant' &&
      latestNative()?.id === nativeId && pageTurnIds.get(expected) === nativeId;
    // Concurrent redemptions may finish after the first click, before ChatGPT removes Stop.
    const stopped = stoppedAppCommands.has(commandId) || requestNativeStop(canStop);
    if (stopped) {
      stoppedAppCommands.add(commandId);
      if (stoppedAppCommands.size > 100) stoppedAppCommands.delete(stoppedAppCommands.values().next().value);
    }
    await ask({ type: 'stop_ack', id: commandId, client: RUN_ID, conversationId: target, turnId: expected,
      status: stopped ? 'sent' : 'failed', error: stopped ? undefined : 'native_stop_unavailable_or_turn_changed' });
    return stopped;
  }

  function currentAssistantTurn(turns = CLF_DOM.turns()) {
    for (let index = turns.length - 1; index >= 0; index--) {
      if (turns[index].role === 'assistant') return turns[index];
    }
    return null;
  }

  /** The logical turn a given section node currently belongs to, or null once it is gone. */
  function turnForNode(node, turns = CLF_DOM.turns()) {
    if (!node) return null;
    for (const turn of turns) {
      for (const section of turn.nodes || [turn.node]) {
        if (section === node) return turn;
      }
    }
    return null;
  }

  /** Every assistant section on the page right now, in document order. */
  function assistantSections(turns = CLF_DOM.turns()) {
    const out = [];
    for (const turn of turns) {
      if (turn.role !== 'assistant') continue;
      for (const section of turn.nodes || [turn.node]) if (section) out.push(section);
    }
    return out;
  }

  /**
   * A cheap statement of what ChatGPT has put in a section.
   *
   * Compared, never stored or sent, and the only question it answers is "has *the page*
   * written into this section since the generation began". Which is why it cannot be the
   * section's raw text: this script rewrites tool-row labels inside assistant sections as
   * steps land, so a mark built from raw text let our own relabel of an old row look like
   * ChatGPT writing a new answer into it, and bound the new generation to a finished
   * section. See CLF_DOM.sectionSignature for what it is built from instead.
   */
  function sectionMark(node) {
    return CLF_DOM.sectionSignature(node);
  }

  /**
   * The assistant section this generation is writing into, or null while that is unknown.
   *
   * Two kinds of evidence, and nothing else. A section that was not on the page before the
   * generation began is this generation's — that is the ordinary case, and the reason the
   * baseline has to come from the previous observation rather than from the DOM as it
   * stands now. Otherwise, a section that *was* there but whose text has changed since is
   * also this generation's, which covers ChatGPT continuing to write into an existing
   * section.
   *
   * Null is a real answer. The version this replaced took the newest assistant section
   * after four seconds regardless, and a turn whose section genuinely had not appeared yet
   * then had the previous turn's commentary and tool rows recorded as its own. Recording
   * nothing for a turn is a gap; recording another turn's work under it is a lie, and the
   * whole point of this batch is that the local session log stops containing those.
   */
  function generationTurn(turns = CLF_DOM.turns()) {
    const question = turns.findLastIndex(turn => turn.role === 'user');
    const ownsQuestion = Boolean(openedUserMessageId && question >= 0 &&
      CLF_DOM.messagesIn(turns[question]).some(message => message.role === 'user' && message.id === openedUserMessageId));
    // Hydration may remount an old answer with a new node after our baseline.
    // An adopted generation still belongs after the latest question; DOM novelty
    // above that boundary cannot establish or retain its assistant owner.
    if (unwitnessedGeneration) {
      if (question >= 0) turns = turns.slice(question + 1);
    }
    const heldTurn = genNode ? turnForNode(genNode, turns) : null;
    // A presentation-only Fiber scan can already have cached the next question's fast answer
    // before observe() processes that question. If this generation never bound a section, that
    // answer is not evidence that the preceding generation ended. Restrict the unbound lookup
    // only when DOM order or recorded anchors prove that question is newer. An older question
    // can remain visible while this generation's own question is unmounted (#942).
    if (generating && turnId && !unwitnessedGeneration && !ownsQuestion && question >= 0 && !heldTurn) {
      const openedQuestion = turns.findLastIndex(turn => turn.role === 'user' &&
        CLF_DOM.messagesIn(turn).some(message => message.role === 'user' && message.id === openedUserMessageId));
      const openedAnchor = userAnchorByMessage.get(openedUserMessageId);
      const visibleQuestions = CLF_DOM.messagesIn(turns[question]).filter(message => message.role === 'user');
      const questionIds = new Set(visibleQuestions
        .filter(message => userAnchorByMessage.has(message.id)).map(message => message.id));
      const questionAnchor = questionIds.size === 1 ? userAnchorByMessage.get(questionIds.values().next().value) : null;
      const newerQuestion = openedQuestion >= 0 && openedQuestion < question ||
        openedAnchor?.seq >= 0 && questionAnchor?.seq > openedAnchor.seq;
      const olderQuestion = openedAnchor?.seq >= 0 && questionAnchor?.seq >= 0 && questionAnchor.seq < openedAnchor.seq;
      if (newerQuestion) turns = turns.slice(0, question);
      else if (!olderQuestion && (!visibleQuestions.length ||
          visibleQuestions.some(message => !message.id || !questionsAtGenerationOpen.has(message.id)))) {
        // This may be the next question, rendered before /activity has anchored it.
        // An anchor-proven older question is safe even if it remounted after Send.
        // Do not bind an unproven next question's fast answer to the prior generation.
        return null;
      }
    }
    const latest = currentAssistantTurn(turns);
    // One question can publish interim and final prose in different sections.
    // Keep the held section unless the exact same question proves a newer one
    // can belong to this response; its novelty is still checked below.
    if (heldTurn && (!ownsQuestion || heldTurn === latest)) return heldTurn;
    if (!heldTurn) genNode = null;
    if (!latest) return null;
    // Any node of the logical turn, not just the first. ChatGPT splits one answer across
    // sibling sections, and a new sibling appended to a section that was already there is
    // still this generation writing. A new node above this generation's own question is not:
    // ChatGPT can remount the previous answer right after Send, and adopting it closed the
    // new turn within milliseconds with that answer's end_turn.
    const remountAbove = !unwitnessedGeneration && ownsQuestion && turns.indexOf(latest) < question;
    for (const node of latest.nodes || [latest.node]) {
      if (!node || priorSections.has(node) || remountAbove) continue;
      genNode = node;
      return latest;
    }
    // Reordered or revised pre-Send history cannot replace a still-mounted owner.
    if (heldTurn) return heldTurn;
    for (const held of priorMarks) {
      if (!latest.nodes && held.node !== latest.node) continue;
      if (latest.nodes && latest.nodes.indexOf(held.node) < 0) continue;
      if (sectionMark(held.node) === held.mark) continue;
      genNode = held.node;
      return latest;
    }
    return null;
  }

  /**
   * What one turn actually answered.
   *
   * Scoped to the turn on purpose. This used to scan the whole conversation for the last
   * assistant message, which meant that once *any* answer existed anywhere above, every
   * later turn had evidence of completion whether or not it produced anything — a turn
   * that failed silently, or was cut off before it wrote a word, was recorded as
   * `completed`. That outcome is not cosmetic: it is what compaction and the resume
   * handoff read to decide whether the last turn's work needs redoing.
   */
  /**
   * The settled *final* answer of one turn — the last assistant prose it authored.
   *
   * Deliberately not `answerText`, which returns the first and only ever answers "did this
   * turn say anything at all". One logical turn routinely exposes several assistant-authored
   * messages: interim commentary while it works, then the answer. For an outcome those are
   * interchangeable; for a compaction they are not, and taking the first would hand the next
   * chat a line of "let me go through this" in place of the brief.
   */
  function finalAnswerText(turn) {
    if (!turn) return '';
    let last = '';
    for (const message of CLF_DOM.messagesIn(turn)) {
      if (message.role === 'assistant' && message.text) last = message.text;
    }
    return last;
  }

  function answerText(turn) {
    if (!turn) return '';
    for (const message of CLF_DOM.messagesIn(turn)) {
      if (message.role === 'assistant' && message.text) return message.text;
    }
    return '';
  }

  /** Local recorder generation proven to own this exact rendered error occurrence, if any. */
  function localErrorGeneration(error) {
    const section = sectionOf(error.node);
    // An in-turn error has a concrete section. Its page turn id is only a presentation hint:
    // ChatGPT reuses those ids and CLF_DOM.turns() groups equal ids for tool-row accounting, so
    // either one can join an old section to the current response. Only this exact section node
    // may prove local generation ownership.
    if (section) return localGenerationOfSection(section);
    // A top-level banner has no section/page-turn identity. Its node was stamped with the local
    // generation in which it first appeared, which is the one exact ownership fact it has.
    return errorFirstSeen.get(error.node) ?? null;
  }

  /** An error occurrence this script has not already emitted for this node and turn. */
  function unreportedError(error, turnKey) {
    const reported = seenErrors.get(error.node);
    return !reported || !reported.has(`${turnKey}\u0000${error.text}`);
  }

  function markErrorReported(error, turnKey) {
    let reported = seenErrors.get(error.node);
    if (!reported) {
      reported = new Set();
      seenErrors.set(error.node, reported);
    }
    reported.add(`${turnKey}\u0000${error.text}`);
  }

  /**
   * Outcomes that rest on nothing but the maximum-length notice (#2284). They are not
   * generation-owned failures, so an answer that shows up before the turn settles replaces them.
   */
  const noticeOnlyOutcomes = new WeakSet();

  /**
   * Why a turn stopped.
   *
   * Deliberately conservative. "The model hit its output limit" is a claim this page
   * gives no evidence for, so it is never made: an unexplained stop stays unknown.
   */
  function endOutcome(turn, nativeFinal = false) {
    if ((stopRequestedAt || (resumedFromStop && resumedFromStop === turnId)) && !nativeFinal) return {
      outcome: 'stopped',
      detail: t('content_turn_stop_requested', 'Stop was requested; the native page no longer shows generation.')
    };
    if (recoveryStopping && !nativeFinal) return {
      outcome: 'interrupted',
      detail: t('content_turn_auto_continue_stopped', 'Automatic Continue stopped an unchanged silent turn.')
    };
    // Only this turn's failures. An error inside another turn's section is that turn's,
    // and a toast still on screen from an earlier failure was already on screen when this
    // turn began — neither says anything about how this one ended.
    const failures = CLF_DOM.errors().filter(
      (error) => !isStale(error.node) && Boolean(turnId) && localErrorGeneration(error) === turnId &&
        (!nativeFinal || error.recoverable !== true) &&
        (error.reason !== 'thinking_failed' || unreportedError(error, turnId))
    );
    if (failures.length > 0) {
      const failure = failures.find(error => error.reason !== 'thinking_failed') || failures[0];
      return { outcome: 'failed', detail: failure.text,
        ...(failure.reason === 'thinking_failed' ? { reason: 'thinking_failed' } : {}) };
    }
    // A question sent into a conversation ChatGPT has closed at its maximum length is never
    // answered (#2284). The notice is a standing card: it was on the page before this send, so it
    // is not this generation's by first sight (above), and nothing else ends the turn. With no
    // answer text, no native final and no running Stop, the card is the reason the turn ended.
    // A card left mounted by the chat before is not this chat's (it is bound to the epoch it was
    // first seen in), and a running or approval-held generation is not over, so a steering message
    // sent into it is not failed by a card.
    const fullNotice = nativeFinal || Boolean(fiberTurnFor(turn)?.endMessageId) || answerText(turn).length > 0 || CLF_DOM.generating() || CLF_DOM.approvalWaiting() ? null :
      CLF_DOM.errors().find((error) => error.fullConversation === true && !isStale(error.node) &&
        noticeSeenInEpoch.get(error.node) === epoch);
    if (fullNotice) {
      const outcome = { outcome: 'failed', detail: fullNotice.text };
      noticeOnlyOutcomes.add(outcome);
      return outcome;
    }
    if (turn && CLF_DOM.interrupted(turn)) {
      return {
        outcome: 'interrupted',
        detail: t('content_turn_chatgpt_interrupted', 'ChatGPT marked the turn interrupted')
      };
    }
    // Degraded fallback only. If the MAIN-world Fiber helper has ever answered on this page,
    // its end_turn bit is the authority on successful completion and mere visible prose is
    // never enough to close a quiet turn: interim commentary is public assistant prose too.
    // A browser where Fiber genuinely is unavailable still needs a usable lifecycle, so the
    // old DOM rule remains there behind this capability check — for generations this
    // document has seen running. An adopted one it has not has no document-side evidence of
    // finishing at all, and its visible prose is whatever was committed before the reload.
    // See unwitnessedGeneration. Pro can hide its Stop control while still thinking:
    // it requires native end_turn even without Fiber. A closed picker supplies no current
    // model proof either; never treat that absence as proof of a non-Pro turn. Read the
    // existing passive picker authority, without opening it or trusting a cached selection.
    const selection = CLF_DOM.visibleModelSelection?.();
    if (!fiberPresent && !unwitnessedGeneration && selection?.model && !proSelection(selection) && answerText(turn).length > 0) return { outcome: 'completed' };
    if (turnStalled()) {
      return {
        outcome: 'stalled',
        detail: t('content_turn_stalled_detail', 'no visible output and no progress for ten minutes')
      };
    }
    return { outcome: 'unknown' };
  }

  /**
   * A generation that has stopped moving: one is open, and nothing has changed it in ten
   * minutes. `turnStartedAt` is set when a generation opens and cleared when it closes, so it
   * is what makes `lastChangeAt` mean anything.
   */
  function turnStalled() {
    return turnStartedAt > 0 && Date.now() - stallClock() > STALL_MS;
  }

  /**
   * `lastChangeAt`, held at now while ChatGPT's tool approval card waits for the user: that wait
   * is not a stall, and calling it one told the user the turn had died (VM stress test,
   * 2026-10-06). Once the card is answered, ten quiet minutes count from that moment.
   */
  function stallClock() {
    if (turnStartedAt > 0 && CLF_DOM.approvalWaiting()) lastChangeAt = Math.max(lastChangeAt, Date.now());
    return lastChangeAt;
  }

  /** Exact aliases match shared/chat-models.ts::isProModel (the extension is plain JS). */
  function proSelection(selection) {
    const model = (selection?.model || '').trim().toLowerCase().replace(/\s+/g, '-');
    return /^(?:astra|gpt-?6-astra|gpt-?\d+(?:[.-]\d+)?-pro)$/.test(model) ||
      (/^(?:gpt-?6(?:\.0)?|gpt-?5\.6(?:-sol)?)$/.test(model) && selection?.reasoningEffort === 'pro');
  }

  /**
   * A non-Pro generation sent at xhigh/max/ultra that is provably still running (#786): this
   * route, native Stop, this document's own section for the generation, and ChatGPT's Fiber
   * turn for that exact section with no end. Such a turn can think for longer than STALL_MS
   * without changing the page, and reporting it stalled gets it reloaded mid-thought. Every
   * clause is re-read on each tick, so losing any one of them makes the ordinary stall due at
   * once; the app's bounded silence window remains the backstop for a turn that never ends.
   */
  function deliberateTurnLive() {
    const selected = turnSelection?.turnId === turnId ? turnSelection : null;
    // Exact efforts match shared/chat-models.ts::isDeliberateEffort.
    if (!generating || !turnId || stopRequestedAt || !selected || proSelection(selected) ||
        !['xhigh', 'max', 'ultra'].includes(selected.reasoningEffort)) return false;
    if (!conversationId || CLF_DOM.conversationId() !== conversationId || !CLF_DOM.generating()) return false;
    const owner = currentGenerationOwner();
    const native = owner && localGenerationOf(owner.pageTurn) === turnId ? fiberTurnFor(owner.pageTurn) : null;
    return Boolean(native && !native.endMessageId && native.conversationId === conversationId);
  }

  /** The turn section a node is rendered in, or null. */
  function sectionOf(node) {
    try {
      return node && node.closest ? node.closest(TURN_SECTION) : null;
    } catch {
      return null;
    }
  }

  /**
   * The local generation a rendered assistant turn belongs to, by node identity.
   *
   * Deliberately not a reverse lookup through `pageTurnIds`. That map runs generation →
   * page id, and ChatGPT reuses `data-turn-id` across turns, so inverting it is ambiguous
   * by construction: several generations can claim one page id and the newest entry is not
   * reliably the one on screen. The node is unambiguous — the live turn is whichever holds
   * `genNode`, and a settled section carries the generation that finished writing into it,
   * seeded for every node of the turn at `turn_end`. The page id stays a hint.
   */
  function localGenerationOf(turn) {
    if (!turn) return null;
    const nodes = turn.nodes || (turn.node ? [turn.node] : []);
    for (const node of nodes) {
      const local = localGenerationOfSection(node);
      if (local) return local;
    }
    return null;
  }

  /** The local generation proven by one exact assistant section node, never by its reusable page id. */
  function localGenerationOfSection(node) {
    if (!node) return null;
    if (generating && genNode === node) return turnId;
    const settled = settledGenerations.get(node);
    if (!settled) return null;
    // React may reuse the same section node for the next assistant turn. A tombstone is valid
    // only while the page-authored section signature is still the one that finished under it.
    return sectionMark(node) === settled.mark ? settled.turnId : null;
  }

  function currentGenerationOwner() {
    if (!generating || !turnId) return null;
    const pageTurn = generationTurn();
    return pageTurn ? { pageTurnId: pageTurn.id || null, localTurnId: turnId, pageTurn } : null;
  }

  /**
   * Records the messages on screen that are not still being written.
   *
   * Called before the generation transition, so what the page already had is journalled
   * ahead of anything this tick opens, and again the moment a turn settles, so its answer
   * lands before its `turn_end` rather than a tick later.
   *
   * Returns a just-authored message's id and witnessed Send baseline, or null. That is a much
   * narrower fact than "a user message this document had not journalled yet", and the
   * difference is the whole of two live bugs. `seenMessages` is per document, so after a
   * reload the entire transcript is unjournalled — including the prompt of the turn that is
   * still running — and on a fresh chat ChatGPT mounts the Stop control before it mounts the
   * user bubble that caused it. Both used to read as "the user has moved on", which closed a
   * turn that had not ended. See `authoredNow`.
   */
  function reportMessages(nowGenerating) {
    // See resumeIdentityPending: until the app has said what it already holds for this chat,
    // this transcript is unreadable rather than merely unopenable.
    if (resumeIdentityPending) return null;
    let newUserMessage = null;
    const rendered = CLF_DOM.messages();
    // The newest user message on screen, by document order. A send the user has just made is
    // always the last one; anything above it is transcript, however new it is to this
    // document — which is what makes scrolling an old turn back into a virtualized page
    // harmless while a turn is open.
    let newestUserId = null;
    for (const message of rendered) {
      if (userMessagePresent(message)) newestUserId = message.id;
    }
    /**
     * Whether this rendered user message is a send that has just happened.
     *
     * This is the only opening evidence in the script, so it is stated as facts about the
     * conversation rather than about this document's uptime: the message is the newest user
     * message on the page, and the app — which holds the durable record — does not have it.
     * A reloaded or renavigated document therefore recognises every message it is
     * rediscovering as history without needing to have seen it itself, which a per-document
     * set can never do and which no one-observation grace period ever approximated correctly:
     * the live page mounts its transcript seconds after boot.
     *
     * An empty anchor set used to be ambiguous: it describes both a genuinely new first send
     * and an old conversation opened for the first time after install. The composer receipt is
     * the deciding fact in that case. Existing recorded chats keep using the durable anchor
     * difference; zero-anchor chats require the exact recent submitted text as well.
     */
    const authoredNow = (message) => {
      if (message.id !== newestUserId) return false;
      if (message.id === openedUserMessageId) return false;
      const receipt = userSendReceipt;
      if (receipt) {
        if (!desktopInputBusy && !commandAttempt && !receipt.accepted && Date.now() - receipt.at > USER_SEND_RECEIPT_MS) {
          userSendReceipt = null;
        } else {
          // A verified bootstrap or durable desktop ACK may precede the activity pull
          // that releases transcript custody. Reuse its exact native send identity.
          if (matchesUserSendReceipt(message, receipt)) {
            userSendReceipt = null;
            return { messageId: message.id, baseline: receipt.baseline };
          }
        }
      }
      // Transcript custody and send custody are different facts. Fiber may publish this exact
      // stable user object before the DOM exposes its id, and `/activity` may return that
      // canonical row before the rendered bubble catches up. Once that happens the message is
      // already a durable anchor, but the matching composer receipt above still owns the one
      // unanswered question: did this message start the live turn? Only after giving that
      // receipt first refusal does an existing anchor mean "history".
      if (userAnchorByMessage.has(message.id)) return false;
      if (userAnchorByMessage.size > 0) return { messageId: message.id, baseline: null };
      return false;
    };
    for (const message of rendered) {
      if (!message.id || (!message.text && !userMessagePresent(message))) continue;
      // Left over from a chat this tab has already navigated away from. Not "probably
      // old" — the section it is in was one this script watched under the previous
      // conversation, so filing it here would be filing chat A's transcript into chat B.
      if (retiredMessages.has(message.id) || isStale(message.node)) continue;
      if (message.role === 'user') {
        const source = userMessageSource(message);
        if (!source) continue;
        // Rendered inline code can remove Markdown bytes even inside a pre-wrap
        // bubble. Do not publish a broken transport frame while its exact source
        // is pending. A canonical user-authored marker remains literal text.
        if (!source.canonical && /^\\?\[\\?\[COS\\?_CONTEXT\\?:\d{1,6}\\?\]\\?\]/.test(source.text) && CLF_DOM.userPromptText(source.text) === null) continue;
        const text = source.text;
        const sentModel = sendModels.get(message.id);
        // As in the Fiber path: the model is part of the occurrence, so a late report re-emits.
        const key = occurrenceKey(message.id, text + (sentModel ? `\u0000${sentModel}` : ''));
        const reaction = CLF_DOM.userMessageReaction(message);
        // Dedupe answers "have we journalled this row?"; authoredNow answers "did this row
        // cross the send boundary?" The boundary is intentionally evaluated first. Fiber can
        // journal the canonical row first, but that must not consume the later DOM proof which
        // opens the local generation. Re-emitting the transcript would duplicate it, so a seen
        // row contributes only the boundary here.
        const justAuthored = authoredNow(message);
        if (seenMessages.has(key) && (reaction === undefined || (seenMessages.get(key) ?? null) === reaction)) {
          if (justAuthored) newUserMessage = justAuthored;
          continue;
        }
        // Presentation is not enough to commit a continuation, but it is enough to stop this
        // exact marked message from escaping as ordinary session history while Fiber supplies
        // the stable ChatGPT-authored identity. This is the reload path after the URL command
        // marker has already disappeared. reconcileContinuationMarker() releases the gate on
        // the app's answer, committed or refused; only an unreachable app keeps it shut.
        const continuation = markedAs(text);
        // The app's settled disposition outlives this DOM row. A remount or a later
        // quotation of its marker cannot turn a committed chat back into a shadow.
        const settledContinuation = continuation && [...reconciledContinuations.keys()].some(
          key => key.startsWith(`${continuation[1]}:${continuation[2]}\u0000${conversationId || ''}\u0000`)
        );
        if (continuation && continuation[1] === 'RESUME' && bootstrap !== 'resume' && !settledContinuation) {
          continuationJournalPending = true;
          commandJournalGate = true;
        }
        markSeen(key, reaction);
        if (justAuthored) newUserMessage = justAuthored;
        const shown = shownUserText(text, source.markdown, message.text);
        emit({
          kind: 'user_message',
          text: shown,
          ...(reaction !== undefined ? { reaction } : {}),
          ...(source.attachments?.length ? { attachments: source.attachments } : {}),
          messageId: message.id,
          turnId: message.turnId || undefined,
          ...(sentModel ? { model: sentModel } : {}),
          ...(justAuthored ? { authoredNow: true } : {})
        });
        reportedUserMessages.delete(message.id);
        reportedUserMessages.set(message.id, { text: shown, createTime: null, conversationId: CLF_DOM.conversationId(), model: sentModel || null });
        if (reportedUserMessages.size > 256) reportedUserMessages.delete(reportedUserMessages.keys().next().value);
      } else if (message.role === 'assistant') {
        // Assistant identity/content comes exclusively from the MAIN-world Fiber scan now.
        // Keeping this DOM fallback would recreate two competing message sources and is the
        // exact architecture 1.8 removes. User messages remain here because ChatGPT gives
        // them stable data-message-id values directly in the DOM.
        continue;
      }
    }
    // A confirmed Send whose question ChatGPT no longer shows (#942). In a brand-new chat the
    // shell redraws the first exchange after promoting its route, and the question can vanish
    // from the page and the page model alike, while its answer arrives. The receipt then holds
    // the only proof of that question: its exact native id, accepted by the app for this chat in
    // this document. Waiting to see the question again opened no turn at all, so the answer
    // arrived with no turn_start/turn_end, no tool ownership and no Copy or Export.
    // Only a new answer or a live generation spends it, and never over a running turn.
    if (!newUserMessage && !generating) {
      const receipt = userSendReceipt, accepted = receipt?.accepted;
      const baseline = new Set(receipt?.baseline?.sections || []);
      if (accepted?.messageId && accepted.messageId !== openedUserMessageId &&
          accepted.conversationId === CLF_DOM.conversationId() && accepted.epoch === epoch &&
          !rendered.some(message => message.id === accepted.messageId) &&
          (nowGenerating || CLF_DOM.turns().some(turn => turn.role === 'assistant' &&
            !(turn.nodes || [turn.node]).some(node => baseline.has(node))))) {
        userSendReceipt = null;
        newUserMessage = { messageId: accepted.messageId, baseline: receipt.baseline };
      }
    }
    return newUserMessage;
  }

  /**
   * Closes the local generation exactly once.
   *
   * `publishFinal` is false when the Fiber pass already published the answer or when the
   * turn ended without a final to publish. A completed lifecycle is not itself an answer.
   */
  function finishGeneration(ended, result, publishFinal = true) {
    // Capture the durable identity before tearing local lifecycle state down. A generation
    // without one is not something the recorder can reconcile after reload, so it must never
    // publish a lifecycle boundary (or seed a settled-section mapping) that could close some
    // other named turn by accident. Modern generations always mint/adopt an id; this is the
    // fail-closed guard for stale/legacy/reinjected state.
    const endedTurnId = turnId;
    liveFiberClosingProof = null;
    streamGone = null;
    resumedOrder = 0;
    generating = false;
    quietSince = 0;
    quietTurn = null;
    quietOutcome = null;
    if (ended && endedTurnId) {
      for (const node of ended.nodes || [ended.node]) {
        if (node) settledGenerations.set(node, { turnId: endedTurnId, mark: sectionMark(node) });
      }
    }
    // Interrupted/stopped/failed turns can leave partial assistant prose visible. Publishing
    // that snapshot as `final:true` made a reload recovery synthesize a *completed* turn when
    // the explicit interrupted end was lost. Their prose is already captured as progress;
    // only a completed generation publishes a final answer.
    // Open the request-id settle window for every outcome, not only a completed one. The
    // publish below is about prose and stays gated; ownership evidence is not prose, and an
    // interrupted or failed turn is exactly the turn whose refused tool call most needs to be
    // placed in the chat that made it.
    if (endedTurnId) {
      // `pageTurn` is the live DOM node set, not an id. ChatGPT's virtualized renderer can
      // omit `data-turn-id` entirely, and the post-turn settle window still has to be able
      // to find this generation's Fiber descriptor; the node carries fiber.js's own
      // `data-clf-fiber-turn` stamp, which is present whether or not the page id is.
      fiberSettled = {
        pageTurnId: ended?.id || null,
        localTurnId: endedTurnId,
        pageTurn: ended || null,
        ...(result.reason === 'thinking_failed' ? { reason: result.reason, endedAt: Date.now() } : {})
      };
      fiberSettleUntil = Date.now() + (result.reason === 'thinking_failed' ? STALL_MS : FIBER_SETTLE_MS);
    }
    if (endedTurnId && publishFinal && result.outcome === 'completed') {
      void refreshFiber({
        pageTurnId: ended?.id || null,
        localTurnId: endedTurnId,
        pageTurn: ended || null
      });
    }
    const nativeEnd = result.outcome === 'completed' ? fiberTurnFor(ended) : null;
    const imageEnd = nativeEnd?.endMessageId && nativeEnd.images?.some(image =>
      image.messageId === nativeEnd.endMessageId && image.providerStatus === 'finished_successfully');
    if (endedTurnId) {
      // The same turn ending again keeps the reopening it already followed (reconcileReopenedStop).
      const resumedFor = stoppedEnd?.turnId === endedTurnId ? stoppedEnd.resumedFor : undefined;
      stoppedEnd = result.outcome === 'stopped' ? { turnId: endedTurnId, detail: result.detail, resumedFor } : null;
    }
    if (endedTurnId) emit({ kind: 'turn_end', turnId: endedTurnId, ...result,
      ...(imageEnd ? { providerMessageId: nativeEnd.endMessageId } : {}) });
    // Same moment, the other reader: the goal loop wants this turn's answer while `ended`
    // still names its section. It decides for itself whether the turn is one to answer —
    // and waits for it to hold still first. See noteGoalTurn.
    noteGoalTurn(ended, result.outcome, endedTurnId);
    turnStartedAt = 0;
    unwitnessedGeneration = false;
    genNode = null;
  }

  let observedRoute = null;
  // When this document reached its current path: load for the first one, else the first look at
  // a new one. Every DOM change looks, so a page that left and came back starts again (#1759).
  let routeArrival = { path: location.pathname, at: 0 };
  function routeAge() {
    if (routeArrival.path !== location.pathname) routeArrival = { path: location.pathname, at: performance.now() };
    return performance.now() - routeArrival.at;
  }
  function observe() {
    routeAge();
    // This duplicate source document is only the native Project entry point. Its transcript
    // belongs to A's original recorder; do not adopt it while preparing the fresh composer.
    if (commandAttempt?.projectEntry && CLF_DOM.conversationId() === OPENED_CONVERSATION) return;
    CLF_DOM.presentUserPrompts?.(message => userMessageSource(message)?.text ?? null);
    publishDesktopDecisionPartial();
    const id = CLF_DOM.conversationId();
    // One DOM turn snapshot per observation, created lazily because a transient id-less route
    // returns before transcript work. Everything below this stack frame that needs `turns()`
    // receives the same array explicitly; it is never cached across an await or another tick.
    // Besides avoiding repeated transcript walks, this prevents one observation from combining
    // section identity from two React frames if ChatGPT mutates synchronously through a hook.
    let turnSnapshot = null;
    const turnsNow = () => {
      if (turnSnapshot === null) turnSnapshot = CLF_DOM.turns();
      return turnSnapshot;
    };
    // A missing id is not a navigation signal. ChatGPT can transiently unmount the route/
    // transcript state during React churn while the same conversation and tab are still
    // alive. Treating that one-frame null as "closed" used to release the background tab
    // mapping and terminalise a bound worker even though its model kept running. Real tab
    // lifetime is owned by chrome.tabs.onRemoved in background.js; an SPA move is proven
    // here only when another concrete conversation id replaces the old one.
    if (id && id !== conversationId) {
      // A dispatched opening may learn its route before the provider exposes its exact
      // authored user row. Keep that operation pending; only the receipt below binds it.
      const opening = pendingObjectiveSend?.current() ? {
        receipt: pendingObjectiveSend, objective: pendingObjective, mode: pendingObjectiveMode, config: goalConfig
      } : null;
      const abandonedOpening = Boolean(pendingObjective) && !opening;
      if (conversationId) {
        // A genuine move to another *identified* chat: close the old one out and start
        // clean. The order matters — what the old chat left on screen is retired before
        // the new id is adopted, because from the next line onwards everything emitted
        // carries that id.
        void ask({ type: 'closed', conversationId });
        retireVisible(turnsNow());
        epoch++;
        // What the model picker showed on the old page says nothing about this one (the drift canary).
        try { CLF_DOM.resetPickerWatch?.(); } catch { /* diagnostics only */ }
        conversationId = id;
        // The worker identity belongs to the conversation the bootstrap created, not to this
        // tab. On 2026-09-02 the user pressed New chat in worker-3's tab and typed their own
        // message: every event of that chat went out labelled worker-3 with the worker's
        // command id, the app bound the slot to it and stamped a worker origin on the session,
        // and the page then folded the user's own words under "the instruction this app gave
        // the worker". A tab that has left the worker's chat is nobody's worker.
        agent = null;
        agentCommandId = null;
        resetConversation();
        // New Chat can be reached from an older chat in the same document. Retire that
        // old recording normally, transferring only this dispatched opening to its first
        // elected route's epoch. Its user receipt is still required before Goal binding.
        if (opening) {
          pendingObjective = opening.objective;
          pendingObjectiveMode = opening.mode;
          goalConfig = opening.config;
          pendingObjectiveSend = opening.receipt;
          pendingObjectiveSend.current = submittedSendLifetime(id, epoch);
        }
        // A Send the app already accepted for exactly this new chat moves with it, so its answer
        // still opens the first turn. A hidden tab can prove the Send (ChatGPT's request and the
        // new address) before this page adopts that address (2026-10-15).
        const acceptedSend = userSendReceipt?.accepted;
        if (acceptedSend && acceptedSend.conversationId === id && acceptedSend.epoch === epoch - 1) acceptedSend.epoch = epoch;
        // The same question boot asks, at the same moment boot asks it: which of this chat's
        // user messages does the app already hold? resetConversation() has just armed the
        // identity gate, and until it is answered this document reads no transcript at all,
        // so bring the pull forward instead of leaving the new chat unreadable until the
        // ordinary poll comes round.
        void pullActivity();
      } else {
        // An id-less tab can become concrete in two very different ways: our own proven
        // opening send created this conversation, or the user opened an already-existing chat.
        // Only the former owns a pending goal. Without that send receipt, carrying the goal here
        // would silently attach it to whichever sidebar chat happened to be opened next.
        conversationId = id;
        // An id-less page can navigate into an existing running chat. Resolve
        // its durable owner before observing Stop or its hydrated question, just
        // as on boot and identified-chat navigation. Keep an opening's receipt;
        // after this read it can still prove the genuinely new native send.
        const submittedUser = CLF_DOM.messages().filter(userMessagePresent).at(-1);
        resumeIdentityPending = !matchesUserSendReceipt(submittedUser, userSendReceipt);
        const boundEpoch = epoch;
        void bindConversation(id).then(() => {
          if (alive && conversationId === id && epoch === boundEpoch) return pullActivity();
        });
        if (abandonedOpening) {
          pendingObjective = '';
          pendingObjectiveMode = 'goal';
          pendingObjectiveSend = null;
          goalConfig = null;
          goalDraft = null;
          objectiveError = '';
          setGoalPhase('');
          removeStagePanel();
        }
      }
    }
    publishHistoryRateLimit();
    flushStreamRequestOrigins();
    // A Send waiting on its receipt re-checks once this document has taken a new address. A
    // hidden tab (Firefox's minimized window for app-opened chats) can move to /c/<id> without
    // drawing anything, and the receipt then waited for the next redraw: 40-95 s, once never
    // (2026-10-15). After the adoption above, so the receipt belongs to the new chat's epoch.
    if (id !== observedRoute) {
      observedRoute = id;
      if (id) for (const check of pageViewChecks) void check();
    }
    // Route assignment and authored text can arrive in either order. This receipt is
    // evaluated on the existing observer, rather than only on the one route-change edge.
    if (id && pendingObjectiveSend?.accepted && pendingObjectiveSend.current()) {
      const users = CLF_DOM.messages().filter(message => message.role === 'user');
      if (users.length === 1 && matchesSubmittedUser(users[0], pendingObjectiveSend.text)) {
        const carried = pendingObjective;
        const carriedMode = pendingObjectiveMode;
        const boundEpoch = epoch;
        pendingObjective = '';
        pendingObjectiveMode = 'goal';
        pendingObjectiveSend = null;
        // The mode goes with it, and this is the only request that can carry it: from here on
        // the chat has an id, and anything that asks the app which mode to use gets the
        // standing switch's answer rather than the one the user actually chose.
        void ask({ type: 'goal_objective', conversationId: id, text: carried, mode: carriedMode }).then((reply) => {
          if (!alive || epoch !== boundEpoch || conversationId !== id) return;
          if (reply && reply.ok === true) {
            const stored = reply.data && typeof reply.data.objective === 'string' ? reply.data.objective : carried;
            const switched =
              reply.data && typeof reply.data.mode === 'string' && typeof reply.data.enabled === 'boolean'
                ? { enabled: reply.data.enabled, configuredEnabled: reply.data.enabled, mode: reply.data.mode, own: true }
                : null;
            goalConfig = { ...(goalConfig || {}), ...(switched || {}), objective: stored, objectiveSavePending: false };
          } else {
            objectiveError = replyError(reply) || t('content_goal_save_failed', 'the goal could not be saved to this chat');
          }
          injectStage();
        });
      }
    }

    // `/c/A` -> `/` is ambiguous by itself: ChatGPT uses that shape both for transient
    // router churn in A and while opening a genuinely fresh chat B. What is never safe is
    // continuing to *author* observations as A while the route has stopped proving A. Hold
    // the exact existing state until a concrete id comes back. If it is A, observation
    // resumes unchanged; if it is B, the branch above retires A and resets before anything
    // visible in B is recorded. No timeout and no DOM-position guess participates.
    if (!id && conversationId) {
      // The route no longer proves that the composer on screen belongs to this chat, and A's
      // presentation must not stay mounted over an unbound New Chat composer. That decision
      // belongs to injectStage() alone, which asks the same question every tick and knows the
      // one id-less case worth painting: a chat being opened on a goal, whose opening message
      // is being written right now. Tearing the panel down here as well made every tick
      // destroy and rebuild the node injectStage() had just put back — a fresh element once a
      // second, so its progress animation never survived long enough to play a single cycle.
      void flush();
      return;
    }

    // Every section on screen, not just the assistant's: this is the record of what this
    // script watched while on this conversation, and it is the whole basis on which
    // retireVisible() later decides which sections the tab is leaving behind.
    const observedTurns = turnsNow();
    for (const seen of observedTurns) {
      if (seen.id) seenTurns.add(seen.id);
    }
    if (seenTurns.size > 2000) seenTurns.delete(seenTurns.values().next().value);

    // ChatGPT commonly assigns the human title after the first answer, not with the route id.
    // Re-read it so the generic local fallback can be promoted later without using title as
    // identity or guessing from DOM position.
    const pageTitle = conversationId && CLF_DOM.conversationTitle ? CLF_DOM.conversationTitle() : '';
    const modelSelection = conversationId && CLF_DOM.visibleModelSelection?.(true);
    if (modelSelection && !modelCatalogBusy && !desktopInputBusy && !bootstrapModelRestoreBusy) {
      const selectionKey = JSON.stringify(modelSelection);
      if (selectionKey !== reportedModelSelection) {
        reportedModelSelection = selectionKey;
        emit({ kind: 'model_selection', ...modelSelection });
      }
    }
    if (pageTitle && pageTitle !== reportedConversationTitle) {
      reportedConversationTitle = pageTitle;
      emit({ kind: 'conversation_title', text: pageTitle });
    }

    const nowGenerating = CLF_DOM.generating();
    // The Stop control on screen for a turn this document adopted, over a section that turn
    // is writing, is the document seeing that turn run — from here its lifecycle evidence is
    // as good as for a turn it opened itself. Stop alone is not: ChatGPT mounts it for a
    // second or so over an empty transcript while a reloaded page hydrates, and a witness
    // taken from that flicker let the degraded DOM rule close the adopted turn from the
    // previous answer's prose once Stop went away again.
    if (generating && nowGenerating && (!unwitnessedGeneration || generationTurn(observedTurns))) {
      unwitnessedGeneration = false;
    }

    // The transcript that is already settled goes in first — before this tick can open a
    // new generation. The recorded order used to be the other way round: `turn_start` for
    // the live turn at sequence 2, the user message that asked for it at 3, and the
    // conversation's earlier history at 4 and 5. A log whose first assistant turn precedes
    // the question that caused it cannot be read back as a session, however complete it is.
    const submission = reportMessages(nowGenerating);
    const newUserMessage = submission?.messageId || claimUnrecordedGeneration(nowGenerating, observedTurns);
    if (newUserMessage) {
      fiberTerminalMessageId = null;
      // A terminal Goal card explains the answer immediately before this user message.
      // Once the user has continued manually it is history, not current composer state.
      // Remember its key just like an X click so the next activity repaint cannot revive it.
      dismissTerminalGoalStage();
    }
    if (!nowGenerating) fiberTerminalMessageId = null;

    // A user message the user has just authored is definitive evidence that the generation
    // before it is over, even if it never produced final prose or an error. This is the
    // interruption/follow-up shape that previously merged two user turns because the stop
    // button for the new generation came back before the old four-second window closed.
    //
    // "Just authored" is `reportMessages`'s judgement, not this document's memory. The
    // version that asked only whether *this page load* had journalled the message closed a
    // live turn on every reload, and split every chat's opening turn in two.
    // Stop stayed through the send: the running response took this message (see steeredTurns).
    const steering = Boolean(generating && newUserMessage && nowGenerating && turnId);
    let continuedTurn = steering;
    if (generating && newUserMessage) {
      // A newly authored question closes the adopted turn before it. If its answer
      // and this question hydrated together, apply the original-question guard to
      // that prefix, not to the next turn. Missing exact boundaries stay unowned.
      const nextQuestion = unwitnessedGeneration ? observedTurns.findIndex(turn =>
        turn.role === 'user' && CLF_DOM.messagesIn(turn).some(message => message.id === newUserMessage)) : -1;
      const closingTurns = unwitnessedGeneration ? observedTurns.slice(0, Math.max(0, nextQuestion)) : observedTurns;
      const noticeOnlyQuiet = Boolean(quietOutcome && noticeOnlyOutcomes.has(quietOutcome));
      const ended = noticeOnlyQuiet ? generationTurn(closingTurns) || quietTurn : quietTurn || generationTurn(closingTurns);
      const fresh = endOutcome(ended);
      const result = quietOutcome && quietOutcome.outcome !== 'unknown' && !noticeOnlyOutcomes.has(quietOutcome) ? quietOutcome : fresh;
      const endedFinal = ended && fiberTurnFor(ended)?.endMessageId;
      const endedTerminal = Boolean(endedFinal && !settledFinals.has(endedFinal) && !approvalHolding());
      if (endedTerminal) {
        // This terminal closed the prior generation; a later React remount must not close the next one.
        settledFinals.add(endedFinal);
      }
      // A new user message is an actual boundary, unlike a disappearing Stop control. Once
      // that boundary is proven, exact Fiber terminal evidence or authored prose classifies
      // the old turn as completed when no stronger failure/interruption/stall outcome exists.
      const bounded = result.outcome === 'unknown'
        ? endedTerminal || answerText(ended).length > 0
          ? { outcome: 'completed' }
          : {
            outcome: 'interrupted',
            detail: t(
              'content_turn_replaced_by_user_message',
              'a new user message replaced the unfinished turn'
            )
          }
        : result;
      // Steered, or an unfinished answer a new message replaced: ChatGPT carries that answer on past
      // the message, under the same request id. Stop is not a reliable witness here (measured
      // 2026-10-11: it was already gone at the tick that saw the message). The app files later calls
      // of that request under the next turn only past an end marked so (#1301). A turn that ended
      // with its answer is not marked: its trailing calls stay with it. Where Fiber answers, its
      // end_turn is that proof, and interim prose without it is an unfinished answer too (live
      // 2026-10-12: ten calls and the final answer followed a message sent after "I'll pick up…").
      // A turn whose own end_turn Fiber already shows is completed, not continued: its final
      // keeps its owner even when the scan that reports it returns after the next question opens.
      const replacedUnfinished = !endedTerminal && result.outcome === 'unknown' && (bounded.outcome === 'interrupted' || fiberPresent === true);
      continuedTurn = !endedTerminal && (steering || replacedUnfinished);
      if (continuedTurn && turnId) {
        steeredTurns.add(turnId);
        if (steeredTurns.size > 32) steeredTurns.delete(steeredTurns.values().next().value);
      }
      finishGeneration(ended, continuedTurn ? { ...bounded, continued: true } : bounded, false);
    }

    // A turn is opened by a send, and by nothing else.
    //
    // The Stop control used to be the opener, and it is not evidence that a turn began — it is
    // evidence that the page is busy, which is a different claim and one the browser makes on
    // its own account. Measured live, on every page load of a conversation: ChatGPT mounts
    // `data-testid="stop-button"` about 2.7 s in and holds it for roughly 1.2 s over an empty
    // transcript. Read as a generation, that hydration artifact opened a turn on the app side
    // for a chat that was doing nothing, and because `endOutcome()` can find no answer, error
    // or stall for a turn that never existed, the turn stayed open indefinitely and eventually
    // adopted the *previous* turn's final message as its own completion. Requiring a rendered
    // transcript alongside Stop only narrows that window; it leaves the same wrong premise in
    // place, and any later flicker of the control over a settled transcript reproduces it.
    //
    // The premise is replaced instead. `newUserMessage` is a conversation-level fact —
    // ChatGPT's own stable id for the newest user message, which the app has no durable record
    // of — so it is true exactly once per send and false for every reload, renavigation and
    // rehydration of that same send. It is also what the user means by a turn: the question
    // starts it. The two branches above and here are therefore one boundary read twice: a send
    // ends whatever generation was running and opens the one it asked for.
    //
    // Everything Stop still does is downstream of this, describing a turn that already exists:
    // its liveness, the quiet window that closes it, the flicker that cancels that window. A
    // turn a previous document opened arrives by adoptOpenTurn() from the app's `activeTurnId`,
    // which is adoption and not opening — no second `turn_start` for one generation. A turn no
    // document ever recorded arrives by claimUnrecordedGeneration(), which is an opening.
    if (newUserMessage && !generating) {
      if (!continuedTurn) steeredTurns.clear();
      openedUserMessageId = newUserMessage;
      questionsAtGenerationOpen = new Set(observedTurns.flatMap(turn => CLF_DOM.messagesIn(turn))
        .filter(message => message.role === 'user' && message.id).map(message => message.id));
      generating = true;
      quietSince = 0;
      quietTurn = null;
      quietOutcome = null;
      stopRequestedAt = 0;
      stallReported = false;
      genCount++;
      turnId = `g-${RUN_ID}-${epoch}-${genCount}`;
      unwitnessedGeneration = false;
      bindResumeGoalTurn(turnId);
      genNode = null;
      // Exclude history as it stood at Send, before a fast answer could mount.
      // Without a witnessed Send, retain the previous observation's baseline.
      priorSections = new WeakSet(submission?.baseline?.sections ?? baselineSections);
      priorMarks = submission?.baseline?.marks ?? baselineMarks;
      turnStartedAt = Date.now();
      noteTurnProgress(turnId, 'sent');
      // "Wait for this turn to finish" was about a turn that has now been replaced. Keeping
      // it would make the composer explain, after the fact, a refusal that no longer applies.
      localError = '';
      pressedAt = 0;
      // Unconditional, unlike before. The old code only announced a turn once it had a
      // ChatGPT turn id to name it by, so a generation whose section had not mounted yet
      // was never reported at all — and the app, which places a tool call by asking which
      // conversation is mid-turn, therefore could not place the calls of exactly the turns
      // that call tools fastest.
      //
      // A turn resumed at boot never reaches this branch: resumeOpenTurn() restores
      // `generating` before the first observation, so there is no transition to open. That is
      // what keeps the app's `turn_start` the only one — repeating it would clear the very
      // state the resume exists to keep, since recorder.ts empties `progress`, `pageTools`
      // and the pending sightings on every turn_start.
      emit({ kind: 'turn_start', turnId });
      // A witnessed Send's baseline is exact. A claimed turn keeps its own final (#1226);
      // any other turn without a baseline files every final already on the page as history.
      const finalsAtSend = submission ? submission.baseline?.finals : claimedHistoryFinals(newUserMessage);
      for (const known of knownFinals) if (!finalsAtSend || finalsAtSend.has(known)) settledFinals.add(known);

      // The compaction binding is made here and only here: the first generation to open
    }
    // ChatGPT already said this chat is deleted: a question it shows now cannot be answered.
    endDeletedTurn();

    // Which generation an error first came into view during, recorded before anything reads
    // it and after this tick has opened its generation, so a banner arriving with a turn is
    // that turn's and one already on screen belongs to whatever was running when it
    // appeared. By generation and not by clock: the previous version stored `Date.now()`
    // and endOutcome compared it against `turnStartedAt`, two stamps taken microseconds
    // apart in the same tick. At millisecond resolution they tie, and a tie read as "this
    // turn's" — so an undismissed banner from an earlier failure could fail the next turn,
    // which is the exact thing that comparison exists to prevent.
    if (generating && turnId && turnSelection?.turnId !== turnId && modelSelection &&
        !modelCatalogBusy && !desktopInputBusy && !bootstrapModelRestoreBusy) turnSelection = { turnId, ...modelSelection };
    const visibleErrors = CLF_DOM.errors();
    for (const error of visibleErrors) {
      if (!errorFirstSeen.has(error.node)) errorFirstSeen.set(error.node, turnId);
      if (error.fullConversation === true && !noticeSeenInEpoch.has(error.node)) noticeSeenInEpoch.set(error.node, epoch);
    }

    const turn = generating ? generationTurn(observedTurns) : currentAssistantTurn(observedTurns);
    if (generating && turn && turn.id) {
      pageTurnIds.set(turnId, turn.id);
      if (pageTurnIds.size > 500) pageTurnIds.delete(pageTurnIds.keys().next().value);
    }

    // Progress lines are only meaningful while they are moving. Captured live they
    // give the one thing a page reloaded from history can never reconstruct: the
    // order things happened in.
    if (turn) CLF_DOM.markProgress(turn);

    // Request ownership is a page-model fact, not a rendered-row fact. React can leave the
    // stop/generation state live while the assistant turn DOM is briefly absent or empty;
    // that was enough in 1.7.9 to miss metadata.request_id and dump otherwise valid prime /
    // worker calls into Unattributed. Scan whenever a generation is live. If ChatGPT's
    // message model is not available yet the helper simply returns no evidence, and the next
    // observation tries again while the exact MCP request waits in the recorder grace window.
    // A refused `bind` is not a decision, it is an outage — a sleeping worker, or a tab whose
    // ownership was wrongly retired. Keep asking until the worker agrees, throttled so a real
    // outage costs one message every few seconds rather than one per tick.
    if (conversationId && boundId !== conversationId && Date.now() - bindRetryAt >= 5000) {
      bindRetryAt = Date.now();
      void bindConversation(conversationId);
    }

    // A fast answer can finish before the first observation, while native Markdown has
    // already removed bytes from the submitted bubble. The existing receipt wait still
    // needs canonical MAIN-world text; requiring a recognized generation here would make
    // recognizing that generation depend on a scan we never admit. This only reads evidence
    // while an exact send receipt is pending; the usual route/message checks still decide it.
    const pendingSendEvidence = (pageViewChecks.size > 0 && desktopInputBusy) ||
      userSendReceipt && Date.now() - userSendReceipt.at < USER_SEND_RECEIPT_MS;
    if (continuationJournalPending || generating || pendingSendEvidence) {
      const receipt = userSendReceipt, observedEpoch = epoch, observedConversation = conversationId;
      void refreshFiber().then(refreshed => {
        // Native clicks also need the first shell scan: its slots have no message
        // ids until MAIN stamps them. Consume only this send's newly readable
        // receipt, without waiting for another mutation or a background timer.
        if (refreshed && receipt && userSendReceipt === receipt && epoch === observedEpoch &&
            conversationId === observedConversation && CLF_DOM.conversationId() === observedConversation &&
            !resumeIdentityPending && matchesUserSendReceipt(CLF_DOM.messages().filter(userMessagePresent).at(-1), receipt)) observe();
      });
    } else if (fiberTerminalMessageId && nowGenerating) {
      const terminalTurn = currentAssistantTurn(observedTurns);
      void refreshFiber({
        pageTurnId: terminalTurn?.id || null,
        terminalProbe: fiberTerminalMessageId
      });
    } else if (fiberSettleUntil > Date.now()) {
      // ChatGPT does not always have `metadata.request_id` on a connector request by the time
      // the turn it belongs to ends — sometimes it appears seconds later, sometimes only when
      // the conversation is next synced. Until 1.8.8 the only reader of that field ran while
      // `generating` was true, so an id that landed a second after the stop button vanished
      // was never read at all: the call stayed in Unattributed activity until the *next* turn
      // started, or the user reloaded. Keep scanning after the turn, but only while a call is
      // actually still missing its id, and never past the ceiling — see `fiberSettleUntil`.
      // Flushed straight away rather than on the idle 10-second cadence: the app is usually
      // already blocked waiting for exactly this id, and the wait is measured in seconds.
      void refreshFiber(fiberSettled).then(() => {
        if (!alive || !sameChat()) return;
        void flush();
      });
    }

    // `turnId` and not `turn`: the report below is about the *absence* of output, and requiring a
    // mounted assistant section to say so kept it silent in the one state where it is the only
    // thing left. A turn adopted after a reload frequently has no section of its own — see
    // seedResumeBaseline, where a page that came back showing only the question deliberately
    // leaves the adopted turn with no evidence on screen — and the outcome verdict below is
    // locked behind the Stop control going away. Measured on 2026-09-25: a turn whose generation
    // died at 19:14 had both paths closed, so nothing was ever said about it; the app reloaded
    // that chat twelve times over two and a half hours, each reload re-arming this clock and
    // mounting no section, and the turn was still open three hours later. Nothing in the body
    // ever read `turn`.
    if (generating && turnId) {
      // Stay on the generation we opened. ChatGPT can reorder/replace assistant sections
      // while a turn is running; re-reading the newest DOM turn here has reproduced
      // progress from request -7 being filed under the older request -5.
      // Authored commentary/prose is captured by refreshFiber() as canonical assistant
      // messages keyed by ChatGPT's own message id. Do not emit a second progress stream.
      // Native activity is emitted by refreshFiber() from ChatGPT's stable thought-message
      // identity. DOM rows alone are presentation and never mint durable page_tool ids.
      // The exact native failure closes below. Do not also describe it as a
      // generic stall, including when it appears after a long quiet run.
      const thinkingFailure = quietOutcome?.reason === 'thinking_failed' || visibleErrors.some(
        error => error.reason === 'thinking_failed' && localErrorGeneration(error) === turnId && !isStale(error.node));
      if (!thinkingFailure && !stallReported && Date.now() - stallClock() > STALL_MS && !deliberateTurnLive()) {
        stallReported = true;
        emit({
          kind: 'chat_error',
          text: t(
            'content_turn_stalled_error',
            'No visible progress for ten minutes. The app could not confirm that this turn finished.'
          ),
          turnId,
          recoverable: true
        });
      }
    }

    // ChatGPT's tool approval card hides Stop while the turn waits for a person. That is a held
    // turn, not a quiet one: closing it after the settle window lost every answer section that
    // followed the person's answer (#1977, 2.1.49 on Windows). It counts as still generating here.
    // The app's Stop still ends it: with the card standing there is no native Stop to press, and
    // the stop is recorded as the page sees it, as before (CodeRabbit on #1992).
    const heldForApproval = CLF_DOM.approvalWaiting() && !stopRequestedAt;
    if (generating && (nowGenerating || heldForApproval) && quietSince > 0) {
      // The stop button came back, so it never went away in the sense that matters: this is
      // one turn that flickered, not two turns. Everything the generation holds — its id,
      // its baselines, its reported-progress map — is still the right state to carry on
      // with, so the settle window is simply abandoned.
      quietSince = 0;
      quietTurn = null;
      quietOutcome = null;
    }

    if (generating && !nowGenerating && !heldForApproval) {
      // The turn as it stood on the first quiet observation, read once. See quietOutcome.
      if (quietSince === 0) {
        quietSince = Date.now();
        quietTurn = turn || null;
        quietOutcome = endOutcome(turn);
      }
      // The full-conversation notice was only the best reading of a turn with no answer. Read again.
      // Read the turn this generation owns now: an answer can land in a sibling section of the same
      // page turn that the section captured at the first quiet observation does not hold.
      if (quietOutcome && noticeOnlyOutcomes.has(quietOutcome)) {
        const current = turn || quietTurn;
        const reread = endOutcome(current);
        if (!noticeOnlyOutcomes.has(reread)) {
          quietOutcome = reread;
          quietTurn = current;
        }
      }
      // Read after the reread above, so a notice-only failure computed from the old section cannot
      // be restored over an answer that has just landed.
      const freshOutcome = endOutcome(quietTurn || turn);
      // An error discovered after an earlier quiet/unknown observation starts its
      // own grace. All subsequent real progress uses the existing lastChangeAt.
      if (freshOutcome.reason === 'thinking_failed' && quietOutcome?.reason !== 'thinking_failed') {
        quietSince = Date.now();
        quietOutcome = freshOutcome;
      }
      // Preserve a failure/interruption captured before its banner disappears, while still
      // allowing the common opposite transition: the stop control vanishes first and the
      // final answer appears a beat later. Freezing `unknown` at the first sample is what made
      // ordinary completed turns end as unknown.
      if (
        freshOutcome.outcome !== 'unknown' &&
        (!quietOutcome || quietOutcome.outcome === 'unknown' ||
          (quietOutcome.outcome === 'completed' && freshOutcome.outcome !== 'completed'))
      ) {
        quietOutcome = freshOutcome;
      }
      const quietFor = Date.now() - quietSince;
      // The native page is now idle after a Stop request. Record that view without
      // claiming server-side cancellation; later exact work can disprove it.
      if (stopRequestedAt) quietOutcome = { outcome: 'stopped' };
      let result = quietOutcome || endOutcome(quietTurn || turn);
      const settled = result.reason === 'thinking_failed' || quietFor >= TURN_SETTLE_MS;
      // `unknown` means exactly "nothing proves the turn ended". A real
      // answer/error/interrupt closes after the settle window, and ten minutes of genuine
      // silence upgrades itself to `stalled` through endOutcome().
      // ChatGPT also flips `data-interrupted=true` transiently between tool/reasoning phases.
      // Session 2026-01-01-00000018 proved it: that marker closed a turn as interrupted and
      // the same website turn emitted commentary 9 ms later, followed by MCP calls for almost
      // two minutes. The marker is therefore an *outcome* if a terminal boundary is proven,
      // never a terminal boundary on its own. User stop is already explicit; a new user
      // message is handled above, and Fiber end_turn closes independently in refreshFiber().
      const markerOnlyInterrupted = result.outcome === 'interrupted' && !stopRequestedAt;
      if (
        stopRequestedAt ||
        (result.outcome !== 'unknown' && !markerOnlyInterrupted && settled)
      ) {
        // The turn the end is about is the one that was on screen when it went quiet.
        // Re-reading it here would pick up whatever ChatGPT has rendered since, which during
        // a settle window can be a different section entirely.
        const ended = quietTurn || turn;
        finishGeneration(ended, result);
      }
    }

    /**
     * One rendered occurrence, one record.
     *
     * The identity is the node the error is rendered in plus its text — never the text on
     * its own, which was the bug: the same wording failing on turn nine was taken for the
     * banner already recorded on turn three and dropped, so a repeated failure left no
     * trace and, because endOutcome() consulted the same filter, was written down as a
     * completed turn instead.
     *
     * Deliberately not scoped by turn for a toast. A banner ChatGPT leaves on screen keeps
     * its node, and scoping by turn would republish that one banner on every turn that
     * followed it. A banner that is dismissed and shown again is a new node, which is
     * exactly the difference between the same failure still being displayed and the same
     * failure happening a second time. Errors rendered inside a turn carry that turn's id
     * as well, so two turns failing identically stay distinct even in the markdown case.
     */
    for (const error of visibleErrors) {
      if (isStale(error.node)) continue;
      // The DOM adapter names ChatGPT's page turn. The recorder timeline is keyed by the
      // local generation this document minted, so putting that page id on a live error leaves
      // the row outside its turn group and chronology renders it after every later call. Only
      // node-owned local generation proof may cross that identity boundary. A top-level banner
      // has no page turn at all, so the generation in which its node first appeared is its local
      // owner. An in-turn error whose section cannot be mapped stays unscoped instead of leaking
      // ChatGPT's unrelated page id into the recorder turn-id namespace.
      const recordedTurn = localErrorGeneration(error);
      // A reload can reveal an old failure while a newer answer is still working.
      // Only an exact local generation may publish this turn-scoped native header.
      if (error.reason === 'thinking_failed' && !recordedTurn) continue;
      const scope = recordedTurn || '';
      if (!unreportedError(error, scope)) continue;
      markErrorReported(error, scope);
      // The fetch fact and its later native card describe one transport episode.
      // Preserve Thinking failed's separate terminal/input contract.
      if (error.recoverable === true && recordedTurn === turnId && currentStreamGone()) continue;
      // A transport failure is not a provider terminal boundary: ChatGPT may
      // still be generating, and reload must adopt this same open generation.
      // Generic failures use the native quiet/settle path above. Only the exact
      // Thinking failed header has policy authority to close immediately.
      if (generating && recordedTurn && recordedTurn === turnId &&
          error.reason === 'thinking_failed') {
        finishGeneration(quietTurn || turn, { outcome: stopRequestedAt ? 'stopped' : 'failed', detail: error.text,
          ...(!stopRequestedAt && error.reason === 'thinking_failed' ? { reason: error.reason } : {}) });
      }
      emit({
        kind: 'chat_error',
        text: error.text,
        turnId: recordedTurn || undefined,
        ...(error.reason === 'thinking_failed' ? { reason: error.reason } : {}),
        recoverable: error.recoverable === true,
        // The dialog branch above is the only thing that sets this, and it is what tells the
        // app a provider access limit was identified without the app re-reading the prose.
        blocking: error.blocking === true
      });
    }

    // Last, so the next generation's idea of "what was already on the page" is this tick's
    // page rather than the one it is about to change. Marks are kept only for the newest
    // few sections: they exist to answer "has ChatGPT written into this since", and no
    // generation ever binds to a section further back than that.
    baselineSections = assistantSections(observedTurns);
    baselineMarks = baselineSections.slice(-3).map((node) => ({ node, mark: sectionMark(node) }));
    maybeRecoverResumeGoalTurn();
    // A revival can be waiting outside the command lease while this exact turn settles. Its
    // readiness depends partly on recorder state (`generating`, pending tools/native work), not
    // only DOM mutations, so wake those waiters whenever an observation publishes a new view of
    // the lifecycle. They still re-check the exact conversation and every readiness predicate.
    notifyCommandReadiness();
    void flush();
  }

  const turnIdOf = (section) => CLF_DOM.turnIdOf(section);

  /**
   * Watches for connector rows as ChatGPT inserts them, rather than waiting for a tick.
   *
   * The poll cannot carry this on its own. A tool call the app answers immediately can be
   * consumed, answered and the whole turn finished inside one observe interval, and the
   * next tick then sees a page that is no longer generating and reports nothing — so the
   * chat's own call is filed as if it came from another device. Insertion is the moment
   * the evidence exists, so that is when it is taken.
   *
   * Rows that are merely *drawn* are not evidence, and this is where that line is held.
   * Opening an old chat, reloading one, or scrolling back through history all insert
   * connector rows that were rendered days ago, and reporting those would let yesterday's
   * work vouch for a call happening right now. The two are told apart by where the row
   * arrived: ChatGPT creates a turn's section when the turn starts and appends rows into it
   * as they happen, so a row appended into a section that was already on the page is this
   * chat working, while a whole section arriving with its rows inside it is history being
   * drawn. Only that second case has to ask whether the page is generating, and it is the
   * uncommon one — which matters, because the stop button that answers it is a selector
   * like any other and a page that stops matching it must not take attribution with it.
   */
  function watchToolRows() {
    if (typeof MutationObserver !== 'function' || !document.body) return;
    try {
      seededPath = location.pathname;
    } catch {
      seededPath = null;
    }
    const observer = new MutationObserver((records) => {
      // A predecessor in another isolated context must retire on its own runtime validity,
      // before starting another MAIN-world scan. A failed transport call can arrive too late.
      if (!recorderHandle.healthy() || !sameChat()) {
        return;
      }
      let sawConnector = false;
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!node || node.nodeType !== 1) continue;
          if (!CLF_DOM.hasConnectorRow(node)) continue;
          sawConnector = true;
          break;
        }
        if (sawConnector) break;
      }
      if (!sawConnector) return;
      void refreshFiber().then(() => {
        if (!alive || !sameChat()) return;
        void flush();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    rememberCleanup(() => observer.disconnect());
  }

  /**
   * React also changes visible commentary without inserting a connector row. Observe those
   * turn-local mutations immediately so the recorder sees short-lived updates instead of
   * waiting up to a second for the polling tick. Mutations caused by our own stream are
   * ignored to avoid feeding the renderer back into itself.
   */
  /**
   * "Follow new output" on the ChatGPT page (the app's ui.followOutput, on unless switched off).
   *
   * ChatGPT's thread scrolls bottom-anchored, so it follows growth only while it sits exactly at
   * its end, and after a send it moves the question to the top and stops following the answer.
   * Measured 2026-10-02 on a working chat: the newest turn ran 700 px below the composer while
   * the reader had not scrolled at all. While the reader is at the end, keep the newest turn's
   * bottom at the composer's top. Only the reader's own wheel, touch, scroll keys or scrollbar
   * move them away, never growth; scrolling back to the end resumes following.
   */
  let followOutput = true, readerAtEnd = true, scrollIntentAt = 0, followScroller = null, followFrame = 0;
  /** How far the newest turn reaches below what the reader can see, with its scroller. */
  function endBelowView() {
    const last = CLF_DOM.turns().at(-1);
    const node = last?.node?.closest?.('[data-turn-key]') || last?.node;
    if (!node?.isConnected) return null;
    if (!(followScroller?.isConnected && followScroller.contains(node))) {
      followScroller = null;
      for (let at = node.parentElement; at && at !== document.body; at = at.parentElement) {
        const overflow = getComputedStyle(at).overflowY;
        if ((overflow === 'auto' || overflow === 'scroll') && at.scrollHeight > at.clientHeight + 1) { followScroller = at; break; }
      }
    }
    if (!followScroller) return null;
    const view = followScroller.getBoundingClientRect();
    // The composer sits over the end of the thread; what lies under it is not visible.
    const form = CLF_DOM.composer()?.closest?.('form');
    const visibleBottom = form && followScroller.contains(form) ? Math.min(view.bottom, form.getBoundingClientRect().top) : view.bottom;
    return { scroller: followScroller, below: node.getBoundingClientRect().bottom - visibleBottom };
  }
  function followChatEnd() {
    followFrame = 0;
    if (!followOutput || !readerAtEnd || !alive || !sameChat()) return;
    const end = endBelowView();
    if (end && end.below > 2) end.scroller.scrollTop += end.below;
  }
  function watchChatEnd() {
    if (typeof MutationObserver !== 'function' || !document.body) return;
    const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
    const intent = () => { scrollIntentAt = Date.now(); };
    listen(window, 'wheel', intent, { capture: true, passive: true });
    listen(window, 'touchmove', intent, { capture: true, passive: true });
    listen(window, 'keydown', (event) => {
      if (scrollKeys.has(event.key) && !event.target?.closest?.('input, textarea, select, button, summary, a, [contenteditable]')) intent();
    }, true);
    listen(window, 'pointerdown', (event) => { if (followScroller && event.target === followScroller) intent(); }, { capture: true, passive: true });
    listen(window, 'scroll', () => {
      if (Date.now() - scrollIntentAt >= 300) return;
      const end = endBelowView();
      if (end) readerAtEnd = end.below <= 48;
    }, { capture: true, passive: true });
    const observer = new MutationObserver(() => {
      // Coalesced: a streaming answer mutates many times per frame.
      if (followOutput && readerAtEnd && !followFrame) followFrame = setTimeout(followChatEnd, 32);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    rememberCleanup(() => { observer.disconnect(); if (followFrame) clearTimeout(followFrame); });
  }

  function watchTranscript() {
    if (typeof MutationObserver !== 'function' || !document.body) return;
    let timer = null;
    let urgentQueued = false;
    let idlePresentationPending = false;
    const observer = new MutationObserver((records) => {
      if (!recorderHandle.healthy() || !sameChat()) return;
      // Attribute-only native updates matter when React reuses the submit button.
      // Ignore unrelated styling/Fiber stamps; they cannot change composer readiness.
      if (records.every(record => record.type === 'attributes')) {
        const composer = CLF_DOM.composerBox();
        if (!composer || !records.some(record => composer.contains(record.target) || record.target.contains?.(composer))) return;
      }
      // Stop is mounted under the composer, outside TURN_SECTION. In a background tab the final
      // prose can arrive while Stop still exists (scheduling the throttled debounce below), and
      // Stop removal/relabel/hiding can then be the *only* terminal mutation. Check the local->page generation
      // edge before filtering to transcript mutations so that composer-side Stop removal wakes
      // the recorder in a microtask. observe() still owns every completion rule and therefore
      // remains conservative on transient tool-phase dropouts.
      if (generating && !CLF_DOM.generating()) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (!urgentQueued) {
          urgentQueued = true;
          void Promise.resolve().then(() => {
            urgentQueued = false;
            if (!alive || !sameChat()) return;
            observe();
          });
        }
        return;
      }
      const ownStreamNode = (node) => {
        const element = node && node.nodeType === 1 ? node : node?.parentElement;
        return Boolean(element && (element.matches?.('.clf-stream') || element.closest?.('.clf-stream')));
      };
      const relevant = records.some((record) => {
        const target = record.target && record.target.nodeType === 1 ? record.target : record.target.parentElement;
        if (!target || (target.closest && target.closest('.clf-stream'))) return false;
        // A chunk is inserted into a native parent, so checking only the mutation target
        // feeds our own paint back into this observer. Added/removed app roots and their
        // descendants are presentation, not new native transcript evidence.
        const changed = [...(record.addedNodes || []), ...(record.removedNodes || [])];
        if (changed.length > 0 && changed.every(ownStreamNode)) return false;
        if (target.closest && target.closest(TURN_SECTION)) return true;
        for (const node of record.addedNodes || []) {
          if (!node || node.nodeType !== 1) continue;
          if (node.matches(TURN_SECTION) || node.querySelector(TURN_SECTION)) return true;
        }
        return false;
      });
      if (!relevant) return;
      const authoredSelector = CLF_DOM.AUTHORED_SELECTOR;
      const nativeAuthoredNode = (node) => {
        const element = node && node.nodeType === 1 ? node : node?.parentElement;
        return Boolean(element && !ownStreamNode(element) &&
          (element.matches?.(authoredSelector) || element.closest?.(authoredSelector) || element.querySelector?.(authoredSelector)));
      };
      idlePresentationPending ||= records.some(record =>
        record.type === 'characterData'
          ? nativeAuthoredNode(record.target)
          : [...(record.addedNodes || []), ...(record.removedNodes || [])].some(nativeAuthoredNode));
      // end_turn closes execution, not the provider's final rendered revision.
      // A hidden tab may hydrate the remaining final text after the request-id
      // settle window has ended. Reuse this observer and its exact settled owner
      // instead of waiting for visibilitychange or starting another polling loop.
      if (!generating && fiberSettled?.localTurnId) {
        if (!urgentQueued) {
          urgentQueued = true;
          const settled = fiberSettled;
          const settledEpoch = epoch;
          void Promise.resolve().then(() => {
            urgentQueued = false;
            if (!alive || epoch !== settledEpoch || !sameChat() || fiberSettled !== settled) return;
            observe();
            if (!generating && epoch === settledEpoch && fiberSettled === settled) void refreshFiber(settled);
          });
        }
        return;
      }
      // Background tabs are allowed to throttle setTimeout aggressively. The ordinary 250 ms
      // debounce below is therefore not a reliable way to notice the one mutation that matters
      // most: ChatGPT has just dropped its Stop control and the final transcript mutation has
      // landed. If this document already believed a generation was open, inspect that terminal
      // candidate in a microtask immediately. `observe()` still fails closed on transient Stop
      // dropouts, and Fiber `end_turn` remains the exact early-completion proof, so this does not
      // revive the old interrupted-marker false positive. It only removes a throttled timer from
      // the path that starts turn_end -> Goal in a hidden tab.
      if (timer !== null) return;
      // Streaming Markdown can mutate once per token and a virtualized history mount can
      // deliver hundreds of DOM records in one navigation. Running the full conversation
      // scan synchronously for every MutationObserver turn is what made clicking a large
      // chat freeze the tab. Coalesce the burst into one capture pass. Live recording still
      // owns live mutations; an idle authored history mount/removal gets one presentation-only
      // Fiber snapshot and immediate paint below so it need not wait for the activity tick.
      timer = setTimeout(() => {
        timer = null;
        if (!alive) return;
        const refreshIdlePresentation = idlePresentationPending;
        idlePresentationPending = false;
        const observedEpoch = epoch;
        const observedRoute = CLF_DOM.conversationId();
        observe();
        // observe() may have opened a generation and already requested the page model.
        // For a genuinely idle history mount, refresh the exact native anchors now and
        // repaint the already-loaded local feed instead of waiting for the 10-second pull.
        if (!refreshIdlePresentation || generating || fiberSettleUntil > Date.now() || epoch !== observedEpoch ||
            CLF_DOM.conversationId() !== observedRoute) return;
        void refreshFiber(null, true).then((refreshed) => {
          if (!refreshed || !alive || generating || epoch !== observedEpoch ||
              CLF_DOM.conversationId() !== observedRoute) return;
          renderStreams();
        });
      }, TRANSCRIPT_OBSERVE_MS);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ['data-testid', 'aria-label', 'hidden', 'aria-hidden', 'inert', 'style', 'class'] });
    rememberCleanup(() => {
      observer.disconnect();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      idlePresentationPending = false;
    });
  }

  const TURN_SECTION = CLF_DOM.TURN_SELECTOR;
  let seededPath = null;

  /**
   * Whether the page is still on the chat these counts were taken from.
   *
   * A brand-new chat being given its id — `/` to `/c/<id>` — is the same chat, not another
   * one. ChatGPT assigns the id only once the first turn is under way, so treating that as
   * a navigation banked the rows of the turn in flight as history and lost the evidence for
   * the first call a fresh chat makes. In an agent chat that call is the one that says who
   * the chat is, so this cost every worker its identity.
   */
  function sameChat() {
    try {
      const path = location.pathname;
      if (path === seededPath) return true;
      // Through the canonical parser, not a second `/c/` test of its own. In a Project the
      // route is `/g/<project>/c/<id>`, so the local test recognised no id there: a fresh
      // Project chat being given its id looked like a navigation to a different chat, which
      // banked the turn in flight as history and lost the evidence for the first call — the
      // call that says who the chat is.
      const named =
        CLF_DOM.conversationFromPath(path) !== null && CLF_DOM.conversationFromPath(seededPath) === null;
      seededPath = path;
      return named;
    } catch {
      // The document can disappear while an async Fiber refresh is settling. That is not
      // a navigation to attribute; it is simply a dead observer callback.
      return false;
    }
  }

  // ------------------------------------------------------------ relabelling

  const TOOL_ICON_PATHS = {
    edit: ['M4 20h4l11-11-4-4L4 16v4', 'M13.5 6.5l4 4'],
    create: ['M12 5v14', 'M5 12h14'],
    delete: ['M5 7h14', 'M9 7V5h6v2', 'M8 7l1 12h6l1-12'],
    move: ['M7 17 17 7', 'M10 7h7v7'],
    read: ['M5 4h14v16H5z', 'M8 8h8', 'M8 12h8', 'M8 16h5'],
    search: ['M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14', 'M16 16l4 4'],
    browse: ['M4 6h16v12H4z', 'M4 9h16'],
    run: ['M4 5h16v14H4z', 'M7 9l3 3-3 3', 'M12 15h5'],
    process: ['M4 5h16v14H4z', 'M7 9l3 3-3 3', 'M12 15h5'],
    screen: ['M3 5h18v12H3z', 'M8 21h8', 'M12 17v4'],
    input: ['M6 3l11 9-6 1 3 6-2 1-3-6-4 4z'],
    clipboard: ['M7 5h10v16H7z', 'M9 5V3h6v2', 'M10 10h4', 'M10 14h4'],
    session: ['M20 11a8 8 0 1 1-2.3-5.7', 'M20 4v7h-7'],
    agent: ['M12 3l7 4v10l-7 4-7-4V7z', 'M9 12h6'],
    thought: ['M9 18h6', 'M10 21h4', 'M8.5 14.5A6 6 0 1 1 15.5 14.5', 'M12 6v3', 'M12 12h.01'],
    other: ['M5 5h14v14H5z']
  };

  function toolIconKey(kind) {
    return TOOL_ICON_PATHS[kind] ? kind : 'other';
  }

  function setToolIcon(node, kind) {
    const key = toolIconKey(kind);
    if (node.dataset.clfIcon === key && node.firstElementChild) return;
    node.dataset.clfIcon = key;
    node.replaceChildren();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of TOOL_ICON_PATHS[key]) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    node.append(svg);
  }

  function labelText(entry) {
    return entry.summary.detail ? `${entry.summary.title} · ${entry.summary.detail}` : entry.summary.title;
  }

  /**
   * Metrics worth showing in the compact browser transcript.
   *
   * A successful exec can return while its child is still running. In that case the
   * recorder's `✓ 10.0s` is the duration of the initial wait/tool response, not the duration
   * of the command the user thinks the row represents. That number is useful forensic data
   * and stays in the session record, but presenting it as a completion badge is misleading.
   * Keep concrete output metrics (line deltas, hit counts, exit failures) and suppress only
   * the green success-duration shape in the extension, unless the app marked the summary
   * `ended`: it recorded that the command finished, so the duration is its own (#2239).
   */
  function displayMetric(summary) {
    const metric = summary && typeof summary.metric === 'string' ? summary.metric.trim() : '';
    if (!metric) return '';
    if (summary.kind === 'run' && summary.ended !== true && /^✓\s+\d+(?:\.\d+)?(?:ms|s|m|h|d)(?:\s+\d+(?:ms|s|m|h|d))?$/.test(metric)) return '';
    return metric;
  }

  // ----------------------------------------------------------- fiber evidence

  /**
   * What ChatGPT's own client state says about the connector rows on this page.
   *
   * Supplied by extension/fiber.js, which is the only code we run in the page's own
   * JavaScript context. Two things come from here that the DOM simply does not carry:
   * the tool a collapsed row actually ran, and how many further calls that one row is
   * standing in for.
   *
   * **This is untrusted input.** The page can post exactly these messages itself, so a
   * descriptor is never proof that a call happened — it may only change how a row that is
   * *already on the page* is labelled. It must never reach the app: nothing here writes a
   * recorded event, decides an agent's identity, or counts as evidence that a tool call in
   * the app belongs to this chat. `connectorRows()` remains the only thing that vouches
   * for that, and it reads the DOM. Everything below therefore re-validates shape, type
   * and length rather than trusting that our own helper is what replied.
   */
  const FIBER_ASK = 'clf-fiber-ask';
  const FIBER_REPLY = 'clf-fiber-reply';
  // 3: adds an exact turn-wide TobisComputer call count so folded api_tool metadata calls
  // are not mistaken for local MCP calls. Older descriptors are refused rather than mixed.
  // 4: adds a turn-level array naming each local connector request.
  // 5: adds the Fiber conversation id plus canonical rendered assistant messages.
  // 6: adds request-id ownership evidence used by deterministic MCP attribution.
  // 7: keys streaming commentary and native activity by ChatGPT thought/message identity,
  //    so React row replacement, raw text UUID rotation and refresh cannot mint duplicates.
  // 11: adds exact typed thought-notification ids and ephemeral DOM stamps for selective
  //     presentation suppression. Caption text and per-call adjacency remain non-authority.
  // 12: adds exact provider-message/sediment generated-image descriptors and DOM pixel stamps.
  const FIBER_VERSION = 22;
  const FIBER_TIMEOUT_MS = 1500;
  const FIBER_MAX_ROWS = 400;
  /** Assistant turns whose per-call evidence is accepted from one scan. */
  const FIBER_MAX_TURNS = 6;
  /** Connector requests accepted for one turn. */
  const FIBER_MAX_CALLS = 200;
  const FIBER_MAX_MESSAGES = 200;
  const FIBER_MAX_ACTIVITIES = 200;
  const FIBER_MAX_IMAGES = 200;
  const TOOL_NAME = /^[a-z0-9_.-]{1,64}$/i;
  const FIBER_BUSY_CAPTIONS = new Set(['thinking', 'thinking about it', 'reasoning', 'working', 'loading', 'done', 'called tool']);
  const FIBER_TIMER_CAPTION = /^(?:worked|thought|reasoned|thinking)\s+for\s+[\d.,]+\s*(?:s|m|h|sec|secs|seconds?|min|mins|minutes?|hours?)\b/;

  /** Descriptors from the last successful scan, keyed by the stamp on their row. */
  let fiberRows = new Map();
  /** Per-turn descriptors from the last scan, keyed by the ephemeral stamp on its section. */
  let fiberTurns = new Map();
  /** Exact scan frame those two descriptor maps came from. */
  let fiberScanToken = null;
  let fiberAsking = null;
  /** Off until the helper answers once, so a browser without it behaves exactly as before. */
  let fiberPresent = null; // Unknown until this document gets a reply or a definitive repair failure.
  /**
   * An automatic attempt this page stopped before asking while the page-model helper could not be
   * read (#1643). Its receipts and the turn's messages are read through the helper, so whatever the
   * stated reason, the attempt is tried again the moment the helper answers, instead of only at the
   * app's next pickup, which can be ten minutes away.
   */
  let helperDeferral = null;
  /** Avoid turning a missing MAIN-world helper into one script injection per observer tick. */
  let fiberRepairAt = -Infinity;
  let fiberRepairing = null;
  /**
   * How long a finished turn keeps being re-read for request ids that were not there yet.
   *
   * `metadata.request_id` is the only ownership evidence there is, and ChatGPT publishes it
   * on its own schedule — usually while the turn runs, sometimes seconds after it ends. The
   * window is a ceiling, not a schedule: scanning stops the moment every call on screen has
   * an id, so a normal turn pays nothing for it. Ninety seconds is chosen against the live
   * failures, where the id landed twenty seconds after the turn completed and, in one case,
   * only when the page was reloaded two minutes later; anything unresolved by then is not
   * coming without a reload, and the deterministic repair pass will place it if it ever does.
   */
  const FIBER_SETTLE_MS = 90_000;
  let fiberSettleUntil = 0;
  /** The turn identity to attribute a settled-window scan to, from finishGeneration. */
  let fiberSettled = null;
  /**
   * Message ids whose per-call evidence has already been reported. Every scan re-reads the
   * whole turn, so without this the same request would be re-sent on every poll.
   */
  const callsReported = new Map();
  const sightingsReported = new Set();
  /** Exact request ids the app has ACKed as owned by a concrete conversation. */
  const requestOwnersConfirmed = new Map();
  const pendingStreamOrigins = new Map();
  /** One in-flight ownership handshake per conversation/request id. */
  const requestOwnersPending = new Set();
  /** Failed handshakes back off briefly instead of retrying on every Fiber mutation. */
  const requestOwnerRetryAt = new Map();
  /** Failed handshake attempts per owner/request pair, so a permanently unplaceable id
   *  cannot turn refreshFiber() into a 2-second retry pump for the life of the tab. */
  const requestOwnerAttempts = new Map();
  /** Last canonical snapshot and strongest non-conflicting local owner per assistant message. */
  const messagesReported = new Map();
  /** Streaming assistant message IDs observed per local turn before settlement. */
  const turnStreamingIds = new Map();
  /** Consecutive complete-scan absence counts per "turnId\\0messageId" before retracting. */
  const turnMissingStreaming = new Map();
  /** Last scanToken reconciled per local turn so concurrent callers sharing one askFiber() don't double-count. */
  const turnLastScanToken = new Map();
  /** Last reconciled assistant ID list signature per local turn. */
  const turnMessagesReported = new Map();
  /** Monotonic per-document observation revision for assistant_message / turn_messages ordering. */
  let observationSeq = 0;
  /** ChatGPT-authored create_time already emitted for each stable user-message occurrence. */
  const userAuthoredTimesReported = new Map();

  const cap = (value, max) => (typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null);

  /** A reply's cited sources as the page reader sent them: bounded, http(s) links only, else dropped. */
  function readReferences(raw) {
    if (!Array.isArray(raw)) return null;
    const out = [];
    const indexes = new Set();
    // One budget for the whole reply, as the app applies it again: see MAX_REFERENCES_CHARS.
    let budget = 32000;
    for (const entry of raw.slice(0, 32)) {
      if (!entry || typeof entry !== 'object' || !Number.isInteger(entry.index) || entry.index < 0 || entry.index > 9999) continue;
      if (indexes.has(entry.index) || !Array.isArray(entry.sources)) continue;
      const sources = [];
      for (const source of entry.sources.slice(0, 8)) {
        const url = source && typeof source.url === 'string' && source.url.length <= 2000 && /^https?:\/\/\S+$/i.test(source.url) ? source.url : null;
        if (!url) continue;
        const title = cap(source.title, 300) || url;
        const name = cap(source.source, 80);
        const snippet = cap(source.snippet, 300);
        const size = title.length + url.length + (name ? name.length : 0) + (snippet ? snippet.length : 0);
        if (size > budget) break;
        budget -= size;
        const date = typeof source.date === 'number' && Number.isFinite(source.date) && source.date > 0 && source.date < 1e13 ? Math.round(source.date) : 0;
        sources.push({ title, url, ...(name ? { source: name } : {}), ...(date ? { date } : {}), ...(snippet ? { snippet } : {}) });
      }
      if (!sources.length) continue;
      indexes.add(entry.index);
      out.push({ index: entry.index, sources });
    }
    return out.length ? out : null;
  }

  function fiberBusyCaption(label) {
    const plain = String(label || '').toLowerCase().replace(/[.…\s]+$/, '').trim();
    return FIBER_BUSY_CAPTIONS.has(plain) || FIBER_TIMER_CAPTION.test(plain);
  }

  /** One descriptor, rebuilt field by field. Anything unexpected makes the row null. */
  function readDescriptor(raw) {
    if (!raw || typeof raw !== 'object' || raw.v !== FIBER_VERSION) return null;
    const index = raw.index;
    if (!Number.isInteger(index) || index < 0 || index >= FIBER_MAX_ROWS) return null;
    // Checked, never capped. Everything else here is display text where a truncation is
    // harmless, but the tool name is an identity: shortening an over-long one until it
    // fits would turn a value that failed validation into one that passes it.
    const tool = typeof raw.tool === 'string' && raw.tool.length > 0 ? raw.tool : null;
    if (tool !== null && !TOOL_NAME.test(tool)) return null;
    const hidden = Number.isInteger(raw.hidden) ? Math.max(0, Math.min(999, raw.hidden)) : 0;
    const localCount = Number.isInteger(raw.localCount) ? Math.max(0, Math.min(999, raw.localCount)) : null;
    return {
      index,
      tool,
      path: cap(raw.path, 200),
      app: cap(raw.app, 200),
      resource: cap(raw.resource, 200),
      messageId: cap(raw.messageId, 200),
      turnId: cap(raw.turnId, 200),
      conversationId: cap(raw.conversationId, 200),
      createTime: typeof raw.createTime === 'number' && Number.isFinite(raw.createTime) ? raw.createTime : null,
      hidden,
      localCount,
      answered: raw.answered === true,
      // fiber.js's ownership verdict (app id, link, then name); absent from older frames.
      ...(typeof raw.own === 'boolean' ? { own: raw.own } : {})
    };
  }

  /**
   * One turn's per-call evidence, rebuilt field by field.
   *
   * Same trust posture as readDescriptor, and it matters more here: this evidence decides
   * which *session* a recorded call is written into, so a page that could forge it could
   * pull another chat's work into this one. Nothing is copied through — the tool name is
   * checked against its pattern and never trimmed to fit, every other field is rebuilt with
   * its own bound, and a message id reported twice is dropped rather than resolved, because
   * two calls sharing one identity is a contradiction and picking one would spend the same
   * evidence twice.
   *
   * What this may do is still bounded on the far side: it can say which conversation a call
   * this app already ran belongs to. It never writes an event, never names an agent, and
   * carries no argument value.
   */
  function readTurnCalls(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const index = Number.isInteger(raw.index) && raw.index >= 0 && raw.index < FIBER_MAX_TURNS ? raw.index : null;
    if (index === null) return null;
    const turnId = cap(raw.turnId, 200) || null;
    const calls = [];
    const seen = new Set();
    const duplicated = new Set();
    for (const entry of (Array.isArray(raw.calls) ? raw.calls : []).slice(0, FIBER_MAX_CALLS)) {
      if (!entry || typeof entry !== 'object') continue;
      const tool = typeof entry.tool === 'string' && entry.tool.length > 0 ? entry.tool : null;
      if (!tool || !TOOL_NAME.test(tool)) continue;
      const messageId = cap(entry.messageId, 200);
      if (!messageId) continue;
      if (seen.has(messageId)) {
        duplicated.add(messageId);
        continue;
      }
      seen.add(messageId);
      calls.push({
        messageId,
        tool,
        order: Number.isInteger(entry.order) ? Math.max(0, Math.min(FIBER_MAX_CALLS, entry.order)) : calls.length,
        answered: entry.answered === true,
        // ChatGPT's own id for the request, and its own creation time. The id is what lets
        // the app place the call in the chat that issued it; this script's own stamp is a
        // poll tick and cannot.
        requestId: cap(entry.requestId, 100) || null,
        createTime: typeof entry.createTime === 'number' && isFinite(entry.createTime) ? entry.createTime : null
      });
    }
    const kept = calls.filter((call) => !duplicated.has(call.messageId));

    // Bare request ids: every `metadata.request_id` in the turn, with no tool name attached.
    //
    // `calls` above is the *renderable* view and needs a tool name to be one; this is the
    // attribution view and needs nothing but the id. ChatGPT stamps the id on the plain
    // assistant message as soon as a connector request is issued and only materializes the
    // `api_tool` row once its safety check clears — up to a minute later, long past the app's
    // fifteen second evidence window. Those ids are readable the entire time, and every one of
    // them belongs to whatever conversation this document is pinned to.
    const requests = [];
    const requestSeen = new Set();
    for (const entry of (Array.isArray(raw.requests) ? raw.requests : []).slice(0, FIBER_MAX_CALLS)) {
      if (!entry || typeof entry !== 'object') continue;
      const requestId = cap(entry.requestId, 100);
      if (!requestId || requestSeen.has(requestId)) continue;
      requestSeen.add(requestId);
      requests.push({
        requestId,
        messageId: cap(entry.messageId, 200) || null,
        createTime: typeof entry.createTime === 'number' && isFinite(entry.createTime) ? entry.createTime : null
      });
    }

    // Connector identity sightings: ids only, never payloads. The app trusts none of them on its
    // own; only a request id it served teaches it anything (connector-identity.ts).
    const sightings = [];
    for (const entry of (Array.isArray(raw.sightings) ? raw.sightings : []).slice(0, 50)) {
      if (!entry || typeof entry !== 'object') continue;
      const appId = cap(entry.appId, 200);
      const requestId = cap(entry.requestId, 100);
      if (!requestId || !appId || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(appId)) continue;
      sightings.push({ requestId, appId, linkId: cap(entry.linkId, 200) || null, appName: cap(entry.appName, 200) || null });
    }

    const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
    const messages = [];
    const messageIndex = new Map();
    const conflictingMessages = new Set();
    for (const entry of rawMessages.slice(0, FIBER_MAX_MESSAGES)) {
      if (!entry || typeof entry !== 'object') continue;
      const messageId = cap(entry.messageId, 200);
      if (!messageId) continue;
      const rawText = typeof entry.rawText === 'string' ? entry.rawText.slice(0, 256_000) : '';
      const attachments = entry.role === 'user' && Array.isArray(entry.attachments) ? entry.attachments.slice(0, 4).filter(file =>
        file && typeof file.id === 'string' && file.id.length > 0 && file.id.length <= 100 && typeof file.name === 'string' && file.name.length > 0 && file.name.length <= 200 &&
        /^image\/[a-z0-9.+-]{1,80}$/i.test(file.mimeType) && Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= 512 * 1024 * 1024)
        .map(({ id, name, size, mimeType }) => ({ id, name, size, mimeType })) : [];
      // Whole markup or none, for the same reason the wire bound above drops it.
      const renderedHtml =
        typeof entry.renderedHtml === 'string' && entry.renderedHtml.length <=
          (entry.role === 'assistant' && entry.stable === true ? 256_000 : 120_000) ? entry.renderedHtml : '';
      if (!rawText && !renderedHtml && !attachments.length &&
          !(entry.role === 'assistant' && entry.rawMessageId && entry.rawMessageId === raw.endMessageId)) continue;
      const references = entry.role === 'assistant' ? readReferences(entry.references) : null;
      const message = {
        messageId,
        rawMessageId: cap(entry.rawMessageId, 200),
        role: entry.role === 'user' ? 'user' : 'assistant',
        stable: entry.stable === true,
        order:
          Number.isInteger(entry.order) && entry.order >= 0 && entry.order < FIBER_MAX_MESSAGES * 4
            ? entry.order
            : null,
        createTime:
          typeof entry.createTime === 'number' && Number.isFinite(entry.createTime) && entry.createTime > 0
            ? entry.createTime
            : null,
        ...(entry.role === 'assistant' && typeof entry.resolvedModel === 'string' &&
          /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(entry.resolvedModel) ? { resolvedModel: entry.resolvedModel } : {}),
        ...(references ? { references } : {}),
        rawText,
        // A boolean from MAIN; only `true` exactly means ChatGPT stored this as escaped Markdown.
        ...(entry.role === 'user' && entry.markdown === true ? { markdown: true } : {}),
        // A question's place in ChatGPT's message tree (Edit & resubmit, #365).
        ...(entry.role === 'user' && typeof entry.parentId === 'string' &&
          (entry.parentId === 'root' || /^[A-Za-z0-9:_-]{8,190}$/.test(entry.parentId))
          ? { parentId: entry.parentId, parentExact: entry.parentExact === true } : {}),
        ...(attachments.length ? { attachments } : {}),
        renderedHtml,
        sectionIndex:
          Number.isInteger(entry.sectionIndex) && entry.sectionIndex >= 0 && entry.sectionIndex < 64
            ? entry.sectionIndex
            : null
      };
      const priorAt = messageIndex.get(messageId);
      if (priorAt === undefined) {
        messageIndex.set(messageId, messages.length);
        messages.push(message);
        continue;
      }
      const prior = messages[priorAt];
      if (prior.rawText === rawText && prior.renderedHtml === renderedHtml && JSON.stringify(prior.attachments || []) === JSON.stringify(attachments)) {
        if (message.stable) prior.stable = true;
        continue;
      }
      // A React replacement can expose the outgoing and incoming raw text messages in the
      // same model snapshot. They share the stable thought id but disagree on content, so
      // this scan is transitional. Drop that logical item and let the next scan reconcile it
      // rather than guessing which sibling is newer by order or text length.
      conflictingMessages.add(messageId);
    }
    const keptMessages = messages.filter((message) => !conflictingMessages.has(message.messageId));

    const activities = [];
    const activityIndex = new Map();
    const conflictingActivities = new Set();
    for (const entry of (Array.isArray(raw.activities) ? raw.activities : []).slice(0, FIBER_MAX_ACTIVITIES)) {
      if (!entry || typeof entry !== 'object') continue;
      const messageId = cap(entry.messageId, 200);
      const label = cap(entry.label, 300);
      if (!messageId || !label || fiberBusyCaption(label)) continue;
      const priorAt = activityIndex.get(messageId);
      if (priorAt === undefined) {
        activityIndex.set(messageId, activities.length);
        activities.push({
          messageId,
          label,
          order:
            Number.isInteger(entry.order) && entry.order >= 0 && entry.order < FIBER_MAX_MESSAGES * 4
              ? entry.order
              : null
        });
        continue;
      }
      if (activities[priorAt].label !== label) conflictingActivities.add(messageId);
    }
    const keptActivities = activities.filter((activity) => !conflictingActivities.has(activity.messageId));
    const thoughtNotifications = [];
    const thoughtSeen = new Set();
    const thoughtDuplicated = new Set();
    for (const entry of (Array.isArray(raw.thoughtNotifications) ? raw.thoughtNotifications : []).slice(0, FIBER_MAX_ACTIVITIES)) {
      if (!entry || typeof entry !== 'object' || entry.kind !== 'thought_notification') continue;
      const messageId = cap(entry.messageId, 200);
      if (!messageId) continue;
      if (thoughtSeen.has(messageId)) {
        thoughtDuplicated.add(messageId);
        continue;
      }
      thoughtSeen.add(messageId);
      thoughtNotifications.push({ messageId, kind: 'thought_notification' });
    }
    const keptThoughtNotifications = thoughtNotifications.filter(entry => !thoughtDuplicated.has(entry.messageId));
    const images = [];
    const imageKeys = new Set();
    const conflictingImages = new Set();
    for (const entry of (Array.isArray(raw.images) ? raw.images : []).slice(0, FIBER_MAX_IMAGES)) {
      if (!entry || typeof entry !== 'object') continue;
      const messageId = typeof entry.messageId === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry.messageId)
        ? entry.messageId : null;
      const assetId = typeof entry.assetId === 'string' && /^file_[A-Za-z0-9_-]{8,100}$/.test(entry.assetId)
        ? entry.assetId : null;
      const providerRole = entry.providerRole === 'tool' || entry.providerRole === 'assistant' ? entry.providerRole : null;
      const providerChannel = entry.providerChannel === 'final' ? 'final' : null;
      const providerStatus = entry.providerStatus === 'in_progress' || entry.providerStatus === 'finished_successfully'
        ? entry.providerStatus : null;
      if (!messageId || !assetId || !providerRole || (entry.providerChannel && !providerChannel) ||
          (entry.providerStatus && !providerStatus)) continue;
      const width = Number.isInteger(entry.width) && entry.width > 0 && entry.width <= 30_000 ? entry.width : null;
      const height = Number.isInteger(entry.height) && entry.height > 0 && entry.height <= 30_000 ? entry.height : null;
      const key = `${messageId}\u0000${assetId}`;
      const image = {
        messageId, assetId, providerRole,
        ...(providerChannel ? { providerChannel } : {}),
        ...(providerStatus ? { providerStatus } : {}),
        order: Number.isInteger(entry.order) && entry.order >= 0 && entry.order < FIBER_MAX_MESSAGES * 4 ? entry.order : null,
        partOrder: Number.isInteger(entry.partOrder) && entry.partOrder >= 0 && entry.partOrder < FIBER_MAX_IMAGES ? entry.partOrder : 0,
        createTime: typeof entry.createTime === 'number' && Number.isFinite(entry.createTime) && entry.createTime > 0 ? entry.createTime : null,
        ...(width ? { width } : {}), ...(height ? { height } : {})
      };
      if (imageKeys.has(key)) { conflictingImages.add(key); continue; }
      imageKeys.add(key);
      images.push(image);
    }
    const keptImages = images.filter(image => !conflictingImages.has(`${image.messageId}\u0000${image.assetId}`));
    const endMessageId = cap(raw.endMessageId, 200);
    const codeModeCalls = [], codeIds = new Set();
    for (const entry of (Array.isArray(raw.codeModeCalls) ? raw.codeModeCalls : []).slice(0, FIBER_MAX_CALLS)) {
      const messageId = cap(entry && entry.messageId, 200);
      if (!messageId) continue;
      if (codeIds.has(messageId)) return null;
      codeIds.add(messageId);
      codeModeCalls.push({ messageId, tool: 'functions.exec', requestId: cap(entry.requestId, 100), answered: entry.answered === true });
    }
    const trace = turnTraceOf(raw.trace);
    if (codeModeCalls.length === 0 && kept.length === 0 && requests.length === 0 && keptMessages.length === 0 && keptActivities.length === 0 &&
        keptThoughtNotifications.length === 0 && keptImages.length === 0 && !endMessageId && !trace && sightings.length === 0) {
      return null;
    }
    return {
      index,
      turnId,
      conversationId: cap(raw.conversationId, 200),
      conversationConflict: raw.conversationConflict === true,
      requestOwnerRequired: raw.requestOwnerRequired === true,
      endMessageId,
      messagesComplete: raw.messagesComplete === true && !raw.conversationConflict && rawMessages.length <= FIBER_MAX_MESSAGES && conflictingMessages.size === 0,
      terminalWithoutFinal: raw.terminalWithoutFinal === true && !endMessageId,
      calls: kept,
      codeModeCalls,
      requests,
      sightings,
      messages: keptMessages,
      activities: keptActivities,
      thoughtNotifications: keptThoughtNotifications,
      images: keptImages,
      trace,
      // #1301: the user message that opened this page turn; files its outline under the right turn.
      ...(cap(raw.question, 200) ? { question: cap(raw.question, 200) } : {})
    };
  }

  /**
   * The provider's outline of one turn's rounds (fiber.js `shellTurnTrace`), revalidated: what
   * the model said between steps, this app's calls in order, and each round's recap. It crosses
   * to the app as presentation for the timeline and is never a message, a call or work evidence.
   */
  function turnTraceOf(value) {
    if (!Array.isArray(value) || value.length === 0) return null;
    const out = [];
    let room = 128 * 1024;
    for (const item of value.slice(0, 400)) {
      const kind = item && item.kind;
      if (kind === 'say' || kind === 'recap' || kind === 'now') {
        const text = typeof item.text === 'string' ? item.text.slice(0, kind === 'say' ? 8000 : 300) : '';
        if (!text.trim() || text.length > room) continue;
        room -= text.length;
        const id = kind === 'say' ? cap(item.id, 200) : null;
        out.push(kind === 'say' ? { kind, ...(id ? { id } : {}), text, done: item.done === true } : { kind, text });
      } else if (kind === 'answer') {
        const id = cap(item.id, 200);
        if (id) out.push({ kind, id });
      } else if (kind === 'call' || kind === 'exec') {
        const id = cap(item.id, 200);
        if (!id) continue;
        const tool = kind === 'call' ? cap(item.tool, 100) : null;
        out.push({ kind, id, ...(tool ? { tool } : {}), done: item.done === true });
        if (kind === 'call') {
          // When this document first showed the call, kept per call: the app aligns it with the
          // recorded call that started then. Only a turn this page runs live is stamped below.
          const seen = traceCallsSeen.get(id);
          if (seen) out[out.length - 1].at = seen;
        }
      }
    }
    return out.length ? out : null;
  }

  const nativeImageKey = image => `${image.messageId}\u0000${image.assetId}`;

  function nativeImageNode(image) {
    if (!fiberPresent || !fiberScanToken) return null;
    const suffix = `:${encodeURIComponent(image.messageId)}:${encodeURIComponent(image.assetId)}`;
    const found = [];
    for (const node of document.querySelectorAll('[data-clf-fiber-image]')) {
      const stamp = node.getAttribute('data-clf-fiber-image') || '';
      if (!stamp.startsWith(`${fiberScanToken}:`) || !stamp.endsWith(suffix)) continue;
      const middle = stamp.slice(fiberScanToken.length + 1, stamp.length - suffix.length);
      if (!/^\d+$/.test(middle)) continue;
      const turn = fiberTurns.get(Number(middle));
      if (!turn || !(turn.images || []).some(entry => nativeImageKey(entry) === nativeImageKey(image))) continue;
      try {
        const url = new URL(node.currentSrc || node.src, location.href);
        const exactUrl = url.pathname === '/backend-api/estuary/content' && url.searchParams.get('id') === image.assetId;
        const exactBlob = url.protocol === 'blob:' && node.getAttribute('data-clf-fiber-image-source') === url.href;
        if (url.origin !== location.origin || (!exactUrl && !exactBlob) || !node.isConnected) continue;
      } catch { continue; }
      found.push(node);
    }
    // Image galleries mount several nodes for the same exact asset (main, thumbnail, mask,
    // blur). Their identical exact URL id names identical source pixels. Prefer a loaded node
    // with the largest rendered area; DOM order is the deterministic tie-breaker.
    found.sort((left, right) => {
      const loaded = node => node.complete && node.naturalWidth > 0 && node.naturalHeight > 0 ? 1 : 0;
      const area = node => {
        try { const rect = node.getBoundingClientRect(); return Math.max(0, rect.width) * Math.max(0, rect.height); }
        catch { return 0; }
      };
      return loaded(right) - loaded(left) || area(right) - area(left);
    });
    return found[0] || null;
  }

  function nativeImageCaptureOwnerCurrent(key, image, observation, heldEpoch, heldConversation) {
    if (epoch !== heldEpoch || conversationId !== heldConversation) return false;
    const reported = nativeImagesReported.get(nativeImageKey(image));
    const owner = observation.turnId || '';
    return Boolean(reported && !reported.conflicted && reported.owner === owner &&
      reported.signature === `${owner}\u0000${image.providerRole}\u0000${image.providerChannel || ''}\u0000${image.providerStatus || ''}\u0000${image.width || ''}\u0000${image.height || ''}` &&
      key === `${heldConversation || ''}\u0000${nativeImageKey(image)}`);
  }

  function nativeImageUnavailable(key, image, observation, reason, fingerprint, heldEpoch, heldConversation) {
    if (!nativeImageCaptureOwnerCurrent(key, image, observation, heldEpoch, heldConversation)) return;
    const prior = nativeImageCaptures.get(key);
    const sameFingerprint = prior?.fingerprint === fingerprint || Boolean(
      prior?.fingerprint?.node && fingerprint?.node && prior.fingerprint.node === fingerprint.node &&
      prior.fingerprint.sourceWidth === fingerprint.sourceWidth && prior.fingerprint.sourceHeight === fingerprint.sourceHeight &&
      prior.fingerprint.complete === fingerprint.complete && prior.fingerprint.sourceUrl === fingerprint.sourceUrl
    );
    if (prior?.status === 'unavailable' && prior.reason === reason && sameFingerprint) return;
    nativeImageCaptures.set(key, { status: 'unavailable', reason, fingerprint });
    emit({ ...observation, kind: 'native_image', messageId: image.messageId, providerAssetId: image.assetId,
      providerRole: image.providerRole, ...(image.providerChannel ? { providerChannel: image.providerChannel } : {}),
      ...(image.providerStatus ? { providerStatus: image.providerStatus } : {}),
      ...(image.width ? { width: image.width } : {}), ...(image.height ? { height: image.height } : {}),
      previewStatus: 'unavailable', previewError: reason });
    void flush();
  }

  /**
   * The original file of one generated image this page shows, for the app's image export (#889).
   *
   * Fetches exactly the same-origin URL (or page blob) the exact `<img>` already loaded, with the
   * page's own session, so nothing new is contacted and no URL or credential leaves the page: only
   * the bytes go back, base64-encoded. Refuses anything not this chat's, not an image, or too large.
   */
  async function exportNativeImage(message) {
    const messageId = typeof message.messageId === 'string' ? message.messageId : '';
    const assetId = typeof message.assetId === 'string' ? message.assetId : '';
    if (!messageId || !assetId || !conversationId || message.conversationId !== conversationId ||
        CLF_DOM.conversationId() !== conversationId) return { error: 'not_open' };
    const image = { messageId, assetId };
    let node = nativeImageNode(image);
    if (!node) { await refreshFiber(); node = nativeImageNode(image); }
    if (!node || !node.complete || !(node.naturalWidth > 0)) return { error: 'not_rendered' };
    let blob;
    try {
      const response = await fetch(node.currentSrc || node.src);
      if (!response.ok) return { error: 'fetch_failed' };
      blob = await response.blob();
    } catch { return { error: 'fetch_failed' }; }
    if (!/^image\//.test(blob.type || '')) return { error: 'not_image' };
    if (blob.size <= 0) return { error: 'fetch_failed' };
    if (blob.size > 25 * 1024 * 1024) return { error: 'too_large' };
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    return { data: btoa(binary) };
  }

  /** Preview sizes and WebP qualities tried in turn, until one fits the preview's 384 KB. */
  const NATIVE_PREVIEW_TRIES = [[1600, 0.8], [1600, 0.6], [1200, 0.7], [1200, 0.5], [900, 0.6], [700, 0.5]];

  /** Captures one already-rendered native image without fetching or retaining its signed URL. */
  async function captureNativeImage(task) {
    const { key, image, observation, heldEpoch, heldConversation } = task;
    if (!nativeImageCaptureOwnerCurrent(key, image, observation, heldEpoch, heldConversation)) return;
    const node = nativeImageNode(image);
    if (!node) return nativeImageUnavailable(key, image, observation, 'ambiguous', 'missing', heldEpoch, heldConversation);
    const sourceWidth = node.naturalWidth;
    const sourceHeight = node.naturalHeight;
    const sourceUrl = node.currentSrc || node.src;
    const fingerprint = { node, sourceWidth, sourceHeight, complete: node.complete === true, sourceUrl };
    if (!fingerprint.complete || !Number.isInteger(sourceWidth) || !Number.isInteger(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
      return nativeImageUnavailable(key, image, observation, 'not_loaded', fingerprint, heldEpoch, heldConversation);
    }
    if (sourceWidth * sourceHeight > 30_000_000) {
      return nativeImageUnavailable(key, image, observation, 'oversized', fingerprint, heldEpoch, heldConversation);
    }
    const prior = nativeImageCaptures.get(key);
    if (prior?.status === 'available' || prior?.status === 'pending' ||
        (prior?.status === 'unavailable' && prior.fingerprint?.node === node &&
          prior.fingerprint.sourceWidth === sourceWidth && prior.fingerprint.sourceHeight === sourceHeight &&
          prior.fingerprint.complete === fingerprint.complete && prior.fingerprint.sourceUrl === sourceUrl)) return;
    const pendingCapture = { status: 'pending', fingerprint, task };
    nativeImageCaptures.set(key, pendingCapture);
    const sized = side => {
      const scale = Math.min(1, side / Math.max(sourceWidth, sourceHeight));
      return { width: Math.max(1, Math.round(sourceWidth * scale)), height: Math.max(1, Math.round(sourceHeight * scale)) };
    };
    if (sized(1600).width * sized(1600).height > 2_560_000) {
      return nativeImageUnavailable(key, image, observation, 'oversized', fingerprint, heldEpoch, heldConversation);
    }
    try {
      // A detailed picture can come out above the preview's 384 KB at the first size (VM, 2026-10-20:
      // concept art, 1448x1086). Smaller and lighter tries follow, so only a picture that fits
      // none of them is called oversized.
      let blob = null, width = 0, height = 0;
      for (const [side, quality] of NATIVE_PREVIEW_TRIES) {
        ({ width, height } = sized(side));
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('tainted');
        context.drawImage(node, 0, 0, width, height);
        blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality));
        if (!nativeImageCaptureOwnerCurrent(key, image, observation, heldEpoch, heldConversation) || nativeImageNode(image) !== node ||
            !node.complete || node.naturalWidth !== sourceWidth || node.naturalHeight !== sourceHeight || (node.currentSrc || node.src) !== sourceUrl) {
          if (nativeImageCaptures.get(key) === pendingCapture) nativeImageCaptures.delete(key);
          return;
        }
        if (!blob) throw new Error('tainted');
        if (blob.type !== 'image/webp' || blob.size <= 0) throw new Error('oversized');
        if (blob.size <= 384_000) break;
      }
      if (blob.size > 384_000) throw new Error('oversized');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!nativeImageCaptureOwnerCurrent(key, image, observation, heldEpoch, heldConversation) || nativeImageNode(image) !== node ||
          !node.complete || node.naturalWidth !== sourceWidth || node.naturalHeight !== sourceHeight || (node.currentSrc || node.src) !== sourceUrl) {
        if (nativeImageCaptures.get(key) === pendingCapture) nativeImageCaptures.delete(key);
        return;
      }
      let binary = '';
      for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
      const previewDataUrl = `data:image/webp;base64,${btoa(binary)}`;
      if (previewDataUrl.length > 512_100) throw new Error('oversized');
      emit({ ...observation, kind: 'native_image', messageId: image.messageId, providerAssetId: image.assetId,
        providerRole: image.providerRole, ...(image.providerChannel ? { providerChannel: image.providerChannel } : {}),
        ...(image.providerStatus ? { providerStatus: image.providerStatus } : {}),
        ...(image.width ? { width: image.width } : {}), ...(image.height ? { height: image.height } : {}),
        previewStatus: 'available', previewWidth: width, previewHeight: height, previewDataUrl });
      nativeImageCaptures.set(key, { status: 'available', fingerprint });
      void flush();
    } catch (error) {
      if (!nativeImageCaptureOwnerCurrent(key, image, observation, heldEpoch, heldConversation) || nativeImageNode(image) !== node ||
          !node.complete || node.naturalWidth !== sourceWidth || node.naturalHeight !== sourceHeight || (node.currentSrc || node.src) !== sourceUrl) {
        if (nativeImageCaptures.get(key) === pendingCapture) nativeImageCaptures.delete(key);
        return;
      }
      const reason = String(error?.message || error) === 'oversized' ? 'oversized' : 'tainted';
      nativeImageUnavailable(key, image, observation, reason, fingerprint, heldEpoch, heldConversation);
    }
  }

  function pumpNativeImageCaptures() {
    while (nativeImageCaptureActiveTasks.size < 2 && nativeImageCaptureQueue.size) {
      const [key, task] = nativeImageCaptureQueue.entries().next().value;
      nativeImageCaptureQueue.delete(key);
      nativeImageCaptureActiveTasks.add(task);
      void captureNativeImage(task).finally(() => {
        nativeImageCaptureActiveTasks.delete(task);
        pumpNativeImageCaptures();
      });
    }
  }

  function queueNativeImageCapture(image, observation) {
    const heldConversation = conversationId;
    const key = `${heldConversation || ''}\u0000${nativeImageKey(image)}`;
    const prior = nativeImageCaptures.get(key);
    if (prior?.status === 'available' || prior?.status === 'pending') {
      nativeImageCaptures.delete(key); nativeImageCaptures.set(key, prior);
      return;
    }
    if (nativeImageCaptureQueue.has(key)) return;
    nativeImageCaptureQueue.set(key, { key, image, observation, heldEpoch: epoch, heldConversation });
    pumpNativeImageCaptures();
  }

  /**
   * Asks the page-context helper what it can see, and waits a moment for an answer.
   *
   * One request in flight at a time, and a timeout that resolves rather than rejects: a
   * browser where the MAIN-world script never ran must degrade to the old behaviour, not
   * stall the paint loop.
   */
  function askFiber() {
    if (fiberAsking) return fiberAsking;
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    fiberAsking = new Promise((resolve) => {
      let done = false;
      const finish = (rows) => {
        if (done) return;
        done = true;
        window.removeEventListener('message', onMessage);
        fiberAsking = null;
        resolve(rows);
      };
      const onMessage = (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.source !== FIBER_REPLY || data.nonce !== nonce || data.v !== FIBER_VERSION) return;
        // A descriptor frame and its DOM stamps are one transaction. Refuse a reply that
        // cannot name that frame; legacy numeric-only helpers then time out/repair instead of
        // being accidentally interpreted against the current descriptor indexes.
        if (data.scanToken !== nonce) return;
        if (data.scanOk !== true) return finish(null);
        const turns = [];
        if (Array.isArray(data.turns)) {
          for (const raw of data.turns.slice(0, FIBER_MAX_TURNS)) {
            const turn = readTurnCalls(raw);
            if (turn) turns.push(turn);
          }
        }
        if (!Array.isArray(data.rows)) return finish({ rows: new Map(), turns, scanToken: data.scanToken });
        const rows = new Map();
        for (const raw of data.rows.slice(0, FIBER_MAX_ROWS)) {
          const row = readDescriptor(raw);
          // A duplicated index is a contradiction; keep neither rather than pick one.
          if (!row) continue;
          if (rows.has(row.index)) rows.set(row.index, null);
          else rows.set(row.index, row);
        }
        for (const [index, row] of rows) if (row === null) rows.delete(index);
        finish({ rows, turns, scanToken: data.scanToken });
      };
      window.addEventListener('message', onMessage);
      setTimeout(() => finish(null), FIBER_TIMEOUT_MS);
      try {
        window.postMessage({ source: FIBER_ASK, nonce, apps: CLF_DOM.connectorNames(), appIds: CLF_DOM.connectorApps() }, location.origin);
      } catch {
        finish(null);
      }
    });
    return fiberAsking;
  }

  /**
   * Refreshes the cache. `null` means no answer — keep whatever was last known.
   *
   * The per-call evidence is reported onwards from here rather than being kept for the
   * renderer's own use. It is the only thing that can tell the app a call it just ran
   * belongs to this chat when ChatGPT drew no row for it, and reporting is cumulative and
   * idempotent by message id, so repeating a turn's evidence on every scan costs nothing.
   */
  /**
   * Which local generation a *settled* website turn belongs to, proved by its request id.
   *
   * Only the turn this document is currently generating gets its local id from the live
   * lifecycle. Everything else used to be recorded with no turn at all, and that is a real
   * gap rather than a tidy conservatism: ChatGPT does not always expose a turn's thinking
   * headline in its message model while the turn is running, so the headline is first seen
   * long afterwards — in session `2026-01-01-00000019`, three and a half minutes and one page
   * load after the turn it describes. A row with no turn belongs to no group, and a group
   * missing a row ChatGPT is visibly showing cannot be proven complete, so one late headline
   * dropped that entire response back to ChatGPT's native rendering.
   *
   * The join is ChatGPT's own `metadata.request_id` on the turn's connector calls, matched
   * against the calls the app has already recorded under a durable local turn. No time, DOM
   * position or "nearest turn" guess takes part: the answer is a single turn id or nothing.
   */
  function settledTurnOwner(turn) {
    const requests = new Set();
    for (const call of (turn && turn.calls) || []) if (call && call.requestId) requests.add(call.requestId);
    if (requests.size !== 1) return null;
    const requestId = requests.values().next().value;
    return streamRequestTurnOwners.get(requestId) || null;
  }

  /**
   * Makes request ownership an explicit acknowledged operation for the current live turn.
   *
   * Fresh-chat ordering is the reason this exists. Live 2026-08-21, the real chat session
   * `2026-01-01-00000020` existed before the first call, while normalized request
   * `f0f00009-1111-4111-8111-111111111111` still never reached the correlation registry and
   * every call fell into `2026-01-01-00000021` (Unattributed activity). ChatGPT can expose a
   * connector request and its metadata.request_id while its internal clientThreadId still names the provisional
   * thread, then assign the real /c/<conversation-id> a moment later. Transcript delivery can
   * safely wait for that convergence; MCP attribution cannot, because the recorder has a finite
   * evidence window. Once both facts are simultaneously true in this document — a concrete
   * current route and the request id inside the assistant section this local generation owns —
   * send the exact pair to the app and require a read-back ACK before considering it placed.
   *
   * This is intentionally live-turn-only. Historical/reloaded turns keep the stricter Fiber
   * conversation cross-check, so a stale mounted object from chat A can never be promoted into
   * chat B merely because B is the route currently open.
   */
  function backOffRequestOwner(key) {
    const attempts = (requestOwnerAttempts.get(key) || 0) + 1;
    requestOwnerAttempts.set(key, attempts);
    requestOwnerRetryAt.set(key, Date.now() + Math.min(2000 * attempts, 60000));
  }

  /**
   * The Fiber turn descriptor for a rendered page turn, resolved through fiber.js's own
   * scan stamp rather than through ChatGPT's `data-turn-id`.
   *
   * `data-turn-id` is presentation metadata and the current virtualized renderer omits it
   * from perfectly readable assistant sections (see the note in fiber.js turnsOf). Every
   * ownership decision keyed on it therefore evaluates, silently, to `no owned turn` —
   * which is exactly how a whole chat's exact request ids landed in `Unattributed
   * activity` while the popup showed them as read: with no owned turn there is no
   * request-id -> conversation handshake, and the Fiber-conversation fallback is then
   * stamped onto every call and rejected by the recorder as a disagreement.
   *
   * fiber.js marks each section it scanned with `data-clf-fiber-turn` = `scanToken:index`,
   * so the stamp is an exact, non-positional DOM<->Fiber anchor tied to one descriptor frame
   * whether or not the page id is present. Ambiguity (two nodes of one page turn pointing at
   * different descriptors, or an index shared by two descriptors) still answers null; no
   * positional or clock guess is involved. Ephemeral join only — the scan-qualified stamp is
   * never written into recorder evidence.
   */
  function stampedFiberTurn(pageTurn, turns, scanToken) {
    if (!pageTurn || !Array.isArray(turns) || turns.length === 0 || !scanToken) return null;
    const nodes = pageTurn.nodes || (pageTurn.node ? [pageTurn.node] : []);
    if (nodes.length === 0) return null;
    const byIndex = new Map();
    for (const turn of turns) {
      if (!turn || !Number.isInteger(turn.index)) continue;
      if (byIndex.has(turn.index)) byIndex.set(turn.index, null);
      else byIndex.set(turn.index, turn);
    }
    let found = null;
    for (const node of nodes) {
      if (!node || !node.getAttribute) continue;
      const stamp = node.getAttribute('data-clf-fiber-turn');
      if (stamp === null || stamp === '') continue;
      const split = stamp.lastIndexOf(':');
      if (split <= 0 || stamp.slice(0, split) !== scanToken) continue;
      const rawIndex = stamp.slice(split + 1);
      if (!/^\d+$/.test(rawIndex)) continue;
      const index = Number(rawIndex);
      if (!Number.isInteger(index) || index < 0) continue;
      const descriptor = byIndex.get(index) || null;
      if (!descriptor) continue;
      if (found && found !== descriptor) return null;
      found = descriptor;
    }
    return found;
  }

  async function confirmLiveRequestOwners(calls, ownerConversation, current = null) {
    const ownerEpoch = epoch;
    const owns = () => alive && epoch === ownerEpoch && conversationId === ownerConversation &&
      CLF_DOM.conversationId() === ownerConversation && (!current || current());
    if (!owns()) return;
    // A Goal/Loop helper page records nothing. Confirming its requests would open an empty
    // "ChatGPT session" for the decision chat, whichever path (Fiber or stream) saw them.
    if (temporaryPlannerPage()) return;
    if (!Array.isArray(calls) || calls.length === 0 || !ownerConversation) return;
    const byRequest = new Map();
    for (const call of calls) {
      if (!call || !call.requestId || byRequest.has(call.requestId)) continue;
      if (requestOwnersConfirmed.get(call.requestId) === ownerConversation) continue;
      const key = `${ownerConversation}\u0000${call.requestId}`;
      if (requestOwnersPending.has(key) || (requestOwnerRetryAt.get(key) || 0) > Date.now()) continue;
      byRequest.set(call.requestId, call);
      requestOwnersPending.add(key);
      traceStage(call.requestId, 'read');
    }
    const batch = [...byRequest.values()];
    if (batch.length === 0) return;
    try {
      const projectInput = desktopProjectInput;
      const pendingWorker = !agent && commandAttempt?.phase === 'dispatching' && commandAttempt.agent && commandAttempt.id
        ? { agent: commandAttempt.agent, commandId: commandAttempt.id }
        : null;
      const reply = await ask({
        type: 'correlate',
        conversationId: ownerConversation,
        calls: batch,
        agent: agent || pendingWorker?.agent || null,
        agentCommandId: agentCommandId || pendingWorker?.commandId || null,
        projectInput
      }, owns);
      if (!owns()) return;
      const data = reply && reply.ok === true && reply.data && typeof reply.data === 'object' ? reply.data : null;
      retireBoundProjectInput(projectInput, data?.projectBound);
      const confirmed = new Set(data && Array.isArray(data.confirmed) ? data.confirmed : []);
      for (const call of batch) {
        const key = `${ownerConversation}\u0000${call.requestId}`;
        // Only an app response proves delivery. The worker accepting a journal entry
        // is queued custody, and an owner ACK still does not prove an MCP call ran.
        if (data?.conversationId === ownerConversation) traceStage(call.requestId, 'sent');
        // Judge each request id on its own read-back. This additionally required
        // `data.complete === true`, which is a *batch* verdict: a single id the app could
        // not place (a sticky conflict, or a call it has not ingested yet) threw away the
        // confirmation of every other id in the same message and re-queued them all.
        if (!data || data.conversationId !== ownerConversation || !confirmed.has(call.requestId)) {
          backOffRequestOwner(key);
          if (data?.conversationId === ownerConversation && Array.isArray(data.conflicts) && data.conflicts.includes(call.requestId))
            pendingStreamOrigins.delete(call.requestId);
          continue;
        }
        requestOwnerRetryAt.delete(key);
        requestOwnerAttempts.delete(key);
        requestOwnersConfirmed.set(call.requestId, ownerConversation);
        pendingStreamOrigins.delete(call.requestId);
        traceStage(call.requestId, 'confirmed');
      }
    } catch {
      for (const call of batch) backOffRequestOwner(`${ownerConversation}\u0000${call.requestId}`);
    } finally {
      for (const call of batch) requestOwnersPending.delete(`${ownerConversation}\u0000${call.requestId}`);
    }
  }
  async function repairFiberReader() {
    const now = Date.now();
    if (!fiberRepairing && now - fiberRepairAt >= 5000) {
      fiberRepairAt = now;
      fiberRepairing = ask({ type: 'repair_fiber' }).finally(() => {
        fiberRepairing = null;
      });
    }
    return fiberRepairing ? await fiberRepairing : null;
  }

  async function refreshFiber(settled = null, presentationOnly = false) {
    // A bound chat can briefly lose its /c/<id> route during React/router churn, and a real
    // navigation to a fresh composer has the exact same pathname until ChatGPT assigns the
    // new conversation id. While that identity is unresolved, fail closed: emitting Fiber
    // evidence under the old id is how the first turn of chat B was durably filed into chat
    // A. A fresh, never-bound composer still scans normally because `conversationId` is null.
    const routeConversation = CLF_DOM.conversationId();
    if (conversationId && routeConversation !== conversationId) return false;
    // The page-context round-trip can settle after ChatGPT navigates this tab. Capture the
    // logical chat before crossing that async boundary so an answer read from chat A can
    // never be emitted under chat B's conversation id.
    const askedEpoch = epoch;
    const askedConversation = conversationId;
    // A page-model scan belongs to the generation that requested it, not to whichever one is
    // current when its asynchronous reply returns. Live 2026-08-31: an old final answered after
    // a follow-up had opened the next generation; reading mutable `generating`/`turnId` below
    // emitted that exact final with no owner. Capture the node + durable id before the await.
    // If the lifecycle moves meanwhile, localGenerationOf() below accepts the claim only while
    // finishGeneration's exact node/signature tombstone still proves the old ownership.
    const requestedTurnId = !settled && generating ? turnId : null;
    const requestedLiveOwner = !settled ? currentGenerationOwner() : null;
    const requestedOwner = settled || requestedLiveOwner;
    let answer = await askFiber();
    if (answer === null) {
      // One missed reply is not proof the helper is gone: a busy main thread can outlive this
      // bounded poll. Keep the last proven state while the worker attempts a repair. Only a
      // completed repair attempt that still cannot round-trip (or an explicit repair failure)
      // downgrades health; otherwise a transient timeout would flicker Overwrite and could
      // falsely complete interim prose through the degraded DOM fallback.
      const repair = await repairFiberReader();
      if (repair && repair.ok === true) answer = await askFiber();
      if (answer === null) {
        if (!alive || epoch !== askedEpoch || conversationId !== askedConversation ||
            (askedConversation && CLF_DOM.conversationId() !== askedConversation)) return false;
        // `unknown_message` is compatibility with an older service worker during extension
        // update. It has not actually tested the helper, so preserve the last proof until the
        // update recovery path installs the matching worker. Every current worker returns a
        // definitive success/failure for repair_fiber.
        if (repair && (repair.ok === true || repair.error !== 'unknown_message')) {
          fiberPresent = false;
          fiberRows = new Map();
          fiberTurns = new Map();
          fiberScanToken = null;
        }
        return false;
      }
    }
    if (epoch !== askedEpoch || conversationId !== askedConversation) return false;
    // The route can move before observe() has had a chance to update our local conversation
    // state. Epoch/conversation checks alone therefore are not enough: in that window they
    // still both say A while the Fiber tree already belongs to B.
    if (askedConversation && CLF_DOM.conversationId() !== askedConversation) return false;
    const concreteConversation = (value) =>
      typeof value === 'string' && /^[0-9a-f-]{8,64}$/i.test(value) ? value : null;
    // Capture the one page turn this document owns before filtering by Fiber's own conversation
    // field. Ownership can be live *or just settled*: a fresh chat may publish the request id,
    // finish, and only then receive its real /c/<id>. The local generation/settled tombstone is
    // exact document evidence, so this one turn may survive that temporary provisional mismatch.
    // Historical turns still get no exception.
    // Resolve it from the DOM node, not from `data-turn-id`: the node is what this document
    // actually owns, and its `data-clf-fiber-turn` stamp names the descriptor exactly even
    // when the virtualized renderer published no page turn id at all. The page-id match
    // stays as the fallback for a scan whose stamps have not been applied yet.
    const exactOwner = requestedLiveOwner && localGenerationOf(requestedLiveOwner.pageTurn) !== requestedLiveOwner.localTurnId
      ? null
      : requestedOwner;
    const ownedPageNode = exactOwner?.pageTurn || null;
    const ownedPageTurnId = exactOwner?.pageTurnId || null;
    const stampedPageTurn = stampedFiberTurn(ownedPageNode, answer.turns, answer.scanToken);
    let ownedPageTurn = stampedPageTurn;
    if (!ownedPageTurn && ownedPageTurnId &&
        CLF_DOM.turns().filter(turn => turn.id === ownedPageTurnId).length === 1) {
      // A page id is only a hint when it is unique on both sides of this scan.
      // An empty new response may have no descriptor yet; with a recycled id,
      // choosing the last match then borrows the previous response's final.
      const candidates = answer.turns.filter(turn => turn.turnId === ownedPageTurnId);
      if (candidates.length === 1) ownedPageTurn = candidates[0];
    }
    // A destination Resume has a second exact owner that is even more fundamental than this
    // document's local generation: the *durably accepted* continuation marker and the answer
    // turn it opened. Resolve and commit that relation before filtering foreign Fiber ids. The
    // replacement route may already be B while the adjacent answer branch still carries the
    // provisional thread ChatGPT used before B was named; filtering first destroys the request
    // id that can join the call to B. A marker-shaped string alone is never authority: the app
    // must accept the exact destination message first, or the provisional answer is discarded.
    const newestUser = [...CLF_DOM.messages()].reverse().find((message) => message.role === 'user');
    const currentContinuationMarker = markedAs(newestUser?.text);
    let committedResumeOwner = null;
    if (currentContinuationMarker?.[1] === 'RESUME') {
      const resumeEntry = markedContinuationTurns(answer.turns).find(
        ([, marked]) => marked.kind === 'RESUME' && marked.token === currentContinuationMarker[2]
      );
      if (resumeEntry) {
        const resumeProof = continuationReconciliationKey(resumeEntry[0], resumeEntry[1], askedConversation);
        // Idle presentation refresh may consume an already committed proof, but it never
        // creates one. Reconciliation can acknowledge/compact continuation custody and is
        // therefore a recorder/control mutation, not presentation identity.
        const reconciliation = presentationOnly ? null : reconcileContinuationMarkers([resumeEntry]);
        if (reconciliation) await reconciliation;
        if (epoch !== askedEpoch || conversationId !== askedConversation) return false;
        if (askedConversation && CLF_DOM.conversationId() !== askedConversation) return false;
        if (reconciledContinuations.get(resumeProof) === 'committed') committedResumeOwner = resumeEntry[1];
      }
    }
    if (committedResumeOwner?.answer) ownedPageTurn = committedResumeOwner.answer;
    if (askedConversation) {
      // Validate ownership per Fiber object, not per scan.
      //
      // Live failure, 2026-08-21: the popup showed the exact request id for every call in this
      // chat, yet all of those calls landed in `Unattributed activity`. readTurnCalls() had in
      // fact read the ids correctly. The loss happened here: one stale React object left mounted
      // from another conversation made this function reject the *entire* Fiber answer, including
      // the current conversation's exact request messages. The recorder then waited its bounded
      // request-id grace period for evidence we had deliberately thrown away and filed the call
      // as unattributed. A reload/navigation artifact was therefore stronger than exact identity.
      //
      // The URL is already pinned across the async round-trip above. A descriptor carrying a
      // different concrete conversation id is individually stale and is discarded, with one
      // narrow exception: an exact turn owner established above — either this document's local
      // generation or the answer to the current server-authored Resume marker — may still carry
      // the fresh chat's provisional client thread. That turn is retained only so
      // confirmLiveRequestOwners() can perform the explicit request-id -> real-route handshake;
      // historical mismatches are still discarded. An absent/non-concrete id keeps the old
      // conservative behaviour. No clock, active-tab or tool-name fallback enters the decision.
      answer = {
        scanToken: answer.scanToken,
        turns: answer.turns.filter((turn) => {
          if (turn?.conversationConflict === true && turn !== ownedPageTurn) return false;
          const pageConversation = concreteConversation(turn.conversationId);
          return !pageConversation || pageConversation === askedConversation || turn === ownedPageTurn;
        }),
        rows: new Map(
          [...answer.rows].filter(([, row]) => {
            const pageConversation = concreteConversation(row.conversationId);
            return !pageConversation || pageConversation === askedConversation;
          })
        )
      };
    }
    // Diagnostics begin only after the scan has passed route/epoch validation and stale
    // cross-conversation objects have been removed. readTurnCalls() is a validator, not proof
    // that an object belongs to this tab: marking `read` while parsing was the reason the popup
    // could show a request id as picked up even though refreshFiber() then discarded it before
    // the app ever saw it.
    const acceptedCalls = answer.turns.flatMap((turn) => turn.calls || []);
    observed.calls = acceptedCalls.length;
    for (const call of acceptedCalls) {
      if (!call.requestId) continue;
      traceStage(call.requestId, 'read');
      traceStage(call.requestId, 'tool', call.tool);
    }
    const helperReturned = fiberPresent !== true;
    fiberPresent = true;
    if (helperReturned) retryAfterHelperReturned();
    fiberRows = answer.rows;
    fiberScanToken = answer.scanToken;
    const previousFiberTurns = [...fiberTurns.values()];
    fiberTurns = new Map();
    // DOM still owns the visible send boundary. The provider model owns text when
    // the native renderer has transformed it; the DOM pass evaluates authoredNow
    // independently of transcript deduplication, so this cannot consume turn_start.
    const renderedUserTexts = new Map(
      CLF_DOM.messages()
        .filter((message) => message.role === 'user' && message.id)
        .map((message) => [message.id, message.text])
    );
    for (const turn of answer.turns) {
      if (fiberTurns.has(turn.index)) fiberTurns.set(turn.index, null);
      else fiberTurns.set(turn.index, turn);
    }
    for (const [index, value] of fiberTurns) if (value === null) fiberTurns.delete(index);
    // Apply the current live response's presentation before journal writes yield.
    // Historical scans keep their caller's coalesced paint/viewport boundary;
    // they must not repaint another response halfway through feed restoration.
    if (requestedLiveOwner && generating && requestedLiveOwner.localTurnId === turnId) renderStreams();
    // An idle virtualized-history mount needs exact native placement, not a second recorder
    // observation. A previously recorded request id can resolve settledTurnOwner() and make an
    // old final look activeNow/Goal-eligible even though no generation is open. Stop after the
    // same route/epoch-validated Fiber snapshot has updated presentation identity.
    if (presentationOnly) return true;
    CLF_DOM.presentUserPrompts?.(message => userMessageSource(message)?.text ?? null);
    for (const check of pageViewChecks) void check();
    completeDesktopDecision();
    const markedTurns = markedContinuationTurns();
    const continuationReconciliation = reconcileContinuationMarkers(markedTurns);
    if (continuationReconciliation) await continuationReconciliation;
    if (epoch !== askedEpoch || conversationId !== askedConversation) return false;
    // Fiber names turns with ChatGPT's page `data-turn-id`, which the live page reuses. The
    // recorder, deliberately, names the live generation with our durable local `g-...` id.
    // Never write the recycled page id into recorder evidence as though it were that durable
    // identity. Only the *newest* Fiber turn matching the assistant section this local
    // generation is currently bound to may inherit `turnId`; historical/reused matches still
    // prove the conversation made the call, but carry no durable turn id.
    const activeLocalTurnId = exactOwner?.localTurnId || null;
    // For local chronology, map the generation to the adjacent continuation answer too. Unlike
    // request identity above this still requires a real local turn id: even a committed Resume
    // proves which chat made a request, not that this document successfully journalled turn_start.
    if (activeLocalTurnId && currentContinuationMarker && markedTurns.length > 0) {
      const markedOwner = markedTurns.find(
        ([, marked]) =>
          marked.kind === currentContinuationMarker[1] && marked.token === currentContinuationMarker[2]
      )?.[1];
      if (markedOwner?.answer) ownedPageTurn = markedOwner.answer;
    }
    const activeTurnIndex =
      ownedPageTurn && activeLocalTurnId ? answer.turns.indexOf(ownedPageTurn) : -1;
    if (askedConversation) {
      // Ownership evidence is no longer gated on `activeTurnIndex`.
      //
      // Live failure, 2026-08-21: `activeTurnIndex` required a non-null page turn id, so on
      // a virtualized render it stayed -1 for the whole conversation and this handshake —
      // the only path that puts a request id into the app's durable correlation registry —
      // simply never ran. Every call in the chat then fell to `Unattributed activity`.
      //
      // The handshake's own safety does not come from the local turn binding; it comes from
      // `ownerConversation` being this document's pinned concrete route and from the app
      // reading the exact pair back. So confirm every call whose Fiber descriptor names
      // exactly this conversation, plus the one turn this document owns (which may still
      // carry a fresh chat's provisional client thread). A descriptor naming a *different*
      // concrete conversation is still never promoted. One batched message per scan.
      //
      // Both views of the turn feed it: the labelled connector rows, and the bare
      // `metadata.request_id` sightings that have no row yet. The tool name is not part of
      // the join — the app maps request id -> conversation and nothing else — so requiring
      // one only delayed the mapping until ChatGPT's safety check released the `api_tool`
      // message, which is precisely the window the app spends deciding the call is
      // unattributed. Labelled rows go first so the id carries its tool when both exist.
      const ownerCalls = [];
      const ownerSeen = new Set();
      for (const source of ['calls', 'requests']) {
        for (const turn of answer.turns) {
          const pageConversation = concreteConversation(turn.conversationId);
          if (turn !== ownedPageTurn && pageConversation !== askedConversation) continue;
          for (const call of turn[source] || []) {
            if (!call || !call.requestId || ownerSeen.has(call.requestId)) continue;
            ownerSeen.add(call.requestId);
            ownerCalls.push(call);
          }
        }
      }
      const ownerConfirmation = confirmLiveRequestOwners(ownerCalls, askedConversation);
      // `ownedPageTurn` has one deliberately narrow exception to the ordinary conversation
      // filter: on a fresh chat, the real /c/<id> can exist while that live turn's React branch
      // still carries a provisional client thread id. The explicit /correlations handshake is
      // what distinguishes that harmless race from a stale Fiber object belonging to another
      // chat. Do not let the ordinary fire-and-forget tool_evidence path race ahead of that
      // verdict: it would re-assert the URL conversation, bypass a rejected handshake and turn
      // an already-proven request owner into a sticky conflict.
      const ownedPageConversation = ownedPageTurn ? concreteConversation(ownedPageTurn.conversationId) : null;
      if (ownedPageTurn && (ownedPageTurn.requestOwnerRequired ||
          ownedPageConversation && ownedPageConversation !== askedConversation)) {
        await ownerConfirmation;
        // The ownership read-back added a new async boundary to this scan. Re-prove the same
        // document/route before any observation from the pre-await Fiber frame can be emitted.
        if (epoch !== askedEpoch || conversationId !== askedConversation) return;
        if (CLF_DOM.conversationId() !== askedConversation) return;
      }
    }
    // A terminal message can finish the local turn before ChatGPT removes a stale Stop
    // control. While that latch is active, observe() keeps Fiber probing the newest visible
    // page turn. If Retry/Regenerate produces a newer public website message, the descriptor's
    // endMessageId changes (or becomes null) and the old terminal object no longer blocks a
    // genuine new generation. Exact page-model identity only; no timer/DOM-position guess.
    if (!generating && settled?.terminalProbe && ownedPageTurn) {
      if (ownedPageTurn.endMessageId !== settled.terminalProbe) {
        fiberTerminalMessageId = null;
      }
    }
    for (let index = 0; index < answer.turns.length; index++) {
      const turn = answer.turns[index];
      // Every connector result row's ids, ours or not, once per request id. The app learns only
      // from request ids it served itself, so a foreign row teaches nothing.
      const newSightings = (turn.sightings || []).filter(sighting => !sightingsReported.has(sighting.requestId));
      if (newSightings.length) {
        if (sightingsReported.size > 2000) sightingsReported.clear();
        for (const sighting of newSightings) sightingsReported.add(sighting.requestId);
        emit({ kind: 'app_sightings', apps: newSightings });
      }
      const pageConversation = concreteConversation(turn.conversationId);
      const provisionalOwnedTurn = turn.requestOwnerRequired || Boolean(
        turn === ownedPageTurn &&
        askedConversation &&
        pageConversation &&
        pageConversation !== askedConversation
      );
      // Calls this document had not seen before, or that got their result: the only calls that
      // are progress. A known call drawn again with another request id or owner is reported
      // again, but counting it kept every repair refused while ChatGPT's stream was gone (#1787).
      const advanced = [];
      const callRequests = new Set((turn.calls || []).map((call) => call?.requestId).filter(Boolean));
      const candidates = index === activeTurnIndex && activeLocalTurnId
        ? [...turn.calls, ...(turn.requests || []).filter((req) => req?.requestId && !callRequests.has(req.requestId))]
        : turn.calls;
      const fresh = candidates.filter((call) => {
        // A mismatched owned turn is admissible only as a provisional-first-turn candidate.
        // Its request id must have survived the app's explicit owner read-back before the
        // transcript channel may repeat that evidence. A rejected/stale id is simply omitted;
        // the already-proven owner remains authoritative and no sticky conflict is manufactured.
        if (
          provisionalOwnedTurn &&
          (!call.requestId || requestOwnersConfirmed.get(call.requestId) !== askedConversation)
        ) return false;
        const owner = index === activeTurnIndex ? activeLocalTurnId || '' : '';
        const key = call.tool ? call.messageId : `request:${call.requestId}`;
        const signature = `${call.tool || ''}\u0000${call.requestId || ''}\u0000${call.answered ? '1' : '0'}\u0000${owner}`;
        const previous = callsReported.get(key);
        if (previous?.signature === signature) return false;
        if (call.tool && (previous === undefined || (call.answered && !previous.answered))) advanced.push(call);
        callsReported.set(key, { signature, answered: Boolean(call.answered) });
        return true;
      });
      if (fresh.length > 0) {
        // Same rule as the turn's messages below: an adopted document's first view of the turn is
        // history, not new work. After a reload every existing call is new to this document, and
        // counting them made each repair look overtaken by progress, so Goal pickups reloaded the
        // chat again and again (#1086). A call is progress once this document already knew the turn.
        const knownTurn = previousFiberTurns.some(previous => previous.conversationId === turn.conversationId &&
          ((previous.turnId && previous.turnId === turn.turnId) ||
            (previous.calls || []).some(seen => turn.calls.some(call => call.messageId === seen.messageId))));
        const witnessedSend = Boolean(newestUser?.id && openedUserMessageId === newestUser.id);
        if (advanced.length && generating && index === activeTurnIndex && (knownTurn || witnessedSend)) noteTurnProgress(turnId, 'page-call');
        for (let offset = 0; offset < fresh.length; offset += 200) {
          emit({
            kind: 'tool_evidence',
            ...(index === activeTurnIndex ? { turnId: activeLocalTurnId } : {}),
            ...(turn.conversationId && !(
              turn === ownedPageTurn &&
              askedConversation &&
              concreteConversation(turn.conversationId) &&
              concreteConversation(turn.conversationId) !== askedConversation
            ) ? { fiberConversationId: turn.conversationId } : {}),
            calls: fresh.slice(offset, offset + 200)
          });
        }
      }
    }
    // What the settle window is waiting for, decided from the scan itself rather than from a
    // timer: a connector request the page model has not yet stamped with its request id. When
    // every visible call has one there is nothing left to re-read, so the window closes now
    // and an ordinary turn costs no scans at all after it ends.
    if (fiberSettleUntil > Date.now()) {
      const awaitingRequestId = answer.turns.some((turn) =>
        (turn.calls || []).some((call) => !call.requestId)
      );
      const awaitingOwner = answer.turns.some((turn) =>
        (turn.calls || []).some((call) =>
          call && call.requestId && (!askedConversation || requestOwnersConfirmed.get(call.requestId) !== askedConversation)
        )
      );
      if (!awaitingRequestId && !awaitingOwner) fiberSettleUntil = 0;
    }
    // Assistant prose and ChatGPT-native thinking/activity are one interleaved page-model
    // stream. Fiber validates them separately, but each item carries its original model
    // ordinal so we can restore the exact order before recording. Keeping two independent
    // loops here was the first-interim corruption: a scan that discovered a thinking headline
    // and the paragraph after it always journalled the paragraph first.
    // Resolve settled-turn ownership across the whole scan before using any of it.
    //
    // `settledTurnOwner` claims a page turn for the local turn that recorded its request
    // id, which is exact only while an id names one request. ChatGPT reuses a single
    // `request_id` across the retries within a turn — live 2026-08-21, session
    // `2026-01-01-00000022` had one id on three calls and a second on two — so after a
    // Retry several distinct page turns resolve to the same local turn, every one of them
    // emits its prose under that id, and the app paints one answer twice.
    //
    // A local turn can own exactly one page turn. When more than one claims it, none of
    // them is proven, so all of them drop to unowned — the same fail-closed answer
    // `settledTurnOwner` already gives for an ambiguous id. The live generation's own
    // binding is authoritative and is seeded first, so a settled turn can never take a
    // turn id out from under the turn currently being written.
    //
    // The seed is not conditional on that binding being *resolvable*. Live 2026-08-31,
    // session `2026-01-01-00000023`: ChatGPT held a tool-heavy turn's whole output back and
    // released it in one burst at 12:00:41, while generation `…-0-3` was live and
    // `ownedPageTurn` unresolved. `activeTurnIndex` was therefore -1, the seed was skipped,
    // and a historical section — carrying prose authored at 11:28:07, two minutes before
    // `…-0-3` even started — claimed `…-0-3` unopposed through a reused request id. Its two
    // messages were journalled under a turn that had not begun when they were written, which
    // merges two responses into one group and paints both of them into the first section.
    // An unresolved live binding is not evidence that the live turn owns nothing; it is
    // exactly the case where a settled claim on that id cannot be proven.
    /** Emits `turn_messages` when a settled complete turn or 2-scan absence drops a prior streaming message. */
    function reconcileDiscardedStreamingMessages(turn, index, localOwner, scanToken) {
      const currentConversation = CLF_DOM.conversationId();
      if (
        !localOwner ||
        turn.messagesComplete !== true ||
        turn.conversationConflict ||
        !turn.conversationId ||
        (currentConversation && turn.conversationId !== currentConversation) ||
        steeredTurns.size > 0 ||
        steeredTurns.has(localOwner)
      ) return;
      if (scanToken && turnLastScanToken.get(localOwner) === scanToken) return;
      if (scanToken) {
        turnLastScanToken.delete(localOwner);
        turnLastScanToken.set(localOwner, scanToken);
      }
      const presentIdSet = new Set();
      const presentIds = [];
      for (const message of turn.messages || []) {
        if (message.role !== 'assistant') continue;
        for (const id of [message.messageId, message.rawMessageId]) {
          if (!id || presentIdSet.has(id)) continue;
          if (presentIds.length >= 400) return;
          presentIdSet.add(id);
          presentIds.push(id);
        }
      }
      const heldForApproval = generating &&
        (index === activeTurnIndex || (activeTurnIndex < 0 && index === answer.turns.length - 1)) &&
        approvalHolding();
      const settled = Boolean(!heldForApproval && (turn.endMessageId || turn.terminalWithoutFinal));
      const streamingNow = new Set();
      for (const message of turn.messages || []) {
        if (message.role !== 'assistant') continue;
        const isTerminal = Boolean(
          turn.endMessageId && !heldForApproval &&
          (message.rawMessageId === turn.endMessageId || message.messageId === turn.endMessageId)
        );
        if (!isTerminal) {
          for (const id of [message.messageId, message.rawMessageId]) {
            if (id) streamingNow.add(id);
          }
        }
      }
      let tracked = turnStreamingIds.get(localOwner);
      let droppedConfirmed = false;
      const unconfirmedMissingIds = [];
      if (tracked) {
        for (const priorId of [...tracked]) {
          const missingKey = `${localOwner}\u0000${priorId}`;
          if (presentIdSet.has(priorId)) {
            turnMissingStreaming.delete(missingKey);
            continue;
          }
          const missingScans = (turnMissingStreaming.get(missingKey) || 0) + 1;
          if (missingScans >= 2) {
            droppedConfirmed = true;
            tracked.delete(priorId);
            turnMissingStreaming.delete(missingKey);
            messagesReported.delete(priorId);
          } else {
            turnMissingStreaming.set(missingKey, missingScans);
            unconfirmedMissingIds.push(priorId);
          }
        }
      }
      if (settled) {
        if (tracked) {
          for (const priorId of tracked) {
            if (!presentIdSet.has(priorId)) messagesReported.delete(priorId);
          }
        }
        turnStreamingIds.delete(localOwner);
        for (const missingKey of [...turnMissingStreaming.keys()]) {
          if (missingKey.startsWith(`${localOwner}\u0000`)) turnMissingStreaming.delete(missingKey);
        }
      } else if (streamingNow.size > 0 || tracked) {
        if (!tracked) {
          tracked = new Set();
          turnStreamingIds.set(localOwner, tracked);
        }
        for (const id of streamingNow) tracked.add(id);
        turnStreamingIds.delete(localOwner);
        turnStreamingIds.set(localOwner, tracked);
      }
      const snapshotIds = settled ? presentIds : [...presentIds];
      if (!settled && droppedConfirmed) {
        for (const missingId of unconfirmedMissingIds) {
          if (presentIdSet.has(missingId)) continue;
          if (snapshotIds.length >= 400) return;
          snapshotIds.push(missingId);
        }
      }
      const currentMembershipSignature = `0\u0001${presentIds.join('\u0000')}`;
      if (!settled && !droppedConfirmed) {
        const lastReported = turnMessagesReported.get(localOwner);
        if (lastReported !== undefined && lastReported !== currentMembershipSignature) {
          turnMessagesReported.delete(localOwner);
        }
        return;
      }
      const signature = `${settled ? '1' : '0'}\u0001${snapshotIds.join('\u0000')}`;
      if (turnMessagesReported.get(localOwner) === signature) return;
      turnMessagesReported.delete(localOwner);
      turnMessagesReported.set(localOwner, signature);
      emit({
        kind: 'turn_messages',
        turnId: localOwner,
        messageIds: snapshotIds,
        docId: RUN_ID,
        docSeq: ++observationSeq,
        ...(settled ? { settled: true } : {})
      });
    }
    const settledOwners = new Map();
    const ownerClaims = new Map();
    if (activeLocalTurnId) ownerClaims.set(activeLocalTurnId, 1);
    for (let index = 0; index < answer.turns.length; index++) {
      if (index === activeTurnIndex) continue;
      const owner = settledTurnOwner(answer.turns[index]);
      if (!owner) continue;
      settledOwners.set(answer.turns[index], owner);
      ownerClaims.set(owner, (ownerClaims.get(owner) || 0) + 1);
    }
    for (const [turn, owner] of settledOwners) {
      if ((ownerClaims.get(owner) || 0) > 1) settledOwners.delete(turn);
    }
    const activeClosingTurn = activeTurnIndex >= 0 && activeLocalTurnId === turnId
      ? answer.turns[activeTurnIndex]
      : null;
    const sameLiveGeneration = generating && requestedTurnId && requestedTurnId === turnId;
    if (sameLiveGeneration && requestedLiveOwner && activeClosingTurn && activeClosingTurn === stampedPageTurn &&
        !settledFinals.has(activeClosingTurn.endMessageId) && activeClosingTurn.conversationConflict !== true) {
      const calls = new Map(activeClosingTurn.calls.filter(call => call.requestId).map(call => [call.messageId, call.requestId]));
      if (calls.size) liveFiberClosingProof = { turnId, calls };
    }
    // A remounted section can lose its DOM binding. A unique settled request owner then
    // needs a native call message we saw on the live section, since retries can reuse request ids.
    const closingCalls = sameLiveGeneration && liveFiberClosingProof?.turnId === turnId
      ? liveFiberClosingProof.calls : null;
    const settledClosingMatches = !activeClosingTurn && closingCalls
      ? [...settledOwners.entries()]
          .filter(([candidate, owner]) => owner === turnId && candidate.endMessageId && candidate.conversationConflict !== true &&
            candidate.calls.some(call => call.requestId && closingCalls.get(call.messageId) === call.requestId))
          .map(([candidate]) => candidate)
      : [];
    const settledClosingTurn = settledClosingMatches.length === 1 ? settledClosingMatches[0] : null;
    for (let index = 0; index < answer.turns.length; index++) {
      const turn = answer.turns[index];
      const settledOwner = settledOwners.get(turn);
      // The recorder can also recover a turn's end from an owned final. Keep an unproven
      // final in history so it cannot complete the live generation through the recorder.
      const unprovenLiveFinal = generating && turn.endMessageId && settledOwner === turnId && turn !== settledClosingTurn;
      const localOwner = index === activeTurnIndex ? activeLocalTurnId : unprovenLiveFinal ? null : settledOwner || null;
      // An adopted document's first complete view is a history baseline. Seeing
      // already-written rows after reload is not newly authored work. Subsequent
      // changes use this same retained Fiber snapshot; a witnessed local Send
      // already owns fresh publication from its first response.
      const messageIds = new Set([...(turn.messages || []), ...(turn.activities || [])].map(item => item.messageId));
      const previousTurn = previousFiberTurns.filter(previous => previous.conversationId === turn.conversationId &&
        ((previous.turnId && previous.turnId === turn.turnId) ||
          [...(previous.messages || []), ...(previous.activities || [])].some(item => messageIds.has(item.messageId))));
      const freshPublication = Boolean(newestUser?.id && openedUserMessageId === newestUser.id) || previousTurn.length === 1;
      const items = [];
      let serial = 0;
      for (const message of turn.messages || []) {
        items.push({
          type: 'message',
          value: message,
          order: Number.isInteger(message.order) ? message.order : FIBER_MAX_MESSAGES + serial,
          serial: serial++
        });
      }
      for (const activity of turn.activities || []) {
        items.push({
          type: 'activity',
          value: activity,
          order: Number.isInteger(activity.order) ? activity.order : FIBER_MAX_MESSAGES * 2 + serial,
          serial: serial++
        });
      }
      for (const image of turn.images || []) {
        items.push({
          type: 'image',
          value: image,
          order: Number.isInteger(image.order) ? image.order : FIBER_MAX_MESSAGES + serial,
          partOrder: Number.isInteger(image.partOrder) ? image.partOrder : 0,
          serial: serial++
        });
      }
      items.sort((left, right) => left.order - right.order || (left.partOrder || 0) - (right.partOrder || 0) || left.serial - right.serial);

      for (const item of items) {
        if (item.type === 'image') {
          const image = item.value;
          const key = nativeImageKey(image);
          const prior = nativeImagesReported.get(key);
          const steeredTransition = Boolean(localOwner && localOwner === turnId && prior?.owner && steeredTurns.has(prior.owner));
          const ownerConflict = Boolean(prior?.conflicted || (localOwner && prior?.owner && prior.owner !== localOwner && !steeredTransition));
          const owner = ownerConflict ? '' : localOwner || prior?.owner || '';
          const historical = !owner && image.createTime;
          const observation = {
            ...(owner ? { turnId: owner } : {}),
            ...(historical ? { time: image.createTime, authoredTime: true } : {})
          };
          const signature = `${owner}\u0000${image.providerRole}\u0000${image.providerChannel || ''}\u0000${image.providerStatus || ''}\u0000${image.width || ''}\u0000${image.height || ''}`;
          if (prior?.signature !== signature) {
            nativeImagesReported.delete(key);
            nativeImagesReported.set(key, { signature, owner, conflicted: ownerConflict });
            emit({ ...observation, kind: 'native_image', messageId: image.messageId,
              providerAssetId: image.assetId, providerRole: image.providerRole,
              ...(image.providerChannel ? { providerChannel: image.providerChannel } : {}),
              ...(image.providerStatus ? { providerStatus: image.providerStatus } : {}),
              ...(image.width ? { width: image.width } : {}), ...(image.height ? { height: image.height } : {}),
              previewStatus: 'pending' });
          } else {
            // LRU touch. The bounded cache can then discard rows outside the currently
            // scanned history without repeatedly reminting visible metadata.
            nativeImagesReported.delete(key); nativeImagesReported.set(key, prior);
          }
          // Each tuple captures independently. The helper itself fences route/epoch and exact
          // current Fiber ownership after every await, so one slow image cannot overwrite another.
          if (image.providerStatus === 'finished_successfully') queueNativeImageCapture(image, observation);
          continue;
        }
        if (item.type === 'activity') {
          const activity = item.value;
          const owner = localOwner || '';
          const signature = `${activity.label}\u0000${owner}`;
          const previous = pageToolsReported.get(activity.messageId);
          if (previous === signature) continue;
          pageToolsReported.set(activity.messageId, signature);
          if (owner && previous === undefined && freshPublication) noteTurnProgress(owner, 'page-step');
          emit({
            kind: 'page_tool',
            text: activity.label,
            messageId: activity.messageId,
            activeNow: generating && owner === turnId && previous === undefined && freshPublication,
            turnId: localOwner || undefined
          });
          continue;
        }

        const message = item.value;
        if (message.role === 'user') {
          // The DOM pass reports a question the page shows as written, but not where it sits in
          // ChatGPT's message tree (#365): only this report carries that, so a question whose place
          // is not reported yet goes out from here too. The occurrence key below keeps it once.
          if (!message.createTime && !message.attachments?.length && renderedUserTexts.get(message.messageId) === message.rawText &&
            !message.parentId) continue;
          const sentModel = sendModels.get(message.messageId);
          // The model is part of the occurrence, so a send-model report that lands after the
          // first sighting re-emits the same message with it.
          // The tree place is part of the occurrence too: ChatGPT shows its versions control only
          // once a second version exists, so an edit re-emits the question it replaced.
          const key = occurrenceKey(message.messageId, message.rawText + (message.attachments?.length ? JSON.stringify(message.attachments) : '') +
            (sentModel ? `\u0000${sentModel}` : '') + (message.parentId ? `\u0000${message.parentId}:${message.parentExact === true}` : ''));
          if (message.createTime) {
            if (userAuthoredTimesReported.get(key) === message.createTime) continue;
            userAuthoredTimesReported.set(key, message.createTime);
            markSeen(key);
          } else {
            if (seenMessages.has(key)) continue;
            markSeen(key);
          }
          emit({
            kind: 'user_message',
            messageId: message.messageId,
            text: shownUserText(message.rawText, message.markdown === true, renderedUserTexts.get(message.messageId)),
            ...(message.attachments?.length ? { attachments: message.attachments } : {}),
            ...(sentModel ? { model: sentModel } : {}),
            ...(message.parentId ? { parentId: message.parentId, parentExact: message.parentExact === true } : {}),
            ...(message.createTime ? { time: message.createTime, authoredTime: true, authoredAt: message.createTime } : {})
          });
          reportedUserMessages.delete(message.messageId);
          reportedUserMessages.set(message.messageId, { text: shownUserText(message.rawText, message.markdown === true, renderedUserTexts.get(message.messageId)), createTime: message.createTime || null,
            conversationId: CLF_DOM.conversationId(), model: sentModel || null });
          if (reportedUserMessages.size > 256) reportedUserMessages.delete(reportedUserMessages.keys().next().value);
          continue;
        }
        // `endMessageId` identifies the one public assistant message that actually ended the
        // turn. Earlier public updates remain partial even after the turn later completes;
        // upgrading every message in a completed turn to `final:true` made interim prose look
        // like a sequence of finished answers and could let recovery treat the wrong one as
        // completion evidence.
        const terminalMessageId = turn.endMessageId;
        // The running turn's last message is not final while ChatGPT's approval card waits: the
        // recorder would close the turn on it, and the turn goes on once the person answers (#1977,
        // CodeRabbit on #1992). The message's state is part of its signature, so the refresh after
        // the card goes publishes it as final.
        // The running turn, or the last one while its owner is not resolved yet (as liveAssistant below).
        const heldForApproval = generating && (index === activeTurnIndex || (activeTurnIndex < 0 && index === answer.turns.length - 1)) &&
          approvalHolding();
        const exactTerminal = Boolean(
          terminalMessageId && !heldForApproval &&
            (message.rawMessageId === terminalMessageId || message.messageId === terminalMessageId)
        );
        const state = terminalMessageId
          ? exactTerminal
            ? 'final'
            : 'streaming'
          : 'streaming';
        // The transcript is independent of MCP correlation and must be durable as soon as
        // ChatGPT exposes a public message id. A thought parent is a stronger logical anchor
        // when available, but it is not permission to record: waiting for it dropped the
        // first visible interim whenever ChatGPT replaced that native row with a tool block
        // before the parent became observable. Raw website ids therefore remain valid
        // canonical ids until/if Fiber can provide the stronger parent identity.
        // Ownership is part of the observation. A Fiber message can become visible a scan
        // before generationTurn() can bind the React section; if byte-identical content alone
        // were the dedupe key, that first unowned snapshot permanently prevented the later
        // exact local turn id from reaching the recorder. The recorder upsert is expressly
        // able to promote the same canonical message when stronger ownership arrives.
        const priorMessage = messagesReported.get(message.messageId);
        const steeredTransition = Boolean(
          localOwner && localOwner === turnId && priorMessage?.owner && steeredTurns.has(priorMessage.owner)
        );
        const ownerConflict = Boolean(
          priorMessage?.conflicted || (localOwner && priorMessage?.owner && priorMessage.owner !== localOwner && !steeredTransition)
        );
        let owner = ownerConflict ? '' : localOwner || (priorMessage && priorMessage.owner) || '';
        // Ownership may strengthen after an earlier scan saw the message before its DOM turn
        // was bound. It may never weaken merely because a concurrent later scan has no local
        // claim: that was the 2026-08-31 final-without-turnId race. A contradictory positive
        // claim is different and fails closed instead of choosing either generation.
        const signature =
          `${state}\u0000${message.rawText}\u0000${message.renderedHtml}\u0000${owner}` +
          `\u0000${message.createTime || ''}\u0000${message.rawMessageId || ''}\u0000${message.resolvedModel || ''}` +
          `\u0000${message.references ? JSON.stringify(message.references) : ''}`;
        if (priorMessage?.signature === signature) continue;
        messagesReported.set(message.messageId, { signature, owner, conflicted: ownerConflict, text: message.rawText });
        if (state === 'streaming' && owner && priorMessage?.text !== message.rawText && freshPublication) noteTurnProgress(owner, 'page-text');
        const liveAssistant = !unprovenLiveFinal && (
          Boolean(localOwner) ||
          (generating && (index === activeTurnIndex || (activeTurnIndex < 0 && index === answer.turns.length - 1))));
        emit({
          kind: 'assistant_message',
          messageId: message.messageId,
          providerMessageId: message.rawMessageId,
          docId: RUN_ID,
          docSeq: ++observationSeq,
          ...(message.resolvedModel ? { resolvedModel: message.resolvedModel } : {}),
          ...(message.references ? { references: message.references } : {}),
          ...(message.createTime ? { authoredAt: message.createTime } : {}),
          turnId: localOwner || undefined,
          text: message.rawText,
          renderedHtml: message.renderedHtml,
          // create_time is stamped by ChatGPT's server clock while turn/tool events use the
          // machine clock. They are not guaranteed to agree: the live 2026-08-25 turn recorded
          // this response 14 seconds before the user message that caused it. For a current or
          // locally-owned turn, first observation is the comparable clock. Historical backfill
          // has no local turn anchor, so it keeps authored create_time instead.
          ...(!liveAssistant && message.createTime ? { time: message.createTime, authoredTime: true } : {}),
          ...(liveAssistant && (state === 'final' || (freshPublication && priorMessage?.text !== message.rawText)) ? { activeNow: true } : {}),
          state,
          final: state === 'final',
          ...(state === 'final' && localOwner && goalTerminalCandidate('completed', localOwner, markedTurns.some(([, marked]) =>
              marked.kind === 'HANDOFF' && marked.answer === turn))
            ? { goalEligible: true }
            : {})
        });
        if (state === 'final' && localOwner && notePresentation(message.messageId, message.rawText)) {
          // The page has produced a newer exact revision than the app-owned renderer can
          // possibly hold. Reuse the one activity scheduler and bring its next pass forward;
          // the exact feed acknowledgement below releases this obligation, and its own deadline
          // ends it either way. Re-observing a revision already offered arms nothing.
          expediteActivityPull();
        }
      }
      reconcileDiscardedStreamingMessages(turn, index, localOwner, answer.scanToken);
      // The provider's outline of this turn's rounds, for the timeline only. It needs a local turn
      // to be filed under, so an unowned historical section sends none; an unchanged outline sends
      // nothing, and a settled turn read after a reload refreshes the outline its recaps came late to.
      if (localOwner && turn.trace) {
        if (index === activeTurnIndex && generating) {
          const now = Date.now();
          for (const item of turn.trace) {
            if (item.kind !== 'call' || item.at) continue;
            item.at = now;
            traceCallsSeen.set(item.id, now);
          }
          while (traceCallsSeen.size > 2000) traceCallsSeen.delete(traceCallsSeen.keys().next().value);
        }
        const signature = JSON.stringify(turn.trace);
        if (tracesReported.get(localOwner) !== signature) {
          tracesReported.delete(localOwner);
          tracesReported.set(localOwner, signature);
          emit({ kind: 'turn_trace', turnId: localOwner, trace: turn.trace, ...(turn.question ? { question: turn.question } : {}) });
        }
      }
    }
    // ChatGPT's own message model is stronger completion evidence than the renderer's Stop
    // button. If the final assistant message says `end_turn:true`, close the exact local
    // generation even if a stale Stop control remains mounted. Final message/activity
    // revisions above have already been emitted, so do not trigger a second Fiber final pass.
    for (const seen of answer.turns) if (seen?.endMessageId) knownFinals.add(seen.endMessageId);
    for (const bounded of [knownFinals, settledFinals]) {
      while (bounded.size > 2000) bounded.delete(bounded.values().next().value);
    }
    const closingTurn = activeClosingTurn || settledClosingTurn;
    if (
      generating &&
      closingTurn?.endMessageId &&
      !settledFinals.has(closingTurn.endMessageId) &&
      // A turn waiting on ChatGPT's approval card is not over, whatever its last message says
      // (#1977), nor in the moment after it is answered; a refresh after that reads the final again.
      !approvalHolding()
    ) {
      const ended = activeClosingTurn
        ? generationTurn()
        : CLF_DOM.turns().find(nodeTurn => fiberTurnFor(nodeTurn) === closingTurn) || null;
      if (ended || settledClosingTurn) {
        fiberTerminalMessageId = closingTurn.endMessageId;
        settledFinals.add(fiberTerminalMessageId);
        // Native completion resolves transport uncertainty even when its old
        // banner remains mounted; explicit user stop still wins in endOutcome.
        const local = endOutcome(ended, true);
        // A later exact native final also supersedes the stale Thinking failed header.
        finishGeneration(ended, local.outcome === 'unknown' || local.reason === 'thinking_failed'
          ? { outcome: 'completed' } : local, false);
        notifyCommandReadiness();
      }
    }
    // agents finish ends broker work, not ChatGPT's response. A tool-only
    // worker can close without a final message only when the same native
    // exchange is complete and the composer and local work have settled.
    const toolOnlyTurn = answer.turns[activeTurnIndex];
    if (
      generating && turnId && activeLocalTurnId === turnId && bootstrap === 'worker' &&
      askedConversation && CLF_DOM.conversationId() === askedConversation &&
      toolOnlyTurn?.conversationId === askedConversation && !toolOnlyTurn.conversationConflict &&
      toolOnlyTurn.terminalWithoutFinal && openedUserMessageId &&
      toolOnlyTurn.question === openedUserMessageId &&
      CLF_DOM.messages().findLast(message => message.role === 'user')?.id === openedUserMessageId &&
      !stopRequestedAt && !CLF_DOM.generating() && !CLF_DOM.stopButton?.() && !approvalHolding() &&
      pendingTools === 0 && !nativeBusy && !goalBusy && !job?.busy
    ) {
      let lastCall = null;
      for (const call of streamBySeq.values()) {
        if (call.kind === 'tool_call' && call.turnId === turnId && (!lastCall || call.seq > lastCall.seq)) lastCall = call;
      }
      const ended = lastCall?.tool === 'agents' && lastCall.endsActivity === true && lastCall.outcome === 'ok'
        ? generationTurn() : null;
      if (ended && fiberTurnFor(ended) === toolOnlyTurn) {
        const result = endOutcome(ended, true);
        finishGeneration(ended, result.outcome === 'unknown' || result.outcome === 'stalled'
          ? { outcome: 'completed' } : result, false);
        notifyCommandReadiness();
      }
    }
    if (callsReported.size > 4000) callsReported.clear();
    if (messagesReported.size > 4000) messagesReported.clear();
    if (pageToolsReported.size > 4000) pageToolsReported.clear();
    while (tracesReported.size > 64) tracesReported.delete(tracesReported.keys().next().value);
    while (turnStreamingIds.size > 64) {
      const oldestTurn = turnStreamingIds.keys().next().value;
      turnStreamingIds.delete(oldestTurn);
      for (const key of [...turnMissingStreaming.keys()]) {
        if (key.startsWith(`${oldestTurn}\u0000`)) turnMissingStreaming.delete(key);
      }
    }
    while (turnLastScanToken.size > 64) turnLastScanToken.delete(turnLastScanToken.keys().next().value);
    while (turnMessagesReported.size > 64) turnMessagesReported.delete(turnMessagesReported.keys().next().value);
    if (nativeImagesReported.size > 2000) {
      for (const key of nativeImagesReported.keys()) {
        nativeImagesReported.delete(key);
        if (nativeImagesReported.size <= 1500) break;
      }
    }
    if (nativeImageCaptures.size > 2000) {
      for (const [key, state] of nativeImageCaptures) {
        if (state?.status === 'pending' || nativeImageCaptureQueue.has(key)) continue;
        nativeImageCaptures.delete(key);
        if (nativeImageCaptures.size <= 1500) break;
      }
    }
    if (userAuthoredTimesReported.size > 4000) userAuthoredTimesReported.clear();
    // observe() starts this asynchronous scan before its own flush. A final Fiber reply may
    // therefore be the last producer after that flush has already finished. Transfer its
    // canonical revisions now instead of waiting for visibilitychange or the next timer.
    void flush();
    return true;
  }

  /** What the page says about this block, or null. */
  function fiberFor(block) {
    if (!fiberPresent) return null;
    const ref = CLF_DOM.fiberRef(block);
    if (!ref || ref.scanToken !== fiberScanToken) return null;
    return fiberRows.get(ref.index) || null;
  }

  /**
   * The Fiber turn descriptor attached to this rendered assistant turn, or null.
   *
   * This is an ephemeral DOM↔scan join only. Durable identity remains the ChatGPT website
   * ids inside `messages`/`activities`; the scan reference is never written to the recorder.
   */
  function fiberTurnFor(turn) {
    if (!fiberPresent || !turn) return null;
    const nodes = turn.nodes || (turn.node ? [turn.node] : []);
    let found = null;
    for (const node of nodes) {
      const descriptor = fiberTurnForNode(node);
      if (!descriptor) continue;
      if (found && found !== descriptor) return null;
      found = descriptor;
    }
    return found;
  }

  // Popup-only projection of the newest native turn. Historical scans and delivery
  // counters cannot certify the current request; a newer user message clears the view.
  function currentRequestStatus() {
    const latest = CLF_DOM.turns().at(-1);
    const descriptor = latest?.role === 'assistant' && CLF_DOM.conversationId() === conversationId
      ? fiberTurnFor(latest) : null;
    if (!descriptor || descriptor.conversationId !== conversationId) return { requestId: null, trace: [] };
    const ids = [...new Set([...(descriptor.requests || []), ...(descriptor.calls || [])]
      .map(call => call.requestId).filter(Boolean))].slice(-16);
    const rows = ids.map(requestId => ({
      ...trace.get(requestId), requestId, read: true,
      sent: Boolean(trace.get(requestId)?.sent || requestOwnersConfirmed.get(requestId) === conversationId),
      confirmed: requestOwnersConfirmed.get(requestId) === conversationId
    })).reverse();
    // Prefer the workflow identity over a provider's preliminary wrapper UUID.
    const preferred = rows.find(row => row.requestId.startsWith('wfr_')) || rows[0];
    return { requestId: preferred?.requestId || null, trace: rows };
  }

  /** Fiber turn descriptor stamped onto exactly one rendered assistant section. */
  function fiberTurnForNode(node) {
    if (!fiberPresent || !node || !node.getAttribute) return null;
    const stamp = node.getAttribute('data-clf-fiber-turn');
    if (stamp === null || stamp === '') return null;
    const split = stamp.lastIndexOf(':');
    if (split <= 0 || stamp.slice(0, split) !== fiberScanToken) return null;
    const rawIndex = stamp.slice(split + 1);
    if (!/^\d+$/.test(rawIndex)) return null;
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0) return null;
    return fiberTurns.get(index) || null;
  }

  /** `HH:MM:SS` for a recorder timestamp, or '' if there isn't a usable one. */
  function clockText(time) {
    if (!Number.isFinite(time) || time <= 0) return '';
    try {
      return new Date(time).toLocaleTimeString();
    } catch {
      return '';
    }
  }

  /**
   * Takes a recorded call's label back off a row, leaving what ChatGPT drew.
   *
   * The one caller is a row whose own descriptor names a different tool than the call it
   * is wearing, so the label is known to be wrong rather than merely unproven. Leaving it
   * would be the single outcome worse than "Called tool": another call's name, in this
   * app's own styling, with a duration and an outcome, over work it did not describe.
   *
   * Restore the original value once, then remove every app presentation marker. Future
   * React-native text is authoritative and must not be overwritten from a stale snapshot.
   */
  function releaseLabel(block) {
    const label = CLF_DOM.toolLabel(block);
    if (label) {
      if (block.dataset.clfOriginal) label.textContent = block.dataset.clfOriginal;
      label.classList.remove('clf-tool-title');
      label.removeAttribute('title');
    }
    for (const selector of [
      '.clf-tool-icon',
      '.clf-agent',
      '.clf-tool-detail',
      '.clf-metric',
      '.clf-when',
      '.clf-folded',
      '.clf-fold-list'
    ]) {
      const node = block.querySelector(selector);
      if (node) node.remove();
    }
    block.classList.remove('clf-tool', 'clf-page', 'clf-good', 'clf-bad', 'clf-warn', 'clf-neutral');
    delete block.dataset.clfCall;
    delete block.dataset.clfKind;
    delete block.dataset.clfOutcome;
    delete block.dataset.clfAgent;
    delete block.dataset.clfOriginal;
    delete block.dataset.clfPage;
  }

  /**
   * Gives every row this app has named back to ChatGPT.
   *
   * The disabled half of paint(), and it runs the restore rather than merely skipping the
   * loop for the same reason renderStreams() does: a switch flipped off mid-session has to
   * undo what it did, or our labels stay frozen on the page for the life of the tab.
   */
  function unpaint() {
    for (const turn of CLF_DOM.turns()) {
      if (turn.role !== 'assistant') continue;
      for (const block of CLF_DOM.toolBlocks(turn)) {
        if (!block.dataset.clfCall && !block.dataset.clfPage) continue;
        releaseLabel(block);
      }
    }
  }

  function paint() {
    // The canonical stream is now the only app-owned activity presentation. Restore rows
    // touched by older code/candidate builds, then leave unmatched provider rows native.
    unpaint();
  }

  /**
   * Pulls this chat's recorded activity from the app and paints it onto the page.
   *
   * Everything below the first `await` belongs to the conversation that was current when
   * the request went out, and to nothing else. Without that check a reply requested for
   * chat A could come back after the tab had moved to chat B and repopulate the stream,
   * `job` and `bootstrap` from A, then fold what it took to be the bootstrap
   * instruction — which in chat B is the user's own first message — and paint A's tool
   * labels onto B's rows. `resetConversation()` cannot prevent this: it clears state, but
   * a request already in flight is not state, and it lands afterwards.
   *
   * Both the id and the epoch are checked. The id alone would pass for A → B → A, which is
   * one back button away and would apply a reply from a genuinely different visit.
   */
  /**
   * Reading order for one window of the app feed. Mirrors `src/shared/chronology.ts`; the
   * two must stay identical, because this stream and the desktop transcript are the same
   * record and may not disagree about its order. See that file for why the reordering is
   * turn-local and why sorting the whole feed by time would corrupt reloaded history.
   */
  function chronological(entries) {
    const position = (entry) => (typeof entry?.origin === 'number' && Number.isFinite(entry.origin) ? entry.origin : entry.seq);
    const authoredTime = entry => {
      if (Number.isFinite(entry.authoredAt) && entry.authoredAt > 0) return entry.authoredAt;
      const id = entry.kind === 'assistant_message' && entry.messageId?.match(/^assistant:([a-f0-9-]{36})?:([a-f0-9-]{36})?:(\d{13})$/i);
      return id && (id[1] || id[2]) ? Number(id[3]) : undefined;
    };
    const bySeq = [...entries].sort((a, b) => position(a) - position(b) || a.seq - b.seq);
    const anchors = new Map();
    const ends = new Map();
    for (const entry of bySeq) {
      // Apply newly proved response placement to resident rows of the exact same
      // local turn, matching shared/chronology.ts without a second identity owner.
      if (entry.turnId && Number.isFinite(entry.turnOrigin))
        anchors.set(entry.turnId, Math.min(anchors.get(entry.turnId) ?? Infinity, entry.turnOrigin));
      if (entry.kind === 'turn_start' && entry.turnId && !anchors.has(entry.turnId)) {
        anchors.set(entry.turnId, position(entry));
      }
    }
    for (const entry of bySeq) {
      if (entry.kind === 'turn_end' && entry.turnId) {
        const anchor = anchors.get(entry.turnId);
        if (anchor !== undefined) ends.set(anchor, Math.max(ends.get(anchor) || 0, entry.time));
      }
    }
    // The message that ended a turn is the last thing in that turn by definition, so it is
    // placed there rather than by the `create_time` ChatGPT stamped when it *opened* the
    // message — which can precede a connector call the same turn still had to make. See the
    // long note on `closing()` in src/shared/chronology.ts; the two must not disagree.
    const rank = (entry, ends) =>
      entry.kind === 'turn_start' ? -1 : entry.kind === 'turn_end' ? 1 : entry === ends ? 0.5 : 0;
    const closing = (group) => {
      let found = null;
      for (const entry of group) {
        if (entry.kind !== 'assistant_message') continue;
        if (entry.final !== true && entry.state !== 'final') continue;
        if (!found || position(entry) > position(found)) found = entry;
      }
      return found;
    };
    const byTime = (a, b) => {
      const apart = (authoredTime(a) ?? a.time) - (authoredTime(b) ?? b.time);
      return Number.isFinite(apart) && apart !== 0 ? apart : position(a) - position(b) || a.seq - b.seq;
    };
    const groups = new Map();
    // `bySeq` is already ordered. Carry the newest turn start forward instead of rescanning
    // the whole retained stream for every untagged row. Starts at the same canonical position
    // become active only when the position advances, matching the old strict-`<` boundary.
    let activeAnchor;
    let pendingAnchor;
    let currentPosition;
    for (const entry of bySeq) {
      const entryPosition = position(entry);
      if (currentPosition === undefined || entryPosition !== currentPosition) {
        if (pendingAnchor !== undefined) activeAnchor = pendingAnchor;
        pendingAnchor = undefined;
        currentPosition = entryPosition;
      }
      let inferredAnchor;
      if (entry.turnOrigin !== null && !entry.turnId && entry.kind !== 'user_message' && activeAnchor !== undefined) {
        const end = ends.get(activeAnchor);
        if (end === undefined || entry.time <= end) inferredAnchor = activeAnchor;
      }
      const anchor = (entry.turnId ? anchors.get(entry.turnId) : undefined) ?? entry.turnOrigin ?? inferredAnchor ?? entryPosition;
      const held = groups.get(anchor);
      if (held) held.push(entry);
      else groups.set(anchor, [entry]);
      if (entry.kind === 'turn_start' && entry.turnId) pendingAnchor = anchors.get(entry.turnId);
    }
    const out = [];
    for (const anchor of [...groups.keys()].sort((a, b) => a - b)) {
      const group = groups.get(anchor);
      const ends = closing(group);
      group.sort((a, b) => rank(a, ends) - rank(b, ends) || byTime(a, b));
      out.push(...group);
    }
    return out;
  }

  /** Keeps the app-owned render feed bounded while preserving reading order. */
  function trimStream() {
    const bySequence = [...streamBySeq.values()].sort((a, b) => a.seq - b.seq);
    if (bySequence.length > 4000) {
      for (const entry of bySequence.slice(0, bySequence.length - 4000)) streamBySeq.delete(entry.seq);
    }
    streamEntries = chronological(bySequence.slice(-4000));
    // Fiber refresh runs every second while generating. Its settled-turn join used to scan
    // all 4,000 retained stream rows once per visible Fiber turn just to answer one request-id
    // ownership lookup. Build that exact fail-closed relation once when the stream changes.
    streamRequestTurnOwners.clear();
    for (const entry of streamEntries) {
      if (!entry || entry.kind !== 'tool_call' || !entry.requestId || !entry.turnId) continue;
      if (!streamRequestTurnOwners.has(entry.requestId)) {
        streamRequestTurnOwners.set(entry.requestId, entry.turnId);
      } else if (streamRequestTurnOwners.get(entry.requestId) !== entry.turnId) {
        streamRequestTurnOwners.set(entry.requestId, null);
      }
    }
  }

  /**
   * Groups the app feed by its own turn lifecycle, ignoring ChatGPT's reusable DOM ids.
   *
   * This is what makes a reload survivable: `settledGenerations` is a WeakMap owned by one
   * page lifetime, while the app's `turn_start` / `turn_end` events are durable. Visible
   * assistant turns and recorded app turns are both chronological lists, so the renderer can
   * align their newest tails even when no in-memory node→generation mapping survived.
   *
   * Turns are indexed by their durable id, not tracked with a pointer at the newest one. A
   * tool call is appended only once attribution has resolved, and the grace window for that
   * is 5 s — long enough for the user to have sent the next message already. A pointer at the
   * newest open turn would hand that call to the turn after the one that made it.
   */
  function streamTurnGroups(entries) {
    const groups = [];
    const byTurn = new Map();
    const timedRequestTools = [];
    // Every page carries the recorded start of its exact turns. Retaining a tool or final
    // must not depend on the start row still fitting inside the bounded feed.
    for (const entry of entries) {
      if (!entry.turnId || !Number.isFinite(entry.turnOrigin) || byTurn.has(entry.turnId)) continue;
      const start = entries.find(row => row.kind === 'turn_start' && row.turnId === entry.turnId);
      const group = { id: entry.turnId, entries: [], origin: entry.turnOrigin, startedAt: start?.time ?? Infinity };
      groups.push(group); byTurn.set(entry.turnId, group);
    }
    for (const entry of entries) {
      if (entry.kind === 'turn_start') {
        const existing = entry.turnId ? byTurn.get(entry.turnId) : null;
        if (existing) { existing.entries.push(entry); continue; }
        const group = { id: entry.turnId || `seq:${entry.seq}`, entries: [entry], startedAt: Number(entry.time) || 0 };
        groups.push(group);
        if (entry.turnId) byTurn.set(entry.turnId, group);
        continue;
      }
      // Membership is by durable id and nothing else. An event naming a turn this feed
      // opened belongs to that turn however late it lands and whatever has started since;
      // an event this feed cannot name belongs to no group at all.
      //
      // The alternative — dropping an unowned event into whichever turn is open where it was
      // observed — is a guess, and it is the guess that made reloads swirl: backfill re-reports
      // historical answers under ChatGPT's own recycled request ids, and by position those land
      // in the live turn. An unattributed tool call has the same shape with no id at all. The
      // renderer falls back to ChatGPT's native rendering for a turn it has no group for, so
      // the cost of refusing is a row rendered natively; the cost of guessing is a wrong
      // transcript.
      const owner = entry.turnId ? byTurn.get(entry.turnId) : null;
      if (owner) owner.entries.push(entry);
      else if (entry.kind === 'tool_call' && entry.requestId) timedRequestTools.push(entry);
    }

    // Request-id proves which conversation owns a tool call. ChatGPT's own creation/start
    // timestamps then decide where that already-owned event sits in the conversation's
    // chronology when a local turn id was lost to reload/lifecycle churn. This is ordering,
    // not identity: calls with no exact request id stay ungrouped, and there is no seq/DOM/
    // "nearest turn" fallback. A call before the first known turn likewise stays ungrouped.
    for (const entry of timedRequestTools) {
      const at = Number(entry.time);
      if (!Number.isFinite(at)) continue;
      let owner = null;
      for (const group of groups) {
        if (group.startedAt > at) break;
        owner = group;
      }
      if (owner) owner.entries.push(entry);
    }

    // Keep the same order as the store and desktop, including late authored prose.
    for (const group of groups) {
      group.entries = chronological(group.entries);
    }
    return groups;
  }

  /** The one durable user-message boundary immediately preceding a visible assistant turn. */
  function userAnchorForTurn(turn, sourceTurns) {
    const at = sourceTurns.indexOf(turn);
    if (at < 0) return null;
    for (let index = at - 1; index >= 0; index--) {
      const prior = sourceTurns[index];
      if (!prior || prior.role !== 'user') continue;
      const ids = new Set();
      for (const message of CLF_DOM.messagesIn(prior)) {
        if (
          message &&
          message.role === 'user' &&
          message.id &&
          // Image/file attachments can expose their own page message object inside the same
          // user turn. The recorder intentionally stores only authored user text as a durable
          // anchor, so an attachment-only id is not a second conversation boundary and must
          // not make this response ambiguous. Intersect with the app's durable anchors first;
          // two *recorded* user messages in one visible turn remain ambiguous and fail closed.
          userAnchorByMessage.has(message.id)
        ) {
          ids.add(message.id);
        }
      }
      // A user turn with no stable id cannot anchor anything. More than one stable id is a
      // renderer transition/branch we also refuse to guess through. Attachment-only page ids
      // are excluded above because they are not authored-message boundaries in the recording.
      if (ids.size !== 1) return null;
      return userAnchorByMessage.get(ids.values().next().value) || null;
    }
    return null;
  }

  /**
   * Reconstruct one website response from the stable user message that caused it.
   *
   * The local lifecycle is intentionally allowed to be fragmented. Reloading mid-response,
   * a transient interrupted marker, or adopting an already-open turn can mint another local
   * turn_start even though ChatGPT is still answering the same user message. The page's
   * stable user-message id is the durable boundary the recorder already captured before any
   * of those local starts.
   *
   * One group between this user anchor and the next is unambiguous. With several groups we
   * additionally require the visible Fiber turn's single response request id, then union only
   * groups in this exact user interval that contain that request id. This handles the live
   * 2026-08-19 failure (one request split by reload/lifecycle churn) without merging a genuine
   * regenerate/retry, which gets a different response request while sharing the same user.
   */
  function anchoredRenderForTurn(turn, sourceTurns, groups, requiredGroup = null, requireRequest = false) {
    const anchor = userAnchorForTurn(turn, sourceTurns);
    if (!anchor || !Number.isFinite(Number(anchor.seq))) return null;
    const anchorSeq = Number(anchor.seq);
    let nextAnchorSeq = Infinity;
    for (const candidate of userAnchorByMessage.values()) {
      const seq = Number(candidate && candidate.seq);
      if (Number.isFinite(seq) && seq > anchorSeq && seq < nextAnchorSeq) nextAnchorSeq = seq;
    }
    const candidates = groups.filter((group) => {
      const start = (group.entries || []).find((entry) => entry.kind === 'turn_start');
      const seq = Number(start && start.seq);
      if (!Number.isFinite(seq) || seq <= anchorSeq || seq >= nextAnchorSeq) return false;
      // A generation that produced nothing is not a candidate reconstruction of a visible
      // response. ChatGPT re-mounting its stop control for a couple of seconds — which a page
      // load can do on its own — opens and closes a local generation with no message, no
      // activity and no call in it. Counting that as a second candidate forces the request-id
      // tie-break below, and a plain answer that called no tools has no request id to offer,
      // so a phantom two-second turn could veto the reconstruction of the real one.
      return (group.entries || []).some(
        (entry) => entry.kind !== 'turn_start' && entry.kind !== 'turn_end'
      );
    });
    if (candidates.length === 0) return null;

    let selected = candidates;
    if (candidates.length > 1 || requireRequest) {
      const descriptor = fiberTurnFor(turn);
      if (!descriptor) return null;
      const requestIds = new Set();
      for (const call of descriptor.calls || []) if (call && call.requestId) requestIds.add(call.requestId);
      if (requestIds.size !== 1) return null;
      const requestId = requestIds.values().next().value;
      selected = candidates.filter((group) =>
        (group.entries || []).some((entry) => entry.kind === 'tool_call' && entry.requestId === requestId)
      );
      if (selected.length === 0) return null;
    }
    // During a live turn, do not let an activity pull that has only part of the response hide
    // the section currently being written. Wait until the app feed includes the exact local
    // generation this document owns, then reconstruction can safely take over wholesale.
    if (requiredGroup && !selected.includes(requiredGroup)) return null;

    const bySequence = new Map();
    for (const group of selected) {
      for (const entry of group.entries || []) bySequence.set(entry.seq, entry);
    }
    const recovered = chronological([...bySequence.values()]);
    if (recovered.length === 0) return null;
    return {
      group: selected.length === 1 ? selected[0] : { id: `user:${anchor.messageId}`, entries: recovered },
      entries: recovered
    };
  }

  /** The store already supplies canonical logical items; rendering performs no dedupe. */
  function visibleStream(entries) {
    return entries;
  }

  /** The exact durable stream key carried by one stable website object. */
  function websiteKey(kind, value) {
    return value ? `${kind}\u0000${value}` : null;
  }

  function entryHasWebsiteKey(entry, key) {
    if (!entry || !key) return false;
    const split = key.indexOf('\u0000');
    const kind = key.slice(0, split);
    const value = key.slice(split + 1);
    if (kind === 'message') return entry.kind === 'assistant_message' && entry.messageId === value;
    if (kind === 'activity') return entry.kind === 'page_tool' && entry.messageId === value;
    return kind === 'request' && entry.kind === 'tool_call' && entry.requestId === value;
  }

  /** Stable turn-local website objects represented by one app-owned stream. */
  function strongStreamIdentityKeys(entries) {
    const keys = new Set();
    for (const entry of entries || []) {
      const key = entry && entry.kind === 'assistant_message'
        ? websiteKey('message', entry.messageId)
        : null;
      if (key) keys.add(key);
      if (entry && entry.kind === 'assistant_message' && entry.providerMessageId) {
        keys.add(websiteKey('provider', entry.providerMessageId));
      }
    }
    return keys;
  }

  /**
   * Whether a reused native assistant section may keep pointing at its previous sibling root.
   *
   * React can move/reuse the same section across a newly-authored user row. The section keeps
   * `data-clf-stream-key`, but that attribute is only presentation ownership, not response
   * identity. If Fiber/canonical capture now names a disjoint stable website message/activity,
   * inheriting the old key rewrites the already-correct sibling *above* the user with the later
   * response. Request ids are deliberately excluded here because ChatGPT reuses them across
   * retries/turns; only turn-local website objects can prove continuity.
   */
  function priorStreamRootCompatible(priorKey, rendered) {
    if (!priorKey) return false;
    const root = streamRootsByKey.get(priorKey) || null;
    if (!root || ![...root.chunks.values(), ...root.anchors].some(node => node.isConnected)) return false;
    const current = strongStreamIdentityKeys(rendered);
    if (current.size === 0) return true;
    let previous = [];
    try {
      const parsed = root.strongKeys || [];
      if (Array.isArray(parsed)) previous = parsed.filter((value) => typeof value === 'string');
    } catch {
      previous = [];
    }
    // No stored stable identity means this root predates the guard or was tool-only. A current
    // stable website object is stronger than that stale section attribute, so fail closed and
    // let canonical identity mint/choose the correct sibling instead.
    if (previous.length === 0) return false;
    return previous.some((key) => current.has(key));
  }

  /**
   * Reclaim the one exact response record whose section React replaced at completion.
   *
   * A replacement section cannot carry `data-clf-stream-key`, and completion may promote an
   * orphan/canonical key to the durable local turn in the same paint. Call ids are immutable
   * app-owned identities, so a strict subset of the current response can bridge that rename.
   * Request ids and DOM position cannot: both are reused by ChatGPT. More than one candidate,
   * or disjoint authored identity, is a contradiction and deliberately returns no record.
   */
  function remountedStreamRecord(streamKey, rendered, roots = streamRootsByKey, now = Date.now()) {
    if (!streamKey) return null;
    const currentCalls = new Set((rendered || [])
      .filter(entry => entry?.kind === 'tool_call' && typeof entry.callId === 'string' && entry.callId)
      .map(entry => `call:${entry.callId}`));
    if (!currentCalls.size) return null;
    const currentStrong = strongStreamIdentityKeys(rendered);
    const candidates = [];
    for (const [key, record] of roots) {
      if (key === streamKey || !record?.rows || now - Number(record.completeAt) >= REPLACEMENT_GRACE_MS) continue;
      const priorCalls = [...record.rows.keys()].filter(value => typeof value === 'string' && value.startsWith('call:'));
      if (!priorCalls.some(value => currentCalls.has(value))) continue;
      // One shared call plus foreign calls is conflicting ownership, not a weaker candidate.
      if (!priorCalls.every(value => currentCalls.has(value))) return null;
      const priorStrong = Array.isArray(record.strongKeys) ? record.strongKeys.filter(value => typeof value === 'string') : [];
      if (currentStrong.size && priorStrong.length && !priorStrong.some(value => currentStrong.has(value))) return null;
      candidates.push({ key, record });
      if (candidates.length > 1) return null;
    }
    return candidates[0] || null;
  }

  /**
   * One render-pass index over the local stream.
   *
   * `websiteRenderForTurn()` used to repeatedly filter all 4,000 retained stream entries for
   * every message/activity/request of every visible turn. A long chat with a few dozen items
   * per turn therefore turned one one-second repaint into millions of main-thread predicate
   * calls, exactly while ChatGPT was also trying to virtualize/navigate its own transcript.
   * Build the exact-id join once and keep each turn lookup proportional to the keys it owns.
   */
  function streamRenderIndex(entries, groups) {
    const byKey = new Map();
    const owners = new Map();
    const keysOf = (entry) => {
      const out = [];
      const message = websiteKey('message', entry && entry.kind === 'assistant_message' ? entry.messageId : null);
      const provider = websiteKey('provider', entry && entry.kind === 'assistant_message' ? entry.providerMessageId : null);
      const activity = websiteKey('activity', entry && entry.kind === 'page_tool' ? entry.messageId : null);
      const request = websiteKey('request', entry && entry.kind === 'tool_call' ? entry.requestId : null);
      if (message) out.push(message);
      if (provider) out.push(provider);
      if (activity) out.push(activity);
      if (request) out.push(request);
      return out;
    };
    for (const entry of entries) {
      for (const key of keysOf(entry)) {
        const held = byKey.get(key);
        if (held) held.push(entry);
        else byKey.set(key, [entry]);
      }
    }
    for (const group of groups) {
      const seen = new Set();
      for (const entry of group.entries || []) {
        for (const key of keysOf(entry)) {
          if (seen.has(key)) continue;
          seen.add(key);
          const held = owners.get(key);
          if (held) held.push(group);
          else owners.set(key, [group]);
        }
      }
    }
    return { byKey, owners };
  }

  /** One exact authored-object join for reconstruction, completeness and stale-root checks.
   * A provider UUID may bridge a renamed logical key, never contradict a direct match.
   * Missing observations can be transient; conflicting identities cannot earn grace. */
  function websiteIdentity(turn, lookup) {
    const descriptor = fiberTurnFor(turn);
    const result = {
      matches: [], messageMatches: [], activityMatches: [],
      missingMessages: !descriptor, missingActivities: !descriptor, conflict: false
    };
    if (!descriptor) return result;
    result.missingMessages = false;
    result.missingActivities = false;
    const providers = new Set();
    for (const message of descriptor.messages || []) {
      if (!message || message.role === 'user') continue;
      const key = websiteKey('message', message.messageId);
      const provider = websiteKey('provider', message.rawMessageId);
      if (provider && providers.has(provider)) result.conflict = true;
      if (provider) providers.add(provider);
      const direct = key ? lookup.byKey.get(key) || [] : [];
      const aliases = provider ? lookup.byKey.get(provider) || [] : [];
      if (direct.length > 1 || aliases.length > 1 ||
          (direct.length && aliases.length && direct[0] !== aliases[0]) ||
          (direct.length && message.rawMessageId && direct[0].providerMessageId &&
            direct[0].providerMessageId !== message.rawMessageId)) result.conflict = true;
      const selectedKey = direct.length ? key : provider;
      const entries = direct.length ? direct : aliases;
      if (!key || !entries.length) result.missingMessages = true;
      if (selectedKey && (lookup.owners.get(selectedKey) || []).length > 1) result.conflict = true;
      const match = { key: selectedKey, entries, message, aliased: !direct.length && aliases.length > 0 };
      result.matches.push(match);
      result.messageMatches.push(match);
    }
    for (const activity of descriptor.activities || []) {
      const key = websiteKey('activity', activity && activity.messageId);
      const entries = key ? lookup.byKey.get(key) || [] : [];
      if (!key || !entries.length) result.missingActivities = true;
      if (key && (lookup.owners.get(key) || []).length > 1) result.conflict = true;
      const match = { key, entries };
      result.matches.push(match);
      result.activityMatches.push(match);
    }
    if (result.matches.some(match => match.aliased)) {
      const turns = new Set(result.matches.flatMap(match => match.entries.map(entry => entry.turnId).filter(Boolean)));
      if (turns.size > 1) result.conflict = true;
    }
    return result;
  }

  /**
   * Exact app-stream reconstruction for one visible Fiber turn.
   *
   * Stable ChatGPT message/thought/request ids are the join. This deliberately has no time,
   * DOM-position or tail fallback. Broken 1.8.2 logs can contain canonical assistant/activity
   * rows with `turnId:null` after a premature local turn_end; those rows are still exact
   * website objects, so dropping them merely because lifecycle ownership was lost makes
   * Overwrite swallow text the recorder actually has.
   *
   * Safety against the historical replay bug is set-complete: without an already-proven
   * localGroup, *every* stable website key currently visible in the descriptor must exist in
   * the app stream. A React replacement that briefly exposes an old recorded object plus a
   * new not-yet-recorded object therefore fails closed instead of replaying the old turn.
   * When exact keys identify one durable group, orphan exact rows are promoted to that group
   * for rendering only so chronology can put a prematurely-recorded turn_end back at the end.
   */
  function websiteRenderForTurn(turn, groups, localGroup = null, index = null) {
    const descriptor = fiberTurnFor(turn);
    // Overwrite is presentation, never a reason to make ChatGPT disappear. Without the page
    // model descriptor we cannot prove that the local stream is complete for this visible
    // turn, so keep the native turn untouched rather than hiding it behind a partial group.
    if (!descriptor) return null;
    const lookup = index || streamRenderIndex(streamEntries, groups);
    const identity = websiteIdentity(turn, lookup);
    if (identity.conflict) return null;
    // Website message/thought ids are turn-local objects. `metadata.request_id` is not: a
    // user can interrupt an in-flight response and ChatGPT can keep the same request id
    // across the next visible assistant turn. Session 2026-01-01-00000024 captured exactly
    // that shape: one request id across three honest local turn groups plus null-turn calls.
    // Treating that response-level id as a turn-local join made every historical renderer
    // reject the turn as soon as a second group existed, which is why a fully reconstructed
    // turn could collapse back to mostly-native ChatGPT after the next user message.
    const requestKeys = new Set();
    for (const call of descriptor.calls || []) {
      const key = websiteKey('request', call && call.requestId);
      if (key) requestKeys.add(key);
    }
    // One Fiber turn describing two different response requests is a React transition, not a
    // durable identity. Fail closed rather than choosing whichever request happens to be last.
    if (requestKeys.size > 1) return null;
    if (identity.messageMatches.length === 0 && requestKeys.size === 0) {
      return localGroup ? { group: localGroup, entries: localGroup.entries } : null;
    }

    // Only authored assistant objects may establish historical response ownership. Missing
    // page activity or a newly visible connector request is a coverage gap, not evidence that
    // an already-proven local response belongs elsewhere. Conversely, a mixed old-known /
    // new-unknown assistant descriptor must not replay the old response by identity alone.
    if (!localGroup && (identity.missingMessages || identity.messageMatches.length === 0)) return null;

    const matched = new Map();
    let found = localGroup;
    for (const { key, entries: exact } of identity.messageMatches) {
      if (exact.length === 0) {
        if (!localGroup) return null;
        continue;
      }
      for (const entry of exact) matched.set(entry.seq, entry);

      const owners = lookup.owners.get(key) || [];
      if (owners.length > 1) return null;
      if (owners.length === 1) {
        if (found && found !== owners[0]) return null;
        found = owners[0];
      }
    }

    // A request id can prove a group only while it names exactly one group. If stable
    // message/thought identity (or this document's live/settled node ownership) already chose
    // a group, the request id is merely corroborating response metadata and must never veto
    // that stronger choice. In particular, do not add every exact request match to `matched`:
    // that would paint the next interrupted user turn's calls into this one. Orphan calls are
    // already recovered into the correct time window by streamTurnGroups(), so selecting the
    // chosen group's entries below keeps them without guessing here.
    // Request ids never choose a historical response owner. Once complete authored identity
    // has selected the response, however, its exact orphan call rows are safe coverage for
    // that response and must not disappear merely because a broken old log lost turnId.
    const requestKey = requestKeys.values().next().value || null;
    if (!found && requestKey && !identity.missingMessages && identity.messageMatches.length > 0) {
      const exact = lookup.byKey.get(requestKey) || [];
      const owners = lookup.owners.get(requestKey) || [];
      // Orphan enrichment is intentionally narrower than group ownership: a shared request
      // that already belongs to any lifecycle group can span interrupted/retried turns.
      if (owners.length !== 0 || exact.some(entry => entry.turnId)) return null;
      for (const entry of exact) matched.set(entry.seq, entry);
    }

    // Exact orphan-only data is sufficient to reconstruct the website-authored rows even if
    // a broken old log has no surviving local lifecycle group at all.
    if (!found) {
      const entries = streamEntries.filter((entry) => matched.has(entry.seq));
      return entries.length > 0 ? { group: null, entries } : null;
    }

    // A stable website object recorded under a *different* explicit local turn contradicts
    // the chosen group. Null is recoverable; another durable id is not.
    for (const entry of matched.values()) {
      if (entry.turnId && entry.turnId !== found.id) return null;
    }
    const selected = new Map();
    for (const entry of found.entries || []) selected.set(entry.seq, entry);
    for (const entry of matched.values()) selected.set(entry.seq, entry);
    // Give exact orphan rows the chosen id only in this render copy. That lets the shared
    // chronology contract place a false-premature turn_end after the later website rows while
    // leaving the durable session data untouched and auditable as originally recorded.
    const recovered = [...selected.values()].map((entry) =>
      entry.turnId ? entry : { ...entry, turnId: found.id }
    );
    return { group: found, entries: chronological(recovered) };
  }

  /** The same bounded, app-owned metadata drives both disclosure text and repaint identity. */
  function streamToolDetails(entry) {
    const tool = typeof entry.tool === 'string' ? entry.tool.slice(0, 160) : 'tool';
    const projected = entry.displayOutcome && typeof entry.displayOutcome.label === 'string'
      ? entry.displayOutcome.label.slice(0, 120)
      : null;
    const outcome = projected || (entry.outcome === 'ok'
      ? t('content_tool_outcome_completed', 'completed')
      : entry.outcome === 'tool_rejected' || entry.outcome === 'rejected'
        ? t('content_tool_outcome_refused', 'refused')
        : entry.outcome === 'tool_execution_error' || entry.outcome === 'process_exit_nonzero'
          ? t('content_tool_outcome_failed', 'failed')
          : entry.outcome === 'tool_internal_error'
            ? t('content_tool_outcome_internal_error', 'internal error')
            : t('content_tool_outcome_unknown', 'unknown'));
    const duration = typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
      ? ` · ${Math.round(entry.durationMs)} ms` : '';
    const lines = [{ kind: 'meta', text: `${tool} · ${outcome}${duration}` }];
    const changes = Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changes.slice(0, 12)) {
      if (!change || typeof change.path !== 'string') continue;
      const counts = [];
      if (Number.isFinite(change.added) && change.added >= 0) counts.push(`+${change.added}`);
      if (Number.isFinite(change.removed) && change.removed >= 0) counts.push(`−${change.removed}`);
      const path = change.path.length > 1024 ? `${change.path.slice(0, 1023)}…` : change.path;
      lines.push({ kind: 'change', text: path + (counts.length ? `  ${change.approximate === true ? '≈ ' : ''}${counts.join(' ')}` : '') });
    }
    if (changes.length > 12) {
      const count = changes.length - 12;
      lines.push({ kind: 'more', text: tn('content_tool_more_changed_files', count, '$1 more changed file', '$1 more changed files') });
    }
    return lines;
  }

  const detailKey = (ownerConversation, ownerEpoch, callId, revision) =>
    JSON.stringify([ownerConversation, ownerEpoch, callId, revision]);

  function detailCacheGet(key) {
    const held = detailCache.get(key);
    if (!held) return null;
    detailCache.delete(key);
    detailCache.set(key, held);
    return held.data;
  }

  function detailCachePut(key, data) {
    const size = String(data.args.text).length + String(data.result.text).length;
    if (size > DETAIL_CACHE_CHARS) return;
    const prior = detailCache.get(key);
    if (prior) {
      detailCacheChars -= prior.size;
      detailCache.delete(key);
    }
    detailCache.set(key, { data, size });
    detailCacheChars += size;
    while (detailCache.size > DETAIL_CACHE_COUNT || detailCacheChars > DETAIL_CACHE_CHARS) {
      const oldest = detailCache.keys().next().value;
      const evicted = detailCache.get(oldest);
      detailCache.delete(oldest);
      detailCacheChars = Math.max(0, detailCacheChars - (evicted?.size || 0));
    }
  }

  function invalidateDetailCall(callId, revision) {
    for (const [key, held] of detailCache) {
      const tuple = JSON.parse(key);
      if (tuple[0] === conversationId && tuple[1] === epoch && tuple[2] === callId && tuple[3] !== revision) {
        detailCache.delete(key);
        detailCacheChars = Math.max(0, detailCacheChars - held.size);
      }
    }
  }

  function validDetailPart(value) {
    return Boolean(value && typeof value === 'object' && typeof value.text === 'string' && value.text.length <= 8_000 &&
      typeof value.truncated === 'boolean' && Number.isFinite(value.chars) && value.chars >= 0);
  }

  function renderRecordedDetail(disclosure, state, data = null) {
    const panel = disclosure.querySelector('.clf-stream-tool-panel');
    if (!panel) return;
    panel.querySelector('.clf-stream-recorded-detail')?.remove();
    const recorded = document.createElement('div');
    recorded.className = 'clf-stream-recorded-detail';
    if (state !== 'ready') {
      recorded.classList.add('clf-stream-detail-note');
      recorded.textContent = state === 'loading'
        ? t('content_tool_details_loading', 'Loading recorded details…')
        : t('content_tool_details_unavailable', 'Recorded details are unavailable for this activity revision.');
      panel.append(recorded);
      return;
    }
    const section = (title, value) => {
      const heading = document.createElement('h4');
      heading.textContent = title;
      const body = document.createElement('pre');
      body.textContent = value.text || t('content_empty', '(empty)');
      recorded.append(heading, body);
      if (value.truncated) {
        const note = document.createElement('div');
        note.className = 'clf-stream-detail-note';
        note.textContent = tn(
          'content_tool_preview_truncated',
          Math.floor(value.chars),
          'Preview truncated from $1 character.',
          'Preview truncated from $1 characters.'
        );
        recorded.append(note);
      }
    };
    section(t('content_tool_recorded_arguments', 'Recorded arguments (redacted)'), data.args);
    section(t('content_tool_recorded_result', 'Recorded result (redacted preview)'), data.result);
    panel.append(recorded);
  }

  function currentDetailTarget(owner) {
    if (!alive || conversationId !== owner.conversationId || epoch !== owner.epoch ||
        CLF_DOM.conversationId() !== owner.conversationId) return null;
    const entry = [...streamBySeq.values()].find(value =>
      value?.kind === 'tool_call' && value.callId === owner.callId && value.detailRevision === owner.revision
    );
    if (!entry) return null;
    // A response root can legitimately be promoted from request-only identity to authored
    // message/turn identity while this read is in flight. The app tuple is unchanged; accept
    // only a currently registered, connected root that now owns that exact disclosure.
    for (const [streamKey, record] of streamRootsByKey) {
      for (const root of record.chunks.values()) {
        if (!root.isConnected || root.dataset.clfKey !== streamKey) continue;
        for (const disclosure of root.querySelectorAll('details.clf-stream-tool-disclosure')) {
          if (disclosure.open && disclosure.dataset.clfCall === owner.callId &&
              Number(disclosure.dataset.clfDetailRevision) === owner.revision) return disclosure;
        }
      }
    }
    return null;
  }

  async function requestRecordedDetail(disclosure) {
    if (!disclosure?.open || !disclosure.isConnected) return;
    const root = disclosure.closest('.clf-stream');
    const callId = disclosure.dataset.clfCall;
    const revision = Number(disclosure.dataset.clfDetailRevision);
    if (!root || !root.dataset.clfKey || !callId || !Number.isSafeInteger(revision) || revision <= 0 || !conversationId) return;
    const owner = { conversationId, epoch, streamKey: root.dataset.clfKey, callId, revision };
    if (!currentDetailTarget(owner)) return;
    const key = detailKey(owner.conversationId, owner.epoch, callId, revision);
    const cached = detailCacheGet(key);
    if (cached) {
      renderRecordedDetail(disclosure, 'ready', cached);
      return;
    }
    if (disclosure.dataset.clfDetailAttempted === key && !detailInflight.has(key)) return;
    disclosure.dataset.clfDetailAttempted = key;
    renderRecordedDetail(disclosure, 'loading');
    let pending = detailInflight.get(key);
    if (!pending) {
      if (detailInflight.size >= DETAIL_INFLIGHT_COUNT) {
        renderRecordedDetail(disclosure, 'unavailable');
        return;
      }
      const current = () => Boolean(currentDetailTarget(owner));
      pending = ask({ type: 'activity_detail', conversationId: owner.conversationId,
        callId: owner.callId, detailRevision: owner.revision }, current)
        .then(reply => {
          const data = reply?.ok === true && reply.data?.ok === true ? reply.data : null;
          if (!data || data.conversationId !== owner.conversationId || data.callId !== owner.callId ||
              data.detailRevision !== owner.revision || !validDetailPart(data.args) || !validDetailPart(data.result) ||
              !current()) return null;
          detailCachePut(key, data);
          return data;
        })
        .catch(() => null);
      detailInflight.set(key, pending);
      pending.finally(() => {
        if (detailInflight.get(key) === pending) detailInflight.delete(key);
      });
    }
    const data = await pending;
    const current = currentDetailTarget(owner);
    if (current) renderRecordedDetail(current, data ? 'ready' : 'unavailable', data);
  }

  function streamRow(entry, expandedTools) {
    // A reload row that names its turn arrives on the ordinary feed as 'progress' and is
    // painted here among the turn's tool calls. It keeps the repair look — the ↻ and the time —
    // because what it says is what the app did to this tab, not what ChatGPT said.
    if (browserRepairRow(entry) && entry.kind !== 'repair') entry = { ...entry, kind: 'repair' };
    const row = document.createElement(entry.kind === 'tool_call' ? 'summary' : 'div');
    row.className = `clf-stream-row clf-stream-${entry.kind}`;
    row.dataset.clfSeq = String(entry.seq);

    const icon = document.createElement('span');
    icon.className = 'clf-stream-icon';
    icon.setAttribute('aria-hidden', 'true');
    if (entry.kind === 'tool_call') setToolIcon(icon, entry.summary && entry.summary.kind);
    else if (entry.kind === 'page_tool') setToolIcon(icon, 'thought');
    else icon.textContent = entry.kind === 'chat_error' ? '!' : entry.kind === 'agent_message' ? '↔' : entry.kind === 'repair' ? '↻' : '';
    row.append(icon);

    if (entry.agent && entry.agent !== 'prime') {
      const who = document.createElement('span');
      who.className = 'clf-agent';
      who.textContent = String(entry.agent).slice(0, 40);
      row.append(who);
    }

    const body = document.createElement('span');
    body.className = 'clf-stream-text';
    if (entry.kind === 'tool_call') {
      body.textContent = entry.summary && entry.summary.title
        ? entry.summary.title
        : t('content_tool_ran', 'Ran $1', entry.tool || 'tool');
      if (entry.summary && entry.summary.detail) {
        const detail = document.createElement('span');
        detail.className = 'clf-tool-detail';
        detail.textContent = entry.summary.detail;
        body.append(' ', detail);
      }
    } else if (entry.kind === 'agent_message') {
      body.textContent = `${entry.from || 'agent'} → ${entry.to || 'agent'}: ${entry.text || ''}`;
    } else if (entry.kind === 'page_tool') {
      body.textContent = entry.label || t('content_chatgpt_tool', 'ChatGPT tool');
    } else if (entry.kind === 'turn_start') {
      body.textContent = t('content_turn_started', 'Turn started');
    } else if (entry.kind === 'turn_end') {
      const outcome = entry.outcome ? String(entry.outcome).replace(/_/g, ' ') : 'completed';
      const label = t('content_turn_outcome', 'Turn $1', outcome);
      body.textContent = `${label}${entry.detail ? ` · ${entry.detail}` : ''}`;
    } else {
      body.textContent = entry.text || '';
    }
    row.append(body);

    const wantedMetric = entry.kind === 'tool_call' ? displayMetric(entry.summary) : '';
    if (wantedMetric) {
      const metric = document.createElement('span');
      metric.className = 'clf-metric';
      metric.textContent = wantedMetric;
      row.append(metric);
    }
    // A repair notice always says when: "reloaded this chat" is only worth reading next to
    // the moment it happened.
    if ((SHOW_TIMES || entry.kind === 'repair') && !entry.dom) {
      const when = document.createElement('span');
      when.className = 'clf-when';
      when.textContent = clockText(entry.time);
      row.append(when);
    }
    if (entry.kind !== 'tool_call') return row;

    // Native details supplies mouse/keyboard disclosure semantics. The collapsed row uses
    // only /activity metadata; opening it may request this one recorded redacted preview.
    const disclosure = document.createElement('details');
    disclosure.className = 'clf-stream-tool-disclosure';
    disclosure.dataset.clfCall = entry.callId || `seq:${entry.seq}`;
    if (Number.isSafeInteger(entry.detailRevision) && entry.detailRevision > 0) {
      disclosure.dataset.clfDetailRevision = String(entry.detailRevision);
    }
    disclosure.open = Boolean(expandedTools && expandedTools.has(disclosure.dataset.clfCall));
    const panel = document.createElement('div');
    panel.className = 'clf-stream-tool-panel';
    for (const detail of streamToolDetails(entry)) {
      const line = document.createElement('div');
      line.className = `clf-stream-tool-${detail.kind}`;
      line.textContent = detail.text;
      panel.append(line);
    }
    disclosure.append(row, panel);
    const revision = Number(disclosure.dataset.clfDetailRevision);
    const cached = Number.isSafeInteger(revision) && conversationId
      ? detailCacheGet(detailKey(conversationId, epoch, disclosure.dataset.clfCall, revision))
      : null;
    if (cached) renderRecordedDetail(disclosure, 'ready', cached);
    disclosure.addEventListener('toggle', () => {
      if (disclosure.open) void requestRecordedDetail(disclosure);
      else delete disclosure.dataset.clfDetailAttempted;
    });
    return disclosure;
  }

  /** Keep disclosure identity through polling, detail revisions and native fold relocation. */
  function reconcileStreamChildren(parent, children) {
    const wanted = new Set(children);
    for (const child of [...parent.children]) if (!wanted.has(child)) child.remove();
    for (let i = 0; i < children.length; i++) {
      if (parent.children[i] !== children[i]) parent.insertBefore(children[i], parent.children[i] || null);
    }
  }

  function streamEntrySignature(entry) {
    return JSON.stringify([SHOW_TIMES, entry.seq, entry.kind, entry.text, entry.label, entry.outcome,
      entry.detail, entry.summary, entry.agent, entry.kind === 'tool_call' ? entry.detailRevision : null,
      entry.kind === 'tool_call' ? streamToolDetails(entry) : null]);
  }

  /** Adjacent calls share one latest-call headline; authored prose always divides groups. */
  function renderStreamChunk(root, entries, record, retainedRows, retainedGroups, priorGroups = new Map()) {
    record.rows ||= new Map();
    record.toolGroups ||= new Map();
    const rows = entries.map(entry => {
      const key = entry.kind === 'tool_call' ? `call:${entry.callId || entry.seq}` : `${entry.kind}:${entry.seq}`;
      retainedRows.add(key);
      const signature = streamEntrySignature(entry);
      let cached = record.rows.get(key);
      if (!cached || cached.signature !== signature) {
        const open = cached?.node.open ? new Set([cached.node.dataset.clfCall]) : null;
        const fresh = streamRow(entry, open);
        if (cached && entry.kind === 'tool_call') {
          // Keep the native details owner (including open/focus state). Only changed
          // metadata/panels are replaced; unrelated tool rows are never reconstructed.
          const focused = cached.node.querySelector('summary') === document.activeElement;
          cached.node.replaceChildren(...fresh.childNodes);
          if (fresh.dataset.clfDetailRevision) cached.node.dataset.clfDetailRevision = fresh.dataset.clfDetailRevision;
          else delete cached.node.dataset.clfDetailRevision;
          delete cached.node.dataset.clfDetailAttempted;
          if (focused) cached.node.querySelector('summary')?.focus({ preventScroll: true });
          cached.signature = signature;
        } else cached = { node: fresh, signature };
        record.rows.set(key, cached);
      }
      return cached.node;
    });
    const children = [];
    for (let i = 0; i < entries.length;) {
      if (entries[i].kind !== 'tool_call') { children.push(rows[i++]); continue; }
      let end = i + 1;
      while (end < entries.length && entries[end].kind === 'tool_call') end++;
      if (end - i === 1) { children.push(rows[i++]); continue; }
      const members = rows.slice(i, end);
      const previous = members.map(row => priorGroups.get(row.dataset.clfCall)?.group || row.closest('.clf-stream-tool-group')).find(group =>
        group && record.toolGroups.get(group.dataset.clfGroup) === group && !retainedGroups.has(group.dataset.clfGroup));
      const key = previous?.dataset.clfGroup || `group:${members[0].dataset.clfCall}`;
      retainedGroups.add(key);
      let group = record.toolGroups.get(key);
      if (!group) {
        group = document.createElement('details'); group.className = 'clf-stream-tool-group';
        group.dataset.clfGroup = key;
        const head = document.createElement('summary'); head.className = 'clf-stream-group-head';
        const body = document.createElement('div'); body.className = 'clf-stream-group-body';
        group.append(head, body);
        group.open = members.some(row => row.open || priorGroups.get(row.dataset.clfCall)?.open);
        record.toolGroups.set(key, group);
      }
      // Late canonical prose can split/merge a previously visible run. Each new run
      // inherits the user's open intent before any earlier gap moves its member nodes.
      if (members.some(row => {
        const prior = priorGroups.get(row.dataset.clfCall);
        return prior?.open && prior.group !== group;
      })) group.open = true;
      const latest = entries[end - 1], head = group.firstElementChild;
      const signature = streamEntrySignature(latest);
      if (head.dataset.clfSignature !== signature) {
        head.replaceChildren(...[...members[members.length - 1].querySelector('summary').childNodes].map(node => node.cloneNode(true)));
        head.dataset.clfSignature = signature;
      }
      setAttr(head, 'title', tn('content_tool_calls_count', members.length, '$1 tool call', '$1 tool calls'));
      reconcileStreamChildren(group.lastElementChild, members);
      children.push(group); i = end;
    }
    reconcileStreamChildren(root, children);
  }

  /** The app's own reload/reopen notices on this chat, keyed by the seq each one holds. */
  const repairNoticeRoots = new Map();

  /** An app-owned progress row about the browser being asked to reload or reopen this chat. */
  /** Any browser-reload row, in or out of a turn. */
  function browserRepairRow(entry) {
    return Boolean(
      entry &&
        entry.kind === 'progress' &&
        typeof entry.progressId === 'string' &&
        entry.progressId.startsWith('browser-repair:')
    );
  }

  function repairNotice(entry) {
    if (
      !entry ||
      entry.kind !== 'progress' ||
      entry.turnId ||
      typeof entry.progressId !== 'string' ||
      !entry.progressId.startsWith('browser-repair:')
    ) return false;
    // `browser-repair:<chat>:<id>` names the chat that was reloaded. Compact & resume moves the
    // session on to a new chat, whose log then still holds the source chat's reload; it did not
    // happen here. Older rows name no chat and keep their place.
    const parts = entry.progressId.split(':');
    return parts.length < 3 || parts[1] === CLF_DOM.conversationId();
  }

  /**
   * Paints "Reloaded chat to recover …" into the conversation where it happened.
   *
   * The session log already holds this row: the app files one per repair, and rewrites it in
   * place from "Trying to reload…" to "Reloaded…". It reaches this page on the same feed as
   * every other row and was then dropped, because it names no turn and the turn renderer
   * refuses to guess one. It needs no turn. Its place in the transcript is between turns,
   * and the app's own durable user anchors say which: a notice sits before the first user
   * message the app recorded after it, or after the last turn when none has been. That is
   * the reader's question — "which reload was that?" — answered from the log rather than
   * from a tab that no longer remembers being reloaded.
   *
   * Independent of Overwrite: the notice is about what the app did to this tab, not a
   * re-rendering of ChatGPT's answer, so it shows whenever the page is paired.
   */
  function renderRepairNotices(sourceTurns) {
    const shown = status.connected === true && status.paired === true;
    const notices = shown ? streamEntries.filter(repairNotice) : [];
    const wanted = new Set(notices.map((entry) => entry.seq));
    for (const [seq, root] of repairNoticeRoots) {
      if (wanted.has(seq) && root.isConnected) continue;
      root.remove();
      repairNoticeRoots.delete(seq);
    }
    if (notices.length === 0) return;
    const userTurns = [];
    for (const turn of sourceTurns) {
      if (turn.role !== 'user' || !turn.node || !turn.node.parentElement) continue;
      const message = CLF_DOM.messagesIn(turn).find((held) => held.role === 'user' && userAnchorByMessage.has(held.id));
      const anchor = message ? userAnchorByMessage.get(message.id) : null;
      if (anchor && anchor.seq >= 0) userTurns.push({ node: turn.node, seq: anchor.seq });
    }
    const rootFor = (entry) => {
      let root = repairNoticeRoots.get(entry.seq);
      if (!root) {
        root = document.createElement('div');
        root.className = 'clf-stream clf-repair-notice';
        root.dataset.clfSeq = String(entry.seq);
        repairNoticeRoots.set(entry.seq, root);
      }
      const text = entry.text || '';
      if (root.dataset.clfText !== text) {
        root.dataset.clfText = text;
        root.replaceChildren(streamRow({ ...entry, kind: 'repair' }));
      }
      return root;
    };
    // ChatGPT virtualises the thread, so the user message a notice belongs before may be off
    // screen and out of the DOM. The app's anchors still know it exists: a notice with a later
    // user message anywhere in the chat is not at the tail, and is left unpainted until its
    // slot scrolls back in rather than being pinned under whatever turn happens to be last —
    // which had it travelling with the viewport. Only a notice with nothing after it sits
    // after the last turn.
    const laterAnchor = (seq) => {
      for (const anchor of userAnchorByMessage.values()) if (anchor.seq > seq) return true;
      return false;
    };
    // Every notice is moved only when it is not already where it belongs: a DOM move under
    // the reader's scroll position is the jump presentationScrollActive() exists to prevent.
    const tail = sourceTurns[sourceTurns.length - 1];
    const tailNode = tail ? (tail.nodes || [tail.node])[(tail.nodes || [tail.node]).length - 1] : null;
    let previous = tailNode && tailNode.parentElement ? tailNode : null;
    const before = new Map();
    for (const entry of notices) {
      const next = userTurns.find((held) => held.seq > entry.seq);
      if (next) {
        const list = before.get(next.node) || [];
        list.push(entry);
        before.set(next.node, list);
        continue;
      }
      if (laterAnchor(entry.seq) || !previous) {
        const held = repairNoticeRoots.get(entry.seq);
        if (held) held.remove();
        continue;
      }
      const root = rootFor(entry);
      if (previous.nextSibling !== root) previous.after(root);
      previous = root;
    }
    for (const [node, list] of before) {
      let reference = node;
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const root = rootFor(list[index]);
        if (root.nextSibling !== reference || root.parentElement !== node.parentElement) {
          node.parentElement.insertBefore(root, reference);
        }
        reference = root;
      }
    }
  }

  /**
   * Whether a Fiber descriptor names one of *this* app's connectors.
   *
   * Kept in one place because getting it wrong is silent and total: 1.7.1 split the model
   * surface into a Core and a Desktop connector, and while this test still spelled the
   * single pre-1.7.1 name, no descriptor on any page matched it. Every call then looked
   * like a stranger's — so it produced no attribution evidence and, worse, local rows were
   * classified as ChatGPT-native activity and re-recorded as the assistant's own captions.
   * The names are this install's: the plain ones, or with this computer's suffix when one
   * ChatGPT account is used on several computers ("Chat On Steroids Core (Windows)"). The other
   * computer's calls run there, so they are not ours here (CLF_DOM.connectorNames).
   *
   * Exact names, never a prefix: `Chat On Steroids Backup` would be somebody else's
   * connector, and a prefix test would have this app vouch for its traffic.
   */
  const LEGACY_CONNECTORS = ['TobisComputer'];

  function ourConnectorApp(name) {
    return typeof name === 'string' && (CLF_DOM.connectorNames().includes(name) || LEGACY_CONNECTORS.includes(name));
  }

  function ourConnectorSeen(seen) {
    if (!seen) return false;
    if (typeof seen.own === 'boolean') return seen.own;
    if (ourConnectorApp(seen.app)) return true;
    if (typeof seen.path !== 'string' || !seen.path.startsWith('/')) return false;
    const end = seen.path.indexOf('/', 1);
    return end > 1 && ourConnectorApp(seen.path.slice(1, end));
  }

  /**
   * One visible turn whose viewport position should survive an idle Overwrite repaint.
   *
   * Prefer a user turn: Overwrite mutates assistant sections only, so the user's question is
   * a stable ruler below any historical assistant height that changes. The fallback still
   * helps in a viewport containing only one long assistant response.
   */
  function presentationScrollContainer(node) {
    for (let parent = node && node.parentElement; parent; parent = parent.parentElement) {
      try {
        const style = globalThis.getComputedStyle ? globalThis.getComputedStyle(parent) : null;
        const overflow = style ? String(style.overflowY || '') : '';
        if (/(?:auto|scroll|overlay)/.test(overflow) && parent.scrollHeight > parent.clientHeight + 1) return parent;
      } catch {
        // Keep walking; the window/document fallback below needs no computed style.
      }
    }
    return null;
  }

  function presentationViewportAnchor(sourceTurns) {
    const viewport = Number(globalThis.innerHeight) || Number(document.documentElement && document.documentElement.clientHeight) || 0;
    const pick = (role) => {
      let best = null;
      for (const turn of sourceTurns || []) {
        if (role && turn.role !== role) continue;
        for (const node of turn.nodes || (turn.node ? [turn.node] : [])) {
          if (!node || !node.isConnected || typeof node.getBoundingClientRect !== 'function') continue;
          let rect;
          try {
            rect = node.getBoundingClientRect();
          } catch {
            continue;
          }
          const top = Number(rect && rect.top);
          const bottom = Number(rect && rect.bottom);
          if (!Number.isFinite(top) || !Number.isFinite(bottom)) continue;
          if (bottom < 0 || (viewport > 0 && top > viewport)) continue;
          // Prefer the first fully/partly visible turn below the top edge. If every candidate
          // starts above it, choose the one whose top is closest to the viewport.
          const score = top >= 0 ? top : (viewport > 0 ? viewport : 100000) + Math.abs(top);
          if (!best || score < best.score) best = { node, top, score, scrollRoot: presentationScrollContainer(node) };
        }
      }
      return best;
    };
    return pick('user') || pick(null);
  }

  /** Counteracts only the layout delta caused synchronously by this presentation pass. */
  function restorePresentationViewport(anchor) {
    if (!anchor || !anchor.node || !anchor.node.isConnected || typeof anchor.node.getBoundingClientRect !== 'function') return;
    let after;
    try {
      after = Number(anchor.node.getBoundingClientRect().top);
    } catch {
      return;
    }
    if (!Number.isFinite(after)) return;
    const delta = after - anchor.top;
    if (!Number.isFinite(delta) || Math.abs(delta) < 0.5) return;
    try {
      if (anchor.scrollRoot && anchor.scrollRoot.isConnected) anchor.scrollRoot.scrollTop += delta;
      else if (typeof globalThis.scrollBy === 'function') globalThis.scrollBy(0, delta);
    } catch {
      // Presentation compensation is best effort; never make rendering depend on scroll APIs.
    }
  }

  /** Index exact native placement once per paint, including split response sections. */
  function nativeActivityAnchors(turns, index) {
    const anchors = new Map();
    const invalidTurns = new Set();
    for (const turn of turns) {
      const descriptor = fiberTurnFor(turn);
      if (!descriptor) continue;
      const identity = websiteIdentity(turn, index);
      const sections = turn.nodes || [turn.node];
      for (const match of identity.matches) {
        if (!match.message) continue;
        const rawId = match.message.rawMessageId || match.message.messageId;
        const wanted = `${fiberScanToken}:${descriptor.index}:${encodeURIComponent(rawId)}`;
        const marked = sections.flatMap(section => [...section.querySelectorAll('[data-clf-fiber-message]')])
          .filter(node => !node.closest('.clf-stream'));
        const exact = marked.filter(node => node.getAttribute('data-clf-fiber-message') === wanted);
        const suffix = `:${encodeURIComponent(rawId)}`;
        const contradictory = marked.some(node => {
          const value = node.getAttribute('data-clf-fiber-message') || '';
          return value.endsWith(suffix) && value !== wanted;
        });
        if (identity.conflict || contradictory || exact.length > 1) invalidTurns.add(turn);
        for (const entry of match.entries) {
          const prior = anchors.get(entry.seq);
          if (identity.conflict || contradictory || exact.length !== 1 || !exact[0].parentElement ||
              (anchors.has(entry.seq) && prior?.anchor !== exact[0])) anchors.set(entry.seq, null);
          else anchors.set(entry.seq, { anchor: exact[0], turn });
        }
      }
    }
    return { anchors, invalidTurns };
  }

  const PRESENTED_STREAM_KINDS = new Set(['tool_call', 'progress', 'agent_message', 'chat_error', 'repair']);
  const presentedStreamEntries = entries => (entries || []).filter(entry => PRESENTED_STREAM_KINDS.has(entry.kind));

  /**
   * Exact native assistant nodes divide chronology into independent adjacent gaps. A missing
   * middle anchor cannot make activity cross that boundary: each side mounts only from its
   * own exact left or right neighbour. Native results stay in ChatGPT; status captions
   * are suppressed separately by the same presentation pass.
   */
  function activityGaps(rendered, nativeAnchors) {
    const authored = rendered.filter(entry => entry.kind === 'assistant_message');
    if (!authored.length) {
      const entries = presentedStreamEntries(rendered);
      return { chunks: entries.length ? [{ key: 'activity', entries, anchor: null, before: false }] : [], anchors: [] };
    }
    const gaps = [];
    let entries = [];
    let left = null;
    const publish = (right, key) => {
      const presented = presentedStreamEntries(entries);
      entries = [];
      if (!presented.length) return;
      const leftPlacement = left ? nativeAnchors.get(left.seq) : null;
      const rightPlacement = right ? nativeAnchors.get(right.seq) : null;
      if (leftPlacement) gaps.push({ key, entries: presented, ...leftPlacement, before: false,
        interim: left.final !== true && left.state !== 'final' });
      else if (rightPlacement) gaps.push({ key, entries: presented, ...rightPlacement, before: true });
    };
    for (const entry of rendered) {
      if (entry.kind !== 'assistant_message') {
        entries.push(entry);
        continue;
      }
      publish(entry, `between:${left?.messageId || 'start'}:${entry.messageId || entry.seq}`);
      left = entry;
    }
    publish(null, `after:${left?.messageId || left?.seq || 'end'}`);
    const anchors = authored.map(entry => nativeAnchors.get(entry.seq)?.anchor).filter(Boolean);
    return { chunks: gaps, anchors };
  }

  /** Public progress must remain readable when the provider unmounts its closed activity
   * fold, including an interrupted response that never produced a final answer. */
  function collapsedFoldPlacement(turn, rendered, nativeAnchors) {
    const fold = typeof CLF_DOM.collapsedActivityFold === 'function' ? CLF_DOM.collapsedActivityFold(turn) : null;
    if (!fold) return null;
    const finals = rendered.filter(entry => entry.kind === 'assistant_message' &&
      (entry.final === true || entry.state === 'final'));
    if (finals.length > 1) return null;
    const finalPlacement = finals.length ? nativeAnchors.get(finals[0].seq) : null;
    // A recorded final still needs its exact native renderer. Absence of a final is valid;
    // losing the anchor of a known final is not permission to reconstruct or hide it.
    if (finals.length && (!finalPlacement || finalPlacement.turn !== turn ||
        fold.clip.contains(finalPlacement.anchor) ||
        !(fold.clip.compareDocumentPosition(finalPlacement.anchor) & Node.DOCUMENT_POSITION_FOLLOWING))) return null;
    const nonFinalAuthored = rendered.filter(entry => entry.kind === 'assistant_message' &&
      entry !== finals[0] && entry.final !== true && entry.state !== 'final');
    // An expanded or transitioning fold with any exact public prose still belongs to ChatGPT's
    // native renderer. The text-only projection exists only for the stable closed shape where
    // every non-final authored anchor is absent. Any final remains in its native renderer.
    if (nonFinalAuthored.some(entry => nativeAnchors.get(entry.seq))) return null;
    if (!finalPlacement && !nonFinalAuthored.length) return null;
    const entries = rendered.filter(entry =>
      PRESENTED_STREAM_KINDS.has(entry.kind) ||
      (entry.kind === 'assistant_message' && entry !== finals[0] && entry.final !== true &&
        entry.state !== 'final' && typeof entry.text === 'string' && entry.text.length > 0)
    );
    const anchors = [fold.clip, ...(finalPlacement ? [finalPlacement.anchor] : [])];
    if (!entries.length) return { chunks: [], anchors, fold };
    const owner = finals[0] || nonFinalAuthored[0];
    return {
      chunks: [{ key: `fold:${owner.messageId || owner.seq}`, entries, anchor: fold.clip, before: false }],
      anchors, fold
    };
  }

  /** Native rows are hidden only when Fiber proves this app's exact mounted request. */
  function coveredNativeBlocks(turn, chunks) {
    const mounted = new Map();
    const callKey = entry => `${entry.requestId}\u0000${entry.tool}`;
    for (const entry of (chunks || []).flatMap(chunk => chunk.entries || [])) {
      if (entry.kind !== 'tool_call' || !entry.requestId || !entry.tool || !entry.callId) continue;
      const key = callKey(entry), ids = mounted.get(key) || new Set();
      ids.add(entry.callId); mounted.set(key, ids);
    }
    if (!mounted.size) return [];
    const descriptor = fiberTurnFor(turn);
    if (!descriptor) return [];
    const callsByMessage = new Map();
    const nativeCalls = new Map();
    for (const call of descriptor.calls || []) {
      if (!call?.messageId) continue;
      const held = callsByMessage.get(call.messageId) || [];
      held.push(call);
      callsByMessage.set(call.messageId, held);
      if (call.answered === true && call.requestId && call.tool) {
        const key = callKey(call), ids = nativeCalls.get(key) || new Set();
        ids.add(call.messageId); nativeCalls.set(key, ids);
      }
    }
    const covered = [];
    for (const block of CLF_DOM.toolBlocks(turn)) {
      const row = fiberFor(block);
      if (!row || row.answered !== true || !ourConnectorSeen(row) || !row.messageId) continue;
      const exact = callsByMessage.get(row.messageId) || [];
      if (exact.length !== 1 || exact[0].answered !== true || !exact[0].requestId || row.tool !== exact[0].tool) continue;
      const key = callKey(exact[0]);
      // request_id can cover several calls. Coverage must not spend one mounted
      // read to hide another result from the same response before it is recorded.
      if ((mounted.get(key)?.size || 0) >= (nativeCalls.get(key)?.size || Infinity)) covered.push(block);
    }
    return covered;
  }

  /** Display-only native status rows, independent of local call recording/placement. */
  function nativeStatusRows(turn) {
    const descriptor = fiberTurnFor(turn);
    if (!descriptor || descriptor.conversationId !== conversationId) return { summaries: [], thoughts: [] };
    const summaries = CLF_DOM.activitySummaryRows(turn);
    // Overwrite presents recorded calls instead of native thinking/status captions,
    // including before the first call can be recorded or mounted. A status needs no copy;
    // its exact current Fiber identity still separates it from authored prose/results.
    const ids = (descriptor.thoughtNotifications || [])
      .filter(entry => entry?.kind === 'thought_notification')
      .map(entry => entry.messageId);
    return { summaries, thoughts: ids.length ? CLF_DOM.thoughtActivityRows(turn, fiberScanToken, descriptor.index, ids) : [] };
  }

  function renderStreams() {
    // Do not mount chat A's durable stream into a fresh-composer DOM while its future chat B
    // still has no route id (or after the route changed before observe() processed it).
    // Keeping the existing DOM untouched also preserves the harmless transient-null case.
    if (conversationId && CLF_DOM.conversationId() !== conversationId) return;
    // Overwrite owns activity ordering, while ChatGPT remains the sole renderer for the answer,
    // code/document blocks and response actions. Rebuilding that subtree from captured HTML lost
    // React behavior and site-specific structure by construction.
    const enabled = renderStreamAllowed() && status.connected === true && status.paired === true;
    // Historical sections are mounted/unmounted *because* a user is moving the viewport.
    // Mutating those fresh mounts during the same wheel/touch/key burst changes document
    // height underneath browser scroll anchoring and is the source of the live up/down jump.
    // Existing synthetic roots are frozen for the same reason: Fiber can fill in while the
    // gesture is active, but presentation waits until the reader has stopped moving.
    // A pending MAIN scan may already have restamped the DOM while its reply is
    // still queued. Those stamps are not a contradiction of the previous frame.
    // Its accepted result repaints above; Off always restores the native view.
    if (enabled && (presentationScrollActive() || fiberAsking)) return;
    const syncNativeActivity = (turn, covered = [], presentation = null) => {
      const statuses = enabled ? nativeStatusRows(turn) : { summaries: [], thoughts: [] };
      CLF_DOM.hideActivity(turn, covered, statuses.thoughts, statuses.summaries, presentation);
    };
    const sourceTurns = typeof CLF_DOM.presentationTurns === 'function' ? CLF_DOM.presentationTurns() : CLF_DOM.turns();
    const viewportAnchor = presentationViewportAnchor(sourceTurns);
    // A stable `data-turn-id` is not required for presentation. ChatGPT transiently and, in
    // some renderer builds, permanently exposes assistant sections without one. The preceding
    // user message id is a stronger durable boundary anyway, so an id-less response with an
    // exact user anchor must still be reconstructable instead of randomly falling back native.
    const assistantTurns = sourceTurns.filter((turn) => turn.role === 'assistant');
    const groups = streamTurnGroups(streamEntries);
    const renderIndex = streamRenderIndex(streamEntries, groups);
    const nativePlacement = nativeActivityAnchors(assistantTurns, renderIndex);
    const newest = assistantTurns[assistantTurns.length - 1] || null;
    // Which reconstructions have already been painted in this pass. See the dedupe below.
    const painted = new Set();
    const seenStreamKeys = new Set();
    const releaseRoot = (key) => {
      if (!key) return;
      for (const chunk of streamRootsByKey.get(key)?.chunks.values() || []) chunk.remove();
      streamRootsByKey.delete(key);
      for (const candidate of assistantTurns) {
        const sections = candidate.nodes || (candidate.node ? [candidate.node] : []);
        if (!sections.some(node => node.dataset?.clfStreamKey === key)) continue;
        for (const node of sections) if (node.dataset?.clfStreamKey === key) delete node.dataset.clfStreamKey;
        CLF_DOM.replaceActivity(candidate, null, false);
        syncNativeActivity(candidate);
      }
    };
    for (let turnIndex = 0; turnIndex < assistantTurns.length; turnIndex++) {
      const turn = assistantTurns[turnIndex];
      if (turn.role !== 'assistant') continue;
      const nodes = turn.nodes || (turn.node ? [turn.node] : []);
      const priorKeys = new Set(
        nodes
          .map((node) => node && node.dataset ? node.dataset.clfStreamKey : '')
          .filter(Boolean)
      );
      const priorKey = priorKeys.size === 1 ? priorKeys.values().next().value : null;
      // Through the generation key, not the page's turn id. Everything this script reports
      // is now filed under a locally minted key, because ChatGPT reuses `data-turn-id` from
      // one turn to the next; comparing the DOM id against that key matches nothing, so the
      // live turn was never recognised as live and the reconstruction it is for — the page
      // ordering, the commentary in its own place — never ran at all.
      let localId = localGenerationOf(turn);
      if (generating && turn === newest) {
        const active = generationTurn();
        localId = active === turn ? turnId : null;
      }
      const localGroup = localId ? groups.find((group) => group.id === localId) || null : null;
      const activeNewest = generating && turn === newest;
      const anchorRender = anchoredRenderForTurn(
        turn,
        sourceTurns,
        groups,
        activeNewest ? localGroup : null,
        activeNewest && !localGroup
      );
      // The active newest turn is owned only by the local generation this document observed.
      // While generationTurn() cannot bind it yet, leave ChatGPT native. A stale Fiber stamp
      // or settled node tombstone can describe the previous turn during React reuse, so
      // website-id reconciliation is deliberately reserved for historical/reloaded turns.
      const identityRender = activeNewest
        ? websiteRenderForTurn(turn, groups, localGroup, renderIndex)
        : localId !== null
          ? websiteRenderForTurn(turn, groups, localGroup, renderIndex)
          : websiteRenderForTurn(turn, groups, null, renderIndex);
      const identity = websiteIdentity(turn, renderIndex);
      const identityConflict = identity.conflict || identity.matches.some(match => match.aliased &&
        match.entries.some(entry => localId && entry.turnId && entry.turnId !== localId));
      const anchorGroup = anchorRender?.group || null;
      const identityGroup = identityRender?.group || null;
      const anchorOwnerIds = new Set((anchorRender?.entries || []).map(entry => entry.turnId).filter(Boolean));
      const authoredOwnerConflict = Boolean(anchorRender && identity.messageMatches.some(match =>
        match.entries.some(entry => entry.turnId && !anchorOwnerIds.has(entry.turnId))));
      const ownerConflict = Boolean(
        nativePlacement.invalidTurns.has(turn) || authoredOwnerConflict ||
        (anchorGroup && identityGroup && anchorGroup.id !== identityGroup.id)
      );
      let websiteRender = anchorRender || identityRender;
      if (anchorRender && identityRender && !ownerConflict) {
        const joined = new Map();
        for (const entry of anchorRender.entries || []) joined.set(entry.seq, entry);
        for (const entry of identityRender.entries || []) joined.set(entry.seq, entry);
        websiteRender = { group: anchorGroup || identityGroup, entries: chronological([...joined.values()]) };
      }
      const group = websiteRender ? websiteRender.group : null;
      // Fallback for old/unit feeds that predate turn_start/turn_end in /activity.
      const raw = websiteRender
        ? websiteRender.entries
        : streamEntries.filter(
            (entry) => localId !== null && entry.turnId === localId
          );
      const rendered = visibleStream(raw, group ? group.id : localId || turn.id);
      // The reconstruction this section is about to show, named by what it reconstructs
      // rather than by the section showing it. Deliberately not `turn.id`: a section with no
      // id of its own still reconstructs a specific response, and that is the thing that
      // must not be painted twice.
      const groupKey = group ? group.id : localId || null;
      // A reload/history reconstruction can be proven entirely by canonical ChatGPT message
      // ids even when no local lifecycle group survived. Those ids are already the authority
      // used by websiteRenderForTurn(); use them as the sibling-root key too so moving the
      // stream out of the React section does not throw away that identity.
      const renderedMessageIds = [...new Set(
        rendered.filter(entry => entry && entry.kind === 'assistant_message').map(entry => entry.messageId).filter(Boolean)
      )];
      const canonicalKey = renderedMessageIds.length > 0 ? `messages:${renderedMessageIds.join(',')}` : null;
      // Once this exact native turn already points at a sibling stream, keep that render key.
      // Reload-only canonical capture may discover another assistant message on a later scan;
      // replacing `messages:a` with `messages:a,b` would manufacture a second visible sibling
      // for the same response until the old root aged out. A real local lifecycle group is
      // stronger and may replace the fallback key; otherwise prior ownership stays stable only
      // while the current stable website objects still overlap the root that key names. A React
      // section reused for the next response keeps its old data attribute, and letting that stale
      // attribute outrank a disjoint canonical message is the presentation-order bug that painted
      // a later transcription above the user's newest turn.
      const compatiblePriorKey = priorStreamRootCompatible(priorKey, rendered) ? priorKey : null;
      const streamKey = groupKey || compatiblePriorKey || canonicalKey;
      if (streamKey) seenStreamKeys.add(streamKey);
      let existing = streamKey ? streamRootsByKey.get(streamKey) || null : null;
      // Completion can replace the whole assistant section while promoting its response key.
      // With no copied priorKey, recover only the unique record containing exact current call
      // ids; moving that record preserves the native disclosure nodes and their user-owned open
      // state. The already-computed response ownership fences this join before it can mutate.
      let remounted = null;
      if (!existing && streamKey && websiteRender && !identityConflict && !ownerConflict) {
        remounted = remountedStreamRecord(streamKey, rendered);
        if (remounted) {
          existing = remounted.record;
          streamRootsByKey.delete(remounted.key);
          streamRootsByKey.set(streamKey, existing);
        }
      }
      const rootConflict = Boolean(existing && !remounted && strongStreamIdentityKeys(rendered).size &&
        !priorStreamRootCompatible(streamKey, rendered));
      if (!enabled || identityConflict || ownerConflict || rootConflict) {
        releaseRoot(priorKey); releaseRoot(streamKey);
        CLF_DOM.replaceActivity(turn, null, false);
        syncNativeActivity(turn);
        continue;
      }
      if (priorKey && priorKey !== streamKey) {
        if (!existing && compatiblePriorKey) {
          existing = streamRootsByKey.get(priorKey) || null;
          streamRootsByKey.delete(priorKey);
          if (existing && streamKey) streamRootsByKey.set(streamKey, existing);
        } else if (compatiblePriorKey && !painted.has(priorKey)) releaseRoot(priorKey);
      }
      const placement = collapsedFoldPlacement(turn, rendered, nativePlacement.anchors) ||
        activityGaps(rendered, nativePlacement.anchors);
      const gaps = placement?.chunks;
      if (!streamKey || !gaps) {
        releaseRoot(streamKey);
        CLF_DOM.replaceActivity(turn, null, false);
        syncNativeActivity(turn);
        continue;
      }
      // React can move an already-owned request-only section across a newly mounted user row.
      // A request id cannot mint ownership, but the still-connected compatible root already
      // has it. Preserve that exact root until authored identity appears or contradicts it;
      // an old-known/new-unknown authored descriptor never enters this branch.
      if (!websiteRender && compatiblePriorKey && existing &&
          identity.messageMatches.length === 0 && identity.missingMessages === false) {
        for (const node of nodes) if (node.dataset) setData(node, 'clfStreamKey', streamKey);
        // Root continuity is presentation identity, not continuing proof that a native
        // connector row is covered. Re-evaluate the current answered/app/request evidence on
        // every paint so an in-flight or restamped row becomes visible immediately.
        syncNativeActivity(turn, coveredNativeBlocks(turn, gaps));
        painted.add(streamKey);
        continue;
      }
      if (gaps.length === 0) {
        // Lifecycle rows remain in the canonical stream and still participate in ownership,
        // but their CSS-hidden rows must not manufacture a margin-only transcript root.
        const record = existing || { chunks: new Map(), strongKeys: [], completeAt: 0, anchors: [] };
        for (const root of record.chunks.values()) root.remove();
        record.chunks.clear();
        record.rows?.clear();
        record.toolGroups?.clear();
        record.completeAt = Date.now();
        record.strongKeys = [...strongStreamIdentityKeys(rendered)];
        record.anchors = placement.anchors;
        streamRootsByKey.set(streamKey, record);
        for (const node of nodes) if (node.dataset) setData(node, 'clfStreamKey', streamKey);
        CLF_DOM.replaceActivity(turn, null, true);
        syncNativeActivity(turn, [], websiteRender ? placement : null);
        painted.add(streamKey);
        continue;
      }
      const record = existing || { chunks: new Map(), strongKeys: [], completeAt: 0, anchors: [] };
      streamRootsByKey.set(streamKey, record);
      const priorGroups = new Map();
      for (const group of record.toolGroups?.values() || []) {
        for (const row of group.querySelectorAll('[data-clf-call]')) {
          priorGroups.set(row.dataset.clfCall, { group, open: group.open });
        }
      }
      let focused = null;
      for (const chunk of record.chunks.values()) for (const disclosure of chunk.querySelectorAll('details.clf-stream-tool-disclosure')) {
        if (disclosure.querySelector('summary') === document.activeElement) focused = disclosure.dataset.clfCall;
      }
      const kept = new Set();
      const retainedRows = new Set(), retainedGroups = new Set();
      for (const gap of gaps) {
        kept.add(gap.key);
        const root = record.chunks.get(gap.key) || document.createElement('div');
        if (root.className !== 'clf-stream') root.className = 'clf-stream';
        setData(root, 'clfKey', streamKey);
        setData(root, 'clfGap', gap.key);
        setData(root, 'clfTurn', turn.id || groupKey || 'anchored');
        renderStreamChunk(root, gap.entries, record, retainedRows, retainedGroups, priorGroups);
        record.chunks.set(gap.key, root);
        CLF_DOM.replaceActivity(gap.turn || turn, root, true, gap);
      }
      for (const [key, root] of record.chunks) if (!kept.has(key)) { root.remove(); record.chunks.delete(key); }
      for (const key of record.rows?.keys() || []) if (!retainedRows.has(key)) record.rows.delete(key);
      for (const key of record.toolGroups?.keys() || []) if (!retainedGroups.has(key)) record.toolGroups.delete(key);
      for (const root of record.chunks.values()) {
        for (const disclosure of root.querySelectorAll('details.clf-stream-tool-disclosure[open]')) {
          void requestRecordedDetail(disclosure);
        }
      }
      if (focused) for (const root of record.chunks.values()) {
        const summary = [...root.querySelectorAll('details.clf-stream-tool-disclosure')]
          .find(node => node.dataset.clfCall === focused)?.querySelector('summary');
        if (summary && document.activeElement !== summary) summary.focus({ preventScroll: true });
      }
      record.completeAt = Date.now();
      record.strongKeys = [...strongStreamIdentityKeys(rendered)];
      record.anchors = placement.anchors;
      for (const node of nodes) if (node.dataset) setData(node, 'clfStreamKey', streamKey);
      CLF_DOM.replaceActivity(turn, null, true);
      syncNativeActivity(turn, coveredNativeBlocks(turn, gaps), websiteRender ? placement : null);
      painted.add(streamKey);
    }
    for (const [key, record] of streamRootsByKey) {
      if (seenStreamKeys.has(key)) continue;
      // React can replace a section one paint before Fiber identifies its successor.
      // Keep detached disclosure state for the existing bounded grace; reclaiming
      // still requires exact call/message proof in remountedStreamRecord above.
      if (!enabled || Date.now() - record.completeAt >= REPLACEMENT_GRACE_MS) releaseRoot(key);
    }
    renderRepairNotices(sourceTurns);
    restorePresentationViewport(viewportAnchor);
  }

  /**
   * Rows the app rewrites in place under the seq they first appeared at. Canonical assistant
   * messages update by messageId instead. `progress` is here because the app's supersession
   * contract sends the rewrite under `origin`: the repair row that turns from "Trying to
   * reload…" into "Reloaded…" is one row, and the page can only show that if it takes it.
   */
  const UPSERT_KINDS = new Set(['progress', 'page_tool', 'tool_call']);

  /** What a stream entry currently says, including disclosure freshness metadata. */
  const snapshotText = (entry) => (entry ? (entry.kind === 'tool_call'
    ? JSON.stringify([entry.summary, entry.detailRevision, entry.displayOutcome, entry.durationMs, entry.changes, entry.process, entry.endsActivity])
    : entry.kind === 'page_tool' ? entry.label : entry.text) : undefined);
  /** A revision-only detail replacement is presentation, not evidence of fresh model work. */
  const workSnapshotText = (entry) => (entry ? (entry.kind === 'tool_call'
    ? JSON.stringify(entry.summary)
    : entry.kind === 'page_tool' ? entry.label : entry.text) : undefined);

  let settingsPulling = false;

  /**
   * The two settings, read without a conversation to read them from.
   *
   * Only for the id-less case. Everywhere else /activity carries the same fields plus the
   * ones that are per chat — the objective, the block, the draft — and taking them from here
   * instead would quietly drop those. The goal typed into a New Chat is this tab's own until
   * ChatGPT issues an id, so it is layered back on rather than read from an app that has
   * nowhere to store it yet.
   */
  async function pullSettings() {
    if (settingsPulling) return;
    settingsPulling = true;
    try {
      const reply = await ask({ type: 'settings_get' });
      if (!alive || CLF_DOM.conversationId() || !reply || reply.ok !== true || !reply.data) return;
      context = readContext(reply.data.context) || context;
      if (typeof reply.data.followOutput === 'boolean') followOutput = reply.data.followOutput;
      if (typeof reply.data.mentionCore === 'boolean') mentionCore = reply.data.mentionCore;
      if (typeof reply.data.mentionPlugins === 'boolean') mentionPlugins = reply.data.mentionPlugins;
      if (reply.data.goal && typeof reply.data.goal === 'object') {
        goalConfig = {
          ...reply.data.goal,
          objective: pendingObjective,
          // A goal held here is a chat being opened right now, and the mode it was opened in
          // is this tab's to state: the app answered with the app-wide switch, which has no
          // opinion about a conversation that does not exist yet.
          ...(pendingObjective ? { enabled: true, mode: pendingObjectiveMode } : {})
        };
      }
      renderControl();
      renderMenu();
    } finally {
      settingsPulling = false;
    }
  }

  /**
   * ChatGPT's tool approval card, answered from the app (2.1.38). Each card element gets one id for
   * as long as it stands; the app files an answer for that id, and this document presses Deny or
   * Allow once only while it still shows that very card. Each answer token is carried out once, and
   * its outcome travels back on the next poll.
   */
  const approvalCardIds = new WeakMap();
  const approvalTokensDone = new Set();
  let approvalResult = null;
  function currentApprovalCard() {
    const card = CLF_DOM.approvalCard();
    if (!card) return null;
    if (!approvalCardIds.has(card.node)) approvalCardIds.set(card.node, crypto.randomUUID());
    return { id: approvalCardIds.get(card.node), lines: card.lines, allow: card.allow, more: card.more === true, node: card.node };
  }
  function answerApproval(answer) {
    if (!answer || typeof answer.token !== 'string' || approvalTokensDone.has(answer.token)) return;
    approvalTokensDone.add(answer.token);
    const card = currentApprovalCard();
    const outcome = card && card.id === answer.cardId ? CLF_DOM.answerApprovalCard(card.node, answer.choice) : 'card_changed';
    approvalResult = { token: answer.token, outcome };
    setTimeout(() => void pullActivity(), 400);
  }

  async function pullActivity() {
    if (!CLF_DOM.conversationId()) {
      // A New Chat has no feed: /activity is addressed by conversation, and this composer is
      // in none. The sheet above it still has to say what the settings are, because a goal
      // can be written here and the first message is what the goal produces. Deliberately
      // read off the route rather than the id this tab is holding — that id belongs to the
      // chat before this composer, and so does its goal. See composerChat().
      await pullSettings();
      return;
    }
    if (pulling || !conversationId || CLF_DOM.conversationId() !== conversationId) return;
    pulling = true;
    const forId = conversationId;
    const forEpoch = epoch;
    const current = () => alive && conversationId === forId && epoch === forEpoch;
    const approvalCard = currentApprovalCard();
    const sentResult = approvalResult;
    try {
      const reply = await ask({
        type: 'activity',
        conversationId,
        since,
        // Initial/loading state is unknown; only a completed scan or repair can report health.
        fiber: fiberPresent === null ? undefined : !fiberPresent ? 'absent' : fiberTurns.size === 0 ? 'empty' : 'ok',
        // This document's own open turn, which it closes itself on end_turn or after ten
        // minutes without progress. Keeps a long-thinking worker from being slept as silent.
        generating,
        // ChatGPT's own approval card: the turn waits for a person, so the app tells them and
        // shows its words, and an answer given in the app comes back on this same feed.
        approval: Boolean(approvalCard),
        ...(approvalCard ? { approvalCard: { id: approvalCard.id, lines: approvalCard.lines, allow: approvalCard.allow, more: approvalCard.more } } : {}),
        ...(sentResult ? { approvalResult: sentResult } : {})
      });
      if (sentResult && reply && reply.ok === true && approvalResult === sentResult) approvalResult = null;
      // Any answer for this chat, even a failure, ends the wait for the app's first word on its
      // history Retry (#2076): an app that cannot be reached leaves the page's own rule.
      if (CLF_DOM.conversationId() === forId) appHistoryAnsweredFor = forId;
      const pullFailed = !reply || reply.ok !== true || !reply.data;
      // Only this visit's own pull may say so: one begun in A can finish after A -> B -> A, when the route
      // matches again but `current()` rejects it (CodeRabbit on #2638).
      if (current() && CLF_DOM.conversationId() === forId) appHistoryPullFailedFor = pullFailed ? forId : null;
      if (pullFailed) {
        // Keep waiting only for failures that can genuinely mean "the local app/worker is
        // not reachable yet". A structured application refusal is an answer to the identity
        // question, so it must release the gate rather than freezing this page forever.
        if (current()) { operationProgress = null; injectStage(); }
        if (resumeIdentityPending && appAnswered(reply)) resumeIdentityPending = false;
        return;
      }
      if (!current()) return;
      const data = reply.data;
      if (data.approvalAnswer) answerApproval(data.approvalAnswer);
      // Popup-only. `sessionId` is the app saying it has a session for this exact chat,
      // which is the difference between "delivered" and "the app is actually recording it".
      observed.session = typeof data.sessionId === 'string' ? data.sessionId : null;
      observed.pulledAt = Date.now();
      if (data.retiredWorker && typeof data.retiredWorker === 'object') {
        const worker = String(data.retiredWorker.id || 'worker');
        const reason = String(data.retiredWorker.reason || 'its sub-agent run ended');
        localError = t(
          'content_worker_retired',
          '$1 was retired because $2. This chat can no longer use local tools.',
          [worker, reason]
        );
        if (retirementHandledFor !== forId) {
          retirementHandledFor = forId;
          const stop = CLF_DOM.stopButton();
          if (stop && typeof stop.click === 'function') stop.click();
          emit({ kind: 'chat_error', text: localError });
        }
        renderControl();
        return;
      }
      if (data.resetActivity === true) {
        // The app deliberately bounded an old/reload cursor to its newest presentation
        // window. Replace, never merge, or stale rows from before the gap would survive
        // beside the authoritative tail and appear to jump across turns.
        streamBySeq.clear();
        streamMessageSeq.clear();
        userAnchorByMessage.clear();
        const truncatedFrom = Number(data.truncatedFrom);
        if (Number.isFinite(truncatedFrom) && truncatedFrom >= 0) since = truncatedFrom;
      }
      for (const anchor of Array.isArray(data.userAnchors) ? data.userAnchors : []) {
        const seq = Number(anchor && anchor.seq);
        const messageId = typeof (anchor && anchor.messageId) === 'string' ? anchor.messageId : '';
        if (!Number.isFinite(seq) || !messageId) continue;
        userAnchorByMessage.set(messageId, { seq, time: Number(anchor.time) || 0, messageId });
      }
      if (userAnchorByMessage.size > 2000) {
        const oldest = [...userAnchorByMessage.values()]
          .sort((a, b) => Number(a.seq) - Number(b.seq))
          .slice(0, userAnchorByMessage.size - 2000);
        for (const anchor of oldest) userAnchorByMessage.delete(anchor.messageId);
      }
      const freshStream = Array.isArray(data.stream) ? data.stream : [];
      let streamAdded = 0;
      let exactTurnActivity = false;
      let activityKind = null;
      let resumedStoppedTurn = false;
      // A reload row inside the turn is the app's doing, not the model's: it must not read as
      // the turn still working.
      const isWork = (entry) =>
        entry &&
        (entry.turnId === turnId || steeredTurns.has(entry.turnId)) &&
        !(entry.kind === 'tool_call' && entry.process && entry.process.completedAt !== undefined) &&
        !(entry.kind === 'assistant_message' && (entry.final === true || entry.state === 'final')) &&
        !(fiberSettled?.reason === 'thinking_failed' && entry.time <= fiberSettled.endedAt) &&
        !browserRepairRow(entry) &&
        (entry.kind === 'tool_call' ||
          entry.kind === 'page_tool' ||
          entry.kind === 'progress' ||
          entry.kind === 'assistant_message');
      for (const entry of freshStream) {
        const seq = Number(entry && entry.seq);
        if (!Number.isFinite(seq)) continue;
        if (seq >= since) since = seq + 1;
        // The app's own verdict on a request id, arriving on the feed this page already
        // polls. `request_id` means it resolved the call to this conversation; anything
        // else means the call reached the app but could not be placed by its id.
        if (entry.kind === 'tool_call' && entry.requestId) {
          traceStage(entry.requestId, 'app', entry.attribution);
          traceStage(entry.requestId, 'tool', entry.tool);
        }
        if (entry && entry.kind === 'assistant_message' && entry.messageId) {
          const messageId = String(entry.messageId);
          const priorSeq = streamMessageSeq.get(messageId);
          if (entry.retracted === true) {
            if (Number.isFinite(priorSeq)) streamBySeq.delete(priorSeq);
            streamMessageSeq.delete(messageId);
            streamAdded++;
            continue;
          }
          const prior = Number.isFinite(priorSeq) ? streamBySeq.get(priorSeq) : null;
          const changed = !prior || snapshotText(prior) !== snapshotText(entry);
          if (Number.isFinite(priorSeq)) streamBySeq.delete(priorSeq);
          streamMessageSeq.set(messageId, seq);
          streamBySeq.set(seq, entry);
          streamAdded++;
          if (
            pendingPresentation &&
            messageId === pendingPresentation.messageId &&
            (entry.final === true || entry.state === 'final') &&
            String(entry.text || '') === pendingPresentation.text
          ) {
            settlePresentation();
          }
          if (changed && isWork(entry)) { exactTurnActivity = true; activityKind = entry.kind; }
          continue;
        }
        // Commentary and native tool rows arrive again as they change, under the seq they
        // first appeared at — that is what keeps one caption one row instead of a new row
        // per redraw, and one tool row instead of one per relabel. So a repeat of a seq we
        // hold replaces it rather than being discarded as already seen.
        //
        // Native labels and process statuses, not just progress. `page_tool` supersession was added on the app side
        // and then dropped here, because a held entry of any other kind fell straight
        // through this guard: `Inspecting files` could never become `Inspected files`.
        const held = streamBySeq.get(seq);
        let workChanged = true;
        if (held) {
          if (!entry || entry.kind !== held.kind || !UPSERT_KINDS.has(held.kind)) continue;
          if (snapshotText(held) === snapshotText(entry)) continue;
          workChanged = workSnapshotText(held) !== workSnapshotText(entry);
        }
        if (entry.kind === 'tool_call' && typeof entry.callId === 'string' &&
            Number.isSafeInteger(entry.detailRevision) && entry.detailRevision > 0) {
          invalidateDetailCall(entry.callId, entry.detailRevision);
        }
        streamBySeq.set(seq, entry);
        streamAdded++;
        if (workChanged && isWork(entry) && (entry.kind !== 'page_tool' || !held)) { exactTurnActivity = true; activityKind = entry.kind; }
        // The app has re-proven this exact response from a call STARTED after Stop.
        // Old results, history revisions, another turn, and a finish call cannot
        // withdraw intent. The main process still owns the actual reload ticket.
        if (!held && stopRequestedAt && !fiberTerminalMessageId && data.activeTurnId === turnId && !data.stopTurn &&
            entry.kind === 'tool_call' && entry.attribution === 'request_id' && entry.turnId === turnId &&
            !['session_finish', 'keep_astra_on_forever'].includes(entry.tool) &&
            Number.isFinite(entry.time) && entry.time > stopRequestedAt && entry.time <= Date.now()) {
          stopRequestedAt = 0;
          resumedStoppedTurn = true;
        }
      }
      if (streamAdded > 0) trimStream();
      if (exactTurnActivity) noteTurnProgress(turnId, `app-${activityKind}`);

      const fresh = Array.isArray(data.entries) ? data.entries : [];
      for (const entry of fresh) {
        const seq = Number(entry && entry.seq);
        if (!Number.isFinite(seq)) continue;
        // Old app builds expose only this compatibility list. It has no presentation owner
        // anymore, but it still advances the shared cursor past what was delivered.
        if (seq >= since) since = seq + 1;
      }
      const nextSince = Number(data.nextSince);
      if (Number.isFinite(nextSince) && nextSince > since) since = nextSince;
      job = data.job || null;
      operationProgress = data.progress || null;
      pendingTools = Number.isFinite(Number(data.pendingTools)) ? Number(data.pendingTools) : 0;
      // The durable response can arrive after boot's empty/refused activity
      // reply. Until this document has owned a turn, exact question proof may
      // still restore it through this same feed, even after native completion.
      appActiveTurnId = typeof data.activeTurnId === 'string' && data.activeTurnId ? data.activeTurnId : null;
      appSettledQuestionId = typeof data.settledQuestionId === 'string' && data.settledQuestionId ? data.settledQuestionId : null;
      if (!generating && pendingTools > 0 && appActiveTurnId === turnId && fiberSettled?.reason === 'thinking_failed') noteTurnProgress(turnId, 'tool-resumed');
      const recordedQuestionId = typeof data.recordedQuestionId === 'string' ? data.recordedQuestionId : null;
      if (resumedStoppedTurn && !generating && appActiveTurnId === turnId) resumeStoppedTurn(recordedQuestionId);
      reconcileReopenedStop(data, recordedQuestionId);
      const lateAdoption = !generating && !turnId && genCount === 0 && !stopRequestedAt && !commandAttempt &&
        recordedQuestionId && stopQuestionMatches(recordedQuestionId);
      if (resumeIdentityPending || lateAdoption) {
        // Runtime activity can expire while the durable generation still owns
        // this question. Reload must retain that identity without turning the
        // expired activity projection into a new user send.
        const recordedTurnId = typeof data.recordedTurnId === 'string' && data.recordedTurnId ? data.recordedTurnId : appActiveTurnId;
        // A reopened Stop target must prove the original question before adoption
        // can anchor native messages under its old local turn. Hydration may lag
        // this first response; retain the existing gate until proof or expiry.
        const stopReady = !data.stopTurn || (data.stopTurn.turnId === recordedTurnId && stopQuestionMatches(data.stopTurn.userMessageId));
        if (!recordedTurnId || stopReady) {
          resumeIdentityPending = false;
          if (recordedTurnId) adoptOpenTurn(recordedTurnId, data.stopTurn?.userMessageId ?? recordedQuestionId);
        }
      }
      tokens = Number.isFinite(Number(data.tokens)) ? Number(data.tokens) : 0;
      context = readContext(data.context);
      if (typeof data.followOutput === 'boolean') followOutput = data.followOutput;
      if (typeof data.mentionCore === 'boolean') mentionCore = data.mentionCore;
      if (typeof data.mentionPlugins === 'boolean') mentionPlugins = data.mentionPlugins;
      // The goal loop's settings and, while one is running, the draft itself: its stage, the
      // text OpenRouter has streamed so far, and — once it is `ready` — the message to type.
      // Nothing is typed here; maybeSendGoalReply below owns that, after the pull has
      // finished and the page has been repainted with what the draft is doing.
      const goalBefore = JSON.stringify([goalConfig?.enabled ?? null, goalConfig?.objective ?? null, bootstrap]);
      goalConfig = data.goal && typeof data.goal === 'object' ? data.goal : null;
      // Whether the app still owes this chat work, and its own hold on the chat's history (#2076).
      // Bound to the chat this reply was asked for, and only while the page still shows it
      // (CodeRabbit on #2080): a reply for chat A never speaks for chat B.
      if (CLF_DOM.conversationId() === forId) {
        appHistoryAnsweredFor = forId;
        appHistoryRetry = data.historyRetry && typeof data.historyRetry === 'object'
          ? { conversationId: forId, wanted: data.historyRetry.wanted !== false,
            until: Number.isFinite(data.historyRetry.until) ? data.historyRetry.until : 0, at: Date.now() } : null;
      }
      if (goalConfig) goalDraft = goalConfig.draft || null;
      const nextBootstrap = data.bootstrap === 'resume' || data.bootstrap === 'worker' ? data.bootstrap : null;
      bootstrapOwner = nextBootstrap && typeof data.bootstrapMessageId === 'string' && data.bootstrapMessageId
        ? { conversationId: forId, epoch: forEpoch, messageId: data.bootstrapMessageId } : null;
      bootstrap = nextBootstrap;
      // The app has this conversation as a resume destination: the continuation committed —
      // from this page's ACK, or from the marker another observation found. Either way the
      // marked message is history now and the gate that kept this document from journaling
      // into a shadow session has nothing left to protect. Only a session with a resume origin
      // says so; a session that attribution opened for a stranger does not.
      if (continuationJournalPending && bootstrap === 'resume' && observed.session) {
        releaseContinuationJournal();
      }
      bootstrapAgent = typeof data.bootstrapAgent === 'string' && data.bootstrapAgent ? data.bootstrapAgent : null;
      if (job && job.busy) pressedAt = 0;
      // The local phase describes this tab's part of a native compaction, which is over
      // the moment the app's job has moved past waiting for the handoff. Leaving it set
      // would make the button go on saying "ChatGPT is writing…" over a finished job.
      if (!job || job.stage !== 'handoff-pending') {
        nativePhase = '';
        if (!job || !job.busy) nativeBusy = false;
      }
      // Before painting, not after: a row's fold count decides which call goes on it, and
      // painting first would label from a stale count and then have to move it.
      await refreshFiber();
      // Push page observations immediately after the Fiber pass instead of waiting for the
      // normal recorder debounce. The next fast live pull can then consume them; emit/flush is
      // idempotent at the app boundary, so this tightens latency without manufacturing rows.
      void flush();
      // Checked again: refreshFiber() talks to the page context, so the tab can move
      // between the check above and the painting below.
      if (!current()) return;
      paint();
      renderStreams();
      foldBootstrap();
      renderControl();
      injectStage();
      // A pull that brought the Goal settings or this chat's resume role re-reads the transcript
      // with them. A page settled before this pull (a hidden tab) has nothing else to wake it.
      if (JSON.stringify([goalConfig?.enabled ?? null, goalConfig?.objective ?? null, bootstrap]) !== goalBefore) observe();
      // The activity snapshot is now authoritative and visible. Arm the next read before
      // compaction or Goal side effects below can wait on the page for tens of seconds.
      armNextActivityPull();
    } finally {
      pulling = false;
      if (!recorderHandle.healthy()) activityWakePending = false;
      else if (!consumePendingActivityWake()) armNextActivityPull();
    }
    // Outside the guard, and last: startCompact runs for tens of seconds and polls this
    // same endpoint while it works, so firing it with `pulling` still set would deadlock
    // the run against the poll that started it.
    if (current() && CLF_DOM.conversationId() === forId) await maybeResumePendingCompaction(forId, forEpoch);
    if (current() && CLF_DOM.conversationId() === forId) maybeRecoverResumeGoalTurn();
    if (current() && CLF_DOM.conversationId() === forId) maybeRecoverDurableGoalTurn();
    // Same reason, same place: this types into the composer and can wait on the page, and it
    // needs the draft this pull just delivered.
    if (current() && CLF_DOM.conversationId() === forId) await maybeSendGoalReply();
  }

  // ------------------------------------------------------- composer control

  /**
   * What the Compact & resume control should say right now. Pure, so it can be tested.
   *
   * The app is the authority on all of it: `job` is this chat's own resume job. The local
   * fields cover only the seconds before the app has answered at all, so the button never
   * sits there looking idle immediately after being pressed.
   */
  function controlState(input) {
    const { job, connected, disconnected, conversationId, pressedAt, error, now, phase, summary } = input;

    // The compaction turn has finished, but its exact brief has not crossed the app's durable
    // boundary yet. This is still one live transaction even when the activity feed has not
    // caught up enough to supply a `job`, so never paint an actionable idle/error state that
    // would invite a second press while the idempotent capture is being retried.
    if (phase === 'delivering') {
      return {
        mode: 'busy',
        label: NATIVE_PHASE_LABELS[phase] || t('content_saving', 'Saving…'),
        hint: error || t('content_compact_waiting_store', 'The brief is finished; waiting for the app to store it.'),
        action: 'cancel'
      };
    }

    if (job && job.busy && error && !phase) {
      // The ticket is alive but this page's checkpoint failed. Say the failure without
      // declaring the durable job failed; a later generation/reload may pick it up, and the
      // only immediate action offered here is the explicit cancel that closes the ticket.
      return { mode: 'error', label: t('content_paused', 'Paused'), hint: error, action: 'cancel' };
    }

    if (job && job.busy) {
      if (job.stage === 'opening') {
        return {
          mode: 'busy',
          label: t('content_opening', 'Opening…'),
          hint: t('content_compact_opening_fresh', 'Handoff saved, opening the fresh chat'),
          action: 'cancel'
        };
      }
      if (job.stage === 'retrying') {
        return {
          mode: 'waiting',
          label: t('content_waiting', 'Waiting…'),
          hint: retryingNote(job),
          action: 'cancel'
        };
      }
      if (job.stage === 'waiting-for-browser') {
        return {
          mode: 'waiting',
          label: t('content_waiting', 'Waiting…'),
          hint: job.error || t('content_compact_app_opening_fresh', 'The app is trying to open the fresh chat.'),
          action: 'cancel'
        };
      }
      if (summary?.state === 'stopped' || summary?.state === 'failed') {
        return { mode: 'error', label: t('content_paused', 'Paused'), hint: summary.detail, action: 'cancel' };
      }
      // The progress of this is local — interrupting, waiting for tools, typing — and only
      // the last stretch is something the app can report. `phase` is what this tab is doing
      // right now; `handoff-pending` is the app saying it has asked and is waiting.
      return {
        mode: 'busy',
        label: summary?.state === 'writing'
          ? t('content_writing', 'Writing…')
          : NATIVE_PHASE_LABELS[phase] || t('content_waiting', 'Waiting…'),
        hint: summary?.state === 'writing'
          ? t('content_compact_chatgpt_writing', 'ChatGPT is writing the handoff')
          : t('content_compact_waiting_response', 'Waiting for the handoff response'),
        action: 'cancel'
      };
    }
    /**
     * A live turn is not a reason to hide.
     *
     * This *interrupts* the turn on purpose: the case somebody actually presses it in is a
     * long turn they no longer want to wait out, and a button that disappears exactly then
     * is a button that is missing whenever it is wanted.
     */
    if (job && job.stage === 'done') {
      return {
        mode: 'done',
        label: t('content_opened', 'Opened'),
        hint: t('content_compact_fresh_open', 'The fresh chat is open'),
        action: 'start'
      };
    }
    if (job && job.stage === 'failed') {
      if (job.error === 'cancelled') {
        return {
          mode: 'idle',
          label: t('content_compact', 'Compact'),
          hint: t('content_compact_resume_cancelled', 'Resume cancelled'),
          action: 'start'
        };
      }
      return {
        mode: 'error',
        label: t('content_failed', 'Failed'),
        hint: job.error || t('content_compact_failed', 'Compaction failed'),
        action: 'start'
      };
    }
    if (pressedAt > 0 && now - pressedAt < PRESS_GRACE_MS) {
      return { mode: 'busy', label: t('content_compact_starting', 'Starting…'), hint: '', action: 'none' };
    }
    if (error) return { mode: 'error', label: t('content_failed', 'Failed'), hint: error, action: 'start' };
    if (disconnected) {
      return {
        mode: 'off',
        label: t('content_compact', 'Compact'),
        hint: t('content_browser_disconnected', 'Browser connection is disconnected in Chat On Steroids.'),
        action: 'none'
      };
    }
    if (!connected) {
      return {
        mode: 'off',
        label: t('content_compact', 'Compact'),
        hint: t('content_app_not_running', 'Chat On Steroids is not running on this PC.'),
        action: 'none'
      };
    }
    if (!conversationId) {
      // Off, not hidden: there is nothing to compact yet, and the sheet behind this button is
      // still where a goal is written — which is the one thing that can start the chat.
      return {
        mode: 'off',
        label: t('content_compact', 'Compact'),
        hint: t(
          'content_compact_nothing_yet',
          'Nothing to compact yet — send a message, or set a goal and it writes one.'
        ),
        action: 'none'
      };
    }
    return { mode: 'idle', label: t('content_compact', 'Compact'), hint: '', action: 'start' };
  }

  /**
   * What the settings sheet says. Pure, so the whole of it can be tested without a composer.
   *
   * One switch, one three-way slider and one action, and the reason they share a sheet is that
   * they are the same subject: what this app is allowed to do to this chat while nobody is
   * watching it. The hover line is the same information in one breath, for the far commoner
   * case of wanting to know rather than to change.
   *
   * `context` and `goal` both come from the app on every poll, so this never reports a
   * setting from memory — a change made in the app's own window shows up here within a tick.
   *
   * `scope` is which of the two composers this sheet is sitting above, and it is the route's
   * answer rather than the id this tab is holding — see composerChat(). Above a New Chat the
   * two switches are gone: they move the app-wide default there, having no chat to belong to,
   * while the goal written in the same sheet starts a chat immediately. Those two scopes read
   * as one control and are not, which is how an unattended run got started as a Goal by
   * somebody who had come to the sheet to start a Loop.
   */
  function settingsView(input) {
    const { context, goal, compact, editing, editingMode, scope } = input;
    // A composer with no chat behind it yet. Everything conversation-scoped is absent here by
    // construction, and the two switches are not conversation-scoped, which is the point.
    const fresh = scope === 'new';
    // `context.auto` is the global preference. Worker chats are a role-level exception: their
    // conversation id is the worker identity, so Compact & Resume is never available there.
    // Keep the sheet truthful even if a generic /settings refresh races the worker-scoped
    // /activity projection and briefly hands this page the global auto=true value.
    const blocked = goal && typeof goal.blocked === 'string' ? goal.blocked : '';
    // The two reasons that take every one of these controls away, not only the loop: a
    // worker chat (the prime writes it) and a chat the user blocked in the app (its tools are
    // refused, so nothing this app types may drive it on). 'continued' is neither — that chat
    // is finished, and its controls are moot rather than fenced.
    const fenced = blocked === 'worker' || blocked === 'blocked';
    // No answer from the app yet (a reloaded page, an app that is busy or away): nothing here is
    // known, so the sheet says so instead of drawing Off and a missing key (#1787).
    const contextUnknown = !context;
    const goalUnknown = !goal;
    const auto = Boolean(context && context.auto) && !fenced;
    const threshold = context && context.threshold > 0 ? context.threshold : 0;
    // One setting, one control. The app sends the mode beside `enabled`, so there is a single
    // value to read and the slider can only ever be in one of its three positions.
    const mode = goal && goal.mode === 'loop' ? 'loop' : 'goal';
    const goalOn = Boolean(goal && !goal.objectiveSavePending && (goal.configuredEnabled ?? goal.enabled)) && mode === 'goal';
    const loopOn = Boolean(goal && !goal.objectiveSavePending && (goal.configuredEnabled ?? goal.enabled)) && mode === 'loop';
    // Whether this chat has moved its own switch, which is what tells an Off somebody chose
    // here from an Off inherited from the app-wide setting. Only the second lets a saved goal
    // speak for the chat — see goalArmedFor() in src/main/goal.ts, which this mirrors.
    const own = Boolean(goal && goal.own);
    const hasKey = Boolean(goal && goal.hasKey);
    const objective = goal && typeof goal.objective === 'string' ? goal.objective : '';
    // The app's own reason, rather than this tab's guess. Today there is exactly one: a
    // worker chat, where the prime already writes the user's turns.
    const from = threshold > 0
      ? tn('content_tokens_from', threshold, 'from $1 token', 'from $1 tokens', [roundK(threshold)])
      : '';
    // Is anything driving this chat at all? A saved goal is enough on its own, but only for a
    // chat that has never moved its own switch — the same rule the app applies.
    const armed = goal?.objectiveSavePending !== true && (own ? goalOn || loopOn : goalOn || loopOn || Boolean(objective));
    const running = armed && hasKey && !blocked;
    // Which instruction would actually drive this chat, which is not the same question as
    // which switch is on. A chat that runs only because it carries a goal, with the standing
    // switch off, is driven as a Goal and may therefore stop. This mirrors goalDrivingMode()
    // in src/main/goal.ts exactly, and it is what the task editor below is labelled from — a
    // sheet that named the mode differently from the app would be worse than naming none.
    const retrySave = !fresh && !blocked && goal?.objectiveSavePending === true;
    const driving = retrySave ? mode : loopOn ? 'loop' : 'goal';
    // The slider's position: the one word for everything above. Off is a real position and not
    // merely "neither switch", which is why `armed` and not `enabled` decides it.
    const position = blocked ? 'off' : !armed ? 'off' : loopOn ? 'loop' : 'goal';
    return {
      // Two short lines rather than a sentence: this is read while reaching for something
      // else, and the only questions it answers are "is it on" and "at what point".
      tip: [
        contextUnknown
          ? t('content_auto_compaction_waiting_app', 'Auto-compaction: waiting for the app')
          : auto
          ? t('content_auto_compaction_on', 'Auto-compaction on$1', from ? `, ${from}` : '')
          : t('content_auto_compaction_off', 'Auto-compaction off'),
        blocked === 'worker'
          ? t('content_goal_off_prime_writes', 'Goal off — the prime writes this chat')
          : blocked === 'blocked'
            ? t('content_goal_off_blocked', 'Goal off — this chat is blocked in the app')
            : goalUnknown
            ? t('content_goal_loop_waiting_app', 'Goal and Loop: waiting for the app')
            : fresh
            ? !hasKey
              ? t('content_goal_no_api_key_unavailable', 'No API key — Goal and Loop unavailable')
              : objective
                ? t('content_goal_opening_on_goal', 'Opening this chat on its goal')
                : t('content_goal_add_to_start', 'Add a goal or a loop to start this chat')
            : position === 'off'
              ? t('content_goal_loop_off', 'Goal and Loop off')
              : position === 'loop'
                ? hasKey
                  ? t('content_loop_on_never_stops', 'Loop on — never stops on its own')
                  : t('content_loop_on_no_api_key', 'Loop on — no API key')
                : hasKey
                  ? objective
                    ? t('content_goal_on_chasing', 'Goal on — chasing this chat’s goal')
                    : t('content_goal_on', 'Goal on')
                  : t('content_goal_on_no_api_key', 'Goal on — no API key')
      ].join('\n'),
      rows: [
        {
          key: 'autoCompact',
          label: t('content_auto_compaction', 'Auto-compaction'),
          note:
            blocked === 'worker'
              ? t('content_auto_compaction_worker_off', 'off here: worker chats never auto-compact')
              : blocked === 'blocked'
                ? t('content_auto_compaction_blocked_off', 'off here: this chat is blocked in the app')
                : contextUnknown
                ? t('content_settings_waiting_app', 'waiting for the app')
                : auto
                  ? from || t('content_auto_compaction_threshold_app', 'threshold set in the app')
                  : t('content_auto_compaction_manual', 'compact this chat by hand'),
          on: auto,
          warn: false,
          disabled: fenced || contextUnknown
        }
      ],
      /**
       * Off, Goal, Loop — one control, because it was always one setting.
       *
       * Drawn as two switches it was possible to read the sheet as offering two independent
       * things that happened to cancel each other, and an unattended run got started as a Goal
       * by somebody who had come here to start a Loop. A slider cannot say that: it has one
       * handle, three stops, and the stop it is at is the mode this chat runs in.
       *
       * Every note under it is a few words wide on purpose. The sheet is a fixed-size thing
       * hanging off a composer, and a note long enough to wrap made the whole panel change
       * height the moment somebody moved the handle.
       *
       * Absent above a New Chat: there is no chat for a mode to belong to, and the two links
       * below carry the mode with them there instead.
       */
      mode: fresh
        ? null
        : {
            value: goalUnknown ? '' : position,
            options: [
              {
                value: 'off',
                label: t('content_mode_off', 'Off'),
                hint: t('content_mode_off_hint', 'Nothing is written here on its own.')
              },
              {
                value: 'goal',
                label: t('content_mode_goal', 'Goal'),
                hint: t(
                  'content_mode_goal_hint',
                  'Replies as you until this chat’s goal is reached, then stops. Written with $1.',
                  modelLabel(goal && goal.model)
                )
              },
              {
                value: 'loop',
                label: t('content_mode_loop', 'Loop'),
                hint: t(
                  'content_mode_loop_hint',
                  'Replies as you for ever — only this slider ends it. Written with $1.',
                  modelLabel(goal && goal.model)
                )
              }
            ],
            // The one line under the slider: what the position it is at actually does. The
            // missing key and the worker rule are said here too, because they are the answer
            // to the only question somebody reaching for this control has.
            note:
              blocked === 'worker'
                ? t('content_mode_note_prime_writes', 'the prime writes here')
                : blocked === 'blocked'
                  ? t('content_mode_note_blocked', 'blocked in the app')
                  : goalUnknown
                  ? t('content_settings_waiting_app', 'waiting for the app')
                  : !hasKey
                  ? t('content_mode_note_key_required', 'OpenRouter key required')
                  : position === 'loop'
                    ? t('content_mode_note_loop', 'replies for ever')
                    : position === 'goal'
                      ? t('content_mode_note_goal', 'replies until goal reached')
                      : t('content_mode_note_off', 'no replies written here'),
            warn: (!hasKey && !goalUnknown) || fenced,
            disabled: fenced || goalUnknown
          },
      /**
       * The one task, and — above a New Chat only — the mode it is written in.
       *
       * Goal and Loop share it. They are the same instruction read two ways: chase this, and
       * stop when it is reached, or chase this and never stop. So sliding from one to the other
       * keeps the sentence that was written; the slider above owns the mode, and this owns the
       * words, and neither can quietly answer for the other.
       *
       * A New Chat has no slider, because it has no chat for a mode to belong to. There the two
       * links are the whole decision, and they carry their mode with them into the chat they
       * are about to start.
       */
      objective: {
        text: objective,
        editing: Boolean(editing),
        /**
         * What Save is about to write this task as.
         *
         * In a chat the slider owns it, not the link that opened the editor — an editor left
         * open while the handle moves must not save into the mode the sheet has stopped being
         * in. Above a New Chat there is no slider, so there the link that was pressed is the
         * only thing that knows.
         */
        mode: fresh ? (editingMode === 'loop' ? 'loop' : 'goal') : driving,
        /**
         * May this editor save at all? Off is not a mode a task can be written into, and an
         * open editor is the one way a save could otherwise reach past an Off and switch the
         * chat back on behind the slider that had just turned it off.
         */
        savable: fresh || position !== 'off' || retrySave,
        /** Shown instead of the links once a goal exists, so it can be read without opening it. */
        summary: objective ? clampLine(objective, 120) : '',
        /** The mode this chat is being driven in right now, so the editor saves into it. */
        driving,
        actions: fresh
          ? [
              {
                mode: 'goal',
                label: t('content_goal_add_specific', 'add specific goal'),
                hint: t(
                  'content_goal_add_specific_hint',
                  'Write what this chat has to reach. It then prompts until it is reached, and stops there.'
                )
              },
              {
                mode: 'loop',
                label: t('content_loop_add_specific', 'add specific loop'),
                hint: t(
                  'content_loop_add_specific_hint',
                  'Write what this chat has to reach. It then prompts for ever — nothing but the Loop slider ends it.'
                )
              }
            ]
          : [
              {
                // One link in a chat, whatever the mode. The text and the mode have distinct
                // owners here: this editor changes the words, the slider changes how they run.
                // Two links would offer the mode a second time and let a text save masquerade
                // as a mode switch.
                mode: driving,
                label: objective
                  ? t('content_task_edit', 'edit task')
                  : t('content_task_add', 'add task'),
                // Off is not a mode this task could be saved into, so it is not offered as one.
                // Picking Goal or Loop first is the same order the slider reads in.
                disabled: position === 'off' && !retrySave,
                hint:
                  position === 'off' && !retrySave
                    ? t('content_task_pick_mode_first', 'Pick Goal or Loop above first — Off writes nothing.')
                    : objective
                      ? t(
                        'content_task_change_hint',
                        'Change or clear what this chat has to reach. It runs as $1.',
                        driving === 'loop' ? t('content_mode_loop', 'Loop') : t('content_mode_goal', 'Goal')
                      )
                      : t(
                        'content_task_write_hint',
                        'Write what this chat has to reach. It runs as $1.',
                        driving === 'loop' ? t('content_mode_loop', 'Loop') : t('content_mode_goal', 'Goal')
                      )
              }
            ],
        available: hasKey && !blocked,
        unavailable:
          blocked === 'worker'
            ? t('content_task_worker_unavailable', 'A worker chat is already driven by its prime.')
            : blocked === 'blocked'
              ? t('content_task_blocked_unavailable', 'This chat is blocked in the app. Release it there to drive it again.')
              : goalUnknown
              ? t('content_task_waiting_app', 'Waiting for Chat On Steroids to answer.')
              : !hasKey
              ? t('content_task_api_key_unavailable', 'Add an OpenRouter API key in the app first.')
              : ''
      },
      // The button's old job, kept as a row rather than dropped: pressing the gear must not
      // have cost anybody the one thing it used to do.
      action: {
        label:
          fenced
            ? t('content_compact_unavailable', 'Compact & resume unavailable')
            : compact.action === 'cancel'
              ? t('content_compact_cancel', 'Cancel compaction')
              : t('content_compact_resume_now', 'Compact & resume now'),
        hint:
          blocked === 'worker'
            ? t(
              'content_compact_worker_unavailable_hint',
              'Worker chats stay in their existing conversation and are never manually compacted or resumed.'
            )
            : blocked === 'blocked'
              ? t(
                'content_compact_blocked_unavailable_hint',
                'A blocked chat is never compacted or resumed: the replacement chat would run without its tools. Release it in the app first.'
              )
              : compact.hint,
        action: fenced ? 'none' : compact.action
      }
    };
  }

  /** One line of somebody else's prose, cut to fit a menu without a mid-word break. */
  function clampLine(text, max) {
    const flat = String(text || '').replace(/\s+/g, ' ').trim();
    if (flat.length <= max) return flat;
    const cut = flat.slice(0, max);
    const space = cut.lastIndexOf(' ');
    return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
  }

  /**
   * Tells our stylesheet which way ChatGPT is currently painted.
   *
   * Our hover bubble copies colours the page has no variable for, so it carries a light
   * and a dark set of its own and one of the two has to be chosen. The choice is the
   * page's: ChatGPT's appearance setting is independent of the operating system's, so a
   * `prefers-color-scheme` rule put the bubble on the opposite surface from the page for
   * anyone whose two settings disagree — a white pill on a dark conversation.
   *
   * Re-read on the observe tick rather than once at startup, because the setting can be
   * changed while the tab is open, and written only on a change so the common case costs
   * one string comparison.
   */
  let themeNow = null;

  function syncTheme() {
    const theme = CLF_DOM.pageTheme();
    if (theme === themeNow) return;
    themeNow = theme;
    // On the root, so it reaches both the control in the composer and the bubble and menu,
    // which live in the body's top layer rather than inside the control.
    document.documentElement.setAttribute('data-clf-theme', theme);
  }

  /**
   * ChatGPT's hover bubble, for this extension's own controls.
   *
   * Everything here used the `title` attribute, which the operating system draws: a pale
   * rectangle in the platform's font, on the platform's delay, looking nothing like the page
   * around it. This is the same text on the same trigger, drawn the way the page draws its
   * own — see `.clf-tip` for the measurements, which are the composer's.
   *
   * One bubble for the document, and the listeners are delegated, because the controls that
   * use it are rebuilt every time ChatGPT replaces the composer and per-control listeners
   * would accumulate one set per re-render for as long as the tab is open.
   */
  const TIP_DELAY_MS = 350;
  let tipNode = null;
  let tipTimer = null;
  let tipFor = null;

  function tipElement() {
    if (tipNode && tipNode.isConnected) return tipNode;
    tipNode = document.createElement('div');
    tipNode.className = 'clf-tip';
    tipNode.setAttribute('role', 'tooltip');
    tipNode.hidden = true;
    (document.body || document.documentElement).append(tipNode);
    return tipNode;
  }

  function hideTip() {
    if (tipTimer !== null) clearTimeout(tipTimer);
    tipTimer = null;
    tipFor = null;
    if (tipNode) tipNode.hidden = true;
  }

  /** Above the control and centred on it, clamped so a control near an edge still reads. */
  function placeTip(anchor) {
    const tip = tipElement();
    const at = anchor.getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const left = Math.max(8, Math.min(at.left + at.width / 2 - width / 2, window.innerWidth - width - 8));
    const above = at.top - height - 8;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(above < 8 ? at.bottom + 8 : above)}px`;
  }

  function showTip(anchor) {
    const text = anchor.getAttribute('data-clf-tip');
    if (!text) return;
    const tip = tipElement();
    tip.textContent = text;
    // A name sits on one line; a sentence wraps. Deciding by length rather than by caller
    // keeps every call site to the one attribute.
    tip.dataset.clfTipWrap = text.length > 44 ? '1' : '0';
    tip.hidden = false;
    tipFor = anchor;
    placeTip(anchor);
  }

  function wireTips() {
    const open = (event) => {
      const at = event.target;
      const anchor = at && at.nodeType === 1 && at.closest ? at.closest('[data-clf-tip]') : null;
      if (!anchor || anchor === tipFor) return;
      hideTip();
      tipTimer = setTimeout(() => {
        if (anchor.isConnected) showTip(anchor);
      }, event.type === 'focusin' ? 0 : TIP_DELAY_MS);
    };
    const close = (event) => {
      const at = event.target;
      const anchor = at && at.nodeType === 1 && at.closest ? at.closest('[data-clf-tip]') : null;
      if (anchor && anchor !== tipFor && tipTimer === null) return;
      hideTip();
    };
    listen(document, 'pointerover', open, true);
    listen(document, 'focusin', open, true);
    listen(document, 'pointerout', close, true);
    listen(document, 'focusout', close, true);
    listen(document, 'pointerdown', hideTip, true);
    listen(window, 'scroll', hideTip, true);
  }

  /** The context settings out of /activity, or null if the app sent none. */
  function readContext(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const warn = number(raw.warn);
    const limit = number(raw.limit);
    const threshold = number(raw.threshold);
    if (limit <= 0) return null;
    return { auto: raw.auto === true, threshold, warn, limit };
  }

  /**
   * What the meter shows: how full this conversation is, and of what.
   *
   * Two different questions depending on the settings, which is why the ceiling is not a
   * constant. With automatic compaction on, the number that matters is the threshold,
   * because that is where something will actually happen — a bar that filled towards a
   * limit while the chat was compacted at half of it would be measuring the wrong thing.
   * With it off, nothing acts, so the bar fills towards the limit the app already warns
   * about and turns amber at the advisory line on the way.
   *
   * Returns null when there is nothing honest to draw.
   */
  function meterView() {
    if (!context || tokens <= 0) return null;
    const auto = context.auto && context.threshold > 0;
    const ceiling = auto ? context.threshold : context.limit;
    if (ceiling <= 0) return null;
    const filled = Math.max(0, Math.min(1, tokens / ceiling));
    const level = auto
      ? filled >= 1
        ? 'full'
        : filled >= 0.8
          ? 'near'
          : 'ok'
      : tokens >= context.limit
        ? 'full'
        : context.warn > 0 && tokens >= context.warn
          ? 'near'
          : 'ok';
    // One compact line is enough in the composer. The meter itself already conveys the rest.
    const status = t(
      'content_meter_status',
      '$1/$2 · autocompact $3',
      [roundK(tokens), roundK(ceiling), context.auto ? t('content_on', 'on') : t('content_off', 'off')]
    );
    return { filled, level, status, tip: status };
  }

  /** A token count as a person would say it: 12k, 340k, 1.2M. */
  function roundK(count) {
    if (count >= 1_000_000) return `${Math.round(count / 100_000) / 10}M`;
    if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
    return String(count);
  }

  /**
   * Starts automatic compaction in the middle of the work, which is the only place it helps.
   *
   * The page does not compare `tokens >= threshold` itself — the app owns the number and
   * says, per poll, whether this chat is over it. What the
   * page adds is the half only it can see: ChatGPT is answering *right now*.
   *
   * That condition is the exact inverse of what this used to demand, and the inversion is
   * the point. Waiting for the turn to end meant every automatic compaction landed on a
   * finished answer — the one moment where a handoff carries nothing across, because the
   * job is already done. Interrupting is what the user is asking for at the threshold: stop here,
   * write the brief, carry on in a fresh chat. Mid-tool-call counts as mid-turn, and is
   * handled by the same settle barrier a manual press goes through.
   */
  /** Local phases of a ChatGPT-native compaction, as the button says them. */
  const NATIVE_PHASE_LABELS = {
    requested: t('content_compact_starting', 'Starting…'),
    interrupting: t('content_compact_stopping', 'Stopping…'),
    settling: t('content_compact_settling', 'Settling…'),
    prompting: t('content_compact_asking', 'Asking…'),
    waiting: t('content_waiting', 'Waiting…'),
    delivering: t('content_saving', 'Saving…')
  };

  /**
   * A gear, because the control is now a settings control.
   *
   * It used to be the compaction glyph — two arrows folding towards a line — from when
   * pressing it did exactly one thing. It opens a sheet of switches now, and a button whose
   * icon promises one action and delivers a menu is worse than either.
   *
   * Drawn rather than filled: ChatGPT's own composer icons are 20px, 1.7-weight, round-capped
   * outlines in `currentColor`, and this has to sit in a row of them without announcing that
   * it came from somewhere else.
   */
  /**
   * The gear on the compact button, built from DOM nodes rather than markup: Mozilla's add-on
   * review flags any `innerHTML` assignment, and the Firefox package shares this file.
   */
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_PATH = 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 8.6 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 8.6a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z';
  function gearIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    for (const [name, value] of [['width', '20'], ['height', '20'], ['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'],
      ['stroke-width', '1.7'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]) svg.setAttribute(name, value);
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '12'); circle.setAttribute('cy', '12'); circle.setAttribute('r', '3.1');
    const gear = document.createElementNS(SVG_NS, 'path');
    gear.setAttribute('d', ICON_PATH);
    svg.append(circle, gear);
    return svg;
  }

  /** The switch itself, one per settings row. Two nodes so the knob can slide. */
  function buildSwitch() {
    const track = document.createElement('span');
    track.className = 'clf-switch';
    track.setAttribute('aria-hidden', 'true');
    const knob = document.createElement('span');
    knob.className = 'clf-switch-knob';
    track.append(knob);
    return track;
  }

  let control = null;
  /** Local phase of a ChatGPT-native compaction this tab is driving. '' when idle. */
  let nativePhase = '';
  /** Guards the whole native run: one press, one interrupt, one injected prompt. */
  let nativeBusy = false;
  /**
   * Which native run is the live one. Bumped by a press and by a cancel.
   *
   * A press spends tens of seconds before it types anything — stopping the turn, then waiting
   * for local tools — and the Cancel offered throughout that window used to change nothing
   * but the durable ticket. The run itself carried on, reached the app with the ticket
   * already aborted, opened a *fresh* continuation for it and typed the prompt in anyway. So
   * the button did nothing that anybody could see, twice over: the pill went straight back to
   * "Asking…", and the second press was the one that appeared to work.
   *
   * Every await in the run rechecks this alongside the conversation and the epoch, which is
   * the same rule those two already enforce: a run whose world moved on under it must stop
   * rather than finish into it.
   */
  let nativeRun = 0;

  function buildControl() {
    const root = document.createElement('div');
    root.className = 'clf-composer';
    root.dataset.clfComposer = '1';

    const pill = document.createElement('span');
    pill.className = 'clf-pill';
    const spinner = document.createElement('span');
    spinner.className = 'clf-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'clf-pill-text';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'clf-cancel';
    cancel.textContent = '×';
    cancel.setAttribute('aria-label', t('content_compact_cancel_aria', 'Cancel Compact & resume'));
    pill.append(spinner, text, cancel);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'clf-compact-btn';
    button.append(gearIcon());

    /**
     * The context meter: a bar around the button that fills as the conversation does.
     *
     * On the control rather than beside it, because it is the same subject — how full the
     * chat is, and the thing that does something about it. Composer width is scarce, and a
     * separate widget would have to earn its own space and then explain its relationship
     * to the button next to it.
     */
    const meter = document.createElement('span');
    meter.className = 'clf-meter';
    meter.setAttribute('aria-hidden', 'true');
    const meterFill = document.createElement('span');
    meterFill.className = 'clf-meter-fill';
    meter.append(meterFill);
    button.append(meter);

    // Every handler stops the event: the composer's own container turns a stray click into
    // "focus the textarea", and inside a form an unstopped click would try to submit.
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleMenu();
    });
    cancel.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void cancelCompact();
    });

    // The one word a blocked chat's composer owes the person typing into it. Block is set in
    // the app, and from the ChatGPT page nothing said so: the model just kept answering with
    // tool refusals. The word says the state, the hover says where it is undone.
    const blocked = document.createElement('span');
    blocked.className = 'clf-blocked';
    blocked.textContent = t('content_chat_blocked', 'Chat blocked');
    blocked.setAttribute(
      'data-clf-tip',
      t(
        'content_chat_blocked_tip',
        'This chat is blocked in the Chat On Steroids app: its tool calls are refused and Goal, Loop and auto-compaction are off. To release it, open this chat’s ⋯ menu in the app’s sidebar and choose “Release chat”.'
      )
    );
    blocked.hidden = true;

    root.append(blocked, pill, button);
    return { root, blocked, pill, text, button, cancel, meter, meterFill };
  }

  function currentState() {
    // Whose composer this is, on the same terms as the panel above it — see injectStage.
    // A run belongs to the chat it is running in, and this tab deliberately keeps holding
    // that chat's id across an id-less route because React unmounts one for a frame at a
    // time. New Chat is an id-less route too, so the pill went on spinning "Asking…" above
    // an empty composer, with a Cancel that would have cancelled a handoff in a conversation
    // no longer on screen. The panel already refused to paint there; the pill did not.
    const mine = composerChat().state === 'chat';
    return controlState({
      job: mine ? job : null,
      connected: status.connected && status.paired,
      disconnected: status.disconnected === true,
      conversationId: mine ? conversationId : '',
      pressedAt: mine ? pressedAt : 0,
      phase: mine ? nativePhase : '',
      summary: mine ? compactionSummaryProgress() : null,
      error: mine ? localError : '',
      now: Date.now()
    });
  }

  /**
   * Puts the control in the composer and keeps it there.
   *
   * ChatGPT replaces the composer's subtree on its own schedule — switching chats, going
   * from empty to non-empty, finishing a turn — and the previous attempt at this lived in
   * the + menu precisely to avoid that fight. It also meant nobody ever found it. So the
   * node is re-attached whenever it has been detached, from both a MutationObserver and
   * the one-second tick, and it is never rebuilt while it is still connected so pressing
   * it cannot be interrupted by a repaint.
   */
  function injectControl() {
    // A brand-new ChatGPT tab used to have nothing to offer — nothing to compact, no feed to
    // read, and a disabled "send a message first" button is not worth half a composer. It has
    // something now: a goal written here is what writes the chat's first message, so the sheet
    // has to be reachable before there is a chat. Compaction stays unavailable and says why.
    const spot = CLF_DOM.composerActions();
    if (!spot || !spot.host) return;
    if (!control || !control.root.isConnected) {
      if (!control) control = buildControl();
      // A host that already holds one of ours (a stale node from a previous subtree)
      // gets cleaned up rather than accumulating copies.
      for (const stale of spot.host.querySelectorAll('[data-clf-composer]')) {
        if (stale !== control.root) stale.remove();
      }
      if (spot.before && spot.before.parentElement === spot.host) spot.host.insertBefore(control.root, spot.before);
      else spot.host.append(control.root);
    } else if (control.root.parentElement !== spot.host) {
      if (spot.before && spot.before.parentElement === spot.host) spot.host.insertBefore(control.root, spot.before);
      else spot.host.append(control.root);
    }
    renderControl();
  }

  /**
   * The settings sheet the gear opens.
   *
   * In the body rather than in the composer, and fixed rather than absolute, for the same
   * reason the hover bubble is: the composer's own subtree is clipped, re-rendered and
   * re-parented by ChatGPT at will, and a menu that lives inside it is a menu that gets cut
   * in half by an overflow rule nobody controls.
   *
   * Built once and re-filled, so an open sheet survives the polls happening underneath it.
   */
  let menuNode = null;
  let menuOpen = false;
  /** Set while a toggle is in flight, so a second click cannot race the first one's write. */
  let menuBusy = false;
  /**
   * The sheet that is on screen right now, as the exact input it was built from.
   *
   * The sheet is a function of that input, so a repaint whose input is unchanged has nothing
   * to draw and must not touch the DOM. It used to rebuild anyway, once a second on the
   * activity tick, and everything a rebuild destroys was destroyed with it: the node the
   * pointer was over — so the hover bubble blinked out and came back on its 350 ms delay,
   * for ever — and the selection, so text could not be selected in the sheet at all.
   */
  let menuPainted = '';

  function buildMenu() {
    const root = document.createElement('div');
    root.className = 'clf-menu';
    root.dataset.clfMenu = '1';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', t('content_settings_aria', 'Chat On Steroids settings'));
    root.hidden = true;
    (document.body || document.documentElement).append(root);
    return root;
  }

  function menuElement() {
    if (menuNode && menuNode.isConnected) return menuNode;
    menuNode = buildMenu();
    return menuNode;
  }

  function toggleMenu() {
    if (menuOpen) return void closeMenu();
    menuOpen = true;
    hideTip();
    renderMenu();
  }

  function closeMenu() {
    menuOpen = false;
    menuPainted = '';
    if (menuNode) menuNode.hidden = true;
    if (control) control.button.setAttribute('aria-expanded', 'false');
  }

  /**
   * Writes one switch to the app and shows the result, not the intent.
   *
   * The row is not painted from the click. The app owns these settings — its own window can
   * change them, and it is the thing that has to accept the change — so the click asks, and
   * the answer (or the next poll) is what moves the switch. A toggle that flips optimistically
   * and then flips back is how a user learns not to trust the control.
   */
  async function setSetting(key, on) {
    if (menuBusy) return;
    if (
      key === 'autoCompact' &&
      goalConfig &&
      (goalConfig.blocked === 'worker' || goalConfig.blocked === 'blocked')
    ) {
      return;
    }
    const forId = conversationId, forEpoch = epoch;
    const current = () => alive && epoch === forEpoch && conversationId === forId;
    menuBusy = true;
    renderMenu();
    try {
      const reply = await ask({
        type: 'settings_set',
        ...(conversationId ? { conversationId } : {}),
        [key]: on
      }, current);
      if (current() && reply && reply.ok === true && reply.data) {
        context = readContext(reply.data.context) || context;
        if (reply.data.goal) goalConfig = { ...(goalConfig || {}), ...reply.data.goal };
      }
    } finally {
      menuBusy = false;
      renderMenu();
      renderControl();
    }
    void pullActivity();
  }

  /**
   * Moves the mode slider, which is still the two switches the app owns underneath.
   *
   * Goal and Loop are one write each and the app turns the other off. Off is the write that
   * used to have no button: whichever of the two is on goes off, and a chat that is running
   * only on its saved task names Goal, because that is the mode a task alone runs in. Either
   * way the write is chat-scoped, so the app records this chat's own answer — which is what
   * makes Off mean off here rather than deferring to the task still saved beside it.
   */
  async function setMode(next, now) {
    const stoppingPending = next === 'off' && (objectiveBusy || goalConfig?.objectiveSavePending === true);
    if (menuBusy || (next === now && !stoppingPending)) return;
    if (next === 'goal') return void setSetting('goal', true);
    if (next === 'loop') return void setSetting('loop', true);
    const stop = setSetting(now === 'loop' ? 'loop' : 'goal', false);
    if (stoppingPending && objectiveBusy) objectiveStopTask = stop;
    return void stop;
  }

  function menuView() {
    // The route, not the id this tab is still holding. Clicking New Chat leaves that id in
    // place on purpose (see composerChat), so a sheet drawn from it would keep offering the
    // previous chat's switches — and its goal — above a composer that belongs to no chat at
    // all. `moving` counts as a chat: the switches are drawn, and saving into it is refused
    // by name rather than by silently writing somewhere.
    const where = composerChat();
    const fresh = where.state === 'new';
    return settingsView({
      context,
      // Above a New Chat the only goal that exists is the one this tab is holding until
      // ChatGPT issues an id. Layered here as well as in pullSettings so the sheet is right
      // on the frame the route changes, rather than one activity poll later.
      goal: fresh && goalConfig ? { ...goalConfig, objective: pendingObjective, blocked: '' } : goalConfig,
      compact: currentState(),
      editing: menuEditing,
      editingMode: menuMode,
      scope: fresh ? 'new' : 'chat'
    });
  }

  /**
   * The specific-goal editor, open or closed, and what is in it while open.
   *
   * Held out here rather than read back off the textarea, because renderMenu() rebuilds the
   * sheet from scratch on every write and would otherwise throw away half a typed sentence
   * the moment anything else in the sheet changed.
   */
  let menuEditing = false;
  let menuDraft = '';
  /**
   * Which of the two links opened the editor, and therefore what Save will do.
   *
   * Held beside the draft rather than read back off the sheet for the same reason the draft
   * is: a change in what the sheet says rebuilds it, and the mode is the half of this
   * decision that cannot be recovered from the text.
   */
  let menuMode = 'goal';

  function openObjectiveEditor(current, mode) {
    menuEditing = true;
    menuDraft = current;
    menuMode = mode === 'loop' ? 'loop' : 'goal';
    objectiveError = '';
    renderMenu();
    const box = menuNode && menuNode.querySelector('[data-clf-goal-input]');
    if (box) {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  }

  function closeObjectiveEditor() {
    menuEditing = false;
    menuDraft = '';
    renderMenu();
  }

  /**
   * Saves this chat's goal and, if it can, starts on it immediately.
   *
   * "Immediately" is the point of the feature. Somebody who has just written down where a
   * chat has to get to should not then have to write its first message as well, and in a
   * chat already under way they should not have to wait for a turn that may never come. So
   * saving is also a start signal, and the two shapes it takes are the two shapes a chat can
   * be in: one that ChatGPT has named, and one that it has not.
   *
   * `mode` travels with the text, all the way to the durable per-chat switch the app writes
   * before it stores the goal. It is not a preference being recorded on the side: it is the
   * difference between a run that may decide it is finished and one that may not, and the
   * only place that decision is unambiguously present is the button that was pressed.
   */
  async function saveObjective(text, mode) {
    if (objectiveBusy) return;
    const saveEpoch = epoch;
    const which = mode === 'loop' ? 'loop' : 'goal';
    const goal = String(text || '').trim();
    const owner = {};
    objectiveSaveOwner = owner;
    objectiveBusy = true;
    objectiveStopTask = null;
    objectiveError = '';
    renderMenu();
    try {
      const where = composerChat();
      if (where.state === 'moving') {
        // The route names a chat this tab has not observed yet. Neither id is safe to write
        // into, and the next observation is a tick away.
        objectiveError = t('content_chat_still_opening', 'this chat is still opening — try again');
        return;
      }
      if (where.state === 'new') {
        // A New Chat. There is no id to save against yet, so the goal is held here and the
        // opening message is asked for directly; sending it is what makes ChatGPT issue the
        // id that the goal is then bound to. See the pendingObjective binding in observe().
        if (!goal) {
          pendingObjective = '';
          pendingObjectiveMode = 'goal';
          pendingObjectiveSend = null;
          return;
        }
        await openWithObjective(goal, which);
        return;
      }
      const current = () => alive && objectiveSaveOwner === owner && epoch === saveEpoch &&
        conversationId === where.id && CLF_DOM.conversationId() === where.id;
      const reply = await ask({ type: 'goal_objective', conversationId: where.id, text: goal, mode: which }, current);
      if (!current()) return;
      if (!reply || reply.ok !== true) {
        objectiveError = replyError(reply) || t('content_app_did_not_answer_lower', 'the app did not answer');
        expediteActivityPull(); // repaint the accepted mode after a failed/superseded save
        return;
      }
      const stored = reply.data && typeof reply.data.objective === 'string' ? reply.data.objective : goal;
      if (!objectiveStopTask && goalConfig?.objectiveSavePending) {
        await pullActivity();
        if (!current() || (!objectiveStopTask && (goalConfig?.objectiveSavePending || goalConfig?.objective !== stored ||
            goalConfig?.mode !== reply.data?.mode || (goalConfig?.configuredEnabled ?? goalConfig?.enabled) !== reply.data?.enabled))) {
          expediteActivityPull();
          return;
        }
      }
      if (objectiveStopTask) {
        // A first Off could reach the app before this Save began; reassert only within this visit.
        await objectiveStopTask;
        if (!current()) return;
        await ask({ type: 'settings_set', conversationId: where.id, [which]: false }, current);
        expediteActivityPull();
        return;
      }
      // The switch the app just pinned, taken from its answer rather than assumed from the
      // button: what the sheet draws is what was actually written down.
      // Pinning the mode is this chat answering for itself, so the sheet stops reading the saved
      // task as the thing that speaks for it — which is what makes a clear here land on Off.
      const switched =
        reply.data && typeof reply.data.mode === 'string' && typeof reply.data.enabled === 'boolean'
          ? { enabled: reply.data.enabled, configuredEnabled: reply.data.enabled, mode: reply.data.mode, own: true }
          : null;
      goalConfig = { ...(goalConfig || {}), ...(switched || {}), objective: stored, objectiveSavePending: false };
      menuEditing = false;
      menuDraft = '';
      if (!stored) return;
      // A chat that is idle right now would otherwise sit on its new goal until ChatGPT
      // happened to finish a turn of its own — which, in a chat nobody is typing into, is
      // never. The turn key is the save, so a second save writes a second message and a
      // retried one does not.
      if (!generating && !CLF_DOM.generating() && !goalBusy && !nativeBusy && !(job && job.busy)) {
        goalTurnId = `objective-${Date.now().toString(36)}`;
        goalRetries = 0;
        setGoalPhase('');
        const forId = conversationId;
        const forEpoch = epoch;
        const forTurn = goalTurnId;
        goalBusy = true;
        try {
          await requestGoalDraft(forTurn, () => alive && conversationId === forId && epoch === forEpoch && goalTurnId === forTurn);
        } finally {
          goalBusy = false;
          goalIdled();
        }
      }
    } finally {
      if (objectiveSaveOwner === owner) {
        objectiveSaveOwner = null;
        objectiveBusy = false;
        if (alive && epoch === saveEpoch) {
          renderMenu();
          renderControl();
          injectStage();
        }
      }
    }
  }

  /**
   * Writes and sends the first message of a chat that has no id yet.
   *
   * The one goal draft that is not streamed onto the activity feed, because /activity is
   * addressed by conversation and this chat has no address. It is a plain awaited request,
   * and the panel above the composer is driven from here rather than from a polled draft —
   * the run is still visible, it is simply this tab reporting it rather than the app.
   */
  /**
   * Whether asking for this opening again could answer differently.
   *
   * The app says so itself for the refusals it owns, and a deadline says it by being one: the
   * request outlived the wait rather than being turned down. Everything else — no key, no
   * objective, a model that refused the goal — is a decision, and repeating it only spends
   * somebody's credit on the same answer.
   */
  function openRetryable(reply) {
    if (!reply || reply.ok === true) return false;
    if (reply.retryable === true || (reply.data && reply.data.retryable === true)) return true;
    return reply.status === 0 && reply.error !== 'app_not_found';
  }

  /** Keep the existing opening retry owner, but honor a provider's structured Retry-After. */
  function openRetryWait(reply) {
    const failure = (reply && reply.data) || reply || {};
    const retryAfterMs = failure.retryAfterMs;
    if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs)) return GOAL_RETRY_MS;
    // A retryable Goal opening is still cancellable by navigation/settings while it waits. Bound
    // one provider-directed pause to an hour so malformed metadata cannot strand the document.
    return Math.max(GOAL_RETRY_MS, Math.min(GOAL_OPEN_RETRY_CAP_MS, Math.floor(retryAfterMs)));
  }

  async function openWithObjective(goal, mode) {
    const openingEpoch = epoch;
    pendingObjective = goal;
    pendingObjectiveMode = mode === 'loop' ? 'loop' : 'goal';
    pendingObjectiveSend = null;
    // Enough of a config for the panel to draw: the model comes back with the reply, so
    // until then it says "the model", which is what modelLabel('') is for. The mode is this
    // tab's own claim until the app answers with what it stored — drawn from the button that
    // was pressed rather than from the standing switch, which is what the whole change is for.
    goalConfig = {
      ...(goalConfig || { hasKey: true, model: '' }),
      enabled: true,
      mode: pendingObjectiveMode,
      objective: goal
    };
    menuEditing = false;
    menuDraft = '';
    closeMenu();
    setGoalPhase('requesting');
    // Asked again on a retryable refusal, on the same quarter-minute clock as the in-chat
    // loop and with the same absence of an attempt limit. A goal opening is a single request
    // holding a whole model completion, and there is no later turn for the ordinary Goal loop
    // to try again from: a rate limit that outlives a few seconds — the usual kind — used to
    // land the whole run on the one attempt the user made and paint "stopped" over it. The
    // only things that end this loop are the ones that end the in-chat one: the app refusing
    // for a settled reason, the composer no longer being this empty New Chat, or a different
    // goal saved over this one.
    let reply = null;
    const current = () => alive && epoch === openingEpoch && composerChat().state === 'new' &&
      pendingObjective === goal && pendingObjectiveMode === (mode === 'loop' ? 'loop' : 'goal') && goalConfig?.enabled === true;
    for (;;) {
      // The mode as well, because there is no chat yet to hold a switch: this request is the
      // only thing that knows which instruction the opening message is being written under.
      reply = await ask({ type: 'goal_open', text: goal, mode: pendingObjectiveMode });
      if (!current() || (reply && reply.ok === true) || !openRetryable(reply)) break;
      goalRetryWaitMs = openRetryWait(reply);
      setGoalPhase('retrying', replyError(reply) || t('content_app_did_not_answer_lower', 'the app did not answer'));
      await sleep(goalRetryWaitMs);
      if (!current()) break;
      setGoalPhase('requesting');
    }
    if (!current()) {
      // A newer goal was saved over this one while it waited; its own request owns the state now.
      if (epoch !== openingEpoch || pendingObjective !== goal) return;
      // This request never proved that *our* opening message was sent. The route may now be an
      // unrelated existing chat the user selected while generation was in flight, so discard the
      // pending ownership claim rather than letting a later observer bind it there.
      pendingObjective = '';
      pendingObjectiveMode = 'goal';
      pendingObjectiveSend = null;
      goalConfig = null;
      setGoalPhase('');
      return;
    }
    if (!reply || reply.ok !== true) {
      objectiveError = replyError(reply) || t('content_app_did_not_answer_lower', 'the app did not answer');
      setGoalPhase('requesting', objectiveError);
      return;
    }
    const opening = reply.data && typeof reply.data.reply === 'string' ? reply.data.reply : '';
    if (reply.data && typeof reply.data.model === 'string') goalConfig.model = reply.data.model;
    if (!opening) {
      setGoalPhase('requesting', t('content_goal_opening_empty', 'the model wrote nothing to open with'));
      return;
    }
    setGoalPhase('sending');
    const previousComposer = CLF_DOM.composerText() || '';
    if (!CLF_DOM.insertPrompt(opening, true)) {
      setGoalPhase('sending', t('content_goal_new_chat_draft_refused', 'ChatGPT would not replace the New Chat draft'));
      return;
    }
    const preparedOpening = CLF_DOM.composerText() || '';
    await sleep(200);
    if (!current()) {
      if (alive && epoch === openingEpoch && CLF_DOM.composerText() === preparedOpening)
        CLF_DOM.insertPrompt(previousComposer, true);
      return;
    }
    // Programmatic sends do not reliably bubble the synthetic button click through the
    // document listener in every ChatGPT renderer. Mint the same receipt explicitly at the
    // irreversible boundary so the first user row can open its local generation.
    rememberUserSend();
    const openingSend = { text: opening, current: submittedSendLifetime(null, openingEpoch), accepted: false };
    const sendingTarget = () => pendingObjectiveSend === openingSend && openingSend.current() &&
      pendingObjective === goal && goalConfig?.enabled === true && pendingObjectiveMode === (mode === 'loop' ? 'loop' : 'goal');
    pendingObjectiveSend = openingSend;
    const sent = await sendSubmittedText(sendingTarget);
    if (!sendingTarget()) return;
    if (!sent) {
      pendingObjectiveSend = null;
      setGoalPhase('sending', t('content_goal_send_failed', 'ChatGPT would not send the message'));
      return;
    }
    openingSend.accepted = true;
    setGoalPhase('');
    observe();
  }

  function renderMenu() {
    if (!menuOpen) return void closeMenu();
    if (!control || !control.root.isConnected) return void closeMenu();
    const root = menuElement();
    const view = menuView();
    // Everything the sheet is drawn from: the view, and the three pieces of local state the
    // view does not carry because they are this tab's rather than the app's. The draft is
    // deliberately absent — the textarea already holds it, and Save is kept in step by the
    // input listener, so typing a goal repaints nothing.
    const painted = JSON.stringify([view, menuBusy, objectiveBusy, objectiveError,
      goalConfig?.proLoopDelivery, goalConfig?.afterTurn]);
    // Unchanged, so the sheet on screen is already the right sheet. Only its position is
    // still worth re-deciding: the composer it hangs off moves as ChatGPT grows it.
    if (painted === menuPainted && root.firstChild) return void placeMenu(root, control.button);
    menuPainted = painted;
    // A rebuild can still land while somebody is halfway through typing a goal, because the
    // app can change what the sheet says at any moment. The text itself survives in menuDraft;
    // the caret and the focus have to be carried by hand, or the sentence being written jumps
    // to its end.
    const typing = root.querySelector('[data-clf-goal-input]');
    const caret =
      typing && document.activeElement === typing
        ? { start: typing.selectionStart, end: typing.selectionEnd }
        : null;
    // Where the box was scrolled to, kept whether or not it has the focus. A goal long enough
    // to scroll is exactly the one somebody reads back before saving, and a rebuilt textarea
    // starts at the top — so without this a rebuild threw the reader back to the first line,
    // whichever way they were scrolling.
    const scrolled = typing ? typing.scrollTop : 0;
    root.textContent = '';
    root.dataset.clfBusy = menuBusy || objectiveBusy ? '1' : '0';

    for (const row of view.rows) {
      const line = document.createElement('button');
      line.type = 'button';
      line.className = 'clf-menu-row';
      line.dataset.clfRow = row.key;
      line.setAttribute('role', 'switch');
      line.setAttribute('aria-checked', row.on ? 'true' : 'false');
      line.disabled = menuBusy || row.disabled === true;

      const label = document.createElement('span');
      label.className = 'clf-menu-label';
      const name = document.createElement('span');
      name.className = 'clf-menu-name';
      name.textContent = row.label;
      const note = document.createElement('span');
      note.className = 'clf-menu-note';
      note.textContent = row.note;
      if (row.warn) note.dataset.clfWarn = '1';
      label.append(name, note);

      const track = buildSwitch();
      track.dataset.clfOn = row.on ? '1' : '0';
      line.append(label, track);
      if (!row.disabled) {
        line.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          void setSetting(row.key, !row.on);
        });
      }
      root.append(line);
    }
    // Under the switch, and above the task it points at.
    if (view.mode) root.append(buildMode(view.mode));
    if (goalConfig?.proLoopDelivery && composerChat().state === 'chat') {
      const delivery = document.createElement('button');
      delivery.type = 'button'; delivery.className = 'clf-menu-action';
      delivery.textContent = t(
        'content_goal_delivery',
        '$1: $2',
        [
          goalConfig.mode === 'loop' ? t('content_mode_loop', 'Loop') : t('content_mode_goal', 'Goal'),
          goalConfig.afterTurn
            ? t('content_goal_delivery_after_turn_finish', 'At Session Finish or after the turn')
            : t('content_goal_delivery_only_finish', 'At Session Finish only')
        ]
      );
      delivery.disabled = menuBusy || !!goalConfig.blocked;
      delivery.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        void setSetting('loopAfterTurn', !goalConfig.afterTurn);
      });
      root.append(delivery);
    }
    // Under the slider rather than between the modes: the task text is what either mode is
    // pointed at. Outside the loop, because above a New Chat there is no slider to hang it
    // off and it is then the only thing in the sheet that can start anything.
    root.append(buildObjective(view.objective));

    const act = document.createElement('button');
    act.type = 'button';
    act.className = 'clf-menu-action';
    act.textContent = view.action.label;
    act.disabled = view.action.action === 'none' || menuBusy;
    if (view.action.hint) act.setAttribute('data-clf-tip', view.action.hint);
    act.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      if (view.action.action === 'start') void startCompact();
      else if (view.action.action === 'cancel') void cancelCompact();
    });
    root.append(act);

    root.hidden = false;
    control.button.setAttribute('aria-expanded', 'true');
    placeMenu(root, control.button);
    const box = root.querySelector('[data-clf-goal-input]');
    if (box) {
      if (caret) {
        box.focus();
        try {
          box.setSelectionRange(caret.start, caret.end);
        } catch {
          // A browser that will not take a selection on a freshly attached node keeps the
          // focus, which is the half that matters.
        }
      }
      // After the selection, never before it: restoring a caret scrolls it into view, so the
      // position taken above has to be the last word on where this box is looking.
      if (scrolled > 0) box.scrollTop = scrolled;
    }
  }

  /**
   * Off | Goal | Loop, as one handle with three stops.
   *
   * The three stops are drawn at a fixed width and the line under them is one line, always, so
   * that moving the handle changes what the sheet says and never how big it is. A sheet that
   * grew a row taller as somebody chose Loop moved everything under the cursor while they were
   * still looking at it.
   *
   * `aria-checked` rather than a `<select>` because this is what it looks like: three positions,
   * one of them true, all three readable without opening anything.
   */
  function buildMode(mode) {
    const box = document.createElement('div');
    box.className = 'clf-menu-mode';
    box.dataset.clfRow = 'mode';

    const track = document.createElement('div');
    track.className = 'clf-menu-mode-track';
    track.dataset.clfValue = mode.value;
    track.setAttribute('role', 'radiogroup');
    track.setAttribute('aria-label', t('content_goal_mode_aria', 'Goal mode'));

    // Behind the three labels, and the only thing that moves. Its position is the value, so
    // there is nothing to keep in step with the buttons in front of it.
    const fill = document.createElement('span');
    fill.className = 'clf-menu-mode-fill';
    fill.setAttribute('aria-hidden', 'true');
    track.append(fill);

    for (const option of mode.options) {
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'clf-menu-mode-option';
      stop.dataset.clfMode = option.value;
      stop.setAttribute('role', 'radio');
      stop.setAttribute('aria-checked', option.value === mode.value ? 'true' : 'false');
      stop.textContent = option.label;
      stop.disabled = menuBusy || mode.disabled === true;
      if (option.hint) stop.setAttribute('data-clf-tip', option.hint);
      if (!mode.disabled) {
        stop.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          void setMode(option.value, mode.value);
        });
      }
      track.append(stop);
    }
    box.append(track);

    const note = document.createElement('span');
    note.className = 'clf-menu-mode-note';
    note.textContent = mode.note;
    if (mode.warn) note.dataset.clfWarn = '1';
    box.append(note);
    return box;
  }

  /**
   * The specific goal, and the mode it is written in.
   *
   * Closed it is a link — two only above a New Chat, where the mode is still to be chosen and
   * there is no slider to choose it on. Open it is a box, a Save that names the mode it is
   * about to save in, a Cancel, and a Clear once there is something to clear.
   */
  function buildObjective(objective) {
    const box = document.createElement('div');
    box.className = 'clf-menu-goal';
    box.dataset.clfGoalOpen = objective.editing ? '1' : '0';

    if (!objective.available) {
      const why = document.createElement('span');
      why.className = 'clf-menu-goal-note';
      why.textContent = objective.unavailable;
      box.append(why);
      return box;
    }

    if (!objective.editing) {
      if (objective.summary) {
        const text = document.createElement('span');
        text.className = 'clf-menu-goal-text';
        text.textContent = objective.summary;
        box.append(text);
      }
      // The failure belongs to the sheet, not to one of the two links: a save that was
      // refused was made in one mode and would read as that mode's own problem.
      if (objectiveError) {
        const failure = document.createElement('span');
        failure.className = 'clf-menu-goal-note';
        failure.dataset.clfWarn = '1';
        failure.textContent = objectiveError;
        box.append(failure);
      }
      // One row, because the two are alternatives rather than a list: stacked, the second one
      // reads as a further setting under the first instead of the other half of one choice.
      const links = document.createElement('div');
      links.className = 'clf-menu-goal-links';
      for (const action of objective.actions) {
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'clf-menu-goal-link';
        link.dataset.clfGoalMode = action.mode;
        // Off offers no editor, and says why in the tooltip rather than by disappearing: a
        // control that vanishes reads as a bug, and this one comes back on the next stop.
        link.disabled = objectiveBusy || menuBusy || action.disabled === true;
        // The reason hangs on the row, not on the button, whenever the button is the thing
        // that is off. A disabled control receives no pointer events at all, so a tooltip
        // put on it is a tooltip nobody can read — and this one is the whole explanation of
        // why the task cannot be opened here.
        if (action.disabled === true) links.setAttribute('data-clf-tip', action.hint);
        else link.setAttribute('data-clf-tip', action.hint);
        const plus = document.createElement('span');
        plus.className = 'clf-menu-goal-plus';
        plus.textContent = objective.summary ? '✎' : '+';
        plus.setAttribute('aria-hidden', 'true');
        const word = document.createElement('span');
        word.textContent = objectiveBusy ? t('content_working', 'working…') : action.label;
        link.append(word, plus);
        link.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          openObjectiveEditor(objective.text, action.mode);
        });
        links.append(link);
      }
      box.append(links);
      return box;
    }

    const input = document.createElement('textarea');
    input.className = 'clf-menu-goal-input';
    input.dir = 'auto';
    input.dataset.clfGoalInput = '1';
    input.rows = 3;
    input.placeholder = t('content_goal_placeholder', 'What does this chat have to reach?');
    input.value = menuDraft;
    input.disabled = objectiveBusy;
    input.addEventListener('keydown', (event) => {
      // Enter sends, exactly as it does in the composer this sheet sits above. A goal that
      // genuinely needs paragraphs still has shift+enter.
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        // Same gate as the Save button, because this is the same act: a keystroke must not be
        // the one way past an Off.
        if (objective.savable === false) return;
        void saveObjective(input.value, objective.mode);
      }
    });
    box.append(input);

    const buttons = document.createElement('div');
    buttons.className = 'clf-menu-goal-buttons';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'clf-menu-goal-save';
    save.dataset.clfGoalMode = objective.mode;
    // Named, not just "Save". This button is the moment the mode is decided, and the two
    // outcomes are a run that may stop and a run that may not.
    save.textContent = objectiveBusy
      ? t('content_saving', 'Saving…')
      : objective.mode === 'loop'
        ? t('content_loop_save', 'Save as loop')
        : t('content_goal_save', 'Save as goal');
    save.disabled = objectiveBusy || !menuDraft.trim() || objective.savable === false;
    save.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void saveObjective(menuDraft, objective.mode);
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'clf-menu-goal-cancel';
    cancel.textContent = t('content_cancel', 'Cancel');
    cancel.disabled = objectiveBusy;
    cancel.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeObjectiveEditor();
    });
    // Typing does not repaint the sheet — it would take the caret with it — so the one thing
    // in it that depends on what has been typed is kept in step by hand.
    input.addEventListener('input', () => {
      menuDraft = input.value;
      save.disabled = objectiveBusy || !menuDraft.trim() || objective.savable === false;
    });
    // On the row rather than on Save, for the same reason as the link above: the button this
    // explains is disabled, and a disabled button is deaf to the pointer.
    if (objective.savable === false) {
      buttons.setAttribute('data-clf-tip', t('content_task_pick_mode_first', 'Pick Goal or Loop above first — Off writes nothing.'));
    }
    buttons.append(save, cancel);
    if (objective.text) {
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'clf-menu-goal-clear';
      clear.textContent = t('content_clear', 'Clear');
      // Deleting the task is an edit like any other, so Off stops it too. Reachable only from
      // an editor that was already open when the handle moved — and letting it through there
      // would delete the sentence from under a slider that says nothing is written here.
      clear.disabled = objectiveBusy || objective.savable === false;
      clear.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        // The mode goes with the clear as well. Writing the goal switched this chat's mode
        // on; deleting it has to switch that same mode back off, or the chat keeps being
        // prompted with no finish line left anywhere to describe what for.
        void saveObjective('', objective.driving);
      });
      buttons.append(clear);
    }
    box.append(buttons);
    if (objectiveError) {
      const failure = document.createElement('span');
      failure.className = 'clf-menu-goal-note';
      failure.dataset.clfWarn = '1';
      failure.textContent = objectiveError;
      box.append(failure);
    }
    return box;
  }

  /** Above the gear and right-aligned to it, flipped below only when there is no room. */
  function placeMenu(root, anchor) {
    const at = anchor.getBoundingClientRect();
    const width = root.offsetWidth;
    const height = root.offsetHeight;
    const left = Math.max(8, Math.min(at.right - width, window.innerWidth - width - 8));
    const above = at.top - height - 10;
    root.style.left = `${Math.round(left)}px`;
    root.style.top = `${Math.round(above < 8 ? at.bottom + 10 : above)}px`;
  }

  /**
   * Closes the sheet on anything that means "I am doing something else now".
   *
   * Delegated to the document once, for the same reason the tips are: the control itself is
   * rebuilt every time ChatGPT replaces the composer, and per-instance listeners would
   * accumulate one set per re-render for as long as the tab is open.
   */
  function wireMenu() {
    const pointerdown = (event) => {
      if (!menuOpen) return;
      const at = event.target;
      if (at && at.nodeType === 1 && at.closest && (at.closest('[data-clf-menu]') || at.closest('.clf-compact-btn'))) return;
      closeMenu();
    };
    const keydown = (event) => {
      if (!menuOpen || event.key !== 'Escape') return;
      // One Escape at a time: the goal box first, the sheet after. Losing a half-written
      // goal because the sheet went with it is the mistake worth not making.
      if (menuEditing) closeObjectiveEditor();
      else closeMenu();
    };
    const scroll = (event) => {
      // Scrolling a long goal back into view inside the sheet is not "I am doing something
      // else now" — it is using the sheet. Only the page moving underneath closes it.
      const at = event.target;
      if (at && at.nodeType === 1 && at.closest && at.closest('[data-clf-menu]')) return;
      closeMenu();
    };
    const resize = () => closeMenu();
    listen(document, 'pointerdown', pointerdown, true);
    listen(document, 'keydown', keydown, true);
    listen(window, 'scroll', scroll, true);
    listen(window, 'resize', resize);
  }

  function renderControl() {
    if (!control || !control.root.isConnected) return;
    const state = currentState();
    const busy = state.mode === 'busy' || state.mode === 'waiting';
    setHidden(control.root, state.mode === 'hidden');
    setData(control.root, 'clfMode', state.mode);
    // Only over the chat it is about: an id-less New Chat route inherits nothing.
    setHidden(control.blocked, !(
      composerChat().state === 'chat' &&
      goalConfig &&
      goalConfig.blocked === 'blocked'
    ));
    // Never disabled any more: it opens a sheet, and a sheet that explains why compaction is
    // unavailable is exactly what somebody clicking a dead button wanted to be told.
    control.button.disabled = false;
    setAttr(control.button, 'aria-label', t('content_settings_aria', 'Chat On Steroids settings'));
    setAttr(control.button, 'aria-haspopup', 'dialog');
    if (!control.button.hasAttribute('aria-expanded')) control.button.setAttribute('aria-expanded', 'false');
    // The meter only while the button is a button. During a run the control is saying what
    // it is doing, and a fill level is neither the question nor the answer any more.
    const meter = state.action === 'start' ? meterView() : null;
    setHidden(control.meter, meter === null);
    if (meter) {
      control.meterFill.style.width = `${Math.round(meter.filled * 100)}%`;
      setData(control.meter, 'clfLevel', meter.level);
    }
    // The hover says what the settings are, because that is what the button is now. A run in
    // progress, or a failure, is the more urgent thing and takes the line back for as long as
    // it lasts — the pill beside it is already saying so in one word.
    const settings = menuView();
    const tip =
      state.mode === 'idle'
        ? settings.tip
        : state.hint
          ? `${state.label} — ${state.hint}`
          : state.label;
    setAttr(control.button, 'data-clf-tip', meter ? `${tip}\n${meter.tip}` : tip);
    if (menuOpen) renderMenu();
    // The pill carries transient run state — progress, the opened chat, a failure. `idle` and
    // `off` are neither, and their label is the button's own name: a pill reading "Compact"
    // beside the Compact button said nothing and spent scarce composer width doing it. Why the
    // control is off is real information, but it is a sentence, so it lives on the hover tip.
    setHidden(control.pill, state.mode === 'idle' || state.mode === 'off');
    setHidden(control.cancel, state.action !== 'cancel');
    // One word, always. The pill sits inside ChatGPT's composer and has a button's width
    // to work with; `label · hint` spent all of it on a sentence that then got ellipsed
    // halfway through, so it read as neither. The hint is on the hover tip, in full.
    //
    // The one exception is a failure, where the identifying detail *is* the message and a
    // one-word "Failed" would send the reader hunting for a tooltip to find out why.
    const shown = state.mode === 'error' && state.hint ? state.hint : state.label;
    if (control.text.textContent !== shown) control.text.textContent = shown;
  }

  /**
   * Folds away the instruction this app typed to start the chat.
   *
   * A resumed chat opens with the whole handoff brief and a worker chat with "You are
   * worker agent worker-n …", and both of them arrive as an ordinary user message — a
   * screenful of machinery at the top of the transcript, sitting where the thing the user
   * actually asked for belongs. It has to be sent: ChatGPT needs it. It does not have to
   * be the first thing anybody reads.
   *
   * Folded, never removed. It is a real message that a real model was given, and a
   * transcript that quietly hides part of its own input is worse than a long one. The
   * summary says what it is and opens it in place.
   *
   * `bootstrap` comes from the session record rather than from this tab's memory of having
   * typed it, so it still holds when the chat is reopened days later.
   */
  function foldBootstrap() {
    if (!alive || !document?.querySelectorAll) return;
    const node = CLF_DOM.firstUserMessage();
    const current = bootstrap && bootstrapOwner?.conversationId === conversationId &&
      bootstrapOwner.epoch === epoch && CLF_DOM.conversationId() === conversationId;
    const message = current && node ? CLF_DOM.messages().find(message => message.role === 'user' &&
      message.id === CLF_DOM.messageIdOf(node)) : null;
    const source = message && bootstrapOwner.messageId === message.id
      ? userMessageSource(message) : null;
    const identity = source ? `${conversationId}:${epoch}:${message.id}:${bootstrap}` : null;
    // React may retain a message subtree across New Chat or replace its contents in place.
    // Retire our wrapper before any early return, preserving every native child/control.
    for (const held of document.querySelectorAll('.clf-boot')) {
      if (identity && held.parentElement === node && held.dataset.clfOwner === identity) continue;
      held.querySelector(':scope > .clf-boot-head')?.remove();
      const parent = held.parentElement;
      held.replaceWith(...held.childNodes);
      if (parent) delete parent.dataset.clfBootstrap;
    }
    if (!identity || !node) return;
    if (node.querySelector(':scope > .clf-boot')) return;
    const box = document.createElement('details');
    box.className = 'clf-boot';
    box.dataset.clfOwner = identity;
    const head = document.createElement('summary');
    head.className = 'clf-boot-head';
    const label = document.createElement('span');
    label.className = 'clf-boot-label';
    // Which worker this chat is, by the name the app gave it: the one fact a person opening
    // a row of near-identical worker tabs actually wants from the fold.
    label.textContent =
      bootstrap === 'worker'
        ? t(
          'content_bootstrap_worker',
          'This is $1 — the instruction this app gave the worker, not something you typed',
          bootstrapAgent || agent || t('content_worker_generic', 'a worker')
        )
        : t(
          'content_bootstrap_handoff',
          'The handoff brief this app carried over — not something you typed'
        );
    head.append(label);
    // The first lines of the folded text, clamped. Not only a courtesy: ChatGPT sizes the user
    // bubble to its content, so a summary that was one short sentence made the bubble narrow
    // while closed and full-width while open, and the whole message jumped left on every
    // click. A clamped block of the text itself is as wide closed as it is open.
    const preview = document.createElement('span');
    preview.className = 'clf-boot-preview';
    const rawPreview = source.text.trimStart();
    preview.textContent = (CLF_DOM.userPromptText(rawPreview) ?? rawPreview).replace(/\s+/g, ' ').trim().slice(0, 240);
    head.append(preview);
    box.append(head);

    node.dataset.clfBootstrap = bootstrap;
    // Moved into the fold rather than copied: two copies of a several-thousand-character
    // brief in one page is the problem again, one of them merely hidden.
    while (node.firstChild) box.append(node.firstChild);
    node.append(box);
  }

  /**
   * What the panel above the composer should show, or null for "not there at all".
   *
   * Pure, so the decision can be tested without a DOM. Deliberately narrow: the panel
   * answers "what is it doing right now", and the moment there is no answer it leaves
   * rather than sitting above the input as an empty box.
   *
   * Only ever this chat's own work: `job` is reported per conversation, so a tab sitting
   * idle beside a chat that is compacting shows nothing.
   */
  const COMPACT_STEPS = [
    t('content_compact_step_preparing', 'Preparing'),
    t('content_compact_step_writing', 'Writing the handoff'),
    t('content_compact_step_saving', 'Saving it'),
    t('content_compact_step_opening', 'Opening the new chat')
  ];

  /** The exact marked response's observed progress; a sent prompt is not proof of writing. */
  function compactionSummaryProgress() {
    if (!job?.busy || job.stage !== 'handoff-pending') return null;
    const messageId = job.sourceSend?.messageId;
    const question = [...CLF_DOM.messages()].reverse().find(message => message.role === 'user');
    const ownsQuestion = messageId && question?.id === messageId && userMessageSource(question);
    // The feed survives a reload. Read the response turn after this exact user anchor,
    // bounded by the next question, rather than borrowing another turn's error or Stop.
    const anchor = messageId && userAnchorByMessage.get(messageId);
    if (anchor) {
      const nextQuestion = Math.min(...[...userAnchorByMessage.values()].filter(value => value.seq > anchor.seq).map(value => value.seq));
      const response = [...streamBySeq.values()].filter(value => value.seq > anchor.seq && value.seq < nextQuestion)
        .sort((a, b) => a.seq - b.seq);
      const start = response.find(value => value.kind === 'turn_start');
      const ended = start && response.find(value => value.kind === 'turn_end' && value.turnId === start.turnId);
      if (ended?.outcome === 'completed') return { state: 'waiting', detail: '' };
      if (ended && ended.outcome !== 'completed') return { state: ended.outcome === 'stopped' ? 'stopped' : 'failed',
        detail: ended.outcome === 'stopped'
          ? t(
            'content_compact_handoff_stopped_detail',
            'The handoff response was stopped. Cancel compaction to return to this chat.'
          )
          : ended.detail || t(
            'content_compact_handoff_incomplete_detail',
            'The handoff response did not complete. Cancel compaction to return to this chat.'
          ) };
      const error = start && response.find(value => value.kind === 'chat_error' && value.turnId === start.turnId);
      if (error) return {
        state: 'failed',
        detail: error.text || t(
          'content_compact_handoff_problem',
          'ChatGPT reported a problem while preparing the handoff.'
        )
      };
    }
    if (ownsQuestion && openedUserMessageId === messageId) {
      if (stopRequestedAt) return {
        state: 'stopped',
        detail: t(
          'content_compact_handoff_stopped_detail',
          'The handoff response was stopped. Cancel compaction to return to this chat.'
        )
      };
      if (generating && CLF_DOM.generating()) return { state: 'writing', detail: '' };
    }
    return { state: 'waiting', detail: '' };
  }

  /** Why a saved handoff waits instead of opening, and when the app tries again (stage `retrying`). */
  function retryingNote(job) {
    const at = Number.isFinite(job.nextTryAt) ? new Date(job.nextTryAt) : null;
    return at
      ? t('content_retry_open_at', 'ChatGPT did not open the project in time. The handoff is saved; the app tries again at $1.',
        at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
      : t('content_retry_open_soon', 'ChatGPT did not open the project in time. The handoff is saved; the app tries again soon.');
  }

  function stageView(input) {
    const { job, goal, phase = nativePhase, summary } = input;
    if (job && job.busy) {
      const stage =
        job.stage === 'opening'
          ? t('content_stage_opening_fresh_chat', 'Opening a fresh chat')
          : job.stage === 'retrying'
            ? t('content_stage_retrying_open', 'Trying again to open the fresh chat')
            : job.stage === 'waiting-for-browser'
            ? t('content_stage_waiting_for_chrome', 'Waiting for Chrome')
            : phase === 'delivering'
              ? t('content_stage_saving_handoff', 'Saving the handoff')
              : summary?.state === 'stopped'
                ? t('content_stage_handoff_stopped', 'The handoff response was stopped')
                : summary?.state === 'failed'
                  ? t('content_stage_handoff_attention', 'The handoff response needs attention')
                  : summary?.state === 'writing'
                    ? t('content_compact_chatgpt_writing', 'ChatGPT is writing the handoff')
                    : t('content_compact_waiting_response', 'Waiting for the handoff response');
      // The prompt's durable position, not this document's memory of typing it. A reload
      // during the compaction turn starts a page whose `phase` is empty while the marked
      // prompt has been with ChatGPT for minutes — and the bar then said "Preparing" about
      // work that was two steps further on, for as long as the answer took. The app's
      // checkpoint outlives the page, so the page reads its progress off that instead.
      const asked =
        job.sourceSend &&
        (job.sourceSend.state === 'dispatched-unresolved' || job.sourceSend.state === 'sent');
      const at =
        job.stage === 'opening' || job.stage === 'retrying' || job.stage === 'waiting-for-browser'
          ? 3
          : phase === 'delivering'
            ? 2
            : phase === 'prompting' || phase === 'waiting' || asked
              ? 1
              : 0;
      return { stage, detail: job.stage === 'retrying' ? retryingNote(job) : summary?.detail || '', body: '', kind: 'compact', steps: COMPACT_STEPS, at, done: false };
    }
    const goalView = goalStageView(goal);
    if (goalView) return goalView;
    const now = input.now ?? Date.now();
    // A real assistant change immediately wins over a wait caption. Generation alone
    // does not prove which remote dependency is pending, so never invent one.
    if (now - (input.changedAt ?? now) < 3000) return null;
    const progress = input.progress;
    const frame = (stage, detail = '') => ({ stage, detail, body: '', kind: 'wait' });
    if (progress?.tools?.count > 0 && now - progress.tools.since >= 3000)
      return frame(
        progress.tools.count === 1
          ? t('content_waiting_local_tool', 'Waiting for a local tool to finish')
          : tn('content_waiting_local_tools', progress.tools.count, 'Waiting for $1 local tool to finish', 'Waiting for $1 local tools to finish')
      );
    const workers = progress?.workers;
    // Failed workers remain in history and the agent panel. Only live workers
    // explain this wait; a historical failure must not pin it across handoffs.
    if (workers?.active > 0) {
      // One counted part per number, so each takes its own plural form.
      const summary = [
        tn('content_workers_finished', workers.finished, '$1 finished', '$1 finished'),
        tn('content_workers_running', workers.active, '$1 running', '$1 running'),
        ...workers.failed ? [tn('content_workers_failed', workers.failed, '$1 failed', '$1 failed')] : []
      ].join(' · ');
      // Running siblings are not proof that the prime is blocked on them.
      return frame(
        workers.active === 1
          ? t(
            'content_worker_still_running',
            'Worker still running: $1',
            workers.names?.[0] || t('content_worker_label', 'Worker')
          )
          : tn('content_workers_still_running', workers.active, '$1 worker still running', '$1 workers still running'),
        summary
      );
    }
    return input.generating
      ? frame(t('content_waiting_current_operation', 'Still waiting for the current operation to complete'))
      : null;
  }

  /**
   * The short name of a model id, for a caption a person reads at a glance.
   *
   * `deepseek/deepseek-v4-flash` is the id the API wants and not what anybody calls it. The
   * vendor prefix and the `:free`/`:nitro` variant suffix are both routing detail. A custom
   * endpoint id without a slash passes through untouched.
   */
  function modelLabel(id) {
    const name = String(id || '').trim();
    if (!name) return t('content_model_generic', 'the model');
    const tail = name.slice(name.lastIndexOf('/') + 1);
    return tail.split(':')[0] || tail;
  }

  /**
   * The goal loop's half of the panel.
   *
   * Split out because it is the half with states in it, and because it is the half worth
   * testing on its own. The rule throughout: say what is happening in the words of the thing
   * that is happening, and show the message itself as it arrives — a loop that types into
   * somebody's chat unattended should never have a step nobody can see.
   *
   * `phase` is what this tab is doing and `draft.stage` is what the app is doing, and they
   * describe different halves of the same run, so the tab's own terminal states are read
   * first and the app's streaming states after.
   */
  /**
   * The stages of one goal run, in the order they happen, as the bar names them.
   *
   * Four, because four different things can be the one taking the time — ChatGPT finishing
   * its answer, the request opening, the model writing, the message going into the composer
   * — and a caption on its own only ever answered "what now". It never answered "how far",
   * so a run that had stopped and a run that was merely slow looked identical for minutes.
   */
  const GOAL_STEPS = [
    t('content_goal_step_settling', 'Answer settling'),
    t('content_goal_step_reading', 'Reading the chat'),
    t('content_goal_step_writing', 'Writing the reply'),
    t('content_goal_step_sending', 'Sending')
  ];

  /**
   * Which of those a phase is.
   *
   * A run that stops is drawn where it stopped, which means the phase has to survive the
   * failure — so the failing paths keep their own phase and record the reason beside it
   * rather than collapsing everything into one `failed`. `failed` itself is the older shape
   * and still means the request, so a stale state does not draw a bar with nothing lit.
   */
  const GOAL_STEP_AT = { settling: 0, requesting: 1, drafting: 2, retrying: 2, sending: 3, failed: 1 };

  function goalStageView(goal) {
    if (!goal) return null;
    const draft = goal.draft || null;
    const who = modelLabel(draft?.model || goal.model);
    const backend = draft?.backend || goal.backend;
    const dest = backend === 'chatgpt'
      ? t('content_goal_backend_chatgpt_helper', 'ChatGPT helper')
      : backend === 'templates'
        ? t('content_goal_backend_offline_templates', 'offline templates')
        : goal.provider === 'custom'
          ? t('content_goal_backend_custom_endpoint', 'custom endpoint')
          : 'OpenRouter';
    const bar = (at, done = false) => ({ steps: GOAL_STEPS, at, done });
    // Chats working at once (#1694): a ready message waits for a free slot or ChatGPT's pause before
    // Send. Said as such, not as written or settling (CodeRabbit on #2051).
    if (draft?.stage === 'ready' && goal.slotWait) {
      const paused = String(goal.slotWait).startsWith('ChatGPT asked to slow down');
      return {
        stage: paused
          ? t('content_goal_wait_paused', 'ChatGPT asked to slow down · waits until it says')
          : t('content_goal_wait_slots', 'Waiting for a free slot (Chats working at once)'),
        detail: '',
        body: draft.reply || '',
        kind: 'goal',
        ...bar(2)
      };
    }
    const failure = goal.error || (draft && draft.stage === 'failed'
      ? goalFailureText(draft) || draft.error || t('content_goal_backend_no_answer', '$1 did not answer', dest)
      : '');
    if (failure) {
      const at = draft && draft.stage === 'failed' ? 2 : (GOAL_STEP_AT[goal.phase] ?? 1);
      if (goal.phase === 'retrying') {
        const seconds = Math.round((goal.retryMs || GOAL_RETRY_MS) / 1000);
        return {
          stage: tn('content_goal_retrying', seconds, 'Retrying Goal in $1 second', 'Retrying Goal in $1 seconds'),
          detail: failure,
          body: '',
          kind: 'goal',
          ...bar(at)
        };
      }
      return {
        stage: goal.mode === 'loop'
          ? t('content_loop_continuation_paused', 'Loop continuation paused')
          : t('content_goal_loop_stopped', 'The goal loop stopped'),
        detail: failure,
        body: '',
        kind: 'goal-error',
        ...bar(at)
      };
    }
    // A chat opening on a specific goal. There is no answer to read and no turn to settle,
    // so the first two steps of the ordinary run simply did not happen; saying "sending the
    // answer to OpenRouter" about a chat with no answer in it yet would be describing a
    // different run entirely.
    if (goal.opening) {
      if (goal.phase === 'sending') return {
        stage: t('content_goal_sending_to_chatgpt', 'Sending it to ChatGPT'),
        detail: '',
        body: '',
        kind: 'goal',
        ...bar(3)
      };
      return {
        stage: t('content_goal_writing_first_message', '$1 is writing the first message', who),
        detail: '',
        body: '',
        kind: 'goal',
        ...bar(2)
      };
    }
    if (goal.phase === 'done') {
      // The loop's own success condition, and the one state worth spelling out: nothing was
      // typed, and that is the answer rather than a failure to produce one. The bar stops at
      // the reply for the same reason — there was never anything to send.
      return {
        stage: t('content_goal_reached', 'Goal reached'),
        detail: t('content_goal_nothing_sent', 'nothing was sent'),
        body: '',
        kind: 'goal-done',
        ...bar(2, true)
      };
    }
    // A next step's draft that waits for the Goal step reviewer (#1832) says so, with its deadline.
    if (goal.phase === 'settling' || (!draft && goal.wait) || (draft?.stage === 'sending' && goal.wait?.reason === 'reviewer')) {
      const wait = goal.wait;
      const seconds = wait?.until ? Math.max(0, Math.ceil((wait.until - Date.now()) / 1000)) : 0;
      const left = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      // The reviewer's deadline is when Goal goes on without the review (#1832), not another check.
      const detail = !seconds
        ? ''
        : wait?.reason === 'reviewer'
          ? t('content_goal_reviewer_deadline', 'Continues without the review in $1', left)
          : t('content_goal_checking_again', 'Checking again in $1', left);
      const stage = wait?.reason === 'native-busy'
        ? t('content_goal_wait_resumed', 'ChatGPT resumed work · waiting before retry')
        : wait?.reason === 'silence'
          ? t('content_goal_wait_recovery_reload', 'Waiting before recovery reload')
          : wait?.reason === 'quiet'
            ? t('content_goal_wait_tool_inactivity', 'Waiting for tool inactivity')
            : wait?.reason === 'reviewer'
              ? t('content_goal_wait_reviewer', 'Waiting for the reviewer')
            : wait?.reason === 'workers'
              ? t('content_goal_wait_workers', 'Waiting for this chat’s sub-agents')
              : wait?.reason === 'tools'
                ? t('content_goal_wait_running_tools', 'Waiting for running tools')
                : wait?.reason === 'listening'
                  ? t('content_goal_wait_recovery_activity', 'Waiting for activity after recovery')
                  : t('content_goal_checking_finished', 'Checking the answer is finished');
      return { stage, detail, body: '', kind: 'goal', ...bar(0) };
    }
    if (goal.phase === 'sending' && draft && draft.reply) {
      return {
        stage: t('content_goal_sending_to_chatgpt', 'Sending it to ChatGPT'),
        detail: '',
        body: draft.reply,
        kind: 'goal',
        ...bar(3)
      };
    }
    if (goal.phase === 'requesting' && !draft) {
      return {
        stage: t('content_goal_sending_answer_to', 'Sending the answer to $1', dest),
        detail: who,
        body: '',
        kind: 'goal',
        ...bar(1)
      };
    }
    if (!draft) return null;
    if (draft.stage === 'no-reply') {
      return {
        stage: t('content_goal_reached', 'Goal reached'),
        detail: t('content_goal_nothing_sent', 'nothing was sent'),
        body: '',
        kind: 'goal-done',
        ...bar(2, true)
      };
    }
    if (draft.stage === 'sending') {
      return {
        stage: t('content_goal_sending_answer_to', 'Sending the answer to $1', dest),
        detail: who,
        body: '',
        kind: 'goal',
        ...bar(1)
      };
    }
    if (draft.stage === 'answering') {
      // Streamed, so the wait has something in it. The text is the message being written for
      // the user, which is exactly the thing worth reading before it is sent.
      return {
        stage: t('content_goal_answering', '$1 is answering', who),
        detail: '',
        body: draft.text || '',
        kind: 'goal',
        ...bar(2)
      };
    }
    if (draft.stage === 'ready') {
      // Written, not yet typed: the third segment is full and the fourth has not started.
      return {
        stage: t('content_goal_wrote_next_message', '$1 wrote the next message', who),
        detail: '',
        body: draft.reply || '',
        kind: 'goal',
        ...bar(2, true)
      };
    }
    return null;
  }

  let stagePanel = null;

  /** Removes the currently mounted stage without changing the work that produced it. */
  function removeStagePanel() {
    if (!stagePanel) return;
    stagePanel.root.remove();
    stagePanel = null;
  }

  /** Only terminal Goal cards linger long enough to need dismissal. */
  function goalStageDismissKey(view) {
    if (!view || (view.kind !== 'goal-done' && view.kind !== 'goal-error')) return '';
    return `${conversationId || 'unknown'}:${goalTurnId || 'terminal'}`;
  }

  /** Dismisses only a finished/stopped Goal run; active work is never hidden implicitly. */
  function dismissTerminalGoalStage() {
    const view = stageView({
      job,
      phase: nativePhase,
      goal: goalConfig
        ? {
            ...goalConfig,
            phase: goalPhase,
            error: goalError,
            retryMs: goalRetryWaitMs,
            draft: goalDraft,
            opening: composerChat().state === 'new' && Boolean(pendingObjective)
          }
        : null
    });
    const key = goalStageDismissKey(view);
    if (!key) return;
    dismissedGoalStage = key;
    removeStagePanel();
  }

  function buildStage() {
    const root = document.createElement('div');
    root.className = 'clf-stage';
    root.dataset.clfStage = '1';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');

    const head = document.createElement('div');
    head.className = 'clf-stage-head';
    const title = document.createElement('span');
    title.className = 'clf-stage-title';
    const detail = document.createElement('span');
    detail.className = 'clf-stage-detail';
    const close = document.createElement('button');
    close.className = 'clf-stage-close';
    close.type = 'button';
    close.textContent = '×';
    close.title = t('content_dismiss', 'Dismiss');
    close.setAttribute('aria-label', t('content_goal_status_dismiss', 'Dismiss Goal status'));
    close.hidden = true;
    close.addEventListener('click', () => {
      // Removing the node alone is not enough: injectStage runs on every activity repaint
      // and would immediately put the same terminal card back. Remember this exact Goal turn;
      // the next turn has a different key and is shown normally.
      if (!stagePanel || stagePanel.root !== root || !stagePanel.dismissKey) return;
      dismissedGoalStage = stagePanel.dismissKey;
      removeStagePanel();
    });
    head.append(title, detail, close);

    const steps = document.createElement('div');
    steps.className = 'clf-stage-steps';

    const body = document.createElement('div');
    body.className = 'clf-stage-body';

    root.append(head, steps, body);
    return { root, title, detail, close, steps, body, dismissKey: '' };
  }

  /**
   * The bar under the caption: one named segment per stage, filled up to where the run is.
   *
   * Built once per set of names and then only re-stamped, because this repaints on every
   * activity pull and rebuilding four nodes a second is four nodes a second of layout for a
   * panel whose text has not changed.
   *
   * `now` is the segment being worked on and the only one that moves; `done` is behind it,
   * `next` ahead of it, and `stopped` is where a run ended. Nothing here is load-bearing —
   * the caption above still says the whole truth in a sentence — so reduced motion simply
   * fills the active segment instead.
   */
  function paintStageSteps(host, view) {
    const names = Array.isArray(view.steps) ? view.steps : [];
    host.hidden = names.length === 0;
    if (names.length === 0) {
      if (host.childElementCount > 0) host.textContent = '';
      host.dataset.clfStepNames = '';
      return;
    }
    const key = names.join(' | ');
    if (host.dataset.clfStepNames !== key) {
      host.dataset.clfStepNames = key;
      host.textContent = '';
      for (const name of names) {
        const step = document.createElement('div');
        step.className = 'clf-stage-step';
        const track = document.createElement('div');
        track.className = 'clf-stage-track';
        const label = document.createElement('div');
        label.className = 'clf-stage-name';
        label.textContent = name;
        step.append(track, label);
        host.append(step);
      }
    }
    const at = Number.isFinite(view.at) ? view.at : 0;
    const stopped = view.kind === 'goal-error';
    [...host.children].forEach((step, index) => {
      const state =
        index < at || (index === at && view.done === true)
          ? 'done'
          : index === at
            ? stopped
              ? 'stopped'
              : 'now'
            : 'next';
      if (step.dataset.clfStep !== state) step.dataset.clfStep = state;
    });
  }

  /**
   * The chat this composer is really sitting in.
   *
   * The route is the authority here, not the id this tab is still holding. Clicking New Chat
   * leaves that id in place on purpose — an id-less route is also ordinary React churn, and
   * dropping the conversation on it was its own bug — but a goal written into the composer
   * that follows belongs to the chat about to be created, not to the one before it. The third
   * state is the honest one: the route names a chat this tab has not observed yet, and
   * neither id is safe to write a message into.
   */
  function composerChat() {
    const routeId = CLF_DOM.conversationId();
    if (!routeId) return { id: '', state: 'new' };
    if (routeId === conversationId) return { id: routeId, state: 'chat' };
    return { id: '', state: 'moving' };
  }

  /**
   * Puts the panel above the composer and keeps it there, on the same terms as the
   * control beside it: ChatGPT replaces this subtree whenever it feels like it.
   */
  function injectStage() {
    // Stage state is conversation-scoped. A concrete different route is handled by
    // resetConversation(); an id-less route is the New Chat/transient-router gap. In both
    // cases the current composer is not proven to belong to the state we would paint.
    // A chat opening on a specific goal is the one id-less case worth painting: its opening
    // message is being written right now, and there is no conversation to key it to because
    // sending that message is what creates one.
    const opening = composerChat().state === 'new' && Boolean(pendingObjective);
    if (!opening && (!conversationId || CLF_DOM.conversationId() !== conversationId)) {
      removeStagePanel();
      return;
    }
    const view = stageView({
      job, progress: operationProgress, changedAt: lastChangeAt,
      summary: compactionSummaryProgress(),
      generating: generating && CLF_DOM.generating(),
      goal: goalConfig
        ? { ...goalConfig, phase: goalPhase, error: goalError, retryMs: goalRetryWaitMs, draft: goalDraft, opening }
        : null
    });
    if (!view) {
      removeStagePanel();
      return;
    }
    const dismissKey = goalStageDismissKey(view);
    if (dismissKey && dismissedGoalStage === dismissKey) {
      removeStagePanel();
      return;
    }
    const spot = CLF_DOM.composerStack();
    if (!spot || !spot.host) return;
    if (!stagePanel) stagePanel = buildStage();
    if (stagePanel.root.parentElement !== spot.host) {
      for (const old of spot.host.querySelectorAll('[data-clf-stage]')) {
        if (old !== stagePanel.root) old.remove();
      }
      if (spot.before && spot.before.parentElement === spot.host) spot.host.insertBefore(stagePanel.root, spot.before);
      else spot.host.append(stagePanel.root);
    }

    // The panel is meant to read as a second composer standing behind the real one, which
    // only works if it is exactly as wide. Measured rather than assumed: ChatGPT's composer
    // width follows the window and the sidebar, and the parent centres its children instead
    // of stretching them, so a fixed `max-width` left this sized to its own caption.
    const box = spot.before && spot.before.getBoundingClientRect ? spot.before.getBoundingClientRect() : null;
    const width = box && box.width > 0 ? `${Math.round(box.width)}px` : '';
    if (width && stagePanel.root.style.width !== width) {
      stagePanel.root.style.width = width;
      stagePanel.root.style.maxWidth = 'none';
    }

    if (stagePanel.title.textContent !== view.stage) stagePanel.title.textContent = view.stage;
    if (stagePanel.detail.textContent !== view.detail) stagePanel.detail.textContent = view.detail;
    stagePanel.dismissKey = dismissKey;
    stagePanel.close.hidden = dismissKey === '';
    stagePanel.root.dataset.clfStageKind = view.kind;
    paintStageSteps(stagePanel.steps, view);
    if (stagePanel.body.textContent !== view.body) {
      // Measured before the text is replaced, not after: afterwards `scrollHeight` is
      // already the new content's, so the test would answer a question about the old
      // scroll position using the new document and follow even when the reader had
      // scrolled up to read something.
      const atEnd = stagePanel.body.scrollHeight - stagePanel.body.scrollTop - stagePanel.body.clientHeight < 40;
      stagePanel.body.textContent = view.body;
      if (atEnd) stagePanel.body.scrollTop = stagePanel.body.scrollHeight;
    }
    stagePanel.body.hidden = view.body === '';
  }

  async function retireUnsentCompaction(forId, token, why, current) {
    const retired = token ? await ask({ type: 'compact', conversationId: forId, token,
      sourceLost: true, sourceError: why }).catch(() => null) : null;
    if (!current()) return;
    if (retired?.ok === true && retired.data?.aborted === true) job = retired.data.job || null;
    else localError = t(
      'content_compact_failed_request_unconfirmed',
      '$1 The app has not yet confirmed that this failed request was closed.',
      why
    );
  }

  /**
   * An automatic run that stopped before asking keeps its ticket for a later pickup. The app hears
   * why, so its log and the chat's Compact & Resume row say what it is waiting on instead of
   * "asking ChatGPT" (#1643: twenty minutes of pickups, each stopped here, none of it logged).
   */
  function retryAfterHelperReturned() {
    const deferral = helperDeferral;
    helperDeferral = null;
    if (!deferral || deferral.forId !== conversationId || deferral.forEpoch !== epoch) return;
    // After this scan has been taken in; only the error that deferral left is cleared, never a newer one.
    setTimeout(() => {
      if (nativeBusy || localError !== deferral.why || conversationId !== deferral.forId || epoch !== deferral.forEpoch) return;
      localError = '';
      void maybeResumePendingCompaction(deferral.forId, deferral.forEpoch);
    }, 0);
  }

  function reportDeferredCompaction(forId, token, why, code = null) {
    if (!token || !why) return;
    helperDeferral = fiberPresent === true ? null : { forId, forEpoch: epoch, why };
    void ask({ type: 'compact', conversationId: forId, token, sourceDeferred: true, sourceError: why,
      ...(code ? { sourceErrorCode: code } : {}) }).catch(() => undefined);
  }

  async function startCompact(automatic = false) {
    const forId = conversationId;
    const forEpoch = epoch;
    // A refused duplicate must not revoke the run already awaiting an app reply.
    if (nativeBusy || !forId || !alive || CLF_DOM.conversationId() !== forId) return;
    const forRun = ++nativeRun;
    const current = () =>
      alive &&
      nativeRun === forRun &&
      conversationId === forId &&
      epoch === forEpoch &&
      CLF_DOM.conversationId() === forId;
    if (!forId || !current()) return;
    const workerCompactionBlocked = () =>
      Boolean(agent) ||
      bootstrap === 'worker' ||
      Boolean(goalConfig && (goalConfig.blocked === 'worker' || goalConfig.blocked === 'blocked'));
    // A worker's conversation is its agent identity. Usually /activity has already projected
    // blocked:'worker', and the original worker document also knows `agent` immediately after its
    // bootstrap. A reloaded worker has a smaller race: checkStatus() can render the composer gear
    // before the first scheduled /activity (2s), leaving no local role fact yet. Never enter the
    // destructive stop-and-settle barrier on that uncertainty. Refresh the app's exact-chat role
    // first; the bridge remains the final authority and still rejects every worker /compact call.
    if (workerCompactionBlocked()) return;
    // One press, one run. The native path spends tens of seconds interrupting and typing,
    // and a second press inside that window would submit the instruction twice — which is
    // the one thing the app cannot fix afterwards, because the second prompt is a second
    // request the model will try to answer — and then two turns each claim to be the brief.
    // Bring the page lifecycle up to the native turn before retaining its Stop authority.
    observe();
    let stoppedTurnId = turnId;
    let stoppedQuestionId = CLF_DOM.messages().filter(message => message.role === 'user').at(-1)?.id ?? null;
    const initialSendReceipt = userSendReceipt;
    const sameTurn = () => turnId === stoppedTurnId &&
      (CLF_DOM.messages().filter(message => message.role === 'user').at(-1)?.id ?? null) === stoppedQuestionId;
    localError = '';
    pressedAt = Date.now();
    job = null;
    nativeBusy = true;
    nativePhase = 'requested';
    renderControl();

    const policy = await ask({ type: 'activity', conversationId: forId, since });
    if (!current()) return;
    const policyData = policy && policy.ok === true && policy.data ? policy.data : null;
    if (!policyData) {
      // Role authority is the prerequisite for the destructive barrier. If the app/service
      // worker is unavailable, interrupting first and discovering later that this was a worker
      // (or that no compaction could be accepted at all) is strictly worse than leaving the
      // current ChatGPT turn untouched and letting the user retry once authority is reachable.
      pressedAt = 0;
      nativeBusy = false;
      nativePhase = '';
      localError = replyError(policy) || t(
        'content_compact_policy_unverified',
        'Could not verify whether this chat may be compacted.'
      );
      renderControl();
      return;
    }
    if (
      (policyData.goal && (policyData.goal.blocked === 'worker' || policyData.goal.blocked === 'blocked')) ||
      policyData.bootstrap === 'worker'
    ) {
      // Adopt just the role-bearing projection so the already-open menu/control becomes truthful
      // immediately. The normal activity loop will consume stream/cursor data on its own poll.
      if (policyData.goal && typeof policyData.goal === 'object') goalConfig = policyData.goal;
      if (policyData.context) context = readContext(policyData.context) || context;
      bootstrap = policyData.bootstrap === 'worker' ? 'worker' : bootstrap;
      pressedAt = 0;
      nativeBusy = false;
      nativePhase = '';
      renderControl();
      renderMenu();
      return;
    }

    // The ticket precedes every fallible page barrier. A reload after this 202 can therefore
    // resume the same work, while the app still hands out no prompt until this page has proved
    // the chat stopped and its local calls settled. `automatic` lets Auto Off cancel only work
    // the threshold created, never a manual Compact & Resume press.
    const filed = await ask({ type: 'compact', conversationId: forId, ticket: true, automatic });
    if (!current()) return;
    if (!filed || filed.ok !== true || !filed.data) {
      pressedAt = 0;
      nativeBusy = false;
      nativePhase = '';
      localError = replyError(filed) || t(
        'content_compact_ticket_store_failed',
        'The compaction ticket could not be stored.'
      );
      renderControl();
      void pullActivity();
      return;
    }
    if (filed.data.job) job = filed.data.job;

    // Activity is only a projection and may predate a completed Send. The fresh ticket
    // owns permission to interrupt: after dispatch, Stop could cancel the handoff itself.
    const sourceSend = filed.data.sourceSend ?? filed.data.job?.sourceSend;
    if (!sourceSend || !['not-attempted', 'attempted-unresolved'].includes(sourceSend.state)) {
      pressedAt = 0;
      nativeBusy = false;
      nativePhase = sourceSend && job?.busy ? 'waiting' : '';
      localError = sourceSend
        ? ''
        : t(
          'content_compact_send_state_unverified',
          'Could not verify the handoff send state. Nothing was stopped.'
        );
      renderControl();
      injectStage();
      return;
    }

    // A pickup can arrive while React is still hydrating a reloaded source. A null
    // question at that point is absence of evidence, not the identity of an empty
    // conversation. Wait before freezing the source and before Stop, while retaining
    // any identity already observed and rejecting a real user Send during the wait.
    const editableSource = () => {
      const box = CLF_DOM.composer();
      return box?.isConnected && CLF_DOM.composerVisible() && box.getAttribute('contenteditable') !== 'false' &&
        box.getAttribute('aria-disabled') !== 'true' ? box : null;
    };
    const expectedQuestionId = stoppedQuestionId || policyData.recordedQuestionId || null;
    // A chat's first turn can run without ChatGPT showing its question anywhere, page model
    // included (2026-10-19), so it never matched and an automatic run waited for the turn to end.
    // The app recorded that question as the conversation's first, and the page's only exchange is
    // the conversation's first: that is the same question, by place rather than by its id.
    const firstQuestionShown = () => !stoppedQuestionId && policyData.recordedQuestionFirst === true &&
      expectedQuestionId === policyData.recordedQuestionId && CLF_DOM.firstQuestionPending();
    const sourceReady = () => editableSource() && (!expectedQuestionId ||
      CLF_DOM.messages().filter(message => message.role === 'user').at(-1)?.id === expectedQuestionId || firstQuestionShown());
    if (!sourceReady()) {
      const hydrationCurrent = () => current() && userSendReceipt === initialSendReceipt &&
        (!stoppedQuestionId || (CLF_DOM.messages().filter(message => message.role === 'user').at(-1)?.id ?? null) === stoppedQuestionId) &&
        (!stoppedTurnId || turnId === stoppedTurnId);
      const ready = await waitPageView(sourceReady, hydrationCurrent, INTERRUPT_WAIT_MS);
      if (!current()) return;
      if (!ready || !hydrationCurrent()) {
        pressedAt = 0;
        nativeBusy = false;
        nativePhase = '';
        localError = hydrationCurrent()
          ? expectedQuestionId && editableSource()
            ? t(
              'content_compact_source_not_loaded',
              'The original question has not loaded yet. Nothing was compacted; waiting for the source conversation.'
            )
            : t(
              'content_chatgpt_message_box_not_ready',
              'The ChatGPT message box is not ready ($1). Wait for the page to load and retry.',
              CLF_DOM.composer() ? 'composer_unavailable' : 'composer_missing'
            )
          : t(
            'content_compact_chat_changed_preparing',
            'The chat changed while preparing the handoff. Nothing was sent.'
          );
        if (!automatic || !hydrationCurrent()) await retireUnsentCompaction(forId, String(filed.data.token || ''), localError, current);
        else reportDeferredCompaction(forId, String(filed.data.token || ''), localError);
        if (!current()) return;
        renderControl();
        return;
      }
      observe();
      stoppedTurnId = turnId;
      stoppedQuestionId = CLF_DOM.messages().filter(message => message.role === 'user').at(-1)?.id ?? null;
    }

    // The barrier, before the request rather than after it.
    //
    // What is being summarised is this conversation plus the local recording of the work
    // done in it, and the app takes its copy of that the moment it accepts this request.
    // Asking first and stopping afterwards would cut the brief from a conversation whose
    // last turn was still being written and whose tool calls were still running — a
    // summary of a machine state that had already moved on.
    // Automatic runs stop the turn exactly like a press does. They are *started* by a turn
    // being in flight, so refusing to interrupt one would refuse every automatic run.
    // Why this attempt stopped at the receipt, kept with this attempt only (CodeRabbit on #2056).
    const receipt = { code: null };
    const barrier = await stopAndSettle(forId, forEpoch, forRun, sameTurn, automatic, automatic && filed.data.waiveReceipt === true, receipt);
    // Every await above can span an SPA navigation. `conversationId` is mutable global
    // state, so continuing after A -> B would otherwise post B to /compact and type A's
    // handoff instruction into B's composer. The new chat's reset already owns its UI state;
    // a stale continuation must not repaint or cancel anything there.
    // The tab moved to another chat meanwhile: nothing is reported for the old one, because a report
    // naming it would bind this tab to it again in the relay (CodeRabbit on #2056). Its next attempt counts.
    if (!current()) return;
    if (barrier) {
      pressedAt = 0;
      nativeBusy = false;
      nativePhase = '';
      localError = barrier;
      if (!automatic) await retireUnsentCompaction(forId, String(filed.data.token || ''), barrier, current);
      else reportDeferredCompaction(forId, String(filed.data.token || ''), barrier, receipt.code);
      if (!current()) return;
      renderControl();
      void pullActivity();
      return;
    }

    const reply = await ask({ type: 'compact', conversationId: forId, resume: true });
    if (!current()) return;
    if (!reply || reply.ok !== true) {
      pressedAt = 0;
      nativeBusy = false;
      nativePhase = '';
      localError = replyError(reply) || t('content_app_did_not_answer', 'The app did not answer.');
      renderControl();
      void pullActivity();
      return;
    }
    const data = reply.data || {};
    if (data.job) job = data.job;
    // No prompt means the app has already handed one out for this transaction — this tab
    // pressed twice, or reloaded, or its first request's answer was lost. There is nothing
    // to submit: submitting a second instruction would start a second turn, and then two
    // answers would each have a claim on being the brief. Whichever page armed it is
    // watching it; this one just reports what is already happening.
    if (!data.prompt) {
      nativeBusy = false;
      nativePhase = data.sourceSend && data.sourceSend.state !== 'not-attempted' ? 'waiting' : '';
      pressedAt = 0;
      localError =
        data.sourceSend && data.sourceSend.state === 'dispatched-unresolved'
          ? t(
            'content_compact_handoff_already_submitted',
            'The handoff instruction was already submitted here. It will finish on its own, or cancel it.'
          )
          : t(
            'content_compact_already_underway',
            'A compaction is already under way in this chat. Wait for it, or cancel it.'
          );
      renderControl();
      void pullActivity();
      return;
    }
    await runNativeCompaction(String(data.prompt), String(data.token || ''), forId, forEpoch, forRun, sameTurn);
  }

  /**
   * Resumes the reversible half of the source fence after a document or app restart.
   *
   * `not-attempted` and `attempted-unresolved` are both reversible for the same reason: both are
   * written before the composer is submitted, so neither can have left a prompt with ChatGPT.
   * `dispatched-unresolved` is the one that cannot be replayed — it is taken immediately before
   * the click, and a document that died there may or may not have sent. That state ends at
   * ChatGPT's own marker or at an explicit cancel, never at a second Send.
   */
  async function maybeResumePendingCompaction(forId = conversationId, forEpoch = epoch) {
    if (job && job.stage === 'handoff-pending' && job.sourceSend?.state === 'dispatched-unresolved' &&
        !(await releaseUndeliveredHandoff(forId, forEpoch))) return;
    const source = job && job.stage === 'handoff-pending' ? job.sourceSend : null;
    if (!source || nativeBusy || localError) return;
    if (source.state !== 'not-attempted' && source.state !== 'attempted-unresolved') return;
    if (!alive || conversationId !== forId || epoch !== forEpoch || CLF_DOM.conversationId() !== forId) return;
    const automatic = job.automatic === true;
    // An automatic ticket is the app's decision about a chat nobody is necessarily looking at,
    // and a hidden tab is a throttled one: on 2026-09-03 the source page froze solid while the
    // brief was being written in the background. Raising it first is presentation, not
    // authority — a refused focus changes nothing about the ticket.
    if (automatic) void ask({ type: 'focus_tab', conversationId: forId }).catch(() => undefined);
    await startCompact(automatic);
  }

  /**
   * Proves to the app that an armed handoff click never reached ChatGPT, so it may be sent once.
   *
   * Only a document loaded after the click can say so, and only once ChatGPT is idle: it then
   * shows the chat as ChatGPT holds it, and an accepted handoff would be its newest user message.
   * The newest one still being the message that was newest before the click is the proof. The
   * app checks the same facts again before it releases anything.
   */
  const UNDELIVERED_READY_MS = 30_000;
  const UNDELIVERED_SECOND_READ_MS = 3_000;
  async function releaseUndeliveredHandoff(forId, forEpoch) {
    const source = job && job.stage === 'handoff-pending' ? job.sourceSend : null;
    if (!source || source.state !== 'dispatched-unresolved' || typeof source.before !== 'string' || !source.before ||
        !Number.isFinite(source.dispatchedAt) || nativeBusy) return false;
    const here = () => alive && conversationId === forId && epoch === forEpoch && CLF_DOM.conversationId() === forId;
    if (!here() || !(performance.timeOrigin > source.dispatchedAt) || Date.now() - source.dispatchedAt < 15_000) return false;
    // This is the one path that may send a handoff a second time, so its proof is read only from
    // a settled page: a reloaded transcript can hydrate in steps, and one shown for a moment
    // without its newest turn would still name the pre-click question as newest. The view must be
    // the pickup's ready one (an editable composer, nothing running) and must already show that
    // pre-click question; the verdict is then read twice, a few seconds apart.
    const editable = () => {
      const box = CLF_DOM.composer();
      return Boolean(box?.isConnected && CLF_DOM.composerVisible() && box.getAttribute('contenteditable') !== 'false' &&
        box.getAttribute('aria-disabled') !== 'true');
    };
    const newestUser = () => CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id ?? null;
    const settledView = () => editable() && !generating && !CLF_DOM.generating() && pendingTools === 0 &&
      CLF_DOM.messages().some(row => row.role === 'user' && row.id === source.before);
    if (!(await waitPageView(() => settledView() || null, here, UNDELIVERED_READY_MS, 250)) || !here()) return false;
    if (newestUser() !== source.before) return false;
    await new Promise(resolve => setTimeout(resolve, UNDELIVERED_SECOND_READ_MS));
    if (!here() || nativeBusy || !settledView()) return false;
    const newest = newestUser();
    if (newest !== source.before) return false;
    const reply = await ask({
      type: 'compact', conversationId: forId, token: job.token, sourceUndelivered: true,
      newestUserMessage: newest, documentSince: Math.floor(performance.timeOrigin)
    });
    if (!here() || !reply || reply.ok !== true || reply.data?.released !== true) return false;
    if (reply.data.job) job = reply.data.job;
    localError = '';
    return true;
  }

  /** The current generation's still-visible recoverable transport error, or a gone stream. */
  function currentAssistantError() {
    return Boolean(currentStreamGone()) || CLF_DOM.errors().some(error => {
      if (error.recoverable !== true || isStale(error.node)) return false;
      const owner = localErrorGeneration(error);
      // Unknown ownership is conservative evidence that the current page is still broken.
      // Only a concrete different generation proves this is an old historical failure.
      return !turnId || owner === null || owner === turnId;
    });
  }

  /**
   * When a pickup first found the source answer broken while ChatGPT still showed Stop.
   *
   * ChatGPT can come back from "Connection interrupted. Waiting for the complete answer" on its
   * own while Stop stays up, so the first such pickup still trusts the page. It did not in the
   * field: Stop stayed beside that card for over half an hour while the model kept working on the
   * server, the page never saw the results it waited for, and every pickup was "resumed" until
   * the chat hit 100% (#825, 2026-10-02). A later pickup that finds it still broken declines.
   */
  const BROKEN_STREAM_PICKUP_MS = 60_000;
  let brokenStreamSince = 0;
  function resumePendingCompactionFromRepair(expectedConversationId) {
    const source = job && job.stage === 'handoff-pending' ? job.sourceSend : null;
    if (!alive || !expectedConversationId || conversationId !== expectedConversationId ||
        CLF_DOM.conversationId() !== expectedConversationId || !source ||
        (source.state !== 'not-attempted' && source.state !== 'attempted-unresolved')) return false;
    // A source answer ChatGPT broke off ("Connection interrupted. Waiting for the complete
    // answer") never settles in this document, so the ticket cannot be sent from it. Declining
    // hands the pickup to its reload. Accepting kept a ticket unsent behind that card for over
    // half an hour (2026-10-02), five pickups at a time, each one "resumed" and none reloaded.
    if (currentAssistantError()) {
      if (!CLF_DOM.generating()) return false;
      if (!brokenStreamSince) brokenStreamSince = Date.now();
      else if (Date.now() - brokenStreamSince >= BROKEN_STREAM_PICKUP_MS) return false;
    } else brokenStreamSince = 0;
    // The browser recovery claim proves only that this exact document may be nudged. It does not
    // own Stop or Send: those remain behind startCompact's source identity, settle and durable WAL
    // checkpoints. If an attempt is already alive, merely acknowledge the healthy document so the
    // background worker does not reload it out from under that work.
    if (!nativeBusy) {
      localError = '';
      nativePhase = '';
      pressedAt = 0;
      const forId = conversationId, forEpoch = epoch;
      queueMicrotask(() => {
        if (alive && conversationId === forId && epoch === forEpoch)
          void maybeResumePendingCompaction(forId, forEpoch);
      });
    }
    return true;
  }

  /**
   * Brings the conversation to a standstill so its recording can be copied.
   *
   * Returns an empty string when it is standing still, or the reason it would not — which
   * the caller reports and treats as a refusal to compact at all, because a brief cut from
   * a moving conversation is worse than no brief.
   *
   * Two halves, and the second is the one that is easy to forget: stopping ChatGPT stops
   * ChatGPT. A local call the app is already running — an edit half-written to disk — does
   * not hear about it, and the handoff would describe a machine that no longer exists by
   * the time the fresh chat reads it.
   */
  /**
   * `receipt.code` says why an automatic attempt stopped at the tool-result receipt, for the app's count
   * (2026-11-03): 'results-unconfirmed' after the whole wait with nothing running here,
   * 'results-wait-changed' when the chat changed during it, and 'local-tools-running' when this
   * machine's own calls (or the app's activity answer) kept the receipt from being checked at all,
   * which the app does not count.
   */
  async function stopAndSettle(forId, forEpoch, forRun, sameTurn, automatic, waiveReceipt = false, receipt = { code: null }) {
    receipt.code = null;
    const current = () =>
      alive &&
      nativeRun === forRun &&
      conversationId === forId &&
      epoch === forEpoch &&
      CLF_DOM.conversationId() === forId && sameTurn();
    if (!forId || !current()) return t(
      'content_compact_chat_changed_before_start',
      'This chat changed before compaction could start.'
    );
    // The app waives the receipt once earlier attempts of this ticket could not get it (2026-11-03: a
    // chat whose history ChatGPT limited never showed its results answered, and every attempt for two
    // days ended here while the chat grew past its limit). Stopping now may cost the brief the very
    // last result; never compacting cost the whole chat. The app logs that it waived it. Local calls
    // still running on this machine are still waited for (#825): only ChatGPT's receipt is waived.
    if (automatic && CLF_DOM.generating()) {
      // A local result can file the ticket before ChatGPT receives that result. Stopping
      // here used to lose completed work from the brief. Require native receipt first;
      // pendingTools === 0 only proves that execution on this machine has drained.
      const awaitingResults = new Map();
      const awaitingRequests = new Set();
      const sourceNodes = new Set();
      // What the last complete scan showed: this turn's calls, and whether ChatGPT shows any of
      // them answered. Reset by every scan; an ambiguous or failed one leaves nothing to rely on.
      let seen = { calls: 0, answered: false };
      const received = () => {
        seen = { calls: 0, answered: false };
        const pageTurn = generationTurn();
        const source = fiberTurnFor(pageTurn);
        if (!source) return false;
        for (const node of pageTurn.nodes || [pageTurn.node]) if (node) sourceNodes.add(node);
        // The response may add a sibling while the parent result lands in its original
        // section. Retain those exact nodes; fresh scan stamps still own every lookup.
        const sources = new Set([source]);
        for (const node of sourceNodes) {
          const prior = fiberTurnForNode(node);
          if (prior) sources.add(prior);
        }
        // Enclosing native calls retain their own message receipt even before any
        // child path materializes, and are never reported as local MCP invocations.
        const calls = [...sources].flatMap(turn => [...turn.calls, ...turn.codeModeCalls]);
        const ids = new Set();
        for (const call of calls) {
          if (ids.has(call.messageId)) return false;
          ids.add(call.messageId);
        }
        for (const turn of sources) {
          // Request evidence can precede the first labelled connector row. It is only
          // a pre-row fence; repeated calls sharing that id still need individual receipts.
          for (const request of turn.requests) {
            if (!calls.some(call => call.requestId === request.requestId)) awaitingRequests.add(request.requestId);
          }
        }
        for (const call of calls) {
          const pending = awaitingResults.get(call.messageId);
          if (pending && (pending.tool !== call.tool ||
              (pending.requestId && call.requestId && pending.requestId !== call.requestId))) return false;
          if (call.answered) {
            awaitingResults.delete(call.messageId);
            if (call.requestId) awaitingRequests.delete(call.requestId);
          } else if (!pending) awaitingResults.set(call.messageId, call);
        }
        seen = { calls: [...sources].reduce((total, turn) => total + turn.calls.length, 0), answered: calls.some(call => call.answered) };
        // A missing row or a failed scan cannot acknowledge a call seen earlier.
        return awaitingResults.size === 0 && awaitingRequests.size === 0;
      };
      received();
      nativePhase = 'settling';
      renderControl();
      let endedPolls = 0;
      let sent = null;
      // Whether the last check found this machine's own calls still running (or no answer from the
      // app at all): then the receipt was never the thing waited for.
      let localBusy = true;
      const ready = await waitUntil(async () => {
        if (!current()) return true;
        const peek = await peekCompactionActivity(forId);
        const count = peek ? peek.pendingTools : null;
        sent = peek ? peek.sentResults : null;
        if (!current()) return true;
        localBusy = count !== 0;
        if (count !== 0) {
          endedPolls = 0;
          return false;
        }
        if (waiveReceipt) return true;
        // ChatGPT ending the turn by itself is its own receipt: it answered after the last
        // result and there is nothing left to stop. A retry started now skips this wait for
        // the same reason, yet the first attempt waited out the whole budget on a row it
        // could no longer match. Seen on two polls, so a Stop button that flickers between
        // two steps does not count; the settle below still drains local calls.
        if (!CLF_DOM.generating()) {
          if (++endedPolls >= 2) return true;
        } else endedPolls = 0;
        const fresh = await refreshFiber(null, true);
        if (!current()) return true;
        if (fresh && received()) return true;
        // ChatGPT's page no longer sees a running turn's tool results until the turn ends
        // (2026-10-19: none of 25 finished calls answered), so its receipt cannot be read mid-turn.
        // Only when it shows this turn's calls and not one of them answered, the app's delivery
        // stands in: nothing running or unsent, every result sent at least 1.5 s ago, and
        // at least as many sent results as calls shown. A call the app never served (another app's
        // tool) keeps the count short, and a request still without its row keeps waiting.
        return !!fresh && seen.calls > 0 && !seen.answered && awaitingRequests.size === 0 &&
          sent?.settled === true && Number.isInteger(sent.count) && sent.count >= seen.calls;
      }, AUTO_RECEIPT_SETTLE_MS, AUTO_RECEIPT_QUICK_MS);
      if (!current()) {
        receipt.code = 'results-wait-changed';
        return t(
          'content_compact_chat_changed_waiting_results',
          'This chat changed while compaction was waiting for tool results.'
        );
      }
      if (!ready) {
        receipt.code = localBusy ? 'local-tools-running' : 'results-unconfirmed';
        return t(
          'content_compact_results_unconfirmed',
          'ChatGPT has not confirmed receiving the latest tool results. Nothing was compacted.'
        );
      }
    }
    // INTERRUPTING — stop the turn rather than wait it out. That is the whole request, by
    // hand or automatically: this happens because the turn is long, not because it is
    // nearly done.
    if (CLF_DOM.generating()) {
      nativePhase = 'interrupting';
      renderControl();
      const stop = CLF_DOM.stopButton();
      if (stop) stop.click();
      stopRequestedAt = Date.now();
      const stopped = await waitUntil(() => !current() || !CLF_DOM.generating(), INTERRUPT_WAIT_MS);
      if (!current()) return t(
        'content_compact_chat_changed_stopping',
        'This chat changed while compaction was stopping the turn.'
      );
      if (!stopped) return t(
        'content_compact_stop_failed',
        'ChatGPT would not stop the current turn. Nothing was compacted.'
      );
    }

    // SETTLING — bounded and fail-closed. A call that is still running at the deadline is
    // exactly the state this barrier exists to keep out of a handoff: proceeding would copy
    // a description of a machine while an edit/command is still changing that machine.
    nativePhase = 'settling';
    renderControl();
    // An app that will not say how many calls are running is a different situation from a
    // busy one, and waiting the full budget for it buys nothing: the budget ends by going
    // ahead regardless, so the only thing the silence costs is twenty seconds of a control
    // that says "Finishing local tools…" about an app that is not listening. A couple of
    // retries covers a dropped answer; past that, refuse because "could not verify zero" is
    // not the same fact as zero.
    // Zero here is a reading, not a proof: a turn that Stop did not actually end keeps
    // calling tools with pauses between them, and on 2026-09-01 the handoff prompt went into
    // exactly such a turn, which then worked for eleven more minutes before writing the
    // brief. What makes that harmless is not this barrier but the app: from the moment the
    // marked prompt is submitted it refuses every local call from this chat until the move
    // is over, so nothing a lingering turn does can change the machine the brief describes.
    let unanswered = 0;
    let unavailable = false;
    const settled = await waitUntil(async () => {
      if (!current()) return true;
      const count = await peekPendingTools(forId);
      if (!current()) return true;
      if (count === null) {
        if (++unanswered >= SETTLE_UNKNOWN_TRIES) {
          unavailable = true;
          return true;
        }
        return false;
      }
      unanswered = 0;
      pendingTools = count;
      return count === 0;
    }, TOOL_SETTLE_MS);
    if (!current()) return t(
      'content_compact_chat_changed_waiting_tools',
      'This chat changed while compaction was waiting for local tools.'
    );
    if (unavailable) {
      return t(
        'content_compact_tools_stop_unverified',
        'Could not verify that local tools had stopped. Nothing was compacted.'
      );
    }
    if (!settled) {
      return t(
        'content_compact_tools_still_running',
        'Local tools were still running after the settle timeout. Nothing was compacted.'
      );
    }
    return '';
  }

  /** Submits the marked source prompt after the app durably grants this exact Send. */
  async function runNativeCompaction(prompt, token, forId = conversationId, forEpoch = epoch, forRun = nativeRun, sameSource = () => true) {
    const current = () =>
      alive &&
      nativeRun === forRun &&
      conversationId === forId &&
      epoch === forEpoch &&
      CLF_DOM.conversationId() === forId;
    let attemptCrossed = false;
    const automaticTicket = job && job.automatic === true;
    const abandonBeforeSend = async (why, retireAutomatic = false) => {
      if (!current()) return;
      nativeBusy = false;
      nativePhase = '';
      pressedAt = 0;
      localError = why;
      // A transient page/DOM failure is not a verdict on an automatic ticket. Keep it on the
      // continuation WAL so the app's next pickup reload can collect the same work. A composer
      // already holding another draft is different: ChatGPT restores that draft across reloads,
      // so the caller can retire this pre-Send ticket instead of scheduling the same refusal.
      // A manual press keeps its historical immediate-abort behaviour; the user is still present
      // and can retry it without leaving an invisible job behind.
      if (!automaticTicket || retireAutomatic) {
        // A late failure belongs to this exact pre-Send ticket, never to a newer
        // manual retry. The durable guard refuses an already-dispatched request.
        await retireUnsentCompaction(forId, token, why, current);
      }
      if (!current()) return;
      renderControl();
      void pullActivity();
    };

    if (!current()) return;
    if (!prompt) return void (await abandonBeforeSend(
      t('content_compact_missing_handoff_instruction', 'The app did not send the handoff instruction.')
    ));
    if (!token) return void (await abandonBeforeSend(
      t('content_compact_missing_token', 'The app did not send a compaction token, so nothing could be tracked.')
    ));

    try {
      nativePhase = 'prompting';
      renderControl();
      const squeeze = (value) => String(value || '').replace(/\s+/g, '');
      const editable = () => {
        const box = CLF_DOM.composer();
        return box?.isConnected && CLF_DOM.composerVisible() && box.getAttribute('contenteditable') !== 'false' &&
          box.getAttribute('aria-disabled') !== 'true' ? box : null;
      };
      // Activity can reach a reopened page before React mounts its editor. Use
      // the existing DOM waiter; an unavailable host is not a provider rejection.
      const ready = editable() || await waitPageView(editable, () => current() && sameSource(), INTERRUPT_WAIT_MS);
      if (!current()) return;
      if (!sameSource()) return void (await abandonBeforeSend(
        t('content_compact_chat_changed_preparing', 'The chat changed while preparing the handoff. Nothing was sent.'),
        true
      ));
      if (!ready) {
        const reason = CLF_DOM.composer() ? 'composer_unavailable' : 'composer_missing';
        return void (await abandonBeforeSend(
          t(
            'content_chatgpt_message_box_not_ready',
            'The ChatGPT message box is not ready ($1). Wait for the page to load and retry.',
            reason
          )
        ));
      }
      let existing = CLF_DOM.composer();
      // An earlier attempt's own handoff request, left in the box by a cancel or a reload while it
      // was being composed; ChatGPT restores that draft on every load. It is this app's text, not
      // the person's, yet it refused every later attempt as "a draft is already in ChatGPT"
      // (measured 2026-10-10). Its marker is the proof, and attachments still protect a real draft.
      if (handoffResidue(existing, prompt) && squeeze(existing.textContent) !== squeeze(prompt)) {
        CLF_DOM.clearPromptExact(existing.textContent);
        existing = CLF_DOM.composer();
      }
      const occupiedByOtherDraft =
        Boolean(existing && (existing.textContent || '').trim()) &&
        squeeze(existing?.textContent) !== squeeze(prompt);
      let insertionFailure = '';
      if (squeeze(existing?.textContent) !== squeeze(prompt) && !CLF_DOM.insertPrompt(prompt, false, reason => { insertionFailure = reason; })) {
        return void (await abandonBeforeSend(
          occupiedByOtherDraft
            ? t(
              'content_compact_existing_draft',
              'A draft is already in ChatGPT; clear the message box before requesting the handoff.'
            )
            : t(
              'content_compact_insert_failed',
              'The browser could not insert the handoff request ($1). Check that the message box is available and retry.',
              insertionFailure || 'insertion_failed'
            ),
          // An occupied composer is durable state: ChatGPT restores drafts across reloads. Leaving
          // an automatic ticket open here makes every compaction pickup reload the same draft and
          // hit this same refusal forever. Retire only this provably pre-Send ticket; the draft
          // itself stays untouched. Missing/replaced composer failures remain recoverable on the
          // existing WAL.
          occupiedByOtherDraft
        ));
      }
      await Promise.resolve();
      if (!current()) return;
      if (!sameSource()) {
        CLF_DOM.clearPromptExact(prompt);
        return void (await abandonBeforeSend(
          t('content_compact_chat_changed_preparing', 'The chat changed while preparing the handoff. Nothing was sent.'),
          true
        ));
      }
      const composer = CLF_DOM.composer();
      if (!composer || squeeze(CLF_DOM.composerText(composer)) !== squeeze(prompt)) {
        return void (await abandonBeforeSend(
          t(
            'content_compact_message_box_changed',
            'The message box changed before the handoff instruction could be sent. Its draft was preserved; nothing was compacted.'
          )
        ));
      }
      // Claiming the prompt. Nothing has been submitted under this state, and the app knows
      // that because this write happens before the composer is submitted at all — so a
      // document that dies between here and the next line leaves the prompt claimable again.
      const permit = await ask({ type: 'compact', conversationId: forId, token, sourceAttempt: true });
      if (!current()) return;
      if (!permit || permit.ok !== true || !permit.data || permit.data.allowed !== true) {
        CLF_DOM.clearPromptExact(prompt);
        nativeBusy = false;
        nativePhase = 'waiting';
        pressedAt = 0;
        localError = replyError(permit) || t(
          'content_compact_attempt_owned',
          'The durable handoff attempt is already owned; reconciling ChatGPT’s marked message.'
        );
        renderControl();
        return;
      }
      // React may replace the editor node while the durable send permit is pending.
      // Reacquire the current editable composer and verify the exact frozen prompt: an
      // unchanged draft survives remounts, while changed or user-owned text still fails closed.
      let sendComposer = editable();
      let awaitedRemount = false;
      if (!sendComposer && automaticTicket && sameSource()) {
        awaitedRemount = true;
        // This is still the pre-dispatch checkpoint. A React editor remount cannot
        // cancel a durable automatic ticket or prove that its text was changed.
        console.info('Chat On Steroids: automatic handoff waiting for the source editor to remount.');
        sendComposer = await waitPageView(editable, () => current() && sameSource(), INTERRUPT_WAIT_MS);
      }
      if (!current()) {
        console.info('Chat On Steroids: source handoff stopped because the source document or chat changed.');
        return;
      }
      if (!sameSource()) {
        console.info('Chat On Steroids: source handoff stopped because the source chat changed.');
        return void (await abandonBeforeSend(
          t('content_compact_chat_changed_preparing', 'The chat changed while preparing the handoff. Nothing was sent.'),
          true
        ));
      }
      if (!sendComposer) {
        console.info('Chat On Steroids: source editor still unavailable; automatic handoff remains pre-dispatch.');
        return void (await abandonBeforeSend(
          t('content_compact_message_box_changed_preserved', 'The message box changed before the handoff could be sent. Its draft was preserved.')
        ));
      }
      if (squeeze(CLF_DOM.composerText(sendComposer)) !== squeeze(prompt)) {
        console.info('Chat On Steroids: source handoff stopped because the draft changed before dispatch.');
        return void (await abandonBeforeSend(
          t('content_compact_message_box_changed_preserved', 'The message box changed before the handoff could be sent. Its draft was preserved.'),
          true
        ));
      }
      if (awaitedRemount) console.info('Chat On Steroids: source handoff editor remounted with the original draft; proceeding to dispatch.');
      rememberUserSend();
      const sent = await sendSubmittedText(current, true, async stillSending => {
        if (!stillSending() || !current() || !sameSource()) return false;
        // Native Send readiness precedes this irreversible checkpoint. A disabled
        // button timing out is still a provably unsent request. Once dispatched,
        // a missing reply retains custody rather than granting another click.
        attemptCrossed = true;
        const before = CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id;
        const armed = await ask({ type: 'compact', conversationId: forId, token, sourceDispatch: true,
          ...(typeof before === 'string' && before ? { before } : {}) });
        if (!current()) return false;
        if (!armed || armed.ok !== true || armed.data?.armed !== true) {
          localError = t(
            'content_compact_send_permission_unconfirmed',
            'Nothing was submitted here: the handoff send permission was not confirmed. The existing request will not be sent twice.'
          );
          return false;
        }
        return stillSending() && sameSource();
      });
      if (!current()) return;
      if (!sent) {
        CLF_DOM.clearPromptExact(prompt);
        if (!attemptCrossed) return void (await abandonBeforeSend(
          t(
            'content_compact_send_not_ready',
            'The handoff request was not submitted because the Send button or message box was not ready. Retry after the page is ready.'
          )
        ));
        nativeBusy = false;
        nativePhase = 'waiting';
        pressedAt = 0;
        localError ||= t(
          'content_compact_send_ambiguous',
          'The send result was ambiguous. Nothing will be sent twice; cancel explicitly if ChatGPT never accepted it.'
        );
        renderControl();
        return;
      }
      nativePhase = 'waiting';
      renderControl();
      void pullActivity();
    } catch (err) {
      const why = t(
        'content_compact_handoff_request_failed',
        'Could not ask ChatGPT for a handoff: $1',
        (err && err.message) || t('content_unknown_error', 'unknown error')
      );
      if (!attemptCrossed) await abandonBeforeSend(why);
      else {
        CLF_DOM.clearPromptExact(prompt);
        nativePhase = 'waiting';
        localError = t(
          'content_compact_attempt_not_repeated',
          '$1. The durable attempt will not be sent twice.',
          why
        );
        renderControl();
      }
    } finally {
      // Cancelled while this was composing. Nothing was armed, so nothing was sent — but the
      // instruction may already be sitting in the composer, and leaving a wall of handoff
      // machinery in somebody's message box is not what pressing Cancel asked for.
      if (nativeRun !== forRun && !attemptCrossed) CLF_DOM.clearPromptExact(prompt);
      // The guard is released either way; `nativePhase` is cleared by the app's job
      // reaching a terminal stage, or by abandon() above.
      // A stale A continuation must not unlock a new B compaction that started after an SPA
      // navigation while A was asleep above. Only the epoch that acquired this guard may
      // release it.
      if (current()) nativeBusy = false;
    }
  }

  const CONTINUATION_MARKER = /^\s*\[\[CLF-(HANDOFF|RESUME):([A-Za-z0-9_-]{16,64})\]\](?:\s|$)/;
  /**
   * A composer holding only an earlier attempt's unsent handoff request, exactly as this app typed
   * it: the same instruction under another token's marker, with no attachment. Any edit makes it
   * the person's draft again, which is preserved (#134).
   */
  // ChatGPT's editor keeps paragraphs as elements, so in its text the marker runs straight into the
  // instruction ("]]Chat On Steroids…"); CONTINUATION_MARKER, which wants a space, missed it live.
  const HANDOFF_MARKED = /^\s*\[\[CLF-HANDOFF:[A-Za-z0-9_-]{16,64}\]\]/;
  /** A composer holding a handoff request this app typed (any attempt's), and no attachment. */
  function handoffMarked(box) {
    return Boolean(box && HANDOFF_MARKED.test(CLF_DOM.composerText(box)) && !CLF_DOM.hasComposerAttachments());
  }
  function handoffResidue(box, prompt) {
    const body = text => String(text || '').replace(HANDOFF_MARKED, '').replace(/\s+/g, '');
    return handoffMarked(box) && !!body(CLF_DOM.composerText(box)) && body(CLF_DOM.composerText(box)) === body(prompt);
  }
  // Same grammar as src/shared/session.ts; letters and digits cannot carry Markdown escapes.
  // A prompt that mentions an app is stored as Markdown: its marker line ends in a hard break.
  const CONTINUATION_MARKER_ESCAPED = /^\s*(?:\\?\[){2}CLF\\?-(HANDOFF|RESUME)\\?:((?:[A-Za-z0-9]|\\?[_-]){16,64})(?:\\?\]){2}\\?(?:\s|$)/;
  const continuationReconciliations = new Map();
  /**
   * Proof key → how the app answered the marker: `committed` is ownership proof for the
   * continuation's answer turn; `settled` means the app refused or no longer knows the token.
   * Both stop the marker being asked about again; only `committed` is ever authority.
   */
  const reconciledContinuations = new Map();
  let continuationJournalPending = false;

  /**
   * The turn that answered a marked prompt, or null while there is not one yet.
   *
   * ChatGPT's own turn model does not put a prompt and its reply in the same turn. The marked
   * user message lands in one turn — beside nothing but a `model_editable_context` record —
   * and the assistant's prose opens the next one. So a turn holding a user message has
   * `endMessageId === null` by construction, and reading the finished answer off the marked
   * message's own turn finds one only in the shape the page never produces.
   *
   * That is the whole of the reload failure: a compaction whose page was reloaded while
   * ChatGPT was still thinking left a durable ticket in `awaiting-summary` and a finished
   * brief on screen that no pass could ever capture, so no chat was ever opened.
   *
   * The prompt's own turn is still checked first, because a build (or a fixture) that does
   * group them must keep working. Otherwise the answer is the next turn along — and a later
   * *user* message means the reply this prompt opened is not on screen, which fails closed
   * rather than adopting somebody else's answer as the brief.
   */
  function answerTurnFor(turns, index) {
    const turn = turns[index];
    // The shell keeps the marked user and its running response in one exchange.
    // Waiting for endMessageId loses that exact relation throughout tool execution.
    if (turn.endMessageId || (turn.messages || []).some(message => message.role === 'assistant') ||
        (turn.calls || []).length > 0) return turn;
    for (let at = index + 1; at < turns.length; at++) {
      const next = turns[at];
      const messages = next.messages || [];
      if (messages.some((message) => message.role === 'user')) return null;
      if (messages.some((message) => message.role === 'assistant') || (next.calls || []).length > 0) return next;
    }
    return null;
  }

  /** Finds a unique ChatGPT-authored marked user message and the exact turn it opened. */
  function markedContinuationTurns(turns = [...fiberTurns.values()]) {
    const found = new Map();
    for (let index = 0; index < turns.length; index++) {
      const turn = turns[index];
      for (const message of turn.messages || []) {
        if (message.role !== 'user' || message.stable !== true) continue;
        const match = markedAs(message.rawText);
        if (!match) continue;
        const key = `${match[1]}:${match[2]}`;
        const marked = {
          kind: match[1],
          token: match[2],
          turn,
          answer: answerTurnFor(turns, index),
          messageId: message.rawMessageId || message.messageId
        };
        found.set(key, found.has(key) ? null : marked);
      }
    }
    return [...found.entries()].filter(([, marked]) => marked && marked.messageId);
  }

  // Only the bridge's terminal transaction dispositions retire a marker. An extension-local
  // lease refusal (for example stale_document after SPA navigation) never reached that owner.
  const continuationRefused = (reply) => reply?.ok === false && reply.status === 409 && [
    'no_such_continuation', 'source_message_conflict', 'destination_message_conflict',
    'resume_commit_rejected', 'automatic_compaction_disabled'
  ].includes(reply.data?.error);

  /**
   * Advances one continuation solely from durable app state and ChatGPT's stable message ids.
   * This runs before ordinary page journaling so a marked replacement commits its rebind before
   * the recorder could create a shadow session for that same conversation.
   */
  async function reconcileContinuationMarker(key, marked) {
    if (!conversationId || CLF_DOM.conversationId() !== conversationId) return false;
    if (marked.kind === 'RESUME') {
      continuationJournalPending = true;
      const reply = await ask({
        type: 'compact',
        conversationId,
        token: marked.token,
        destinationMessageId: marked.messageId
      });
      if (!reply || reply.ok !== true) {
        if (!continuationRefused(reply)) return false;
        // The app has spoken and there is no transaction to wait for: the continuation was
        // committed and forgotten long ago (a resumed chat merely reopened), or it was rejected.
        // Either way this marked message is ordinary history now. Holding the journal shut on a
        // refusal is what left a whole document — and every chat it moved to — unrecorded.
        releaseContinuationJournal();
        return 'settled';
      }
      if (reply.data?.committed !== true) return false;
      if (typeof reply.data.commandId === 'string') {
        rememberResumeGoalPending(conversationId, reply.data.commandId);
      }
      releaseContinuationJournal();
      return 'committed';
    }

    const bound = await ask({
      type: 'compact',
      conversationId,
      token: marked.token,
      sourceMessageId: marked.messageId,
      // A monotonic measure of the exact response, not the page's generating spinner.
      sourceProgress: Math.min(4_000_000, (marked.answer?.messages || []).reduce(
        (total, message) => total + String(message.rawText || '').length, 0
      ) + (marked.answer?.calls || []).filter(call => call?.answered === true).length)
    });
    if (!bound || bound.ok !== true) return continuationRefused(bound) ? 'settled' : false;
    // The app captured the brief from its recorder's exact response to this anchor, which
    // outranks whatever answer shape is mounted now (#787).
    if (bound.data?.stored === true) {
      if (bound.data.job) job = bound.data.job;
      localError = '';
      renderControl();
      return 'committed';
    }
    // The answer turn, not the prompt's — see answerTurnFor. Its calls are the ones that have
    // to be finished, too: a brief cut while the compaction turn is still running a tool
    // describes a machine that is still changing.
    const answer = marked.answer;
    if (!answer) return false;
    const terminalId = answer.endMessageId;
    if (!terminalId || (answer.calls || []).some((call) => !call || call.answered !== true)) return false;
    const terminal = (answer.messages || []).find(
      (message) =>
        message.role === 'assistant' &&
        message.stable === true &&
        (message.rawMessageId === terminalId || message.messageId === terminalId)
    );
    const summary = String(terminal?.rawText || '').trim();
    if (!summary) return false;
    const pending = await peekPendingTools();
    if (pending !== 0 || !conversationId || CLF_DOM.conversationId() !== conversationId) return false;
    nativePhase = 'delivering';
    renderControl();
    const delivered = await ask({ type: 'compact', conversationId, token: marked.token, summary });
    if (!delivered || delivered.ok !== true) return false;
    if (delivered.data && delivered.data.job) job = delivered.data.job;
    nativePhase = '';
    localError = '';
    renderControl();
    return 'committed';
  }

  function releaseContinuationJournal() {
    continuationJournalPending = false;
    commandJournalGate = false;
    void flush();
  }

  const continuationReconciliationKey = (key, marked, ownerConversation = conversationId) =>
    `${key}\u0000${ownerConversation || ''}\u0000${marked.messageId || ''}`;

  function reconcileContinuationMarkers(markedTurns = markedContinuationTurns()) {
    if (markedTurns.length === 0) return null;
    return (async () => {
      for (const [key, marked] of markedTurns) {
        const ownerConversation = conversationId;
        const proofKey = continuationReconciliationKey(key, marked, ownerConversation);
        if (reconciledContinuations.has(proofKey) || continuationReconciliations.has(proofKey)) continue;
        const work = reconcileContinuationMarker(key, marked)
          .then((outcome) => {
            if (
              outcome &&
              ownerConversation &&
              conversationId === ownerConversation &&
              CLF_DOM.conversationId() === ownerConversation
            ) reconciledContinuations.set(proofKey, outcome);
          })
          .finally(() => continuationReconciliations.delete(proofKey));
        continuationReconciliations.set(proofKey, work);
        await work;
      }
    })();
  }

  /**
   * Everything this generation has written so far, re-read rather than remembered.
   *
   * The snapshot `finishGeneration` hands over is a set of DOM nodes, and ChatGPT can
   * remount the section it was writing into while it is still writing. That freezes the
   * snapshot at whatever it held at the remount, which would read as a brief that has
   * stopped growing. The transcript's newest assistant answer is the same answer when it
   * still begins with everything already read; nothing else on screen can satisfy that, so
   * the prefix is the identity proof and no separate id is needed.
   *
   * Never shrinks. A section torn down after the answer was complete would otherwise read
   * as the brief being retracted, and a shorter text is never the better evidence.
   */
  function briefSoFar(ended, known) {
    const held = finalAnswerText(ended);
    if (held.length > known.length) return held;
    const turns = CLF_DOM.turns();
    const latest = turns.length > 0 ? finalAnswerText(turns[turns.length - 1]) : '';
    if (known && latest.length > known.length && latest.startsWith(known)) return latest;
    return held.length >= known.length ? held : known;
  }

  /**
   * One reading of everything about this turn that moves while ChatGPT is still working.
   *
   * Prose is not the only thing a turn produces, and during the phase that caused all of this
   * it is the one thing that does *not* move: the model had written 28 characters and spent
   * the next seven minutes making tool calls. Watching the text alone would have found it
   * perfectly stable and handed over those 28 characters, so the tool rail is read too — how
   * many blocks the turn has, and how much each of them currently renders. A call starting, a
   * result streaming in, a block finishing: each of them changes this string.
   *
   * Read from the live transcript as well as from `ended`, because a remount detaches the
   * snapshot's nodes and a detached node stops changing for the least interesting reason.
   */
  function briefActivityMark(ended) {
    const turns = CLF_DOM.turns();
    const live = turns.length > 0 ? turns[turns.length - 1] : null;
    const seen = [];
    for (const turn of live && (!ended || live.node !== ended.node) ? [ended, live] : [ended]) {
      if (!turn) continue;
      const blocks = CLF_DOM.toolBlocks(turn);
      seen.push(blocks.length);
      for (const block of blocks) seen.push((block.textContent || '').length);
    }
    return seen.join(',');
  }

  // ---------------------------------------------------------------- goal loop

  /**
   * How long everything about a finished turn has to stay still before the goal loop
   * believes it.
   *
   * The same four-signal settling rule the page uses elsewhere. A goal reply that fires early
   * hands over half a brief, and a goal reply that fires early types "what about the tests"
   * into a chat that is still in the middle of writing them, which the model then answers as
   * if it were a correction. A turn that really did finish pays this once.
   *
   * Eight seconds is small beside the provider request it precedes, but long enough to reject
   * the page's short Stop-button flickers.
   */
  const GOAL_STABLE_MS = 8_000;
  /** How often the settling turn is re-read. */
  const GOAL_POLL_MS = 1_000;
  /** The ceiling on watching one turn settle before giving up on it quietly. */
  const GOAL_WATCH_MS = 5 * 60_000;
  /** How long a ready draft waits for a composer it cannot write into. */
  const GOAL_TYPING_WINDOW_MS = 2 * 60_000;
  /**
   * How long the loop waits before asking again about a turn whose draft failed.
   *
   * Long enough that a provider outage costs one small request every quarter minute rather
   * than a storm, short enough that a passing error is not felt. There is deliberately no
   * attempt limit: the loop is finished when the model answers, and until then the only
   * things that end it are the ones that end it anyway — Goal switched off, the user typing,
   * a new generation, this chat left behind.
   */
  const GOAL_RETRY_MS = 15_000;
  const GOAL_RETRY_CAP_MS = 4 * 60_000;
  const GOAL_OPEN_RETRY_CAP_MS = 60 * 60_000;
  const goalRetryWait = () => Math.min(GOAL_RETRY_CAP_MS, GOAL_RETRY_MS * 2 ** goalRetries);

  /** The turn endings worth writing a next message about. See noteGoalTurn for the rest. */
  // Goal answers a finished, non-partial reply and nothing else: `completed` carries Fiber's
  // `end_turn` bit, `stopped` is the user's own decision, and interrupted/failed/stalled/unknown
  // are turns with no final answer to continue from — those belong to recovery, not to Goal.
  const GOAL_CONTINUABLE = new Set(['completed']);

  /**
   * Browser-local terminal identity only. A pending compaction delays Goal pickup; it does
   * not change an ordinary final into a handoff answer. Only the exact marked answer has
   * that role. Keep config/key and mutable busy flags out of this durable reply evidence.
   */
  function goalTerminalCandidate(outcome, localTurnId, handoffAnswer) {
    return Boolean(
      !desktopDecisionChat() &&
        localTurnId &&
        GOAL_CONTINUABLE.has(outcome) &&
        !handoffAnswer &&
        bootstrap !== 'worker'
    );
  }

  /** The goal this chat is being driven towards, '' when it has none. */
  function currentObjective() {
    return goalConfig && typeof goalConfig.objective === 'string' ? goalConfig.objective : '';
  }

  /** Whether the goal loop could act in this chat at all, before any turn is considered. */
  function goalUsable() {
    return Boolean(
      !desktopDecisionChat() &&
        conversationId &&
        goalConfig &&
        // Either the standing switch, or this chat's own goal — unless this chat has moved its
        // own switch, in which case that switch is the whole answer and Off means off. The app
        // applies the same rule to the request itself (goalArmedFor), and reports no goal at
        // all for a chat the loop may not drive.
        (goalConfig.enabled === true || (goalConfig.own !== true && currentObjective() !== '')) &&
        goalConfig.hasKey === true &&
        // A worker chat is already being driven — by the prime agent, through the agents
        // tool. A second author typing into it is two conversations in one composer.
        bootstrap !== 'worker' &&
        // A chat the user blocked in the app has its tools refused; the app already reports
        // it off, but a poll-old projection must never draft into it either.
        goalConfig.blocked !== 'worker' &&
        goalConfig.blocked !== 'blocked'
    );
  }

  /**
   * A turn just ended. Decide whether the goal loop wants to answer it.
   *
   * Called from finishGeneration with that generation's own section and outcome, which is the
   * only place both are still known. Everything refused here is refused for a reason that
   * does not change a second later, so nothing retries.
   */
  function noteGoalTurn(ended, outcome, endedTurnId) {
    // A newer generation that ends without a continuable answer supersedes a kept turn: the conversation has moved
    // on, exactly as the app treats a different turn (#2283).
    if (goalOwedTurn && endedTurnId && endedTurnId !== goalOwedTurn.endedTurnId && !GOAL_CONTINUABLE.has(outcome)) goalOwedTurn = null;
    // The accepted helper user receipt and current provider terminal own its result.
    // A renderer lifecycle edge must not create a second, captured-node owner.
    if (desktopDecision && desktopDecision.onTarget()) return;
    if (!endedTurnId || !goalUsable() || goalConfig?.queuePending) return;
    // Only a finished, non-partial answer. See GOAL_CONTINUABLE for why every other outcome —
    // including `interrupted` — belongs to recovery rather than to this loop.
    if (!GOAL_CONTINUABLE.has(outcome)) return;
    // A compaction owns this turn: its answer is the brief, not a message to reply to, and
    // the chat is about to be replaced anyway.
    if (nativeBusy || (job && job.busy)) return;
    // One draft per generation, and this is the near half of that rule; the app holds the
    // other half against a retried request. See /goal/draft.
    if (goalTurnId === endedTurnId) return;
    if (goalBusy) {
      // The previous message of this loop is still being acknowledged, or its watch is still running. A short
      // answer can end inside that window, and no later edge would bring this turn back (#2283).
      goalOwedTurn = { ended, outcome, endedTurnId, forId: conversationId, forEpoch: epoch };
      return;
    }
    goalOwedTurn = null;
    goalTurnId = endedTurnId;
    goalRetries = 0;
    setGoalPhase('');
    // Goal is now authoritative for this exact completed turn. Raising the sender tab is a
    // courtesy after that decision, never an input to it: hidden tabs take this same path and a
    // failed focus request must not stop the draft. Claim goalTurnId first so the visibility
    // change caused by focusing cannot re-enter this turn and request/focus it twice.
    void ask({ type: 'focus_tab', conversationId }).catch(() => undefined);
    void watchGoalTurn(ended, endedTurnId);
  }

  /** The page stopped being busy with a Goal step: look again at the turn that ended meanwhile, if any. */
  function goalIdled() {
    const owed = goalOwedTurn;
    if (!owed || goalBusy) return;
    goalOwedTurn = null;
    if (!alive || conversationId !== owed.forId || epoch !== owed.forEpoch) return;
    noteGoalTurn(owed.ended, owed.outcome, owed.endedTurnId);
  }

  /**
   * Recovers exactly one resume-caused answer that the recorder never saw while it was live.
   *
   * Chrome may suspend/throttle a hidden replacement tab long enough for React to mount Stop,
   * render the whole first answer and remove Stop before this isolated world runs another
   * observation. There is then no local `turn_start`, so the ordinary `finishGeneration()` →
   * `noteGoalTurn()` edge can never happen. The resume command itself is the missing provenance:
   * this document sent the only user message in a fresh chat, and the app ACKed the continuation
   * into that exact conversation. That lets us recover this one new answer without ever treating
   * an arbitrary historical answer as fresh work.
   *
   * Goal policy is evaluated only after `/activity` has returned B's post-commit config. If Goal
   * was not usable at that boundary, consume the hint just like an ordinarily observed turn
   * would have been skipped; enabling it later must not replay history.
   */
  function maybeRecoverResumeGoalTurn() {
    const pending = resumeGoalPending;
    if (!pending || !conversationId) return;
    if (pending.conversationId !== conversationId) {
      // A concrete navigation away ends the one-tab provenance. Do not carry B's first answer
      // recovery into whichever chat happens to be opened next.
      if (CLF_DOM.conversationId() && CLF_DOM.conversationId() !== pending.conversationId) clearResumeGoalPending();
      return;
    }
    // A normally observed generation already entered Goal, or a draft restored from the app
    // proves another page-side trigger got there first. Either way the recovery hint is spent.
    if (goalTurnId || goalDraft) return void clearResumeGoalPending();
    // Null means B's post-commit policy has not arrived yet. That is the exact race this helper
    // exists to bridge, so keep the hint rather than deciding from stale/default settings.
    if (!goalConfig) return;
    if (!goalUsable()) return void clearResumeGoalPending();
    if (goalBusy || generating || CLF_DOM.generating() || nativeBusy || (job && job.busy)) return;

    // The resume bootstrap is the only user turn we are entitled to reason from. If somebody
    // manually continued before recovery ran, the conversation has moved on and the old first
    // answer must not generate another user message behind theirs.
    const users = CLF_DOM.messages().filter(
      (message) => message && message.role === 'user' && !retiredMessages.has(message.id) && !isStale(message.node)
    );
    if (users.length > 1) return void clearResumeGoalPending();
    if (users.length !== 1) return;

    const turns = CLF_DOM.turns();
    const ended = pending.turnId
      ? [...turns].reverse().find((candidate) => localGenerationOf(candidate) === pending.turnId) || null
      : currentAssistantTurn(turns);
    if (!ended || !finalAnswerText(ended).trim()) return;
    let result = endOutcome(ended);
    if (result.outcome === 'unknown') {
      // For a tracked turn refreshFiber() closes directly from endMessageId. This missed turn
      // has no local generation to close, so read the same exact terminal fact here instead.
      const fiber = fiberTurnFor(ended);
      if (fiber?.endMessageId && !(fiber.calls || []).some((call) => !call || call.answered !== true)) {
        result = { outcome: 'completed' };
      }
    }
    if (result.outcome === 'unknown') return;
    if (!GOAL_CONTINUABLE.has(result.outcome)) return void clearResumeGoalPending();

    // Stable across a content-script reload, and deliberately a local generation-style id rather
    // than a website message id. The app's /goal/draft idempotency therefore sees one turn even
    // if the activity wake/foreground event is delivered twice.
    const recoveredTurnId = pending.turnId || `g-resume-${pending.commandId}`.slice(0, 200);
    noteGoalTurn(ended, result.outcome, recoveredTurnId);
    // noteGoalTurn synchronously claims goalTurnId before its first await. Persist the spent
    // provenance immediately so a reload cannot synthesize a second id/request for this answer.
    if (goalTurnId === recoveredTurnId) clearResumeGoalPending();
  }

  /**
   * Reattaches Goal to the app's durable stable-reply cursor after refresh/config races.
   *
   * No transcript scan occurs here. The app has already accepted one exact final assistant
   * message under the Goal policy that was live at that moment; this document only waits for
   * ChatGPT's composer to be truly idle, then resumes that same turn id.
   */
  function maybeRecoverDurableGoalTurn() {
    const pending = goalConfig && goalConfig.pending;
    if (!pending || !pending.replyId || !pending.turnId || !conversationId) return;
    if (!goalUsable() || goalConfig?.queuePending || goalBusy || (pending.listenUntil ?? 0) > Date.now()) return;
    if (CLF_DOM.generating()) {
      goalBusy = true;
      const target = conversationId, forEpoch = epoch, revision = turnProgressRevision;
      const safe = () => alive && epoch === forEpoch && conversationId === target && CLF_DOM.conversationId() === target &&
        turnProgressRevision === revision && goalConfig?.pending?.replyId === pending.replyId &&
        goalConfig?.pending?.acceptedAt === pending.acceptedAt && goalUsable() &&
        !stopRequestedAt && pendingTools === 0 && !nativeBusy && !job?.busy &&
        CLF_DOM.composerVisible() && !(CLF_DOM.composerText() || '').trim() && !CLF_DOM.hasComposerAttachments() &&
        !CLF_DOM.errors().some(error => error.blocking === true);
      void (async () => {
        if (!safe() || !await confirmedProviderTerminal(true) || !safe()) return;
        const permit = await ask({ type: 'goal_draft', conversationId: target, turnId: pending.turnId, nativeBusy: true });
        if (permit?.data?.recovery?.stop !== true || !safe() || !await confirmedProviderTerminal(true) || !safe()) return;
        await stopAutomationGeneration(safe);
      })()
        .catch(() => undefined)
        .finally(() => {
          if (epoch === forEpoch && conversationId === target) goalBusy = false;
          goalIdled();
        });
      return;
    }
    if (goalDraft || (generating && !goalRecoveryReady(pending)) || CLF_DOM.generating()) return;
    if (nativeBusy || (job && job.busy)) return;
    const acceptedAt = Number(pending.acceptedAt);
    const ticketId = `${pending.replyId}:${Number.isFinite(acceptedAt) && acceptedAt > 0 ? acceptedAt : pending.eventSeq}`;
    if (goalTicketId === ticketId) return;
    goalTicketId = ticketId;
    goalTurnId = pending.turnId;
    goalRetries = 0;
    setGoalPhase('');
    const forId = conversationId;
    const forEpoch = epoch;
    const forTurn = pending.turnId;
    const current = () =>
      alive &&
      conversationId === forId &&
      epoch === forEpoch &&
      goalTurnId === forTurn &&
      goalTicketId === ticketId;
    void requestGoalDraft(forTurn, current, true);
  }

  /**
   * Waits for the finished turn to be finished, then asks the app for the next user message.
   *
   * `turn_end` is where this starts, not what it acts on. The stop control flickers between
   * phases of one answer, prose stops growing while
   * a three-minute build runs, and a tool rail goes still both between calls and during one.
   * So the answer text, the tool rail, the stop control and the app's own count of running
   * local calls all have to agree, and hold agreeing, before a word is typed into anybody's
   * chat. An app that cannot be asked counts as busy, exactly as it does for a brief.
   *
   * A new generation opening is not a delay — it is the answer: the conversation moved on by
   * itself, and the message this loop was about to write is about a turn that is no longer
   * the last one.
   */
  async function watchGoalTurn(ended, forTurn) {
    goalBusy = true;
    setGoalPhase('settling');
    const forId = conversationId;
    const forEpoch = epoch;
    const current = () => alive && conversationId === forId && epoch === forEpoch && goalTurnId === forTurn;
    try {
      const deadline = Date.now() + GOAL_WATCH_MS;
      let text = finalAnswerText(ended);
      let activity = briefActivityMark(ended);
      let stableSince = Date.now();
      while (Date.now() < deadline) {
        await sleep(GOAL_POLL_MS);
        if (!current()) return;
        // Somebody — the user, or a turn ChatGPT started on its own — is talking again.
        if (generating) return void setGoalPhase('');
        if (nativeBusy || (job && job.busy)) return void setGoalPhase('');
        if (!goalUsable()) return void setGoalPhase('');
        const nextText = briefSoFar(ended, text);
        const nextActivity = briefActivityMark(ended);
        const pending = await peekPendingTools();
        if (!current()) return;
        const busy = CLF_DOM.generating() || pending === null || pending > 0;
        if (busy || nextText !== text || nextActivity !== activity) {
          text = nextText;
          activity = nextActivity;
          stableSince = Date.now();
          continue;
        }
        if (Date.now() - stableSince < GOAL_STABLE_MS) continue;
        // Tool-only completion belongs to the existing app recovery window. The
        // confirmed reload/listening receipt will supply a synthetic source ticket;
        // empty final prose neither stops the mode nor authorizes an immediate draft.
        if (!text.trim()) {
          setGoalPhase('');
          void pullActivity();
          return;
        }
        await requestGoalDraft(forTurn, current);
        return;
      }
      setGoalPhase(
        'settling',
        t('content_goal_answer_never_settled', 'the answer never stopped changing, so nothing was written')
      );
    } finally {
      goalBusy = false;
      renderControl();
      injectStage();
      goalIdled();
    }
  }

  /**
   * Asks again about a turn whose draft failed for a reason another request could answer.
   *
   * Deliberately re-entrant through nothing: it holds the same `goalTurnId` claim and re-reads
   * the same permissions `watchGoalTurn` reads, so a Goal switched off, a user typing, a fresh
   * generation or a move to another chat ends the loop here for the same reasons it would have
   * refused to start it.
   *
   * **The wait is taken outside the lock.** `goalBusy` is the one thing that makes
   * `noteGoalTurn` refuse a finished turn, and holding it across a fifteen-second sleep makes
   * every turn that finishes inside that window invisible — with no later edge to recover it,
   * because the only edge there is was the turn ending. A single retryable draft failure would
   * silently cost the next real answer its Goal run. The claim on this turn is `goalTurnId`,
   * which is what stops two retries of the same turn, and the lock is taken only for the
   * request it actually guards.
   */
  async function retryGoalDraft(forTurn, waiting = false) {
    if (goalTurnId !== forTurn) return;
    const forId = conversationId;
    const forEpoch = epoch;
    const forTicket = goalTicketId;
    const current = () => alive && conversationId === forId && epoch === forEpoch &&
      goalTurnId === forTurn && goalTicketId === forTicket;
    // Waiting for the app to see the chat finish is not a failed draft: it costs nobody a
    // provider call, so it is asked again on the plain wait and counts toward no backoff.
    if (!waiting) goalRetries += 1;
    await sleep(waiting ? GOAL_RETRY_MS : goalRetryWaitMs || GOAL_RETRY_MS);
    // A turn that finished during the wait has taken the claim, and this retry is about an
    // older one. It says nothing and touches nothing: the phase on screen is that turn's now.
    if (!current()) return;
    if (goalBusy || goalSourceGenerating() || CLF_DOM.generating() || nativeBusy || (job && job.busy) || !goalUsable()) {
      // This timer no longer owns a retry. Return its pickup to the existing
      // activity feed: retaining the claim here strands still-owed recovery after
      // temporary work/compaction ends. Only a current server obligation can collect
      // it again; no draft is acknowledged and the elapsed backoff is not bypassed.
      goalTicketId = null;
      if (!goalBusy) setGoalPhase('');
      return;
    }
    goalBusy = true;
    try {
      await requestGoalDraft(forTurn, current);
    } finally {
      goalBusy = false;
      renderControl();
      injectStage();
      goalIdled();
    }
  }

  /** Asks the app to draft the next user message. The answer arrives on the activity feed. */
  function goalRecoveryReady(pending) {
    return Boolean(pending?.silenceSourceTurnId && (pending.listenUntil ?? 0) <= Date.now() && pendingTools === 0 &&
      (!generating || (pending.silenceSourceTurnId === turnId &&
        (pending.acceptedAt >= lastChangeAt || (unwitnessedGeneration && adoptedProgressRevision === turnProgressRevision)))));
  }

  function goalSourceGenerating(forTurn = goalTurnId) {
    return generating && !(goalConfig?.pending?.turnId === forTurn && goalRecoveryReady(goalConfig.pending));
  }

  async function requestGoalDraft(forTurn, current, terminalRequired = false) {
    goalTypingSince = 0;
    setGoalPhase('requesting');
    const reply = await ask({
      type: 'goal_draft',
      conversationId,
      turnId: forTurn,
      ...(terminalRequired ? { terminalRequired: true } : {})
    });
    if (!current()) return;
    if (!reply || reply.ok !== true) {
      // HTTP failures retain call()'s { ok, status, data } envelope; worker/transport
      // failures have top-level fields. Keep the machine code separate from display text.
      const failure = reply?.data || reply || {};
      if (failure.error === 'user_input_pending') {
        // The outbox owns this step. Relinquish only the page's pickup so a
        // cancelled queue can later collect the still-owed durable Goal turn.
        goalTurnId = null;
        goalTicketId = null;
        setGoalPhase('');
        return;
      }
      // Another tab showing this chat owns the turn's draft, and the app shows that draft only
      // there. Keep the claim so this page does not ask again, and show no run of its own:
      // a stopped card here said the loop had ended while the owning tab went on working.
      if (failure.error === 'goal_owned_elsewhere') {
        setGoalPhase('');
        return;
      }
      // The app still has this chat working — its record of the turn is open, or a local
      // tool ran within the last minute — so the end this page saw was not the answer. Not
      // a failure, and not a released claim either: the obligation is filed app-side, and
      // this document keeps the turn and asks again on a fixed short wait until the app
      // says the chat has finished. The bar stays on the settling step meanwhile.
      if (failure.error === 'chat_still_working') {
        setGoalPhase('settling');
        void retryGoalDraft(forTurn, true);
        return;
      }
      // "Chats working at once" (#1694): other chats hold every slot, or ChatGPT asked the app to
      // slow down. The same as above: keep the turn, show the settling step, ask again shortly.
      if (failure.error === 'chats_at_once') {
        setGoalPhase('settling');
        void retryGoalDraft(forTurn, true);
        return;
      }
      // The phase is kept rather than collapsed into `failed`: it names the step that
      // stopped, so the bar draws the run where it ended instead of back at the beginning.
      setGoalPhase('requesting', replyError(reply) || t('content_app_did_not_answer_lower', 'the app did not answer'));
      // A refused request is not a new pickup episode. Releasing its claim here lets
      // every activity repaint retry immediately, bypassing the existing backoff and
      // even hammering the bridge's own rate limit. Retain custody through the wait;
      // settled refusals wait for a deliberate new ticket/settings change instead.
      const retryable = failure.retryable === true || (!reply || reply.status === 0) ||
        reply.status === 429 || (reply.status >= 500 && failure.retryable !== false);
      if (retryable) {
        goalRetryWaitMs = goalRetryWait();
        setGoalPhase('retrying', replyError(reply) || t('content_app_did_not_answer_lower', 'the app did not answer'));
        void retryGoalDraft(forTurn);
      }
      return;
    }
    // From here the draft lives on /activity: its stage, its streaming text and — once — the
    // message to type. See maybeSendGoalReply, which runs on every pull.
    goalDraft = (reply.data && reply.data.goal) || null;
    setGoalPhase('drafting');
    void pullActivity();
  }

  /**
   * Types a ready draft into the composer and sends it, once.
   *
   * Called from the activity pull, because that is where the draft arrives. Every exit
   * acknowledges the draft: a message that was sent and one that will never be sent are the
   * same fact to the app — this draft is spent — and the difference between them is what the
   * user is told, not what the app holds.
   *
   * The composer belongs to the user. `insertPrompt` refuses one that already holds text, so
   * a half-written message is never overwritten; this waits a while for it to be free and
   * then gives up honestly rather than typing over somebody mid-sentence.
   */
  async function deferGoalDraftForWork(draft) {
    const target = draft.conversationId, forEpoch = epoch;
    rememberGoalSpent(target, `busy:${draft.token}`);
    if (goalDraft?.token === draft.token) goalDraft = null;
    const wasBusy = goalBusy;
    goalBusy = true;
    setGoalPhase('settling');
    try {
      const result = await ask({ type: 'goal_ack', conversationId: target, token: draft.token, nativeBusy: true });
      if (!alive || epoch !== forEpoch || conversationId !== target || !result?.ok) return;
      if (goalTurnId === draft.turnId) { goalTurnId = null; goalTicketId = null; }
      setGoalPhase('');
    } finally {
      if (alive && epoch === forEpoch && conversationId === target) goalBusy = wasBusy;
      goalIdled();
    }
  }

  async function maybeSendGoalReply() {
    const draft = goalDraft;
    if (!draft || !conversationId || draft.conversationId !== conversationId) return;
    const target = conversationId, forEpoch = epoch;
    const workRevision = turnProgressRevision;
    const onDocument = () => alive && epoch === forEpoch && conversationId === target && CLF_DOM.conversationId() === target;
    if (goalBusy) return;
    if (goalWasSpent(conversationId, draft.token)) {
      // The message already crossed the browser's irreversible boundary. A lost ACK may make
      // the app re-offer it, including after a content-script reload; only retry the receipt.
      goalDraft = null;
      await ask({ type: 'goal_ack', conversationId, token: draft.token }).catch(() => undefined);
      return;
    }
    if (goalWasSpent(conversationId, `busy:${draft.token}`)) return deferGoalDraftForWork(draft);
    if (goalConfig?.queuePending) return;
    // Chats working at once (#1694): the app says this ready message waits for a slot or ChatGPT's
    // pause. Keep it, untyped, and try again on a later pull.
    if (goalConfig?.slotWait) return;
    if (!goalUsable()) {
      // Settings are live. Turning Goal Mode off (or removing its key) while OpenRouter is
      // drafting must revoke permission to type the result, even if that result becomes ready
      // on the very poll that carries the new setting.
      goalDraft = null;
      setGoalPhase('');
      await ask({ type: 'goal_ack', conversationId, token: draft.token }).catch(() => undefined);
      return;
    }
    if (draft.stage === 'failed') {
      goalDraft = null;
      const fallbackDestination = draft.backend === 'chatgpt'
        ? t('content_goal_backend_chatgpt_helper', 'ChatGPT helper')
        : draft.backend === 'templates'
          ? t('content_goal_backend_offline_templates_title', 'Offline templates')
          : goalConfig && goalConfig.provider === 'custom'
            ? t('content_goal_backend_custom_endpoint', 'custom endpoint')
            : 'OpenRouter';
      const why = goalFailureText(draft) || draft.error || t(
        'content_goal_backend_no_answer',
        '$1 did not answer',
        fallbackDestination
      );
      const pending = goalConfig && goalConfig.pending;
      let retrying = draft.retryable === true && goalTurnId === draft.turnId;
      // A reload loses the document-local claim while the app keeps both the failed attempt
      // and the durable obligation it was answering. Only that exact durable turn may restore
      // the claim: trusting an arbitrary old draft would let a stale tab answer after the chat
      // moved on. Active ChatGPT/native work is newer evidence and wins.
      if (
        !retrying &&
        draft.retryable === true &&
        !goalTurnId &&
        pending &&
        pending.turnId === draft.turnId &&
        !goalSourceGenerating(draft.turnId) &&
        !CLF_DOM.generating() &&
        !nativeBusy &&
        !(job && job.busy)
      ) {
        goalTurnId = draft.turnId;
        retrying = true;
      }
      if (retrying) goalRetryWaitMs = goalRetryWait();
      setGoalPhase(retrying ? 'retrying' : 'drafting', why);
      await ask({ type: 'goal_ack', conversationId, token: draft.token }).catch(() => undefined);
      // The two answers that end a Goal run are `[no reply]` and words to type. This is
      // neither, so the turn is still owed one and the loop keeps its claim on it — with the
      // reason on screen in the meantime, which is the only thing a failure was ever good for.
      if (retrying) void retryGoalDraft(draft.turnId);
      return;
    }
    if (draft.stage === 'no-reply') {
      // The model read the conversation and decided the thing the user asked for is done.
      // That is the loop ending the way it is meant to, not a failure.
      goalDraft = null;
      setGoalPhase('done');
      await ask({ type: 'goal_ack', conversationId, token: draft.token }).catch(() => undefined);
      return;
    }
    if (draft.stage !== 'ready' || !draft.reply) return;
    // A turn started while the draft was being written — the user typed, or ChatGPT began
    // something of its own. The draft is about a conversation that has moved on.
    const sourceBusy = () => goalSourceGenerating(draft.turnId) || CLF_DOM.generating() || pendingTools > 0 ||
      nativeBusy || job?.busy || turnProgressRevision !== workRevision;
    if (sourceBusy()) {
      await deferGoalDraftForWork(draft);
      return;
    }
    goalBusy = true;
    const composerBefore = CLF_DOM.composerText() || '';
    let preparedDraft = null, sendAttempted = false, workResumed = false;
    try {
      if (goalTypingSince === 0) goalTypingSince = Date.now();
      setGoalPhase('sending');
      // After whatever is already in the box, never instead of it and never blocked by it:
      // a character left behind is not somebody's draft, and the loop waiting on it was the
      // loop stopped for no reason. A refusal here is a composer that cannot be written to at
      // all; keep the draft and try again on the next pull, until the window runs out — at
      // which point the message is dropped rather than queued forever.
      if (!CLF_DOM.insertPrompt(draft.reply, 'append')) {
        if (Date.now() - goalTypingSince < GOAL_TYPING_WINDOW_MS) return;
        goalDraft = null;
        setGoalPhase(
          'sending',
          t('content_goal_message_box_in_use', 'the message box was in use, so nothing was sent')
        );
        await ask({ type: 'goal_ack', conversationId, token: draft.token }).catch(() => undefined);
        return;
      }
      // Reuse the same exact editor/draft lease as desktop delivery. Cancellation
      // must not restore text into a replacement editor or a user's intervening edit.
      preparedDraft = CLF_DOM.captureComposerDraft(CLF_DOM.composerText() || '', onDocument);
      await sleep(200);
      const current = () => onDocument() && goalUsable() &&
        (sendAttempted || (((goalConfig?.afterTurn !== true && !goalConfig?.pending?.silenceSourceTurnId) || turnProgressRevision === workRevision) &&
          goalDraft?.token === draft.token && preparedDraft.current()));
      if (!current()) return;
      const sent = await sendSubmittedText(current, true, async sendCurrent => {
        // Off or a replacement task retires this exact token in the app. Re-read it
        // when native Send is ready, including after a delayed React update.
        const authorization = await ask({ type: 'activity', conversationId: target, since });
        if (onDocument() && (sourceBusy() || authorization?.data?.pendingTools > 0 || authorization?.data?.job?.busy)) {
          workResumed = true;
          return false;
        }
        if (!sendCurrent() || !current() || !authorization?.ok || !authorization.data) return false;
        const allowed = authorization.data.goal;
        const ready = allowed?.draft;
        if (!allowed || !ready || ready.token !== draft.token || ready.stage !== 'ready' || ready.reply !== draft.reply ||
            !(allowed.enabled === true || (allowed.own !== true && allowed.objective)) || allowed.hasKey !== true ||
            allowed.blocked || allowed.queuePending || allowed.slotWait || authorization.data.job?.busy || authorization.data.pendingTools > 0 ||
            goalSourceGenerating() || CLF_DOM.generating() || nativeBusy || job?.busy) return false;
        // The page inserted this reply, and ChatGPT stores inserted text Markdown-escaped: a raw
        // comparison never matched a reply with `code` or *emphasis*, and its turn never opened.
        rememberUserSend(true);
        sendAttempted = true;
        return true;
      });
      if (!onDocument() || !sendAttempted) return;
      const ownsDraft = goalDraft?.token === draft.token;
      if (ownsDraft) goalDraft = null;
      if (!sent) {
        await ask({ type: 'goal_ack', conversationId: target, token: draft.token }).catch(() => undefined);
        if (ownsDraft) setGoalPhase('sending', t('content_goal_send_failed', 'ChatGPT would not send the message'));
        return;
      }
      // Sending is the irreversible step. Record it before the fallible ACK hop so a lost
      // receipt can never turn the same ready draft into a second user message.
      rememberGoalSpent(target, draft.token);
      await ask({ type: 'goal_ack', conversationId: target, token: draft.token }).catch(() => undefined);
      if (ownsDraft && !goalDraft) setGoalPhase('');
    } finally {
      // Undo only our unchanged, definitely pre-wire insertion. Never erase a user's
      // intervening edit or roll back an ambiguous native send.
      if (!sendAttempted && preparedDraft?.current())
        CLF_DOM.insertPrompt(composerBefore, true);
      preparedDraft?.dispose();
      if (!onDocument()) return;
      if (!sendAttempted && (workResumed || sourceBusy())) await deferGoalDraftForWork(draft);
      goalBusy = false;
      goalIdled();
      // Only once the draft is spent. This marks when *this draft* first found the composer
      // in use, and the retry path above measures its two-minute patience against it — so
      // clearing it on every pull, as this used to, restarted the window each time and the
      // give-up could never arrive. A draft that is still waiting keeps its start time.
      if (!goalDraft) goalTypingSince = 0;
      renderControl();
      injectStage();
    }
  }

  /** How long to wait for ChatGPT to actually stop after the stop button is pressed. */
  const INTERRUPT_WAIT_MS = 15_000;
  /**
   * How long to wait for local tool calls and their recorder tail to settle before refusing.
   *
   * The app deliberately keeps an unattributed completed call visible as pending while its
   * request-id evidence can still land. That recorder grace is 15 seconds in production.
   * This browser-side deadline therefore must be comfortably larger than that grace or an
   * otherwise-finished call can deterministically turn a harmless attribution delay into a
   * refused compaction. Thirty seconds leaves the recorder its full window plus durable-write
   * headroom without making a genuinely stuck local call wait indefinitely.
   */
  const TOOL_SETTLE_MS = 30_000;
  /**
   * How long an automatic compaction waits for a moment with no local call running and every
   * result received, before it stops the turn.
   *
   * A busy turn is rarely idle: ChatGPT polls long commands with write_stdin, and one empty poll
   * may run up to the app's five-minute background terminal timeout. Thirty seconds almost never
   * found the gap between two polls, so a turn running long unit tests never compacted (#825).
   * Six minutes always spans one whole poll plus the model's pause before the next call, and the
   * turn is stopped inside that gap. Still bounded: a call that runs longer is refused as before.
   */
  const AUTO_RECEIPT_SETTLE_MS = 6 * 60_000;
  /** The first stretch of that wait, checked quickly; most receipts land within seconds. */
  const AUTO_RECEIPT_QUICK_MS = 10_000;
  /** How many silent answers about pending calls to sit through before refusing. */
  const SETTLE_UNKNOWN_TRIES = 3;

  /**
   * How many local calls are running right now, asked fresh.
   *
   * The stored `pendingTools` is only refreshed by the activity loop, which ticks on its
   * own schedule — far too coarse to wait on, and stalled entirely while a pull is already
   * in flight. This asks the same endpoint from the cursor the page already holds, which
   * returns whatever it would return anyway and advances nothing, and reads one number off
   * the answer. Null means the app could not be asked, which is not the same as zero.
   */
  async function peekPendingTools(forId = conversationId) {
    return (await peekCompactionActivity(forId))?.pendingTools ?? null;
  }

  /** The app's running-call count, and its delivery of this turn's results when it has one. */
  async function peekCompactionActivity(forId = conversationId) {
    const reply = await ask({ type: 'activity', conversationId: forId, since });
    if (!reply || reply.ok !== true || !reply.data) return null;
    const count = Number(reply.data.pendingTools);
    const sent = reply.data.sentResults;
    return {
      pendingTools: Number.isFinite(count) && count >= 0 ? count : null,
      sentResults: sent && typeof sent === 'object' ? { count: Number(sent.count), settled: sent.settled === true } : null
    };
  }

  /** Polls a condition. Resolves true when it holds, false when the budget runs out. */
  /**
   * Checks every 250 ms. A long wait passes `slowAfterMs`: after that it checks every 2 s, since
   * each check reads the page and minutes of quarter-second checks weigh most on slow machines.
   */
  async function waitUntil(test, budgetMs, slowAfterMs = Infinity) {
    const started = Date.now();
    const until = started + budgetMs;
    for (;;) {
      let held = false;
      try {
        held = (await test()) === true;
      } catch {
        held = false;
      }
      if (held) return true;
      if (Date.now() >= until) return false;
      await sleep(Date.now() - started >= slowAfterMs ? 2000 : 250);
    }
  }

  async function cancelCompact() {
    const forId = conversationId;
    const forEpoch = epoch;
    const current = () =>
      alive &&
      conversationId === forId &&
      epoch === forEpoch &&
      CLF_DOM.conversationId() === forId;
    if (!forId || !current()) return;
    // Cancellation is one-way in the durable continuation. A later marker observation cannot
    // revive an aborted token.
    //
    // Retire the live run first, and before the await: a press that is still stopping the turn
    // or waiting for local tools must not come back from that with a prompt to type. It would
    // be typing it into a transaction the next line is about to abort, which the app can only
    // read as a fresh continuation — so the one thing Cancel is for would have started another.
    nativeRun++;
    pressedAt = 0;
    nativeBusy = false;
    nativePhase = '';
    const reply = await ask({ type: 'compact', conversationId: forId, cancel: true });
    if (!current()) return;
    if (reply && reply.ok === true && reply.data && reply.data.job) job = reply.data.job;
    else if (!reply || reply.ok !== true) localError = replyError(reply) || t(
      'content_compact_cancel_failed',
      'Could not cancel compaction.'
    );
    renderControl();
    void pullActivity();
  }

  /** The app's explanation in the page language when it is a fixed catalog text. */
  function goalFailureText(source) {
    if (!source || !source.message) return '';
    const message = String(source.message).slice(0, 600);
    const key = typeof source.messageKey === 'string' && /^[a-z0-9_]+$/.test(source.messageKey)
      ? source.messageKey
      : '';
    return key ? t(`content_goal_error_${key}`, message) : message;
  }

  function replyError(reply) {
    if (!reply) return '';
    const data = reply.data || {};
    if (data.message) return goalFailureText(data);
    if (data.error === 'session_not_recorded') return t(
      'content_error_session_not_recorded',
      'This chat has no recorded local session yet.'
    );
    if (data.error === 'compaction_running') return t(
      'content_error_compaction_running',
      'Another chat is compacting right now.'
    );
    if (data.error === 'turn_still_generating') return t(
      'content_error_turn_still_generating',
      'Wait for this ChatGPT turn to finish first.'
    );
    if (data.error) return String(data.error).slice(0, 160);
    if (reply.error === 'app_not_found') return t(
      'content_app_not_running',
      'Chat On Steroids is not running on this PC.'
    );
    return reply.error ? String(reply.error).slice(0, 160) : '';
  }

  // -------------------------------------------------------------- commands

  /** This install's names, proven apps and remembered Core, from `status` or a redeemed command. */
  function applyCoreIdentity(reply) {
    const known = reply?.ownCoreApp;
    knownOwnCore = known && typeof known.appId === 'string' && /^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(known.appId) &&
      typeof known.name === 'string' ? { path: `app://${known.appId}`, name: known.name } : null;
    if (reply?.connectorNames && CLF_DOM.setConnectorNames(reply.connectorNames)) { ownNamesKnown = true; reportCorePlugin(); }
    if (reply?.connectorApps && CLF_DOM.setConnectorApps(reply.connectorApps)) reportCorePlugin();
  }

  async function checkStatus() {
    const reply = await ask({ type: 'status' });
    applyCoreIdentity(reply);
    if (reply) {
      status = {
        connected: reply.connected === true,
        paired: reply.paired === true,
        disconnected: reply.disconnected === true
      };
    }
    renderStreams();
    renderControl();
  }

  /**
   * The conversation this document was opened at, read once before ChatGPT rewrites anything.
   *
   * Null for the ordinary case — a chat with no id of its own yet — and set only when the app
   * pointed the browser at one exact conversation, which it does for exactly one reason: waking
   * a sleeping worker in the chat it already has. Read at script start rather than at send time
   * so that the SPA navigating this document afterwards cannot turn a stale marker into
   * permission to type into whatever chat the user ended up on.
   *
   * Through the canonical parser, because the app builds that url as `/c/<id>` and ChatGPT
   * redirects a Project chat to `/g/<project>/c/<id>` before this script ever runs. Read with a
   * `/c/` test of its own, the wake tab named no conversation and every revival into a Project
   * failed the target fence instead of typing into the worker's own chat.
   */
  const OPENED_CONVERSATION = CLF_DOM.conversationFromPath(location.pathname);
  const OPENED_PROJECT_ENTRY = new URLSearchParams(location.search).get('clf_project') === '1' ||
    new URLSearchParams(location.hash.slice(1)).get('clf_project') === '1';

  /**
   * The command id this page was opened for, from ?clf= or #clf=.
   *
   * Both, because ChatGPT's router rewrites the query on its own and the fragment
   * survives that. It is a correlation id and nothing else: redeeming it needs the bearer
   * token that only the service worker holds, so a copied link is inert.
   */
  function markerId() {
    try {
      const fromQuery = new URLSearchParams(location.search).get('clf');
      if (fromQuery) return fromQuery;
      const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
      return new URLSearchParams(hash).get('clf');
    } catch {
      return null;
    }
  }

  /**
   * Picks up the instruction this tab was opened for. Once per document, and that is all.
   *
   * On a conversation that does not exist yet — a worker's own chat, or the replacement for
   * a compacted session — or, for a revival, in the one existing chat the app named when it
   * opened this page and nowhere else. A marked fresh worker/resume page may replace ChatGPT's
   * restored New Chat draft; an exact-chat revival still waits for a genuinely free composer.
   * No command ever types in a chat it did not name.
   *
   * One page, one marker, one attempt, and every exit reports its outcome. This used to be
   * three in-page attempts driven off the one-second observation tick, with a periodic
   * `working` ack renewing the app's lease in between; between them those turned one press
   * into an open-ended background process that could still be typing into a tab minutes
   * after the user had given up on it. The transaction is now flat: redeem the marker, wait
   * for the composer, insert, send, report which conversation it became. Anything that goes
   * wrong is reported as a failure straight away, and the app ends the worker slot or the
   * continuation rather than arranging for it to happen again somewhere else — which is
   * what the user can act on, and what nothing else in this file has to know about.
   *
   * A message this tab actually sent is reported as sent even if the conversation id never
   * turns up, because the alternative would be typing the same instruction twice.
  */
  const commandsHandled = new Set();
  /**
   * The current page-side command attempt, before or after the durable bridge ownership cut.
   *
   * A recovered deferred marker is intentionally weaker than a fresh app wake. It may wait here
   * for a final answer, durable recorder flush, or an existing user draft without owning the
   * bridge command yet. A later app wake for the same worker must be able to replace that inert
   * waiter; once redeem starts, however, ownership may already be changing durably and no local
   * preemption is safe.
   */
  let commandAttempt = null;
  /**
   * Existing-chat revivals must not race recorder recovery.
   *
   * On a reload the Stop control can be missing for one render even though the app still has
   * this turn open. `resumeOpenTurn()` restores that durable fact before the first observation;
   * only after that boot handshake is complete may a revival call the page idle.
   */
  let commandReadinessInitialized = false;
  const commandReadinessWaiters = new Set();

  function notifyCommandReadiness() {
    for (const check of [...commandReadinessWaiters]) {
      try {
        check();
      } catch {
        // A readiness waiter is advisory until it owns the bridge lease. One broken listener
        // must never disturb observation/recording of the turn whose completion it is waiting on.
      }
    }
  }

  /**
   * The one first answer a Compact & Resume bootstrap can make before this hidden page ever
   * observes a live generation.
   *
   * This is deliberately page provenance, not "the newest finished answer" recovery. Merely
   * opening an old resumed conversation must never restart Goal from transcript history. The
   * marker exists only after this document itself sent a resume bootstrap and the app ACKed the
   * A→B continuation commit. sessionStorage keeps that proof across a content-script reload in
   * the same tab without turning it into durable chat state that could fire days later.
   */
  const RESUME_GOAL_STORAGE = 'clf-resume-goal-v1';
  let resumeGoalPending = null;
  try {
    const restored = JSON.parse(sessionStorage.getItem(RESUME_GOAL_STORAGE) || 'null');
    if (
      restored &&
      typeof restored === 'object' &&
      typeof restored.conversationId === 'string' &&
      restored.conversationId.length > 0 &&
      restored.conversationId.length <= 256 &&
      typeof restored.commandId === 'string' &&
      restored.commandId.length > 0 &&
      restored.commandId.length <= 200
    ) {
      resumeGoalPending = {
        conversationId: restored.conversationId,
        commandId: restored.commandId,
        turnId: typeof restored.turnId === 'string' && restored.turnId ? restored.turnId.slice(0, 200) : null
      };
    }
  } catch {
    // A corrupt/blocked entry loses only this one recovery hint. Ordinary observed turns still
    // drive Goal exactly as before.
  }

  function clearResumeGoalPending() {
    resumeGoalPending = null;
    try {
      sessionStorage.removeItem(RESUME_GOAL_STORAGE);
    } catch {
      // In-memory ownership is enough for the live document.
    }
  }

  function persistResumeGoalPending() {
    try {
      sessionStorage.setItem(RESUME_GOAL_STORAGE, JSON.stringify(resumeGoalPending));
    } catch {
      // The live document can still recover the turn; reload recovery is best effort.
    }
  }

  function rememberResumeGoalPending(conversation, commandId) {
    resumeGoalPending = { conversationId: conversation, commandId, turnId: null };
    persistResumeGoalPending();
    // The generation this provenance is about may already be open: a turn now begins the
    // moment the bootstrap message is observed, which can land before the command finishes
    // redeeming. Binding only from the opener left that turn unclaimed and made the recovery
    // mint a synthetic `g-resume-<command>` id for a generation this document had watched
    // start. Both orderings reach the same binding from here.
    if (generating) bindResumeGoalTurn(turnId);
  }

  function bindResumeGoalTurn(localTurnId) {
    if (!resumeGoalPending || resumeGoalPending.conversationId !== conversationId || !localTurnId) return;
    if (resumeGoalPending.turnId && resumeGoalPending.turnId !== localTurnId) {
      // A second local generation means the conversation has already moved beyond the bootstrap
      // answer this marker was allowed to recover.
      clearResumeGoalPending();
      return;
    }
    if (!resumeGoalPending.turnId) {
      resumeGoalPending.turnId = localTurnId;
      persistResumeGoalPending();
    }
  }

  /**
   * The exact existing worker chat is genuinely safe for another user message.
   *
   * Broker terminality is intentionally absent from this predicate. `agents finish` says the
   * worker may be revived; it does not say ChatGPT has finished rendering the assistant turn
   * that contains that tool call. The recorder's conservative generation state is the latter.
   */
  function revivalSubmitReady(target) {
    if (!revivalReadyButForDraft(target)) return false;
    return Boolean(CLF_DOM.composerSubmitReady && CLF_DOM.composerSubmitReady());
  }

  /**
   * Why a wake is still waiting, for the app's timeout message (#882): the page is not ready yet or has
   * no usable message box, the chat is still answering, or the box holds text. Null once it is ready.
   */
  function revivalWaitReason(target) {
    if (!commandReadinessInitialized || !alive || CLF_DOM.conversationId() !== target) return 'revival-editor';
    if (generating || CLF_DOM.generating() || CLF_DOM.stopButton?.() || approvalHolding() ||
        pendingTools > 0 || nativeBusy || goalBusy || (job && job.busy)) return 'revival-busy';
    if (!CLF_DOM.composerWritable?.()) return 'revival-editor';
    return CLF_DOM.composerSubmitReady?.() ? null : 'revival-draft';
  }

  /** Everything revivalSubmitReady requires except an empty editor. */
  function revivalReadyButForDraft(target) {
    if (!commandReadinessInitialized || !alive || CLF_DOM.conversationId() !== target) return false;
    if (generating || CLF_DOM.generating() || approvalHolding()) return false;
    return !(pendingTools > 0 || nativeBusy || goalBusy || (job && job.busy));
  }

  /**
   * Waits without redeeming the per-document bridge lease and without touching the composer.
   *
   * That ordering is the durability property: if this tab reloads, the service worker restarts,
   * or the browser disappears while the final answer is still streaming, no dead RUN_ID owns the
   * command and no half-inserted revival text exists to recover. A replacement document can make
   * the same readiness proof and race for the one durable redeem later.
   */
  function waitForRevivalSubmitReady(target, attempt, report = () => undefined) {
    if (!target || attempt?.cancelled || !alive || CLF_DOM.conversationId() !== target) return Promise.resolve(false);
    return new Promise((resolve) => {
      let observer = null;
      let done = false;
      let flushingReadyBoundary = false;
      let boundaryEntries = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        commandReadinessWaiters.delete(check);
        if (observer) observer.disconnect();
        resolve(value);
      };
      const check = () => {
        if (attempt?.cancelled || !alive || CLF_DOM.conversationId() !== target) return finish(false);
        // #882: an earlier wake that ChatGPT restored as this chat's draft is the only thing in the
        // way. Reclaim it once everything else is ready; the mutation it causes runs check again.
        if (!revivalSubmitReady(target) && revivalReadyButForDraft(target)) CLF_DOM.clearRevivalResidue?.();
        if (!revivalSubmitReady(target)) { report(revivalWaitReason(target)); return; }
        if (flushingReadyBoundary) return;
        // Snapshot exactly what this already-finished turn left in page custody. Later observations
        // are allowed to exist independently; they must not turn this into an unbounded "queue must
        // be globally empty" condition. Object identity is stable until the durable flush path
        // removes an entry, so this is a precise custody fence rather than a queue-length guess.
        if (!boundaryEntries) boundaryEntries = new Set(queue);
        const pendingBoundary = () => [...boundaryEntries].some((entry) => queue.includes(entry));
        if (!pendingBoundary()) return finish(true);
        flushingReadyBoundary = true;
        void (async () => {
          // One flush is capped at 200 entries. Keep draining immediately only after a proven
          // durable batch; on a non-durable/service-worker failure, leave the exact entries in
          // place and wait for a later observer/lifecycle signal to retry instead of busy-polling.
          while (
            !attempt?.cancelled &&
            alive &&
            CLF_DOM.conversationId() === target &&
            revivalSubmitReady(target) &&
            pendingBoundary()
          ) {
            const durable = await flush();
            if (!durable) break;
          }
        })()
          .then(() => {
            flushingReadyBoundary = false;
            if (attempt?.cancelled || !alive || CLF_DOM.conversationId() !== target) return finish(false);
            if (revivalSubmitReady(target) && !pendingBoundary()) finish(true);
          })
          .catch(() => {
            // A service-worker/app outage is not evidence that the chat is unsafe forever. Keep
            // the command outside the bridge lease; a later observation/lifecycle wake can retry.
            flushingReadyBoundary = false;
          });
      };
      commandReadinessWaiters.add(check);
      try {
        observer = new MutationObserver(check);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true
        });
      } catch {
        // Recorder observations still call notifyCommandReadiness(), so MutationObserver is a
        // latency optimization rather than the only path out of the wait.
      }
      check();
    });
  }

  /**
   * Establishes restart-safe browser custody of an inert revival marker before the page is
   * allowed anywhere near the bridge redeem boundary.
   *
   * `defer_revival` persists only command id + exact conversation id in extension-local storage.
   * A failed storage write is therefore a failed custody handoff, not permission to continue in
   * the current document and hope it survives. Keep retrying while this exact page remains alive;
   * no command text has been fetched and the composer is still untouched, so retry is safe.
   */
  async function waitForDeferredRevivalCustody(id, target, attempt) {
    while (!attempt?.cancelled && alive && CLF_DOM.conversationId() === target) {
      const reply = await ask({ type: 'defer_revival', id, conversationId: target });
      if (attempt?.cancelled) return false;
      if (reply && reply.ok === true && reply.deferred === true && reply.preferredElsewhere !== true) return true;
      if (attempt?.cancelled || !alive || CLF_DOM.conversationId() !== target) return false;
      await sleep(1000);
    }
    return false;
  }
  /**
   * Fresh app-opened chats do not journal their first observations until identity commits.
   *
   * For a resume, ChatGPT's marked destination message is the transaction commit that moves
   * durable session A→B. `observe()` starts in parallel with command delivery, so without this
   * gate B could flush that user message first, eagerly creating a second local session; the
   * later rebind then fails because B already has an owner. Hold the opening batch through the
   * first Fiber scan, and keep holding it while a RESUME marker is unresolved. Workers benefit
   * too: their slot binding lands before their first recorded event.
   */
  let commandJournalGate = false;

  /**
   * Waits for ChatGPT to expose a connected, writable composer without putting bootstrap delivery
   * behind a chain of timer samples.
   *
   * The old readiness gate required `document.readyState === 'complete'` four times in a
   * row, 250 ms apart. That is unrelated to whether the composer can accept a prompt, and
   * Chrome deliberately throttles chained timers in background tabs. In practice an
   * app-opened blank chat could therefore sit there for tens of seconds before we even
   * tried to insert the handoff. DOM mutation is the event we actually care about: return
   * immediately when the composer already exists, otherwise wake the instant React mounts
   * one, with only a bounded timer as the failure deadline.
   */
  /**
   * Closes ChatGPT announcements over this page (CLF_DOM.dismissAnnouncements) and tells the app which.
   * Not while ChatGPT limits this page's history: its access-limit notice is a dialog like any other,
   * recognized by wording in only some languages, and must stay for the person (CodeRabbit on #1939).
   */
  async function closeAnnouncements(stillCurrent = () => true) {
    const chat = CLF_DOM.conversationId();
    if (historyLimitSeen && historyLimitSeen.conversationId === chat && Date.now() - historyLimitSeen.at < 10 * 60_000) return [];
    const closed = await CLF_DOM.dismissAnnouncements(stillCurrent).catch(() => []);
    // Reported for the chat it was closed on; a page that moved on meanwhile says nothing.
    if (stillCurrent() && CLF_DOM.conversationId() === chat) {
      for (const heading of closed) void ask({ type: 'page_note', note: 'announcement-closed', heading, conversationId: chat }).catch(() => undefined);
    }
    return closed;
  }

  // `until` names the time this wait may last until, as a clock time, or null when the command has no deadline. The
  // app can move it later while the wait runs (a stage report is answered with a later deadline), and the wait then
  // goes on until the new time instead of ending at the one it started with (#2300).
  function waitForComposer(timeoutMs = 12_000, stillCurrent = () => true, until = null) {
    if (!stillCurrent()) return Promise.resolve(null);
    const current = CLF_DOM.composer();
    if (current && current.isConnected && CLF_DOM.composerWritable()) return Promise.resolve(current);
    return new Promise((resolve) => {
      let timer = null;
      let observer = null;
      const finish = (value) => {
        if (timer !== null) clearTimeout(timer);
        if (observer) observer.disconnect();
        resolve(value);
      };
      const check = () => {
        if (!stillCurrent()) return finish(null);
        const composer = CLF_DOM.composer();
        if (composer && composer.isConnected && CLF_DOM.composerWritable()) finish(composer);
      };
      observer = new MutationObserver(check);
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'class', 'style', 'hidden', 'aria-hidden', 'inert',
          'contenteditable', 'aria-disabled', 'role',
          'data-chatgpt-composer', 'data-composer-markdown'
        ]
      });
      let armedUntil = until ? until() : null;
      const onTimer = () => {
        const later = until ? until() : null;
        if (later !== null && armedUntil !== null && later > armedUntil) { armedUntil = later; timer = setTimeout(onTimer, Math.max(1, later - Date.now())); return; }
        finish(null);
      };
      timer = setTimeout(onTimer, timeoutMs);
      // Close the tiny race between the first lookup and installing the observer.
      check();
    });
  }

  async function runCommand(id = markerId(), fromUrl = true, onClaim = null, options = {}) {
    // Once per command rather than once per document. A worker's tab is opened by a bootstrap
    // and then lives on, and the prime waking that worker later is a second command for the
    // same page: a document-wide latch would refuse every revival a worker ever gets.
    const source = fromUrl ? 'url' : options.deferredRecovery === true ? 'recovery' : 'handoff';
    const prior = commandAttempt;
    const maySupersede =
      Boolean(id) &&
      prior &&
      prior.id !== id &&
      prior.source === 'recovery' &&
      prior.phase === 'waiting' &&
      source !== 'recovery';
    if (maySupersede) {
      // No bridge redeem has started yet, so this is only cancellation of a browser-side waiter.
      // Wake its readiness observer immediately; its async finally block is identity-guarded and
      // cannot clear the newer attempt that takes over below.
      prior.cancelled = true;
      notifyCommandReadiness();
    }
    if (!id || (commandAttempt && !maySupersede) || commandsHandled.has(id)) {
      if (typeof onClaim === 'function') onClaim(false);
      return;
    }
    commandsHandled.add(id);
    const attempt = {
      id,
      source,
      phase: 'waiting',
      cancelled: false
    };
    commandAttempt = attempt;
    // Only a fresh worker/resume page needs the no-shadow-session journal gate: its first user
    // message creates/binds a brand-new conversation. A revival stays in the existing worker
    // session, and its *previous* assistant turn may still be finishing while this command waits.
    // Gating that existing chat would suppress exactly the final /events we need to durably close
    // the turn before the new user message is allowed through.
    const gateJournal = fromUrl && (!OPENED_CONVERSATION || OPENED_PROJECT_ENTRY);
    attempt.projectEntry = fromUrl && OPENED_PROJECT_ENTRY;
    if (gateJournal) commandJournalGate = true;
    let claimReported = false;
    const reportClaim = (claimed) => {
      if (claimReported) return;
      claimReported = true;
      if (typeof onClaim === 'function') onClaim(claimed === true);
    };
    try {
      await deliverCommand(id, fromUrl, reportClaim, attempt);
    } finally {
      reportClaim(false);
      if (commandAttempt === attempt) commandAttempt = null;
      if (gateJournal && !continuationJournalPending) commandJournalGate = false;
      void flush();
    }
  }

  /** Matches the app's WORKER_REDEEM_MS: past it the app has already failed the command. */
  const REDEEM_RETRY_WINDOW_MS = 120_000;

  async function deliverCommand(id, fromUrl = true, reportClaim = () => undefined, attempt = null) {
    // Which conversation, if any, this delivery is entitled to type into.
    //
    // For a marker in this document's own URL it is the one the app opened the page at, read
    // before ChatGPT could rewrite anything: `/c/<id>` for a revival, nothing at all for the
    // two commands that open a chat which does not exist yet. A marker that turns up in an
    // existing chat with no conversation in its own opening URL is neither of those — a stale
    // marker carried in by history, a back button or a copied link — and is refused before the
    // redeem, so it neither types into somebody's chat nor claims a command a genuinely fresh
    // tab is still holding.
    //
    // A command handed over by the service worker has no marker in this URL and no useful
    // opening URL either: a worker's tab was opened at `/` and only became `/c/<id>` when its
    // own bootstrap was answered, so the page it was opened at says nothing about the chat it
    // has now. What fences that path instead is the pair of exact conversation checks around
    // it — the service worker only offers the job to a document already showing the chat the
    // command names, and the redeemed command's own `conversationId` is compared below.
    const openedConversation = fromUrl ? OPENED_CONVERSATION : CLF_DOM.conversationId();
    if (CLF_DOM.conversationId() && !openedConversation) return;

    // A same-chat command is a revival. Do not cross the per-document redeem boundary merely
    // because its composer exists: ChatGPT keeps that composer mounted while the worker's final
    // assistant answer is still streaming. Busy is a waiting state, not a failed revival, and
    // waiting must leave both the durable command and the user's composer untouched.
    if (openedConversation && !OPENED_PROJECT_ENTRY) {
      // Persist only the inert marker/conversation correlation before waiting. If this document,
      // its MV3 service worker, or the whole browser disappears, the replacement browser process
      // can put the same marker back in front of this exact chat. The prime's text stays solely in
      // the app-side command until the later redeem succeeds.
      if (!(await waitForDeferredRevivalCustody(id, openedConversation, attempt))) return;
      // Told to the app, and again whenever it changes, so a wake that never gets here can say why
      // (#882: a restored draft, a chat still answering, a page that never showed its message box).
      let reportedReason = null;
      const reportWait = (reason) => {
        if (!reason || reason === reportedReason) return;
        reportedReason = reason;
        void ask({ type: 'command_step', id, client: RUN_ID, step: reason }).catch(() => undefined);
      };
      if (!(await waitForRevivalSubmitReady(openedConversation, attempt, reportWait))) return;
    }
    if (attempt?.cancelled) return;

    // RUN_ID names this document. It is what makes the command single-owner: a second tab
    // on the same marker is a different document and is refused, while this one's own
    // request is answered.
    // From here onward a competing fresh wake must not supersede this attempt: the bridge may
    // persist this document as owner before the response gets back to us.
    if (attempt) attempt.phase = 'redeeming';
    const redeemEpoch = epoch;
    const redeemRequest = {
      type: 'redeem',
      exactPickerDispatch: true,
      id,
      client: RUN_ID,
      ...(fromUrl && OPENED_PROJECT_ENTRY ? { projectEntry: true } : {}),
      ...(openedConversation ? { conversationId: openedConversation } : {})
    };
    const redeemStillCurrent = () => alive && epoch === redeemEpoch && !attempt?.cancelled &&
      (!attempt || commandAttempt === attempt) &&
      (!fromUrl || markerId() === id) &&
      (openedConversation ? CLF_DOM.conversationId() === openedConversation : !CLF_DOM.conversationId());
    const redeemOnce = () => new Promise(resolve => {
      let done = false;
      const finish = value => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
      // The app may have durably assigned this RUN_ID as owner even if the MV3 reply disappears.
      // Keep retry bounded to the pre-Send handshake; destinationAttempt has its own no-replay fence.
      const timer = setTimeout(() => finish(null), 30_000);
      void ask(redeemRequest).then(finish, () => finish(null));
    });
    // Retry for as long as the app still waits for this page, not three times in two seconds.
    // A burst of fresh worker tabs can leave the service worker unreachable for a few seconds;
    // a page that gave up after its third quick try stayed on `/?clf=` with an empty composer
    // until the app's redeem window ran out and failed the worker (#882). A same-document
    // redeem is idempotent, and the app's own deadline still ends the command.
    const redeemStarted = Date.now();
    let reply = await redeemOnce();
    for (let delay = 1_000; (!reply || (reply.ok !== true && reply.retryable === true)) &&
        Date.now() - redeemStarted < REDEEM_RETRY_WINDOW_MS; delay = Math.min(delay * 2, 4_000)) {
      if (!redeemStillCurrent()) break;
      await new Promise(resolve => setTimeout(resolve, delay));
      if (!redeemStillCurrent()) break;
      reply = await redeemOnce();
    }
    if (!reply || reply.ok !== true) {
      // The app could not be reached at all, so there is nothing to acknowledge and nothing
      // to acknowledge it to. Its own deadline ends the command; this page stops here.
      reportClaim(false);
      return;
    }
    const boot = reply.command;
    if (!boot) {
      // Cancelled, superseded, taken by another page, or from a previous run of the app.
      // A stale marker types nothing.
      if (openedConversation) void ask({ type: 'forget_revival', id, conversationId: openedConversation });
      reportClaim(false);
      return;
    }
    // This runs before the first status reply: the command brings this install's Core identity,
    // so the bootstrap mentions this computer's own Core (see applyCoreIdentity).
    if (reply.identity) applyCoreIdentity(reply.identity);
    let commandExpiresAt = Number.isFinite(boot.expiresAt) ? boot.expiresAt : null;
    const commandAlive = () => commandExpiresAt === null || Date.now() < commandExpiresAt;
    const commandWaitMs = (fallbackMs, reserveMs = 0) => commandExpiresAt === null
      ? fallbackMs
      : Math.max(1, commandExpiresAt - Date.now() - reserveMs);

    // `/commands/redeem` persists RUN_ID as the command owner before returning `boot`. This is
    // the exact boundary the service worker needs before it may close the app-opened fallback:
    // a response here means this document owns the durable lease, not merely that an async
    // attempt was started. If the fallback got there first, `boot` is null and the false path
    // above leaves that winning tab alive.
    if (attempt) attempt.phase = 'claimed';
    if (attempt && boot.type === 'worker' && typeof boot.agent === 'string' && boot.agent && typeof boot.id === 'string') {
      attempt.agent = boot.agent;
    }
    reportClaim(true);

    const fail = (why, detail) => {
      if (attempt) attempt.phase = 'failed';
      return ask({
        type: 'ack', id: boot.id, status: 'failed', error: why, client: RUN_ID,
        ...(typeof detail === 'string' && detail ? { detail } : {})
      });
    };
    // Where this page is, so a command that runs out of time can say where it stopped. Never
    // awaited: a report must not slow or block the bootstrap, and older apps ignore it.
    let modelDiagnostic = null, modelAttempt = 0;
    let lastStepReply = Promise.resolve();
    const step = (name, modelSelection) => { lastStepReply = ask({ type: 'command_step', id: boot.id, client: RUN_ID, step: name,
      ...(modelSelection ? { modelSelection } : {}) }).then(reply => {
      // The app moves a worker's deadline when it reports a later stage. Take only a later one, so a
      // delayed older reply can never shorten what a newer one granted.
      if (reply && Number.isFinite(reply.expiresAt) && (commandExpiresAt === null || reply.expiresAt > commandExpiresAt)) commandExpiresAt = reply.expiresAt;
    }).catch(() => undefined); };
    // What this command is for, as the app states it. A revival names the conversation and
    // will not be typed anywhere else; the two chat-opening commands name none, and their
    // precondition is the opposite one — that this page still has no conversation at all.
    const target = typeof boot.conversationId === 'string' && boot.conversationId ? boot.conversationId : null;
    const projectEntry = boot.type === 'resume' ? boot.projectEntry : null;
    if (projectEntry) {
      if (!fromUrl || !OPENED_PROJECT_ENTRY || target || openedConversation !== projectEntry.sourceConversationId ||
          markerId() !== id || CLF_DOM.conversationId() !== openedConversation) {
        return void (await fail(t(
          'content_bootstrap_project_source_changed',
          'the Project entry no longer matches the source conversation; nothing was sent'
        )));
      }
      let projectEntryFailure = 'unknown';
      if (!(await CLF_DOM.enterProject(
        projectEntry,
        () => alive && !attempt?.cancelled,
        reason => { if (typeof reason === 'string' && reason) projectEntryFailure = reason; }
      ))) {
        return void (await fail(t(
          'content_bootstrap_project_open_failed',
          'ChatGPT could not open the source Project; nothing was sent'
        ), 'project-entry:' + projectEntryFailure));
      }
      // The provider's own SPA link consumes the opening URL. Carry this claimed command
      // onto the proven Project route, then fence every later await to that navigation epoch.
      const marked = new URL(location.href);
      marked.searchParams.set('clf', id);
      marked.hash = `clf=${encodeURIComponent(id)}`;
      history.replaceState(history.state, '', marked.href);
      observe();
    } else if (OPENED_PROJECT_ENTRY) {
      return void (await fail(t(
        'content_bootstrap_project_not_authorized',
        'the command did not authorize Project entry; nothing was sent'
      )));
    }
    if (fromUrl && openedConversation && !target && !projectEntry) {
      // Current bridges reject this before leasing the command. Keep the page-side half too:
      // an older bridge (or a stale test fixture) must still never let a worker/resume marker
      // found in an existing chat terminalise the command that belongs to a fresh page.
      return;
    }
    if (!fromUrl && !target) {
      // Only a command that names a conversation is ever handed to an existing document.
      return void (await fail(t(
        'content_bootstrap_missing_target',
        'it was offered to a chat that already exists and it does not name one'
      )));
    }
    if (target && openedConversation !== target) {
      return void (await fail(t(
        'content_bootstrap_wrong_conversation',
        'the page that was opened for it was showing a different conversation'
      )));
    }
    if (!target && CLF_DOM.conversationId()) {
      return void (await fail(t(
        'content_bootstrap_fresh_chat_changed',
        'the marked fresh chat changed before bootstrap send; nothing was sent'
      )));
    }
    const sendEpoch = epoch;
    const onTarget = () => (target ? CLF_DOM.conversationId() === target : !CLF_DOM.conversationId()) &&
      (!projectEntry || CLF_DOM.projectHomeId() === projectEntry.id);
    // Redeeming the command proves which *document* owns it, not which SPA route that
    // document will still be showing after the await. ChatGPT can navigate this same
    // document to an existing conversation while the worker/app answer is in flight. An
    // empty composer there looks exactly like the marked fresh one, so text checks cannot
    // fence the irreversible send. Keep proving both facts that made this page eligible:
    // the marker still names this command, and ChatGPT still has not assigned/opened a chat.
    // A command handed over by the service worker has no marker in this tab's URL to check;
    // the conversation fence above is the stronger half of the same proof and applies to it.
    const stillOnTarget = () => commandAlive() && alive && epoch === sendEpoch && (!fromUrl || markerId() === id) && onTarget();
    const failIfRetargeted = async () => {
      if (stillOnTarget()) return false;
      await fail(
        target
          ? t(
            'content_bootstrap_target_changed',
            'the chat this message was for changed before it was sent; nothing was sent'
          )
          : t(
            'content_bootstrap_fresh_chat_changed',
            'the marked fresh chat changed before bootstrap send; nothing was sent'
          )
      );
      return true;
    };
    if (await failIfRetargeted()) return;

    // The composer is the readiness signal. Page-level `readyState` says whether every
    // resource finished loading, not whether this editing host is usable, and waiting on it
    // is what turned a fresh resume tab into a blank tab for a minute on a throttled page.
    step('composer');
    // A ChatGPT announcement over the fresh page hides the message box behind its modal (2026-10-30).
    if (!(CLF_DOM.composerVisible() && CLF_DOM.composerWritable())) await closeAnnouncements(stillOnTarget);
    // A worker's hidden tab can take longer than 12 s to show the box on a busy machine; it has the
    // rest of its own budget, less what model, insert and Send need (#1086). A resume or wake keeps 12 s.
    let readyComposer = await waitForComposer(boot.type === 'worker' ? commandWaitMs(12_000, 20_000) : 12_000, () => true,
      boot.type === 'worker' ? () => commandExpiresAt === null ? null : commandExpiresAt - 20_000 : null);
    // One that opened after the page loaded gets the same treatment, once.
    if (!readyComposer && (await closeAnnouncements(stillOnTarget)).length) readyComposer = await waitForComposer(5_000, stillOnTarget);
    // `transient`: this page redeemed the command, loaded the chat and typed nothing, so a wake
    // may be tried again without counting against the chat (#1086).
    if (!readyComposer) return void (await fail(t(
      'content_bootstrap_composer_never_ready',
      'ChatGPT never exposed a usable composer for bootstrap'
    ), 'transient'));
    if (await failIfRetargeted()) return;

    if (boot.model || boot.reasoningEffort) step('model');
    // An announcement that opened over the picker refuses the choice; closing it earns one more try.
    const bootstrapPicker = pickerReceipt(boot);
    const chooseModel = () => {
      const attempt = ++modelAttempt;
      return CLF_DOM.selectModelSettings(boot.model, boot.reasoningEffort, stillOnTarget, diagnostic => {
        bootstrapPicker.accept(diagnostic);
        modelDiagnostic = { ...diagnostic, attempt };
        step('model-diagnostic', modelDiagnostic);
      });
    };
    // Confirmed is what the picker proved; only that is ever reported as the chat's model.
    // A choice ChatGPT takes back as the picker closes (`changed` at `close`, #2085) earns the same one
    // more try; the picker read after that close is still the only proof, and a third never follows.
    // Only a readable picker that shows a different choice than the one selected counts: an unreadable
    // close read or a native reasoning control that disagrees with a picker that held leave `after`
    // equal to `selected`, and a second attempt could pass on the picker alone.
    const tookBack = () => {
      const { failure, failedPhase, selected, after } = modelDiagnostic ?? {};
      return failure === 'changed' && failedPhase === 'close' && !!selected && !!after &&
        (selected.model !== after.model || selected.effort !== after.effort);
    };
    const modelConfirmed = !!(boot.model || boot.reasoningEffort) && (await chooseModel() ||
      ((tookBack() || (await closeAnnouncements(stillOnTarget)).length > 0) && stillOnTarget() && await chooseModel()));
    let mayGoOn = !(boot.model || boot.reasoningEffort) || modelConfirmed;
    // A wake or a Compact & Resume goes out on ChatGPT's current model rather than not at all: a worker
    // that never wakes stops its whole run (#1952), and an abandoned resume stops its chat for good
    // (2026-11-01, Mac). A resume tries the model again in its new chat (publishBootstrapSelection).
    // The app logs which model it could not confirm. A new worker's chat still refuses.
    if (!mayGoOn && !/^cos-row-[0-9a-f]{8}(?:-[a-zA-Z0-9._-]+)?$/.test(boot.model || '') && (boot.type === 'revive' || boot.type === 'resume') && stillOnTarget()) { step('model-unconfirmed', modelDiagnostic); mayGoOn = true; }
    if (!mayGoOn) {
      const why = CLF_DOM.modelSelectionFailure?.();
      return void (await fail(t(
        'content_bootstrap_model_unavailable',
        'The requested model or reasoning is unavailable or could not be confirmed in ChatGPT'
      ) + (why ? ` (${why})` : '')));
    }
    // ChatGPT's Chat/Work/model transition can replace the entire home composer after
    // the picker has already confirmed the requested selection. Do not treat that
    // transient unmount as a failed bootstrap: reacquire the editing host under the
    // same route/command fence before inserting authored text. This is deliberately
    // after selection, because the pre-selection composer is no longer authoritative.
    if (boot.model || boot.reasoningEffort) step('composer-after-model');
    // The app's reply to the stage just reported may carry a later deadline. Give it a moment to land, so the
    // wait below is sized by the deadline the app now allows and not by the one this page redeemed under.
    if (boot.model || boot.reasoningEffort) await Promise.race([lastStepReply, new Promise(resolve => setTimeout(resolve, 1_500))]);
    if ((boot.model || boot.reasoningEffort) && !(await waitForComposer(commandWaitMs(12_000, 5_000), stillOnTarget, () => commandExpiresAt === null ? null : commandExpiresAt - 5_000))) {
      if (await failIfRetargeted()) return;
      return void (await fail(t(
        'content_bootstrap_composer_unavailable',
        'ChatGPT never re-exposed a usable composer after model selection'
      ), 'transient'));
    }
    const selectionConfirmedAt = Date.now();
    const publishBootstrapSelection = async (id) => {
      if (CLF_DOM.conversationId() !== id) return;
      if (boot.type === 'resume' && boot.model) {
        // The New Chat picker proves the model used to submit the first resume turn, but route
        // creation can immediately remount the composer with the account default. Never turn the
        // frozen source intent into false destination evidence. Re-prove the exact /c route and,
        // when ChatGPT reset it, restore the requested pair once for the next turn before
        // journaling. This best-effort repair cannot replay or alter the already-submitted user
        // message; failure simply leaves destination selection unknown instead of lying about it.
        bootstrapModelRestoreBusy = true;
        try {
          // Adopt the concrete destination identity without publishing its transient default.
          observe();
          const ownsDestination = () => !attempt?.cancelled && sendingBootstrap() &&
            CLF_DOM.conversationId() === id && conversationId === id;
          if (!ownsDestination()) return;
          // Re-run the picker proof on the concrete destination route. The requested model may
          // be a saved family/display alias, so only the route-stamped native execution id that
          // ChatGPT exposes after successful selection is valid destination evidence.
          if (!(await CLF_DOM.selectModelSettings(boot.model, boot.reasoningEffort, ownsDestination))) return;
          if (!ownsDestination()) return;
          const selected = CLF_DOM.visibleModelSelection?.(true);
          if (!selected) return;
          reportedModelSelection = JSON.stringify(selected);
          emit({ kind: 'model_selection', model: selected.model, ...(selected.pickerRow ? {pickerRow:selected.pickerRow} : {}),
            ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}), time: Date.now() });
        } finally {
          bootstrapModelRestoreBusy = false;
        }
        return;
      }
      // Accepted Send owns the first turn even when no model was explicitly selected and no
      // further native mutation will wake a hidden document.
      observe();
      // A wake that went on without the picker's proof reports nothing (CodeRabbit on #1972).
      if (!boot.model || !modelConfirmed) return;
      // The picker proved this selection before the new worker had a conversation.
      // Once Send supplies its identity, journal that proof through the ordinary
      // model-selection owner. The closed picker cannot rediscover it passively.
      const proof = bootstrapPicker.proof;
      if (conversationId === id && (!boot.model.startsWith('cos-row-') || proof)) {
        emit({ kind: 'model_selection', ...(proof ? { model: proof.model, pickerRow: proof.row, reasoningEffort: proof.effort }
          : { model: boot.model, ...(boot.reasoningEffort ? { reasoningEffort: boot.reasoningEffort } : {}) }), time: selectionConfirmedAt });
      }
    };
    if (await failIfRetargeted()) return;
    // A worker brief, Resume handoff or helper prompt never goes into an anonymous signed-out chat.
    if (await chatGptSignedOut()) {
      return void (await fail(t(
        'content_delivery_signed_out',
        'ChatGPT is not signed in in this browser. Sign in to ChatGPT there, then send again.'
      )));
    }
    if (boot.type === 'revive' && !revivalReadyButForDraft(target)) {
      return void (await fail(t(
        'content_bootstrap_send_not_accepted', 'ChatGPT did not accept the bootstrap send'
      ) + ' (page-busy)', 'transient'));
    }
    // A wake types into the person's own chat: text or a file put in the box while the model was
    // being chosen is theirs, so the wake waits for its next try (CodeRabbit on #1972).
    if (boot.type === 'revive' && (!CLF_DOM.composerSubmitReady?.() || CLF_DOM.hasComposerAttachments?.())) {
      return void (await fail(t(
        'content_revival_draft_appeared',
        'Something was typed in the chat while the worker\'s wake was getting ready, so the wake did not replace it.'
      ), 'transient'));
    }
    let insertionFailure = '';
    step('inserting');
    if (!CLF_DOM.insertPrompt(boot.text, true, reason => { insertionFailure = reason; })) {
      return void (await fail(t(
        'content_bootstrap_insert_refused',
        'ChatGPT refused the inserted text$1',
        insertionFailure ? ` (${insertionFailure})` : ''
      )));
    }
    const submittedLifetime = submittedSendLifetime(target);
    const sendingBootstrap = () => commandAlive() && submittedLifetime();
    // The deadline forbids a worker's Send, not the report of one already made: on a starved machine
    // its new chat can appear after the page's copy of the deadline, and the app takes that late
    // receipt back (#1086). A resume keeps the deadline throughout; its marker commits it instead.
    const reportingBootstrap = boot.type === 'worker' ? () => !attempt?.cancelled && submittedLifetime()
      : () => !attempt?.cancelled && sendingBootstrap();
    // How long a worker keeps trying to report its Send: inside the fifteen minutes the app takes a late
    // start back, because a hidden tab on a starved machine can draw its new chat minutes late (#1086).
    const reportBy = Date.now() + WORKER_RECEIPT_WAIT_MS;
    // Stop/composer-clear may acknowledge acceptance before the authored row mounts.
    // Keep the original draft lease through that receipt, exactly as desktop delivery does;
    // identical text alone must never erase a later trusted edit or a replacement editor.
    const bootstrapDraft = CLF_DOM.captureComposerDraft(boot.text, () => !attempt?.cancelled && sendingBootstrap());
    const priorBootstrapUser = CLF_DOM.messages().filter(message => message.role === 'user').at(-1)?.id;
    const clearAcknowledgedBootstrap = async acknowledged => {
      if (acknowledged?.ok !== true || acknowledged.data?.ok === false || !bootstrapDraft.current()) return;
      const receipt = await waitPageView(() => {
        const latest = CLF_DOM.messages().filter(message => message.role === 'user').at(-1);
        return latest?.id !== priorBootstrapUser && matchesSubmittedBootstrap(latest, boot.text);
      }, () => !attempt?.cancelled && sendingBootstrap(), 15000);
      if (receipt) await bootstrapDraft.clear();
    };
    try {
    // Give synchronous React/input work one microtask turn to replace the editing host, then
    // re-prove the exact draft before the irreversible send. This used to sleep for 100 ms.
    // Long-hidden Chrome tabs throttle wall-clock timers, so that tiny "stability" delay became
    // a foreground dependency: the wake could own the durable bridge lease and have its text in
    // the exact worker composer, yet never reach Send until the user reopened the tab. A
    // microtask preserves the hydration guard without putting delivery behind tab visibility.
    await Promise.resolve();
    if (await failIfRetargeted()) return;
    let composer = CLF_DOM.composer();
    // Compared with whitespace squeezed out of both sides. The composer is a rich-text
    // editor: a blank line in the bootstrap becomes a paragraph break, and `textContent`
    // stitches the paragraphs back together with no separator at all. Compare the entire
    // whitespace-normalized value: a prefix proves insertion happened, but it would also
    // approve user text appended after focus moved into this tab.
    const squeeze = (value) => (value || '').replace(/\s+/g, '');
    const expectedText = squeeze(boot.text);
    if (!composer || squeeze(CLF_DOM.composerText(composer)) !== expectedText) {
      return void (await fail(t(
        'content_bootstrap_composer_replaced',
        'ChatGPT replaced the composer while inserting the bootstrap'
      )));
    }
    // The browser opener can focus this fresh tab while the user is typing elsewhere. The
    // point-in-time empty check above is not enough: any edit after insertion must preserve
    // the user's draft and abort, never submit a bootstrap/user-text mixture as a worker task.
    composer = CLF_DOM.composer();
    if (!composer || squeeze(CLF_DOM.composerText(composer)) !== expectedText) {
      return void (await fail(t(
        'content_bootstrap_composer_changed_before_send',
        'the composer changed before bootstrap send; the draft was preserved'
      )));
    }
    if (await failIfRetargeted()) return;
    const resumeMarker = boot.type === 'resume' ? String(boot.text || '').match(CONTINUATION_MARKER) : null;
    // The last custody writes await HTTP. They cannot preserve the composer or SPA route
    // that was checked above; prove both again after each write and at the native click.
    const exactBootstrapDraft = () => squeeze(CLF_DOM.composerText()) === expectedText;
    const rejectChangedBootstrap = async () => {
      if (await failIfRetargeted()) return true;
      if (exactBootstrapDraft()) return false;
      if (boot.type === 'resume' && !squeeze(CLF_DOM.composerText())) {
        continuationJournalPending = false;
        await ask({ type: 'compact', token: resumeMarker[2], commandId: boot.id, client: RUN_ID, destinationLost: true });
        return true;
      }
      await fail(t(
        'content_bootstrap_composer_changed_authorizing',
        'the composer changed during bootstrap authorization; the draft was preserved and nothing was sent'
      ));
      continuationJournalPending = false;
      return true;
    };
    let acceptedBootstrap = null;
    const bootstrapConversation = () => {
      const found = CLF_DOM.conversationId();
      if (!found || (conversationId && conversationId !== found) ||
          (acceptedBootstrap && (acceptedBootstrap.conversationId !== found || acceptedBootstrap.epoch !== epoch))) return null;
      // The Send request can name the exact user message before ChatGPT mounts the opening
      // question. That receipt is already tied to the app-authorized native click and this
      // destination route, so do not wait for a potentially huge Markdown bubble to hydrate.
      if (!acceptedBootstrap) {
        const message = CLF_DOM.messages().find(message => message.role === 'user' &&
          matchesSubmittedBootstrap(message, boot.text));
        if (!message) return null;
        acceptedBootstrap = { conversationId: found, epoch, messageId: message.id };
      }
      // The command has proved the native user row it submitted. Spend that same
      // proof on its local turn instead of comparing escaped bootstrap text again
      // under ordinary-input rules. Retain the original pre-Send answer baseline.
      const receipt = userSendReceipt;
      if (receipt && receipt.text === sendText(boot.text) && receipt.previousMessageId !== acceptedBootstrap.messageId &&
          (!receipt.conversationId || receipt.conversationId === found)) {
        receipt.accepted = { messageId: acceptedBootstrap.messageId, conversationId: found, epoch };
      }
      return found;
    };
    if (boot.type === 'resume') {
      if (!resumeMarker || resumeMarker[1] !== 'RESUME') {
        return void (await fail(t(
          'content_bootstrap_resume_marker_invalid',
          'the resume bootstrap had no valid continuation marker'
        )));
      }
      continuationJournalPending = true;
      const permit = await ask({ type: 'compact', token: resumeMarker[2], commandId: boot.id, client: RUN_ID, destinationAttempt: true });
      if (await rejectChangedBootstrap()) return;
      if (!permit || permit.ok !== true || !permit.data || permit.data.allowed !== true) {
        await bootstrapDraft.clear();
        return;
      }
      // Do not turn stale selection evidence into a durable, ambiguous send on restart.
      // Keep the separate synchronous check at the actual click: arming itself awaits IPC.
      if (!bootstrapPicker.current()) {
        await bootstrapDraft.clear();
        continuationJournalPending = false;
        await ask({ type: 'compact', token: resumeMarker[2], commandId: boot.id, client: RUN_ID, destinationLost: true });
        return;
      }
      // As on the source side: the claim above promises nothing was submitted, and this second
      // write is the exclusive cut taken immediately before the click.
      const armed = await ask({ type: 'compact', token: resumeMarker[2], commandId: boot.id, client: RUN_ID, destinationDispatch: true, ...(bootstrapPicker.proof && {pickerProof:bootstrapPicker.proof}) });
      if (await rejectChangedBootstrap()) return;
      if (!armed || armed.ok !== true || !armed.data || armed.data.armed !== true) {
        await bootstrapDraft.clear();
        return;
      }
    }
    if (!stillOnTarget() || !exactBootstrapDraft()) { await rejectChangedBootstrap(); return; }
    // The destination Resume prompt is the first authored evidence in a brand-new chat.
    // Record it before send() clicks so reportMessages can open B's turn immediately instead
    // of waiting until Fiber eventually exposes the first connector request.
    rememberUserSend();
    // The bootstrap's own receipt, which allows for the composer's Markdown escaping — see
    // matchesSubmittedBootstrap. Every other caller keeps the exact comparison.
    const authorizeBootstrapSend = () => {
      if (attempt && boot.type === 'worker') attempt.phase = 'dispatching';
      return true;
    };
    // Why Send ended without acceptance (#882): one short code from CLF_DOM.send, so a failed worker
    // start or wake says which step it reached instead of only that it failed.
    let sendRefusal = null;
    let revivalBecameBusy = false;
    const bootstrapReadyToSend = () => {
      if (attempt?.cancelled || !sendingBootstrap()) return false;
      if (boot.type === 'revive' && !revivalReadyButForDraft(target)) {
        revivalBecameBusy = true;
        return false;
      }
      return true;
    };
    const sendEpoch = epoch;
    const acceptResumeReceipt = (message, route) => {
      if (boot.type !== 'resume' || !message?.id || !route || CLF_DOM.conversationId() !== route ||
          !sendingBootstrap() || (conversationId && conversationId !== route) ||
          (acceptedBootstrap && (acceptedBootstrap.conversationId !== route ||
            acceptedBootstrap.epoch !== epoch || acceptedBootstrap.messageId !== message.id))) return false;
      // Only the exact newly submitted user row, or the first MAIN-observed native Send
      // request after our own irreversible click, can supply this id. CLF_DOM.send already
      // fences both against earlier messages, changed drafts and a different document.
      acceptedBootstrap ||= { conversationId: route, epoch, messageId: message.id };
      return true;
    };
    step('sending');
    if (!(await sendSubmittedText(bootstrapReadyToSend, false, authorizeBootstrapSend,
                                  boot.type === 'resume' ? acceptResumeReceipt : null,
                                  matchesSubmittedBootstrap, boot.type === 'resume' ? 30_000 : null,
                                  why => { sendRefusal = why; },
                                  currentCoreMention(), boot.type === 'resume'
                                    ? clickedAt => sentRequestSince(clickedAt, sendEpoch) : null,
                                  false, reportingBootstrap, boot.model?.startsWith('cos-row-') ? bootstrapPicker.current : null))) {
      // Only our final synchronous picker fence can produce this reason. No native click
      // happened: retire exactly our draft, and let an armed continuation retry normally.
      if (sendRefusal === 'model-unconfirmed') {
        await bootstrapDraft.clear();
        if (boot.type === 'resume') {
          continuationJournalPending = false;
          await ask({ type: 'compact', token: resumeMarker[2], commandId: boot.id, client: RUN_ID, destinationLost: true });
        } else await fail(t('content_bootstrap_model_unavailable',
          'The requested model or reasoning is unavailable or could not be confirmed in ChatGPT'));
        return;
      }
      // Once send() was invoked, a missing/cleared draft cannot prove that no click
      // happened. Only the exact pre-click check above may release the dispatch.
      if (boot.type === 'resume') {
        // Retain the armed ticket and journal gate for exact marker reconciliation; never
        // replay an ambiguous click or let ordinary events create its shadow session.
        return;
      }
      // The command fails either way; that is what keeps a possible click from being replayed.
      // The draft is a separate matter: left in the box it read as a message the user still had
      // to send (#864). Clear only our own unchanged text; anything the user typed stays.
      await bootstrapDraft.clear();
      const notAccepted = t('content_bootstrap_send_not_accepted', 'ChatGPT did not accept the bootstrap send');
      // Refusals decided before the native Send click: nothing reached ChatGPT (#1086).
      if (revivalBecameBusy) sendRefusal = 'page-busy';
      const beforeSend = ['draft-changed', 'page-busy', 'mention-changed', 'send-not-ready'].includes(sendRefusal);
      return void (await fail(sendRefusal ? `${notAccepted} (${sendRefusal})` : notAccepted, beforeSend ? 'transient' : undefined));
    }
    agent = boot.agent || null;
    agentCommandId = agent && typeof boot.id === 'string' ? boot.id : null;

    // A revival already names and repeatedly proved the exact conversation before the send.
    // Once ChatGPT accepts that user message there is nothing left to discover, and waiting on
    // a 500 ms timer creates a duplicate-delivery window in background tabs: the page can reload
    // or be suspended after the send but before the ACK, causing the app to roll the worker back
    // asleep and type the same prime instruction again on the next wake. Report the irreversible
    // send immediately with the already-proven target. Fresh worker/resume commands still need
    // the loop below because ChatGPT has not assigned their new conversation id yet.
    if (target) {
      const acknowledged = await ask({ type: 'ack', id: boot.id, status: 'sent', conversationId: target, agent, client: RUN_ID });
      await publishBootstrapSelection(target);
      await clearAcknowledgedBootstrap(acknowledged);
      return;
    }

    // A fresh worker must publish its binding before its tools can use the family.
    // The old first 500ms sleep could be throttled even when the native receipt was
    // already present. Reuse the receipt observer and the same 40s ceiling instead.
    // The route and exact submitted user row must agree for workers as for resumes;
    // a missing receipt is still ambiguous and cannot report a successful binding.
    const earlyResume = boot.type === 'resume' ? bootstrapConversation() : null;
    // Keep an already proved receipt's Goal recovery hint even if reporting expires here.
    if (earlyResume) rememberResumeGoalPending(earlyResume, boot.id);
    let found = earlyResume;
    while (!found && reportingBootstrap()) {
      found = await waitPageView(bootstrapConversation, reportingBootstrap,
        boot.type === 'worker' ? 40000 : Math.min(40000, commandWaitMs(40000, 2_000)));
      if (boot.type !== 'worker' || !alive || Date.now() >= reportBy) break;
    }
    if (!found || !reportingBootstrap()) return;
    if (boot.type === 'resume') {
      if (!earlyResume) rememberResumeGoalPending(found, boot.id);
      // Commit the exact native receipt before the ACK so the first tools and journal can
      // use the transferred session. The ACK remains the fallback if /compact is delayed.
      const current = () => reportingBootstrap() && CLF_DOM.conversationId() === found &&
        acceptedBootstrap?.conversationId === found && acceptedBootstrap.epoch === epoch;
      if (current()) {
        let deadline;
        const waitForCheckpoint = new Promise(resolve => {
          deadline = setTimeout(() => {
            console.info('[CoS] Resume checkpoint still pending after 2 s; sending the command ACK.');
            resolve(null);
          }, 2_000);
        });
        const checkpoint = await Promise.race([
          ask({
            type: 'compact',
            conversationId: found,
            token: resumeMarker[2],
            destinationMessageId: acceptedBootstrap.messageId
          }, current),
          waitForCheckpoint
        ]).finally(() => clearTimeout(deadline));
        if (!alive || CLF_DOM.conversationId() !== found) return;
        if (current() && checkpoint?.ok === true && checkpoint.data?.committed === true &&
            checkpoint.data.conversationId === found) releaseContinuationJournal();
      }
    }
    const report = { type: 'ack', id: boot.id, status: 'sent', conversationId: found, agent, client: RUN_ID };
    let acknowledged = await ask(report);
    // No answer means the extension's worker did not take it (stopped or restarting), not a refusal:
    // nothing reached its durable outbox, so the report is sent again. A duplicate is harmless; both
    // the outbox and the app keep one answer per command.
    for (let wait = 2_000; !acknowledged && boot.type === 'worker' && alive && reportingBootstrap() && Date.now() < reportBy;
      wait = Math.min(wait * 2, 30_000)) {
      await new Promise(resolve => setTimeout(resolve, wait));
      acknowledged = await ask(report);
    }
    await publishBootstrapSelection(found);
    await clearAcknowledgedBootstrap(acknowledged);
    } finally { bootstrapDraft.dispose(); }
  }

  // ----------------------------------------------------------------- start

  /** How long a held turn must keep showing nothing before the app's Stop ends it here. */
  const UNSEEN_STOP_SETTLE_MS = 3_000;

  const noteStopClick = (event) => {
    const stop = CLF_DOM.stopButton();
    if (!event.isTrusted || !stop || !(event.target instanceof Node) || !stop.contains(event.target) || stopRequestedAt) return;
    // A click is intent. It neither confirms provider cancellation nor makes a
    // programmatic CoS/recovery click a human action. Keep observing the turn.
    stopRequestedAt = Date.now();
  };
  listen(document, 'click', noteStopClick, true);

  const notePageHide = (event) => {
    // Hand over anything still queued before this script stops existing. The worker
    // outlives the page, so this is the last chance for these observations to survive.
    void flush();
    // `persisted` means the page went into the back/forward cache: it is frozen, not
    // gone, and the same script resumes on pageshow. Reporting that as a close ended the
    // session and the next observation reopened it, which is where the flood of
    // "session … reopened" came from — several tabs each cycling with nothing changed.
    if (event.persisted) return;
    // Conversation lifetime is owned by the service worker's tab tracking. A document
    // pagehide also happens on reload, so closing here corrupts live turn identity.
  };
  listen(window, 'pagehide', notePageHide);

  function every(ms, fn) {
    // Periodic loops belong to the live page: the harness drives every behaviour through the
    // hook, and a loop that ticked there could pass a case by accident on a stray tick.
    if (TEST_MODE) return;
    const tick = () => {
      if (!recorderHandle.healthy()) return;
      try {
        const result = fn();
        if (result && typeof result.catch === 'function') result.catch(() => undefined);
      } catch {
        // One bad tick must never stop the loop.
      }
      later(tick, ms);
    };
    later(tick, ms);
  }

  /**
   * Presses ChatGPT's own Retry when a conversation route shows its "could not be loaded"
   * surface instead of the chat. Seen live after a reload that landed mid-turn: the model went
   * on calling tools server-side while this page showed nothing, so the turn could never be
   * seen to end. The surface must hold for LOAD_FAILURE_SETTLE_MS first — the shell passes
   * through empty states while it mounts — and later presses back off to once a minute, and stay
   * there: measured the same day, presses in the first half-minute after a reload could fail while
   * a press a minute later restored the chat, so a schedule that gave up after a few minutes left
   * the tab dead. One press of the page's own Retry a minute costs one request.
   */
  const LOAD_FAILURE_SETTLE_MS = 5_000;
  const LOAD_FAILURE_BACKOFF_MS = [0, 15_000, 30_000, 60_000];
  /*
   * Once ChatGPT has said it is limiting this history, a press a minute is what keeps the limit
   * alive: measured 2026-10-11, each press after Retry-After drew another 429 with a longer
   * Retry-After (11 s → 47 s) and the chat stayed unreadable for half an hour. The first press
   * still comes when ChatGPT said it may; the ones after it back off further, to one every 15
   * minutes, and still never stop. A limit that outlasts that grows to 30 and then 60 minutes,
   * the same steps as the app's own hold (bridge.ts PROVIDER_HISTORY_STREAK_HOLDS_MS).
   */
  const LOAD_FAILURE_LIMITED_BACKOFF_MS = [0, 120_000, 240_000, 480_000, 900_000, 1_800_000, 3_600_000];
  /*
   * The step reached survives a reload of the same chat in this tab. The app reloads a limited
   * chat after each of its holds, and a fresh page used to start again at the first step: every
   * reload came with presses after 0, 2 and 4 minutes, 23 rounds in 8.5 hours (#1882,
   * 2026-11-05). A step older than the longest one plus a quarter hour is forgotten, the same
   * quiet period after which the app starts its own count over.
   */
  const LOAD_FAILURE_LIMITED_STORAGE = 'clf-history-limit-v1';
  const LOAD_FAILURE_LIMITED_MEMORY_MS = 3_600_000 + 15 * 60_000;
  let loadFailureSince = 0;
  let loadFailureRetries = 0;
  let loadFailureLimited = false;
  let loadFailureRoute = null;
  let loadFailureToldAt = 0;
  let loadFailureStored = false;
  let loadFailureLastPress = 0;
  /** How long the app's word holds without a newer activity reply. */
  const APP_HISTORY_RETRY_FRESH_MS = 2 * 60_000;
  /** How long a newly shown chat waits for the app's first answer before the page's own rule applies. */
  const APP_HISTORY_FIRST_ANSWER_MS = 60_000;
  let historyRouteSince = 0;
  let historyRetryHeldToldAt = 0;
  /** The last case said for a press without a fresh word, and the presses of it since the line (#2364). */
  let historyRetryUnwordedCase = '';
  let historyRetryUnwordedPresses = 0;
  /** At most one app log line per this many presses of the same case. */
  const HISTORY_RETRY_UNWORDED_EVERY = 5;
  /**
   * ChatGPT's Retry on a history that could not load is pressed only while the app still owes this
   * chat work, and never before the app's own hold for it ends (#2076): each press is another history
   * request, and an idle chat leaves Retry to the person.
   */
  /**
   * A press the app did not vouch for (#2364): its word on this chat is stale, missing, or could not be fetched.
   * The press itself is the page's deliberate fallback (#2076) and is unchanged; this only says which case it was,
   * once per change of case and then once per five presses, so a once-a-minute loop stays one quiet line.
   * `ageSec` is the age of the app's last word on this chat, or of the chat on this page when it gave none.
   */
  function sayRetryWithoutWord(route, now, fresh) {
    if (fresh) {
      historyRetryUnwordedCase = '';
      historyRetryUnwordedPresses = 0;
      return;
    }
    const word = appHistoryRetry && appHistoryRetry.conversationId === route ? appHistoryRetry : null;
    const basis = appHistoryAnsweredFor !== route ? 'no-reply'
      : appHistoryPullFailedFor === route ? 'pull-failed'
      : word ? 'stale' : 'no-word';
    historyRetryUnwordedPresses = basis === historyRetryUnwordedCase ? historyRetryUnwordedPresses + 1 : 1;
    historyRetryUnwordedCase = basis;
    if ((historyRetryUnwordedPresses - 1) % HISTORY_RETRY_UNWORDED_EVERY !== 0) return;
    const since = word ? word.at : historyRouteSince;
    void ask({ type: 'page_note', note: 'history-retry', basis, ageSec: Math.max(0, Math.floor((now - since) / 1000)), conversationId: route })
      .catch(() => undefined);
  }
  function appAllowsHistoryRetry(route, now) {
    const word = appHistoryRetry;
    // Until the app has answered for this chat once, wait (at most a minute); an app that answers
    // without the word is an older one, and the page's own rule applies (CodeRabbit on #2080).
    const unanswered = appHistoryAnsweredFor !== route && now - historyRouteSince < APP_HISTORY_FIRST_ANSWER_MS;
    const applies = word && word.conversationId === route && now - word.at <= APP_HISTORY_RETRY_FRESH_MS;
    const why = unanswered ? 'waiting for the app\'s first answer about this chat'
      // A Stop since the app's last word revokes it: a newer answer is needed (CodeRabbit on #2080).
      : applies && stopRequestedAt && word.at <= stopRequestedAt ? 'Stop was pressed; waiting for the app\'s next answer'
      : !applies ? ''
      : word.until > now ? 'the app holds this chat\'s history until its wait ends'
      : !word.wanted ? 'this chat has no work waiting, so Retry is left to you' : '';
    if (!why) {
      sayRetryWithoutWord(route, now, applies);
      return true;
    }
    if (now - historyRetryHeldToldAt >= 60_000) {
      historyRetryHeldToldAt = now;
      console.info(`Chat On Steroids: not pressing Retry: ${why}.`);
    }
    return false;
  }
  function restoreLimitedLoadFailure(route, now) {
    try {
      const raw = sessionStorage.getItem(LOAD_FAILURE_LIMITED_STORAGE);
      if (raw === null) return;
      loadFailureStored = true;
      const saved = raw.length <= 512 ? JSON.parse(raw) : null;
      if (saved && typeof saved === 'object' && route && saved.conversationId === route &&
          Number.isInteger(saved.retries) && saved.retries > 0 && saved.retries <= 1000 &&
          Number.isFinite(saved.at) && saved.at <= now && now - saved.at <= LOAD_FAILURE_LIMITED_MEMORY_MS) {
        loadFailureRetries = saved.retries;
        loadFailureLimited = true;
        loadFailureLastPress = saved.at;
      } else if (route) {
        // Another chat's, an expired or a damaged entry: removed, so it cannot come back when the
        // tab returns to its chat later. A page between routes keeps it.
        sessionStorage.removeItem(LOAD_FAILURE_LIMITED_STORAGE);
        loadFailureStored = false;
      }
    } catch {
      // A corrupt or blocked entry costs only the remembered step; the page starts at the first one.
    }
  }
  function rememberLimitedLoadFailure(route, now) {
    try {
      if (loadFailureLimited && route) {
        sessionStorage.setItem(LOAD_FAILURE_LIMITED_STORAGE,
          JSON.stringify({ conversationId: route, retries: loadFailureRetries, at: now }));
        loadFailureStored = true;
      } else if (loadFailureStored) {
        sessionStorage.removeItem(LOAD_FAILURE_LIMITED_STORAGE);
        loadFailureStored = false;
      }
    } catch {
      // This document still keeps its own step.
    }
  }
  function recoverConversationLoad(now = Date.now()) {
    const route = CLF_DOM.conversationId();
    if (route !== loadFailureRoute) {
      loadFailureRoute = route;
      loadFailureToldAt = 0;
      loadFailureSince = 0;
      loadFailureRetries = 0;
      loadFailureLimited = false;
      loadFailureLastPress = 0;
      historyRouteSince = now;
      historyRetryUnwordedCase = '';
      historyRetryUnwordedPresses = 0;
      restoreLimitedLoadFailure(route, now);
    }
    // The provider has already told this exact history read when it may be tried again.
    // Do not spend the page's own Retry button inside that window: each click is another
    // history request and can extend the throttle. Once Retry-After expires, the
    // established settle/backoff logic below resumes unchanged.
    if (pendingHistoryRateLimit?.conversationId === route) {
      loadFailureLimited = true;
      if (pendingHistoryRateLimit.retryAt > now) return false;
      pendingHistoryRateLimit = null;
    }
    const retry = CLF_DOM.conversationLoadFailure ? CLF_DOM.conversationLoadFailure() : null;
    if (!retry) {
      loadFailureSince = 0;
      if (CLF_DOM.turns().length) {
        loadFailureRetries = 0;
        loadFailureLimited = false;
        if (loadFailureStored) rememberLimitedLoadFailure(route, now);
      }
      return false;
    }
    // Whoever presses Retry here, the tab may leave this chat for ChatGPT's home page. Say so first,
    // so that departure is not taken for the user closing the chat (#1086). At most every 30 s.
    if (route && now - loadFailureToldAt >= 30_000) {
      loadFailureToldAt = now;
      void ask({ type: 'load_failure', conversationId: route }).catch(() => undefined);
    }
    // A page that stayed open on this chat forgets a step whose last press is as old as a stored
    // one would be, and starts over, the same as after a reload.
    if (loadFailureLastPress && now - loadFailureLastPress > LOAD_FAILURE_LIMITED_MEMORY_MS) {
      loadFailureRetries = 0;
      loadFailureLimited = false;
      loadFailureLastPress = 0;
      loadFailureSince = 0;
      rememberLimitedLoadFailure(route, now);
    }
    if (!loadFailureSince) loadFailureSince = now;
    const schedule = loadFailureLimited ? LOAD_FAILURE_LIMITED_BACKOFF_MS : LOAD_FAILURE_BACKOFF_MS;
    const wait = LOAD_FAILURE_SETTLE_MS + schedule[Math.min(loadFailureRetries, schedule.length - 1)];
    if (now - loadFailureSince < wait) return false;
    if (!appAllowsHistoryRetry(route, now)) return false;
    loadFailureRetries++;
    loadFailureSince = now;
    loadFailureLastPress = now;
    if (loadFailureLimited) rememberLimitedLoadFailure(route, now);
    retry.click();
    return true;
  }

  let activityTimer = null;
  let activityWakePending = false;
  let testActivityWake = false;
  const activityWakeEnabled = () => !TEST_MODE || testActivityWake;

  function resetActivityTimer() {
    if (activityTimer !== null) {
      cancelLater(activityTimer);
      activityTimer = null;
    }
  }
  function activityPullDelay(input = {}) {
    const hidden = input.hidden === true;
    if (input.drafting === true || input.presentationPending === true) return LIVE_ACTIVITY_MS;
    if (input.generating === true) return hidden ? ACTIVITY_MS : LIVE_ACTIVITY_MS;
    if (input.active === true) return ACTIVITY_MS;
    return hidden ? HIDDEN_ACTIVITY_MS : IDLE_ACTIVITY_MS;
  }

  function currentActivityPullDelay() {
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    // A standing approval card polls at the active cadence even hidden: an answer given in the app
    // waits for this document's next poll.
    const active = nativeBusy || Boolean(job && job.busy) || pendingTools > 0 || CLF_DOM.approvalWaiting();
    // A goal draft lives entirely on this feed — its streamed text is what the stage panel
    // shows, and the finished message only arrives here — so it polls at the live cadence
    // even in a hidden tab, which is exactly the tab this feature runs in.
    const drafting =
      Boolean(goalDraft) || goalPhase === 'requesting' || goalPhase === 'drafting' || goalPhase === 'retrying';
    return activityPullDelay({
      hidden,
      generating,
      active,
      drafting,
      presentationPending: presentationPending()
    });
  }

  function scheduleActivityPull(delay = 0) {
    if (activityTimer !== null) return;
    activityTimer = later(async () => {
      activityTimer = null;
      if (!recorderHandle.healthy()) return;
      try {
        await pullActivity();
      } catch {
        // The next scheduled pass retries after worker/app recovery.
      }
      // Re-arming is a periodic loop, and periodic loops belong to the live page, exactly as
      // for every(): the harness drives each behaviour through the test hook instead. The
      // harness's setTimeout runs its callback in a microtask, so a loop re-armed there would
      // be an unbroken microtask chain that starves the event loop — the next test then waits
      // forever for a window 'load' event that no macrotask could ever deliver.
      if (!pulling) armNextActivityPull();
    }, Math.max(0, delay));
  }

  function consumePendingActivityWake() {
    if (!activityWakeEnabled() || pulling || !activityWakePending) return false;
    activityWakePending = false;
    resetActivityTimer();
    scheduleActivityPull(0);
    return true;
  }

  function armNextActivityPull() {
    if (!activityWakeEnabled()) return;
    if (consumePendingActivityWake()) return;
    scheduleActivityPull(currentActivityPullDelay());
  }

  function expediteActivityPull() {
    if (!activityWakeEnabled()) return;
    if (pulling) {
      activityWakePending = true;
      return;
    }
    resetActivityTimer();
    scheduleActivityPull(0);
  }

  // Re-attach immediately when React swaps the composer out, rather than up to a second
  // later. Cheap because it does nothing unless our node has actually been detached.
  function watchComposer() {
    try {
      const observer = new MutationObserver(() => {
        // A reloaded extension can have a new isolated world before this old world's
        // next transport/timer notices invalidation. It must not reinsert the controls
        // its successor just removed: two composer observers would fight in microtasks
        // forever, starving the very timer that could otherwise retire the old recorder.
        if (!recorderHandle.healthy()) return;
        if (!control || !control.root.isConnected) injectControl();
        if (stagePanel && !stagePanel.root.isConnected) injectStage();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      rememberCleanup(() => observer.disconnect());
    } catch {
      // The one-second tick is the fallback, and it is enough on its own.
    }
  }

  /** Apply popup changes immediately in every open ChatGPT tab. */
  if (globalThis.chrome && chrome.storage && chrome.storage.onChanged) {
    const storageChanged = (changes, areaName) => {
      if (!alive) return;
      if (areaName !== 'local' || !changes) return;
      let changed = false;
      if (changes[RENDER_STREAM_KEY]) {
        const value = changes[RENDER_STREAM_KEY].newValue;
        RENDER_STREAM = value !== false;
        changed = true;
      }
      if (changes[SHOW_TIMES_KEY]) {
        SHOW_TIMES = changes[SHOW_TIMES_KEY].newValue === true;
        changed = true;
      }
      if (!changed) return;
      renderPreferenceReady = true;
      paint();
      renderStreams();
    };
    chrome.storage.onChanged.addListener(storageChanged);
    if (typeof chrome.storage.onChanged.removeListener === 'function') {
      rememberCleanup(() => chrome.storage.onChanged.removeListener(storageChanged));
    }
  }

  let lastUsageProjection = '';
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || temporaryPlannerPage()) return;
    const data = event.data;
    if (data?.type !== 'cos-resume-request' && data?.type !== 'cos-resume-response') return;
    if (typeof data.id !== 'string' || data.id.length > 100 || typeof data.conversationId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.conversationId)) return;
    if (data.type === 'cos-resume-request') {
      if (!generating || !turnId || stopRequestedAt || data.conversationId !== conversationId ||
          CLF_DOM.conversationId() !== conversationId) return;
      const questionId = latestQuestionId();
      if (!questionId || questionId !== openedUserMessageId) return;
      if (pendingResumes.size >= 16) pendingResumes.delete(pendingResumes.keys().next().value);
      pendingResumes.set(data.id, { conversationId, turnId, epoch, questionId, order: ++resumeOrder });
      return;
    }
    const owner = pendingResumes.get(data.id);
    pendingResumes.delete(data.id);
    if (!owner || owner.conversationId !== data.conversationId ||
        owner.conversationId !== conversationId || CLF_DOM.conversationId() !== conversationId ||
        owner.epoch !== epoch || owner.turnId !== turnId || !generating || stopRequestedAt ||
        owner.questionId !== latestQuestionId()) return;
    if (data.status === 200 && data.streamOpened === true) {
      resumedOrder = Math.max(resumedOrder, owner.order);
      if (streamGone && streamGone.order <= owner.order) streamGone = null;
      return;
    }
    if (data.status !== 404 || owner.order < resumedOrder || currentStreamGone()) return;
    const native = fiberTurnFor(generationTurn());
    if (native?.endMessageId) return;
    streamGone = owner;
    emit({ kind: 'chat_error', turnId, reason: 'stream_gone', recoverable: true,
      text: 'The response stream is unavailable (resume HTTP 404).' });
    // Existing journal/wake/repair owners decide action; the failure neither ends this turn
    // nor renews its activity. A live native stream still vetoes navigation.
    void flush();
  });
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-usage') return;
    const rows = event.data.rows;
    if (!Array.isArray(rows) || rows.length > 80) return;
    const observedAt = event.data.observedAt;
    if (!Number.isFinite(observedAt)) return;
    const encoded = JSON.stringify({ rows, observedAt });
    if (encoded.length > 24000 || encoded === lastUsageProjection) return;
    void ask({ type: 'usage_observation', rows, observedAt }).then((reply) => { if (reply?.ok) lastUsageProjection = encoded; });
  });
  /**
   * A chat ChatGPT says it deleted, read by usage.js from ChatGPT's own `conversation_deleted`
   * answer to its history or send request (2026-10-11). Without it a message into an open deleted
   * chat stayed "Working" until the ten-minute watchdog, and one for a closed tab either waited
   * with no status or failed as an unconfirmed model, because the reopened tab lands on home.
   *
   * Only this document's chats count: its route, its recorded chat, or the chat it was loaded
   * for (content.js can start after ChatGPT has already moved the tab home). The app ends the
   * messages waiting for it; an open turn here ends as failed with the same reason.
   */
  const LOADED_CONVERSATION = (() => {
    try { return CLF_DOM.conversationFromPath(new URL(performance.getEntriesByType('navigation')[0]?.name || location.href).pathname); }
    catch { return null; }
  })();
  /**
   * Ends this document's open turn when its chat is one ChatGPT deleted. The send's answer can
   * arrive before the page shows the question that opens the turn (measured 2026-10-11: 2.8 s
   * earlier), so this runs both when the answer arrives and when a turn opens after it.
   */
  function endDeletedTurn() {
    if (!generating || !turnId || typeof conversationId !== 'string' || !deletedConversations.has(conversationId.toLowerCase())) return;
    emit({ kind: 'chat_error', turnId, recoverable: false, text: CONVERSATION_DELETED });
    finishGeneration(generationTurn(), { outcome: 'failed', detail: CONVERSATION_DELETED });
    void flush();
  }
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-conversation-deleted') return;
    const claimed = typeof event.data.conversationId === 'string' ? event.data.conversationId.toLowerCase() : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(claimed) || deletedConversations.has(claimed)) return;
    const ours = [CLF_DOM.conversationId(), conversationId, OPENED_CONVERSATION, LOADED_CONVERSATION]
      .some(id => typeof id === 'string' && id.toLowerCase() === claimed);
    if (!ours) return;
    if (deletedConversations.size >= 16) deletedConversations.delete(deletedConversations.values().next().value);
    deletedConversations.add(claimed);
    void ask({ type: 'conversation_deleted', conversationId: claimed }).catch(() => undefined);
    endDeletedTurn();
  });
  let pendingHistoryRateLimit = null;
  /** The chat whose history ChatGPT last limited on this page, and when; see closeAnnouncements. */
  let historyLimitSeen = null;
  function publishHistoryRateLimit() {
    const limit = pendingHistoryRateLimit;
    if (!limit || limit.retryAt <= Date.now() || limit.published === limit.retryAt) return;
    if (conversationId !== limit.conversationId || CLF_DOM.conversationId() !== limit.conversationId) return;
    limit.published = limit.retryAt;
    emit({
      kind: 'chat_error',
      text: t('content_history_rate_limited', 'ChatGPT temporarily limited access to this conversation history. Chat On Steroids is pausing automatic recovery until the retry wait ends.'),
      recoverable: false,
      blocking: true,
      retryAt: limit.retryAt
    });
    void flush();
  }
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-history-rate-limit') return;
    const claimed = typeof event.data.conversationId === 'string' ? event.data.conversationId : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claimed) ||
        CLF_DOM.conversationId() !== claimed) return;
    const retryAt = Number(event.data.retryAt), observedAt = Number(event.data.observedAt);
    if (!Number.isFinite(retryAt) || !Number.isFinite(observedAt) || retryAt <= observedAt ||
        retryAt - observedAt > 24 * 60 * 60_000 || retryAt <= Date.now()) return;
    historyLimitSeen = { conversationId: claimed, at: Date.now() };
    if (!pendingHistoryRateLimit || pendingHistoryRateLimit.conversationId !== claimed ||
        retryAt > pendingHistoryRateLimit.retryAt) {
      pendingHistoryRateLimit = { conversationId: claimed, retryAt, observedAt, published: 0 };
    }
    publishHistoryRateLimit();
  });
  function flushStreamRequestOrigins() {
    const route = CLF_DOM.conversationId();
    const pendingEpoch = epoch, calls = [];
    for (const [requestId, pending] of pendingStreamOrigins) {
      // Retired by its exact conversation, not by the document epoch. A new chat started from a
      // tab that showed another chat publishes its request id before it has a /c/ route, and the
      // move from that chat to the new one advances the epoch — which discarded an id naming the
      // new chat exactly and left page-started chats Unattributed (#393, 2026-09-26). A route to
      // any other conversation still retires it, and so does its deadline.
      if (!alive || Date.now() >= pending.deadline || (route && route !== pending.conversationId)) {
        pendingStreamOrigins.delete(requestId);
        continue;
      }
      if (route !== pending.conversationId || conversationId !== route) continue;
      calls.push({ requestId, messageId: null, createTime: pending.observedAt / 1000 });
    }
    const current = () => alive && epoch === pendingEpoch && CLF_DOM.conversationId() === route;
    if (calls.length) void confirmLiveRequestOwners(calls, route, current);
  }
  function confirmStreamRequestOrigin(claimed, requestIds, observedAt) {
    const route = CLF_DOM.conversationId();
    if (route && route !== claimed) return;
    // New chats can receive their stream id before /c/<id>. The existing observer
    // drains a bounded set when that exact route appears; navigation retires it.
    for (const requestId of requestIds) {
      if (requestOwnersConfirmed.get(requestId) === claimed || pendingStreamOrigins.has(requestId)) continue;
      // Sixteen at most. The newest is the turn running now; an old one the app could not place
      // yet (no call under it so far) gives way, instead of the current turn's id being dropped (#1752).
      if (pendingStreamOrigins.size >= 16) pendingStreamOrigins.delete(pendingStreamOrigins.keys().next().value);
      pendingStreamOrigins.set(requestId, { conversationId: claimed, observedAt, epoch, deadline: Date.now() + 15 * 60_000 });
    }
    flushStreamRequestOrigins();
  }
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-send-request') return;
    const at = Date.now();
    const ids = Array.isArray(event.data.messageIds) ? event.data.messageIds : [];
    if (ids.length !== 1 || typeof ids[0] !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ids[0])) return;
    sentRequests.push({ id: ids[0], at, epoch });
    while (sentRequests.length > 8) sentRequests.shift();
    // A Send still waiting on its receipt re-checks now rather than on the next page mutation.
    for (const check of pageViewChecks) void check();
  });
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-send-model') return;
    const model = typeof event.data.model === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(event.data.model) ? event.data.model : null;
    const ids = Array.isArray(event.data.messageIds) ? event.data.messageIds.slice(0, 8) : [];
    if (!model) return;
    for (const id of ids) {
      if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) continue;
      sendModels.delete(id); sendModels.set(id, model);
      if (sendModels.size > 256) sendModels.delete(sendModels.keys().next().value);
      // Only within the conversation it was reported in: a report that arrives after the user
      // moved to another chat must not file the message there.
      const reported = reportedUserMessages.get(id);
      if (reported && reported.model !== model && reported.conversationId === CLF_DOM.conversationId()) {
        reported.model = model;
        emit({ kind: 'user_message', messageId: id, text: reported.text, model,
          ...(reported.createTime ? { time: reported.createTime, authoredTime: true, authoredAt: reported.createTime } : {}) });
      }
    }
  });
  // The app a connector result names, read by usage.js from this chat's response stream (#1305):
  // the first turn of a new chat can show no tool rows to the page at all. Same shape and the same
  // once-per-request rule as the Fiber sightings; only a request id the app served teaches it.
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-app-sighting') return;
    if (temporaryPlannerPage()) return;
    const claimed = typeof event.data.conversationId === 'string' ? event.data.conversationId : '';
    if (!claimed || CLF_DOM.conversationId() !== claimed) return;
    const fresh = [];
    for (const entry of (Array.isArray(event.data.sightings) ? event.data.sightings : []).slice(0, 16)) {
      if (!entry || typeof entry !== 'object') continue;
      const appId = cap(entry.appId, 200), requestId = cap(entry.requestId, 100);
      if (!requestId || !appId || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(appId) || sightingsReported.has(requestId)) continue;
      const linkId = cap(entry.linkId, 200);
      fresh.push({ requestId, appId, linkId: linkId && /^link_[A-Za-z0-9_-]{1,160}$/.test(linkId) ? linkId : null, appName: cap(entry.appName, 200) || null });
    }
    if (!fresh.length) return;
    if (sightingsReported.size > 2000) sightingsReported.clear();
    for (const sighting of fresh) sightingsReported.add(sighting.requestId);
    emit({ kind: 'app_sightings', apps: fresh });
  });
  // #1752 diagnostics: request ids this chat's stream named in fields attribution does not trust,
  // with the field's path, so the app's log says where an id it could not place did appear.
  const requestTracesReported = new Set();
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-request-trace') return;
    if (temporaryPlannerPage()) return;
    const claimed = typeof event.data.conversationId === 'string' ? event.data.conversationId : '';
    if (!claimed || CLF_DOM.conversationId() !== claimed) return;
    const traces = [];
    for (const entry of (Array.isArray(event.data.traces) ? event.data.traces : []).slice(0, 16)) {
      const requestId = cap(entry?.requestId, 100), path = cap(entry?.path, 200);
      if (!requestId || !path || requestTracesReported.has(requestId) || !/^[A-Za-z0-9_./:>*\[\]-]{1,200}$/.test(path) ||
          !/^(?:wfr_[a-zA-Z0-9_-]{1,96}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(requestId)) continue;
      traces.push({ requestId, path });
    }
    // Expendable: while the queue fills (the extension's worker away), history comes first.
    if (!traces.length || queue.length >= 300) return;
    if (requestTracesReported.size > 2000) requestTracesReported.clear();
    for (const trace of traces) requestTracesReported.add(trace.requestId);
    emit({ kind: 'request_trace', traces });
  });
  window.addEventListener('message', (event) => {
    if (!alive || event.source !== window || event.origin !== location.origin || event.data?.type !== 'cos-request-origin') return;
    // A Goal/Loop helper page records nothing (see emit/flush). Its request origins would
    // otherwise open an empty "ChatGPT session" for every temporary decision chat.
    if (temporaryPlannerPage()) return;
    const claimed = typeof event.data.conversationId === 'string' ? event.data.conversationId : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claimed)) return;
    const raw = Array.isArray(event.data.requestIds) ? event.data.requestIds : [];
    if (raw.length === 0 || raw.length > 16) return;
    const requestIds = [...new Set(raw.filter((id) => typeof id === 'string' && /^(?:wfr_[a-zA-Z0-9_-]{1,96}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(id)))];
    if (requestIds.length === 0) return;
    const observedAt = Number.isFinite(event.data.observedAt) ? event.data.observedAt : Date.now();
    confirmStreamRequestOrigin(claimed, requestIds, observedAt);
  });
  window.postMessage({ type: 'cos-usage-request' }, location.origin);
  let desktopDecision = null;
  let desktopDecisionSession = null;
  /**
   * The helper input this tab was opened to answer, kept for the tab's lifetime.
   *
   * The decision itself lives in this script's memory, which a failed decision clears and an
   * extension update or reload replaces. Without it the tab no longer knew it was a helper: it
   * refused every close request, stayed open for good, and the re-injected script recorded it as
   * an ordinary chat in the app (2026-10-02, live). sessionStorage stays with this one tab.
   */
  const SERVED_PLANNER_STORAGE = 'clf-temporary-planner-v1';
  let servedPlanner = null;
  try {
    const stored = JSON.parse(sessionStorage.getItem(SERVED_PLANNER_STORAGE) || 'null');
    if (stored && typeof stored.id === 'string' && typeof stored.owner === 'string' &&
        stored.id && stored.id.length <= 200 && stored.owner.length <= 200) servedPlanner = { id: stored.id, owner: stored.owner };
  } catch {
    // Unreadable storage loses only this hint; the live decision still identifies the helper.
  }
  function rememberServedPlanner(id, owner) {
    if (typeof id !== 'string' || !id || typeof owner !== 'string') return;
    servedPlanner = { id, owner };
    try { sessionStorage.setItem(SERVED_PLANNER_STORAGE, JSON.stringify(servedPlanner)); } catch { /* Memory still holds it. */ }
  }
  let desktopInputBusy = false;
  /**
   * How long an app-owned Send waits for its exact user row after the click. Without a bound,
   * a row the page reads back differently (#821: `&#x20;` for a space) kept this document's
   * input slot for good, and every later message waited for a reload.
   */
  /** How long a linked Project's page may load, from reaching it, before a missing composer counts (#1759). */
  const PROJECT_PAGE_LOAD_MS = 30_000;
  const DESKTOP_RECEIPT_MS = 120_000;
  // The durable claim, never a project path/title guess, fences first tool evidence.
  let desktopProjectInput = null;
  function retireBoundProjectInput(claim, projectBound) {
    if (claim && desktopProjectInput?.id === claim.id && desktopProjectInput?.owner === claim.owner &&
        projectBound === claim.id) desktopProjectInput = null;
  }
  function temporaryPlannerPage() {
    if (!alive || !window.document) return false;
    return new URL(location.href).searchParams.get('temporary-chat') === 'true' &&
      (location.href.includes('cos-input=') || desktopDecisionSession?.temporary === true || desktopDecision?.temporary === true ||
        servedPlanner !== null);
  }
  function desktopDecisionChat() {
    return Boolean((desktopDecisionSession && desktopDecisionSession.conversationId === CLF_DOM.conversationId()) || desktopDecision?.onTarget());
  }
  function publishDesktopDecision(decision) {
    if (desktopDecision !== decision || decision.accepted || decision.publishing || !decision.response || (!decision.conversationId && !decision.temporary) || !alive || epoch !== decision.epoch || CLF_DOM.conversationId() !== decision.conversationId) return;
    decision.publishing = true;
    void ask({ type: 'desktop_input', id: decision.id, owner: decision.owner, lifetime: decision.temporary ? 'temporary-planner' : undefined, response: decision.response }).then((reply) => {
      if (reply?.data?.ok === true && desktopDecision === decision && alive && epoch === decision.epoch && CLF_DOM.conversationId() === decision.conversationId) {
        // Keep the exact receipt if immediate closure was vetoed; maintenance may retire it.
        // Its owner/text proves later safe closure without publishing the answer twice.
        if (decision.temporary) decision.accepted = true;
        else desktopDecision = null;
      }
    }).finally(() => { decision.publishing = false; });
  }
  function completeDesktopDecision() {
    const decision = desktopDecision;
    if (!decision?.messageId || !decision.onTarget() || decision.response || pendingTools > 0 || stopRequestedAt) return;
    const messages = CLF_DOM.messages();
    const userIndex = messages.findLastIndex(message => message.role === 'user');
    const assistant = messages.at(-1);
    // A Temporary Chat helper is opened for this one decision, and its send was confirmed
    // (decision.messageId). Once the answer completes, ChatGPT can redraw the only exchange with no
    // user message at all, on the page and in its page model: 2026-10-02, live, every Goal helper
    // then timed out with its answer on screen. A page holding nothing but one answer turn holds
    // this decision's answer; the exact page-model terminal below still decides that it is done.
    const pageTurns = CLF_DOM.turns();
    const userDropped = decision.temporary && userIndex < 0 && pageTurns.length === 1 && pageTurns[0].role === 'assistant';
    if ((!userDropped && (userIndex < 0 || messages[userIndex].id !== decision.messageId)) || assistant?.role !== 'assistant' ||
        !assistant.id || !assistant.node?.isConnected || isStale(assistant.node) || retiredMessages.has(assistant.id)) return;
    const pageTurn = CLF_DOM.turns().at(-1);
    const nodes = pageTurn?.nodes || (pageTurn?.node ? [pageTurn.node] : []);
    if (pageTurn?.role !== 'assistant' || !nodes.some(node => node.contains(assistant.node))) return;
    // React may replace the section after local turn_end but before canonical final text.
    // The accepted user and its current assistant message survive that remount; a captured
    // section, reusable data-turn-id or previous terminal must never own the helper result.
    const turn = stampedFiberTurn(pageTurn, [...fiberTurns.values()], fiberScanToken);
    // An unanswered call normally means the turn is still working. A collapsed helper page is the
    // exception: ChatGPT drops the tool results of that only exchange together with its user
    // message (2026-10-02, live: a helper that called a tool kept its call "unanswered" next to its
    // final answer, and Goal timed out). Its turn has ended, so the final answer is the decision.
    const callsOpen = (turn?.calls || []).some(call => call.answered !== true);
    if (!turn?.endMessageId || turn.conversationConflict || turn.endMessageId !== assistant.id ||
        (callsOpen && !(userDropped && !CLF_DOM.generating()))) return;
    if (decision.temporary && !userDropped) {
      // Temporary Chat has no /c route, but its canonical messages carry a WEB: thread.
      // Join the final to the accepted user in this same scan instead of comparing that
      // provider identity to the deliberately null route identity.
      const userTurn = CLF_DOM.turns().find(candidate => candidate.role === 'user' &&
        (candidate.nodes || [candidate.node]).some(node => node?.contains(messages[userIndex].node)));
      const user = stampedFiberTurn(userTurn, [...fiberTurns.values()], fiberScanToken);
      if (user) {
        if (user.conversationConflict || user.conversationId !== turn.conversationId ||
            !(user.messages || []).some(message => message.role === 'user' &&
              (message.rawMessageId === decision.messageId || message.messageId === decision.messageId))) return;
      } else if (!acceptedTemporaryDecisionUser(messages[userIndex], decision)) return;
    } else if (turn.conversationId !== decision.conversationId) return;
    const terminal = (turn.messages || []).filter(message => message.role === 'assistant' &&
      (message.rawMessageId === turn.endMessageId || message.messageId === turn.endMessageId));
    if (terminal.length !== 1) return;
    const response = terminal[0].rawText;
    if (typeof response !== 'string' || !response.trim() || response.length > 16000) return;
    decision.response = response;
    publishDesktopDecision(decision);
  }
  function publishDesktopDecisionPartial() {
    const decision = desktopDecision;
    if (!decision || (!decision.conversationId && !decision.temporary) || !decision.onTarget() || decision.partialPublishing) return;
    const users = CLF_DOM.messages().filter(message => message.role === 'user');
    const latest = CLF_DOM.turns().at(-1);
    if (latest?.role !== 'assistant' || !decision.messageId || users.at(-1)?.id !== decision.messageId) return;
    const text = finalAnswerText(latest).slice(-8000);
    if (!text || text === decision.lastPartial) return;
    decision.partialPublishing = true;
    void ask({ type: 'desktop_input', id: decision.id, owner: decision.owner, lifetime: decision.temporary ? 'temporary-planner' : undefined, partial: text }).then(reply => {
      if (reply?.data?.ok === true && desktopDecision === decision && decision.onTarget()) decision.lastPartial = text;
    }).catch(() => undefined).finally(() => { decision.partialPublishing = false; });
  }
  /** Fresh exact terminal proof, shared by stuck-composer recovery and idle-tab retirement. */
  async function confirmedProviderTerminal(recordedFinal = false) {
    const terminal = fiberTerminalMessageId || (recordedFinal ? fiberTurnFor(currentAssistantTurn())?.endMessageId : null);
    const pageTurn = currentAssistantTurn();
    const observedEpoch = epoch;
    const observedConversation = conversationId;
    if (generating || !terminal || !pageTurn) return false;
    const recovered = await refreshFiber({ pageTurnId: pageTurn.id, pageTurn: pageTurn.node || pageTurn.nodes?.[0], terminalProbe: terminal });
    return Boolean(recovered && alive && epoch === observedEpoch && conversationId === observedConversation &&
      CLF_DOM.conversationId() === observedConversation && !generating && pendingTools === 0 &&
      (recordedFinal || fiberTerminalMessageId === terminal) && fiberTurnFor(currentAssistantTurn())?.endMessageId === terminal);
  }

  /** Both final-driven Goal/Loop and unfinished Continue settle the same native control. */
  async function stopAutomationGeneration(safe) {
    if (!safe()) return false;
    recoveryStopping = true;
    try {
      if (CLF_DOM.generating() && !CLF_DOM.stopGeneration(safe)) return false;
      return Boolean(await waitPageView(() => !CLF_DOM.generating(), safe, INTERRUPT_WAIT_MS) && safe());
    } finally { recoveryStopping = false; }
  }

  // Continue may arrive before the browser journal's final reaches the app. Check the
  // exact latest native answer locally as well, even when the composer already says Send.
  async function recoveryPageUnfinished(safe, note = () => undefined) {
    // `note` names the veto for the caller's release report (#820); it never changes the verdict.
    const unsafe = () => { note('lease-lost'); return false; };
    const unreadable = () => { note(safe() ? 'page-unreadable' : 'lease-lost'); return false; };
    if (!safe()) return unsafe();
    const latest = CLF_DOM.turns().at(-1);
    if (latest?.role === 'assistant') {
      if (!await refreshFiber({ pageTurnId: latest.id, pageTurn: latest.node || latest.nodes?.[0] }) || !safe()) return unreadable();
      let current = CLF_DOM.turns().at(-1);
      let native = current?.role === 'assistant' ? fiberTurnFor(current) : null;
      // A successful page-model scan can still omit the latest React turn while a
      // reloaded document is hydrating. Repair that reader join once, then require
      // fresh exact native evidence before allowing either Stop or Send.
      if (!native) {
        const repair = await repairFiberReader();
        if (repair?.ok !== true || !safe()) return unreadable();
        current = CLF_DOM.turns().at(-1);
        if (current?.role !== 'assistant' ||
            !await refreshFiber({ pageTurnId: current.id, pageTurn: current.node || current.nodes?.[0] }) || !safe()) return unreadable();
        current = CLF_DOM.turns().at(-1);
        native = current?.role === 'assistant' ? fiberTurnFor(current) : null;
        if (!native) return unreadable();
      }
      // A known native final vetoes Continue even while delivery to the app is pending.
      if (native?.endMessageId) { note('page-final'); await flush(); return false; }
    }
    const flushed = await flush();
    if (flushed && safe()) return true;
    if (!flushed) note('journal-pending');
    else note('lease-lost');
    return false;
  }

  /**
   * After a reload ChatGPT can put the app's own already-sent automatic message back into the message
   * box, and every repair was then held as if it were the person's draft, for hours (#2074). The app
   * names its own automatic sends in this chat with their ChatGPT message ids. The box is the app's
   * leftover only when the chat's latest user message is one of those exact messages and the box holds
   * exactly its text (line breaks and outer spaces aside, or in ChatGPT's own Markdown-escaped form),
   * with nothing attached. It is removed only while unchanged (captureComposerDraft's lease); anything
   * else stays a draft and holds the repair as before (CodeRabbit on #2079: no whitespace-blind match,
   * and an unsent text or a text without its message proves nothing).
   */
  function clearOwnSentResidue(values) {
    const own = (Array.isArray(values) ? values : []).filter(value => value && typeof value.text === 'string' &&
      value.text.trim() && typeof value.messageId === 'string' && value.messageId).slice(0, 10);
    if (!own.length || desktopInputBusy || CLF_DOM.hasComposerAttachments() || handoffMarked(CLF_DOM.composer())) return false;
    const latest = CLF_DOM.messages().filter(row => row.role === 'user').at(-1);
    const sent = latest?.id ? own.find(value => value.messageId === latest.id) : undefined;
    if (!sent) return false;
    const lines = (value) => String(value || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ')
      .split('\n').map(line => line.trim()).join('\n').replace(/\n{2,}/g, '\n').trim();
    // Read with its line breaks: textContent joins a multiline send's paragraphs into one (CodeRabbit on #2079).
    const shown = CLF_DOM.composerText() || '';
    const shownLines = (CLF_DOM.composerLines ? CLF_DOM.composerLines() : shown) || '';
    const want = lines(sent.text);
    if (lines(shownLines) !== want && lines(unescapeMarkdown(shownLines)) !== want) return false;
    const lease = CLF_DOM.captureComposerDraft(shown);
    try { return lease.withdraw() === true; } finally { lease.dispose(); }
  }

  async function inspectRepairPage(message) {
    const target = conversationId, forEpoch = epoch;
    const current = () => alive && target === message.conversationId && conversationId === target &&
      CLF_DOM.conversationId() === target && epoch === forEpoch;
    // An exact compaction ticket may recover its own busy page. It still cannot
    // discard a draft or cross a new user message while main is granting the claim.
    // The first reason that holds, so the app can log why a repair waits (#820). Order matters
    // only for the message; every one of them keeps the page untouched.
    // A handoff request this app typed does not hold the repair: the attempt it starts replaces it
    // only when it is exactly the instruction, and refuses visibly when the person edited it (#134).
    // Holding here instead left the chat's handoff waiting with nothing on screen (2026-10-10).
    const draft = () => !handoffMarked(CLF_DOM.composer()) &&
      Boolean((CLF_DOM.composerText() || '').trim() || CLF_DOM.hasComposerAttachments());
    const cleared = current() && clearOwnSentResidue(message.ownSent);
    const verdict = (holds, extra) => {
      const why = holds.find(([held]) => held)?.[1];
      return { safe: !why, ...(why ? { why } : {}), ...(cleared ? { cleared: 'own-sent' } : {}), ...extra };
    };
    if (message.draftOnly === true) {
      const questionId = CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id ?? null;
      return verdict([[!current(), 'page-changed'], [desktopInputBusy, 'sending'], [draft(), 'draft'],
        [message.expected && message.expected.questionId !== questionId, 'changed']],
      { revision: turnProgressRevision, turnId, questionId });
    }
    if (!current()) return { safe: false, why: 'page-changed' };
    if (stopRequestedAt) return { safe: false, why: 'stop-requested' };
    const source = currentAssistantTurn();
    if (source) await refreshFiber({ pageTurnId: source.id, pageTurn: source.node || source.nodes?.[0] });
    await flush();
    const questionId = CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id ?? null;
    const expected = message.expected;
    // Which part moved since the first check, and for progress what moved it, so a refused
    // repair can say why instead of only "the page changed" (#1086).
    const changed = !expected ? null : expected.turnId !== turnId ? 'turn' : expected.questionId !== questionId ? 'question'
      : expected.revision !== turnProgressRevision ? 'progress' : null;
    return verdict([[!current(), 'page-changed'], [stopRequestedAt, 'stop-requested'], [pendingTools !== 0, 'tool-running'],
      [desktopInputBusy, 'sending'], [nativeBusy, 'page-busy'], [job?.busy, 'compaction'], [draft(), 'draft'],
      [changed, 'changed']],
    { revision: turnProgressRevision, turnId, questionId,
      ...(changed ? { changed, ...(changed === 'progress' && turnProgressSource ? { progressBy: turnProgressSource } : {}) } : {}) });
  }

  /**
   * Branch in new chat (#482): the input this document made ChatGPT's branch for, and the draft
   * route ChatGPT moved to. Document-local: a reload or another document never inherits it.
   */
  let branchDraft = null;
  const NATIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  /**
   * ChatGPT's move to its branch draft drops this message's `cos-input` marker, which is how the
   * extension knows the tab is the one opened for this message (claim, discard protection, tab
   * group). Put it back without a navigation, as a new chat's home page carries it until Send.
   */
  function markBranchDraft(inputId) {
    const url = new URL(location.href);
    if (url.searchParams.get('cos-input') === inputId && new URLSearchParams(url.hash.slice(1)).get('cos-input') === inputId) return;
    const marker = `cos-input=${encodeURIComponent(inputId)}`;
    history.replaceState(history.state, '', `${location.pathname}?${marker}#${marker}`);
  }
  /**
   * Turns the source chat this tab was opened on into ChatGPT's own branch at the exact reply,
   * before the ordinary new-chat delivery claims, types and sends. Only the tab the app opened for
   * this input (its marker) acts, only on an idle, readable page, and nothing is typed or claimed
   * here: a branch ChatGPT never received a message for stays a local draft in this tab.
   */
  async function prepareBranchPage(message) {
    const branch = message.branch;
    if (!branch || message.conversationId || !NATIVE_ID.test(branch.conversationId || '') || !NATIVE_ID.test(branch.messageId || '')) return false;
    if (branchDraft) {
      const ours = branchDraft.inputId === message.id && location.pathname === branchDraft.path;
      // ChatGPT can rewrite the draft's address once more after moving there, dropping the marker.
      if (ours) markBranchDraft(message.id);
      return ours;
    }
    if (desktopInputBusy || modelCatalogBusy || !alive || goalBusy || job?.busy || stopRequestedAt) return false;
    // ChatGPT's draft of this exact reply, after this document forgot it made it (an extension or
    // page reload). Only the tab elected for this message is offered it; the draft itself proves
    // it continues from that reply.
    if (/^\/c\/local-chatgpt(?::|%3A)/i.test(location.pathname) && !CLF_DOM.conversationId()) {
      const path = location.pathname;
      const onDraft = () => alive && location.pathname === path && !CLF_DOM.conversationId() && !stopRequestedAt;
      desktopInputBusy = true;
      try {
        if (!await waitPageView(() => !CLF_DOM.generating() && CLF_DOM.turns().length > 0, onDraft, 15000) || !onDraft()) return false;
        await refreshFiber();
        const last = CLF_DOM.turns().filter(candidate => candidate.role === 'assistant').at(-1);
        if (!onDraft() || !last || fiberTurnFor(last)?.endMessageId !== branch.messageId || CLF_DOM.turns().at(-1)?.role !== 'assistant') return false;
        branchDraft = { inputId: message.id, path };
        markBranchDraft(message.id);
        return true;
      } finally {
        desktopInputBusy = false;
      }
    }
    const marked = () => {
      const url = new URL(location.href);
      return url.searchParams.get('cos-input') === message.id || new URLSearchParams(url.hash.slice(1)).get('cos-input') === message.id;
    };
    if (CLF_DOM.conversationId() !== branch.conversationId || !marked()) return false;
    const forEpoch = epoch;
    const onSource = () => alive && epoch === forEpoch && CLF_DOM.conversationId() === branch.conversationId && marked() && !stopRequestedAt;
    const report = reason => ask({ type: 'desktop_input', id: message.id, conversationId: branch.conversationId, branchFailed: reason }).catch(() => null);
    desktopInputBusy = true;
    try {
      // The reply's own turn, by its native id: a reply still being written is not a branch point.
      const ready = await waitPageView(() => !CLF_DOM.generating() && pendingTools === 0 && CLF_DOM.turns().length > 0, onSource, 15000);
      if (!ready || !onSource()) return false;
      await refreshFiber();
      if (!onSource()) return false;
      const turn = CLF_DOM.turns().find(candidate => candidate.role === 'assistant' && fiberTurnFor(candidate)?.endMessageId === branch.messageId);
      if (!turn) {
        // Fiber evidence must be readable before the reply can be called missing.
        if (fiberPresent && CLF_DOM.turns().some(candidate => candidate.role === 'assistant' && fiberTurnFor(candidate))) await report('branch_message_missing');
        return false;
      }
      const node = turn.node || turn.nodes?.[0];
      const scope = node?.closest?.('[data-turn-key]') || node;
      const chosen = await CLF_DOM.branchInNewChat(scope, onSource);
      if (chosen !== 'clicked') { if (onSource()) await report('branch_unavailable'); return false; }
      // ChatGPT moves this tab to its local draft of the branch: same history, ending at that reply.
      const drafted = () => alive && /^\/c\/local-chatgpt(?::|%3A)/i.test(location.pathname) && !CLF_DOM.conversationId();
      if (!await waitPageView(drafted, () => alive && !stopRequestedAt, 15000)) { await report('branch_unavailable'); return false; }
      branchDraft = { inputId: message.id, path: location.pathname };
      markBranchDraft(message.id);
      return true;
    } finally {
      desktopInputBusy = false;
    }
  }

  /** Why an edit could not be made on this page, as the chat shows it; nothing was sent. */
  const EDIT_FAILURES = Object.freeze({
    edit_message_missing: () => t('content_edit_message_missing', 'That message is no longer on the ChatGPT page, so it cannot be edited.'),
    edit_unavailable: () => t('content_edit_unavailable', 'ChatGPT did not offer Edit for that message. Open the chat in ChatGPT, then try again.')
  });

  /**
   * Edit & resubmit (#365): resubmits one question of this chat through ChatGPT's own editor.
   *
   * The same claim, authorization and acknowledgement as an ordinary send, with ChatGPT's editor
   * on that question in place of the composer. Its receipt is a new question with this text where
   * the edited one was; the edited one leaves the page. Anything that fails before Send closes the
   * editor, leaving the question as it was.
   */
  // Only a successful native selection yields provider identity. Never infer it from a row key.
  function pickerReceipt(input) {
    let proof;
    return {
      get proof() { return proof; },
      current() {
        if (!input.model?.startsWith('cos-row-')) return true;
        const live = CLF_DOM.visibleModelSelection?.(true, true);
        if (!proof || live?.model !== proof.model || live.reasoningEffort !== proof.effort) return false;
        // Availability can remove the duplicated effort that made a row provider-qualified.
        // Match only the two exact spellings for THIS native row and THIS proved provider.
        const base = proof.row.slice(0, 16), qualified = base + '-' + proof.model;
        return /^cos-row-[0-9a-f]{8}$/.test(base) && (proof.row === base || proof.row === qualified) &&
          (live.pickerRow === base || live.pickerRow === qualified);
      },
      accept(trace) {
        if (input.model?.startsWith('cos-row-') && trace.outcome === 'confirmed' && trace.resolved?.model &&
            (!input.reasoningEffort || input.reasoningEffort === trace.resolved.effort))
          proof = { row: input.model, model: trace.resolved.model, effort: trace.resolved.effort };
      }
    };
  }
  async function acceptEdit(message) {
    const target = message.conversationId;
    const replaced = typeof message.edit?.messageId === 'string' && /^[0-9a-f-]{36}$/i.test(message.edit.messageId) ? message.edit.messageId : null;
    if (!replaced || !target || desktopInputBusy || modelCatalogBusy || !alive || generating || CLF_DOM.generating() || pendingTools > 0 || goalBusy || job?.busy) return false;
    const forEpoch = epoch;
    const onTarget = () => alive && epoch === forEpoch && CLF_DOM.conversationId() === target;
    const idle = () => onTarget() && !generating && !CLF_DOM.generating() && pendingTools === 0;
    if (!idle()) return false;
    desktopInputBusy = true;
    let editor = null;
    let sendAttempted = false;
    try {
      const reply = await ask({ type: 'desktop_input', id: message.id, conversationId: target, requiresAuthorization: true });
      const input = reply?.data?.input;
      if (!input) return false;
      if (!idle()) return false;
      // `detail` is a language-independent code for the app; the error itself is in the page's language.
      const fail = async (error, detail) => {
        const why = deletedConversations.has(target.toLowerCase()) ? CONVERSATION_DELETED : error;
        await ask({ type: 'desktop_input', id: input.id, owner: input.owner, fail: true, error: why, ...(detail && why === error ? { detail } : {}) }); return false;
      };
      if (await chatGptSignedOut()) return fail(t(
        'content_delivery_signed_out',
        'ChatGPT is not signed in in this browser. Sign in to ChatGPT there, then send again.'
      ));
      const limitation = CLF_DOM.errors().find(error => error.blocking === true)?.text;
      if (limitation) return fail(limitation);
      // An edit is answered by the model chosen for the chat's next turn, as ChatGPT does it.
      const choosing = Date.now();
      const receiptModel = pickerReceipt(input);
      if (!(await (input.model?.startsWith('cos-row-') ? CLF_DOM.selectModelSettings(input.model, input.reasoningEffort, idle, receiptModel.accept) : CLF_DOM.selectModelSettings(input.model, input.reasoningEffort, idle)))) {
        // A limit shown meanwhile is the reason, even when its dialog was already closed.
        const limited = CLF_DOM.errors().find(error => error.blocking === true)?.text || CLF_DOM.accessNoticeSince?.(choosing);
        const why = limited ? '' : CLF_DOM.modelSelectionFailure?.();
        return fail(limited || t(
          'content_delivery_model_unconfirmed',
          'Requested model or reasoning could not be confirmed'
        ) + (why ? ` (${why})` : ''), limited ? undefined : 'model-unconfirmed');
      }
      editor = await CLF_DOM.openQuestionEdit(replaced, idle);
      if (editor.failure) { const failure = editor.failure; editor = null; return fail(EDIT_FAILURES[failure]()); }
      let insertionFailure = '';
      if (!editor.write(input.text, reason => { insertionFailure = reason; })) return fail(t(
        'content_delivery_text_not_accepted',
        'ChatGPT did not accept the text$1',
        insertionFailure ? ` (${insertionFailure})` : ''
      ));
      const before = new Set(CLF_DOM.messages().filter(row => row.role === 'user').map(row => row.id));
      const authorized = await ask({ type: 'desktop_input', id: input.id, owner: input.owner, conversationId: target, authorize: true });
      if (authorized?.data?.ok !== true || !idle() || !editor.current()) return false;
      if (!receiptModel.current()) return fail(t('content_delivery_model_unconfirmed',
        'Requested model or reasoning could not be confirmed'), 'model-unconfirmed');
      rememberUserSend(true, { text: input.text, replaces: replaced });
      sendAttempted = true;
      if (!editor.submit()) return fail('Native Send did not take the message.');
      // The receipt: a question this page did not show before, with this text, and the edited one gone.
      const receipt = await waitPageView(() => {
        const users = CLF_DOM.messages().filter(row => row.role === 'user');
        if (users.some(row => row.id === replaced)) return null;
        return users.find(row => !before.has(row.id) && matchesSubmittedBootstrap(row, input.text)) || null;
      }, onTarget, DESKTOP_RECEIPT_MS);
      if (!receipt) return fail('Native Send receipt was not confirmed.');
      let acknowledged = null;
      for (let attempt = 0; attempt < ACK_RETRY_DELAYS_MS.length + 1 && alive; attempt++) {
        if (attempt > 0) await sleep(ACK_RETRY_DELAYS_MS[attempt - 1]);
        acknowledged = await ask({ type: 'desktop_input', id: message.id, conversationId: target, messageId: receipt.id, owner: input.owner, ...(receiptModel.proof && {pickerProof:receiptModel.proof}), ack: true });
        if (acknowledged !== null && acknowledged !== undefined) break;
      }
      return acknowledged?.data?.ok === true;
    } finally {
      // Never sent: close ChatGPT's editor so the question stays as it was.
      if (editor && !sendAttempted) { try { editor.cancel(); } catch { /* A closed editor needs nothing. */ } }
      desktopInputBusy = false;
    }
  }

  async function acceptDesktopInput(message) {
    if (message.edit) return acceptEdit(message);
    if (message.branch && !message.conversationId && !await prepareBranchPage(message)) return false;
    const silencePickup = typeof message.silenceTurnId === 'string';
    let sourceQuiet = silencePickup;
    // Why this page holds the message back, for one app log line a minute (2026-10-30: a queued
    // Continue sat unsent for 17 minutes on a page that looked healthy, and nothing said why).
    // Never for a stopped automatic Continue (the person's own Stop is no hold), and only while this
    // page is still on the message's chat: another chat's state is not this message's reason.
    const held = (reason) => {
      if (message.recovery && stopRequestedAt) return false;
      const chat = message.conversationId || null, heldEpoch = epoch;
      if (!alive || CLF_DOM.conversationId() !== chat) return false;
      // Sent only while this document is still on the same chat and navigation: a registration that
      // is still pending must not let the note go out stamped for a page that moved on (CodeRabbit).
      // A page whose newest question is not the one the Continue answers says which question it read and when
      // this document loaded: a saved copy that stopped following the chat reads an older question after every reload (#2184).
      const newestUser = reason === 'recovery-question-changed'
        ? CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id : undefined;
      void ask({ type: 'page_note', note: 'input-held', reason, inputId: message.id, conversationId: chat,
          ...(typeof newestUser === 'string' && newestUser ? { newestUser, documentSince: Math.floor(performance.timeOrigin) } : {}) },
        () => alive && epoch === heldEpoch && CLF_DOM.conversationId() === chat).catch(() => undefined);
      return false;
    };
    if (desktopInputBusy || modelCatalogBusy || !alive || goalBusy || job?.busy) return false;
    // A turn this page still holds although ChatGPT shows no Stop (its history stopped loading,
    // 2026-10-28) is not "an answer running" on the page: it is said apart.
    if (generating && !message.directTurn && !silencePickup) return held(CLF_DOM.generating() ? 'still-answering' : 'turn-held');
    if (pendingTools > 0 && !message.directTurn) return held('tool-running');
    const target = message.conversationId || null;
    const forEpoch = epoch;
    const sourceTurn = turnId;
    const sourceActivity = turnProgressRevision;
    const sourceUser = CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id;
    let sendAttempted = false;
    const onTarget = () => alive && epoch === forEpoch && CLF_DOM.conversationId() === target &&
      (!message.recovery || sendAttempted || !stopRequestedAt) &&
      (!sourceQuiet || sendAttempted || (turnProgressRevision === sourceActivity && turnId === sourceTurn &&
        CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id === sourceUser)) &&
      // A first turn's question can be missing from the page (#942); its turn id alone names it.
      (!message.directTurn || sendAttempted || ((sourceUser === undefined || CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id === sourceUser) &&
        (!turnId || turnId === sourceTurn)));
    // Which onTarget condition failed, in its order, for the release report (#820). A pickup that
    // kept being withdrawn for 17 minutes could not say whether its page moved or its chat changed (#882).
    const offTarget = () => {
      if (!alive) return 'page-closed';
      if (epoch !== forEpoch || CLF_DOM.conversationId() !== target) return 'left-chat';
      if (message.recovery && !sendAttempted && stopRequestedAt) return 'stop-requested';
      const lastUser = CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id;
      // A question captured before that is no longer on the page is not a new one (CodeRabbit on #1947).
      if ((sourceQuiet || message.directTurn) && !sendAttempted && sourceUser !== undefined && lastUser === undefined) return 'source-question-missing';
      const newUser = !(message.directTurn && sourceUser === undefined) && lastUser !== sourceUser;
      if ((sourceQuiet || message.directTurn) && !sendAttempted && newUser) return 'new-user-message';
      if ((sourceQuiet || message.directTurn) && !sendAttempted && turnId && turnId !== sourceTurn) return 'turn-changed';
      // Named with what moved it: a pickup withdrawn for minutes otherwise cannot say by what (#1586).
      if (sourceQuiet && !sendAttempted && turnProgressRevision !== sourceActivity) {
        return turnProgressSource ? `turn-progressed by ${turnProgressSource}` : 'turn-progressed';
      }
      return 'off-target';
    };
    if (!onTarget()) return false;
    if (message.recovery && !stopRequestedAt && (!sourceUser || sourceUser !== message.recovery.questionId)) {
      return held(sourceUser ? 'recovery-question-changed' : 'recovery-question-unreadable');
    }
    if (message.recovery && stopRequestedAt) return false;
    if (message.recovery) {
      let veto = '';
      if (!await recoveryPageUnfinished(onTarget, why => { veto = why; })) {
        // Never claimed, so no release report follows. A visible native final will not go away,
        // and unsaid it kept the app reloading this chat for hours (2026-10-02): say it once here.
        if (veto === 'page-final' && onTarget()) await ask({ type: 'desktop_input', id: message.id, conversationId: target, recoveryVeto: 'page-final' });
        return veto && veto !== 'page-final' ? held('recovery-not-ready') : false;
      }
    }
    if (silencePickup && CLF_DOM.generating() && !await confirmedProviderTerminal()) {
      if (!onTarget()) return false;
      if (message.recovery?.stop === true) {
        desktopInputBusy = true;
        let input = null;
        try {
          const safe = () => onTarget() && !stopRequestedAt && pendingTools === 0 &&
            CLF_DOM.composerVisible() && !(CLF_DOM.composerText() || '').trim() &&
            !CLF_DOM.hasComposerAttachments() && !CLF_DOM.errors().some(error => error.blocking === true);
          if (!safe()) return false;
          // Flush newly visible native progress before requesting destructive
          // authority. The captured revision also fences changes during the claim.
          const sourcePage = currentAssistantTurn();
          if (sourcePage) await refreshFiber({ pageTurnId: sourcePage.id, pageTurn: sourcePage.node || sourcePage.nodes?.[0] });
          await flush();
          if (!safe()) return false;
          const claim = await ask({ type: 'desktop_input', id: message.id, conversationId: target, requiresAuthorization: true });
          input = claim?.data?.input;
          if (!input?.recovery || !safe()) return false;
          const permit = await ask({ type: 'desktop_input', id: input.id, owner: input.owner, conversationId: target, recoveryAction: 'stop' });
          if (permit?.data?.ok !== true || !safe() || !await recoveryPageUnfinished(safe) || !safe()) return false;
          if (!await stopAutomationGeneration(safe)) return false;
          if (generating) finishGeneration(currentAssistantTurn(), {
            outcome: 'interrupted',
            detail: t('content_turn_auto_continue_stopped', 'Automatic Continue stopped an unchanged silent turn.')
          }, false);
          await flush();
          if (!safe()) return false;
          const stopped = await ask({ type: 'desktop_input', id: input.id, owner: input.owner, conversationId: target, recoveryAction: 'stopped' });
          if (stopped?.data?.ok !== true || !safe()) return false;
        } finally {
          recoveryStopping = false;
          desktopInputBusy = false;
        }
      } else {
        await ask({ type: 'desktop_input', id: message.id, conversationId: target, silenceBusyTurnId: message.silenceTurnId });
        return false;
      }
    }
    // The running turn is named by the page's own turn id. Its question is usually shown too, but
    // not in the first turn of a chat the app opened (#942, live 2026-10-15), and refusing there
    // left every automatic continue of a new chat unsent.
    if (message.directTurn && (!target || ((generating || CLF_DOM.generating()) &&
        (!sourceTurn || sourceTurn !== message.directTurn.id)))) return false;
    // A new chat of a project with a native ChatGPT Project is typed only on that Project's own
    // page, never at the root; ChatGPT may rewrite that route, so its marker can be in the hash.
    const project = typeof message.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(message.project) ? message.project : null;
    const freshMarker = () => {
      const url = new URL(location.href);
      return url.searchParams.get('cos-input') === message.id || new URLSearchParams(url.hash.slice(1)).get('cos-input') === message.id;
    };
    // A branch's fresh page is the draft this document made for it, already holding the history.
    const ownsBranchDraft = () => !!message.branch && branchDraft?.inputId === message.id && location.pathname === branchDraft.path;
    const ownsFreshPage = () => !target && onTarget() && (ownsBranchDraft() || (!message.branch &&
      (project ? CLF_DOM.projectHomeId() === project : location.pathname === '/') &&
      (project ? freshMarker() : new URL(location.href).searchParams.get('cos-input') === message.id) && !CLF_DOM.turns().length));
    if (!target && !ownsFreshPage()) return false;
    // A linked Project ChatGPT no longer has (#1759). ChatGPT used to send its page home, which the
    // extension reports; since October 2026 the page stays on "loading", with no composer, for good.
    // Gone only when the page has had its time and the open Projects list does not name it.
    if (!target && project && CLF_DOM.projectHomeId() === project && !CLF_DOM.composerVisible() &&
        routeAge() >= PROJECT_PAGE_LOAD_MS && CLF_DOM.sidebarListsProject(project) === false) {
      await ask({ type: 'project_unavailable', id: message.id, project });
      return false;
    }
    desktopInputBusy = true;
    let decision = null;
    let sent = false;
    let draft = null;
    let withdrawableRecoveryDraft = false;
    let claimedSilence = null;
    // The first reason this attempt ended before Send, reported with its release (#820).
    let withdrawReason = null;
    const noteWithdraw = (why) => { withdrawReason ??= why; };
    const withdrawWhy = (why) => noteWithdraw(why === 'lease-lost' && !onTarget() ? offTarget() : why);
    const writableComposer = () => CLF_DOM.composerVisible() && CLF_DOM.composerWritable() && CLF_DOM.composer();
    try {
      // Registration may precede React mounting the composer. Observe that same document
      // instead of rejecting the offer and waiting for Chrome's next 30-second alarm.
      // A canonical final can also precede Stop -> Send by a normal render frame.
      // That transition belongs to this same readiness wait, not broken-page recovery.
      // Settings/plan dialogs retain the editor behind aria-hidden/inert. Claiming
      // that editor turns ordinary page unavailability into a false model failure.
      // Keep the input queued until this same document exposes its composer again.
      // An announcement is not a dialog the person is using: close it so the message is not held behind it.
      if (!writableComposer()) await closeAnnouncements(onTarget);
      const composer = await waitPageView(() => (message.directTurn || !CLF_DOM.generating()) &&
        (message.directTurn ? CLF_DOM.composerVisible() && CLF_DOM.composer() : writableComposer()),
        () => onTarget() && (message.directTurn || ((silencePickup || !generating) && pendingTools === 0)), 15000);
      if (!composer && onTarget() && CLF_DOM.generating() && await confirmedProviderTerminal() && onTarget() && CLF_DOM.generating()) {
        // Only after readiness expires, re-prove the exact terminal: a Retry or
        // new user turn must never become authority to reload the page.
        emit({
          kind: 'chat_error',
          turnId,
          recoverable: true,
          text: t(
            'content_delivery_composer_stuck',
            'ChatGPT finished its answer but its composer is still stuck on Stop. Recovering this page before delivering the queued message.'
          )
        });
        await flush();
        return false; // No claim, insertion or Send: queued input survives recovery.
      }
      const stillAnswering = !message.directTurn && ((!silencePickup && generating) || CLF_DOM.generating());
      if (!composer || !onTarget() || stillAnswering || !CLF_DOM.composerVisible()) {
        // Say why this page held the message back. On 2026-10-30 a queued Continue sat unsent for 17
        // minutes on a page that looked healthy, and nothing anywhere said why.
        // page-moved is said only while the tab is still on this chat (a reload or a new turn moved
        // it on); a tab now on another chat stays silent, as does a stopped automatic Continue.
        // A new question or progress on this chat is not the tab leaving it (CodeRabbit on #1947).
        const moved = !onTarget() ? offTarget() : null;
        const reason = moved ? (moved === 'source-question-missing' ? 'question-gone'
          : ['new-user-message', 'turn-changed'].includes(moved) || moved.startsWith('turn-progressed') ? 'chat-moved-on' : 'page-moved')
          : stillAnswering ? (CLF_DOM.generating() ? 'still-answering' : 'turn-held')
          : pendingTools > 0 && !message.directTurn ? 'tool-running' : !CLF_DOM.composer() ? 'no-composer' : 'composer-hidden';
        return held(reason);
      }
      const reply = await ask({ type: 'desktop_input', id: message.id, conversationId: target, requiresAuthorization: true,
        ...(project ? { project: CLF_DOM.projectHomeId() } : {}) });
      const input = reply?.data?.input;
      // Texts the app put into this chat that never reached Send (#1922): exactly one of them in the composer
      // is the app's own leftover, not the person's draft, and this message replaces it.
      const ownUnsent = (Array.isArray(reply?.data?.ownUnsent) ? reply.data.ownUnsent : [])
        .filter(value => typeof value === 'string' && value.trim()).slice(0, 5).map(sendText);
      if (input?.silenceBoundary || input?.completedTurnId) { claimedSilence = input; sourceQuiet = true; }
      if (!input) return false;
      if (!onTarget()) { noteWithdraw(offTarget()); return false; }
      withdrawableRecoveryDraft = Boolean(input.recovery) && !(input.images || []).length && !(input.attachments || []).length;
      // A chat ChatGPT deleted fails every check after it (its tab moves home); say why instead.
      const fail = async (error, detail) => {
        const why = target && deletedConversations.has(target.toLowerCase()) ? CONVERSATION_DELETED : error;
        await ask({ type: 'desktop_input', id: input.id, owner: input.owner, fail: true, error: why, ...(detail && why === error ? { detail } : {}) }); return false;
      };
      // ChatGPT restores its shared home draft even in a newly opened input tab.
      // This exact claimed bootstrap owns replacement text; existing chats and
      // attachment drafts remain protected. Re-evaluate after model selection,
      // since React can hydrate that autosaved text while the picker is open.
      /*
       * The one draft this may overwrite is its own.
       *
       * Refusing to clobber typing is right, but the guard could not tell the user's draft from the
       * residue of a previous attempt by this same delivery: insert the text, fail to press Send,
       * release the claim — and from then on the composer holds exactly what the next attempt would
       * type, so every attempt refuses. Measured on 2026-09-26: a recovery ticket claimed 181 times
       * against its own 352 characters, alternating `After-turn pickup was withdrawn before Send.`
       * and this refusal, for thirteen hours. Its original Send failed because the send control was
       * unfindable on the new composer shell; the deadlock outlived that cause by a whole day.
       *
       * Byte-identical text is not a draft to protect — inserting would produce it again. Compared
       * with the same `sendText` normaliser the pre-Send check below uses, so the two agree on what
       * "the same message" means. Attachments still block regardless: an attachment draft is not
       * something this delivery could have produced.
       */
      // A signed-out ChatGPT still offers a composer and answers in an anonymous chat that is never
      // saved, so the app's message would leave the account and never get a receipt (2.1.41 pass:
      // the built-in browser opened signed out). Only ChatGPT's own "no account" answer stops it;
      // an unreadable session is not evidence and keeps today's behavior.
      if (await chatGptSignedOut()) return fail(t(
        'content_delivery_signed_out',
        'ChatGPT is not signed in in this browser. Sign in to ChatGPT there, then send again.'
      ));
      const ownResidue = sendText(CLF_DOM.composerText(composer)) === sendText(input.text);
      // ChatGPT can keep inserted text with its Markdown escaped; either form is the same leftover.
      const ownLeftover = () => {
        const shown = CLF_DOM.composerText() || '';
        return ownUnsent.includes(sendText(shown)) || ownUnsent.includes(sendText(unescapeMarkdown(shown)));
      };
      const leftover = !ownResidue && ownLeftover();
      const draftText = !ownsFreshPage() && CLF_DOM.composerText(composer).trim() && !ownResidue && !leftover;
      const draftAttachments = CLF_DOM.hasComposerAttachments();
      if (draftText || draftAttachments) return fail(t(
        'content_delivery_existing_draft',
        'ChatGPT already contains an unsent draft. Send or clear that draft in this browser before trying again.'
      ),
      // The app logs this code beside the refusal (#2391, #2409): the words are the same for all of these.
      // An attachment wins; for text, `no-leftovers` means the app listed no earlier text of its own to
      // compare with, so a stale leftover of the app cannot be told from a person's draft. Never the text.
      draftAttachments ? 'draft-attachments' : ownUnsent.length ? 'draft-text' : 'draft-text-no-leftovers');
      if (message.directTurn) {
        // The offer only wakes this document. The just-committed outbox claim names the exact turn
        // this message is for; a changed turn or a lost claim forbids sending it into another one.
        // ChatGPT takes a message while it works and folds it into the running turn, a call still
        // running included (measured 2026-10-09, #1231), so nothing is stopped first.
        if (input.directTurn?.id !== message.directTurn.id) return fail(t(
          'content_delivery_turn_changed',
          'The turn changed before direct delivery.'
        ));
        await flush();
        if (!onTarget()) return fail(t(
          'content_delivery_chat_changed',
          'The chat changed before direct delivery.'
        ));
      }
      // A message for the running turn keeps that turn's model: the picker belongs to the next turn.
      const intoRunningTurn = () => !!message.directTurn && CLF_DOM.generating();
      const temporary = input.lifetime === 'temporary-planner';
      // On the newer shell an empty temporary chat is proven only by the page-model stamp, and
      // nothing else scans a document with no conversation yet: ask for one before judging.
      const temporaryProven = async () => { await askFiber(); return CLF_DOM.temporaryChatReady(); };
      if (temporary && temporaryPlannerPage() && !(await temporaryProven())) {
        CLF_DOM.confirmTemporaryChatIntroduction();
        await waitPageView(temporaryProven, onTarget, 3000);
      }
      if (temporary && (!temporaryPlannerPage() || !CLF_DOM.temporaryChatReady())) return fail(t(
        'content_delivery_temporary_chat_unconfirmed',
        'Temporary Chat was not confirmed. Open the helper tab and complete its Temporary Chat introduction.'
      ));
      const providerLimitation = () => CLF_DOM.errors().find(error => error.blocking === true)?.text;
      const limitation = providerLimitation();
      if (limitation) return fail(limitation);
      const choosing = Date.now();
      let selectionCatalog;
      let selectionCatalogStatus = 'passive';
      // Fresh-page ownership was established before the claim. Native composer
      // hydration can create a local turn shell while selecting or typing; that
      // shell is not navigation away from the claimed opening. Keep checking the
      // exact marker and document lifetime, not the absence of all turn nodes.
      const catalogPageCurrent = () => onTarget() && freshMarker() &&
        (project ? CLF_DOM.projectHomeId() === project : location.pathname === '/');
      const collectSelectionCatalog = reply?.data?.collectSelectionCatalog === true && !target && !message.branch && !temporary &&
        !input.recovery && input.purpose !== 'decision' && catalogPageCurrent();
      const collectCatalog = models => { if (catalogPageCurrent()) selectionCatalog = catalogForDesktop(models, reply?.data?.catalogVersion); };
      const receiptModel = pickerReceipt(input);
      const selectionDiagnostic = trace => {
        receiptModel.accept(trace);
        if (trace.phase === 'enumerate-version') selectionCatalogStatus = 'incomplete';
        else if (trace.phase === 'open' && selectionCatalogStatus === 'passive') selectionCatalogStatus = 'picker_without_enumeration';
      };
      const useRunningModel = intoRunningTurn();
      if (!useRunningModel && !(await (collectSelectionCatalog
        ? CLF_DOM.selectModelSettings(input.model, input.reasoningEffort, onTarget, selectionDiagnostic, collectCatalog)
        : input.model?.startsWith('cos-row-') ? CLF_DOM.selectModelSettings(input.model, input.reasoningEffort, onTarget, receiptModel.accept) : CLF_DOM.selectModelSettings(input.model, input.reasoningEffort, onTarget)))) {
        // A limit shown meanwhile is the reason, even when its dialog was already closed.
        const limited = providerLimitation() || CLF_DOM.accessNoticeSince?.(choosing);
        const why = limited ? '' : CLF_DOM.modelSelectionFailure?.();
        return fail(limited || t(
          'content_delivery_model_unconfirmed',
          'Requested model or reasoning could not be confirmed'
        ) + (why ? ` (${why})` : ''), limited ? undefined : 'model-unconfirmed');
      }
      // Native picker closure can precede re-enabling the same editor. Wait before
      // its one insertion; a disabled editing host is not a rejected helper prompt.
      if (!await waitPageView(writableComposer, () => onTarget() && (!!message.directTurn || !CLF_DOM.generating()), 15000)) return fail(t(
        'content_delivery_editor_not_writable',
        'The ChatGPT editor did not become writable before sending.'
      ));
      // Same allowance as the draft check above, for the same reason: text this delivery itself left
      // behind is not a composer that "changed". Re-read rather than reusing `ownResidue`, because
      // model selection and the writability wait sit between the two and can replace the editor.
      if (!onTarget() || (CLF_DOM.generating() && !message.directTurn) ||
          (!ownsFreshPage() && (CLF_DOM.composerText() || '').trim() &&
            sendText(CLF_DOM.composerText()) !== sendText(input.text) && !ownLeftover()) ||
          CLF_DOM.hasComposerAttachments()) return fail(t(
        'content_delivery_composer_changed',
        'The ChatGPT composer changed before sending'
      ));
      let insertionFailure = '';
      // The app's own leftover is replaced as a whole, also one ChatGPT restored only during model selection
      // (CodeRabbit on #2028); any other text keeps the usual rule.
      if (!CLF_DOM.insertPrompt(input.text, ownsFreshPage() || ownLeftover(), reason => { insertionFailure = reason; }))
        return fail(t(
          'content_delivery_text_not_accepted',
          'ChatGPT did not accept the text$1',
          insertionFailure ? ` (${insertionFailure})` : ''
        ));
      const sendingTarget = submittedSendLifetime(target, forEpoch);
      draft = CLF_DOM.captureComposerDraft(input.text, () => sendAttempted ? sendingTarget() : onTarget());
      // #744: a recovery's own text survives a composer remount before Send is authorized. The
      // lease may follow it once; after authorization a lost editor stays a failure.
      let authorizing = false;
      // The app's answer to this page's one authorization request, once asked.
      let authorization = null;
      const draftCurrent = () => draft.current() ||
        (withdrawableRecoveryDraft && !authorizing && !sendAttempted && draft.rebind() && draft.current());
      const files = [];
      for (const attachment of input.attachments || []) {
        const parts = [];
        for (let offset = 0; offset < attachment.size; offset += 524288) {
          if (!onTarget()) { noteWithdraw(offTarget()); return false; }
          const response = await ask({ type: 'desktop_input', id: input.id, owner: input.owner, conversationId: target, attachmentId: attachment.id, offset });
          const chunk = response?.data?.chunk;
          if (typeof chunk !== 'string' || chunk.length > 699052) return fail(t(
            'content_delivery_attachment_transfer_failed',
            'Attachment transfer failed. The message was not sent.'
          ));
          const bytes = Uint8Array.from(atob(chunk), char => char.charCodeAt(0));
          if (bytes.length !== Math.min(524288, attachment.size - offset)) return fail(t(
            'content_delivery_attachment_transfer_incomplete',
            'Attachment transfer was incomplete.'
          ));
          parts.push(bytes);
        }
        files.push(new File(parts, attachment.name, { type: attachment.mimeType }));
      }
      let uploadFailure = '';
      if (!(await CLF_DOM.uploadImages(input.images, onTarget, draft, files, reason => { uploadFailure = reason; }))) return fail(t(
        'content_delivery_attachment_upload_unconfirmed',
        'Attachment upload was not confirmed. Check the unsent draft and any file error in ChatGPT before trying again.'
      ), uploadFailure || 'attachment-upload-unconfirmed');
      await Promise.resolve();
      if (!onTarget() || !draftCurrent() || sendText(CLF_DOM.composerText()) !== sendText(input.text)) return fail(t(
        'content_delivery_draft_preserved',
        'The composer changed; your draft was preserved'
      ));
      const previousUserId = CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id;
      rememberUserSend();
      const submittedText = sendText(CLF_DOM.composerText());
      if (input.purpose === 'decision') {
        decision = { id: input.id, owner: input.owner, messageId: null, text: input.text, temporary, onTarget: sendingTarget, conversationId: null, epoch: forEpoch, response: '', publishing: false };
        desktopDecision = decision;
      }
      // The legacy wire field also binds unfiled reserved openings before recorder evidence.
      if (input.opening || input.projectId) desktopProjectInput = { id: input.id, owner: input.owner };
      let receipt = null;
      // This text was inserted by the app, and the newer shell stores inserted text
      // Markdown-escaped — hard breaks as `\<newline>`. Measured 2026-09-26 on a chat started
      // from the app: its first row read back `[[COS_CONTEXT:19956]]\ You are…`, the raw
      // comparison never matched, and that first turn got no ACK, no turn start and no turn end
      // for Goal or Loop to act on. The bootstrap comparison is exact either way (raw, then one
      // unescape); a person's own sends keep the raw comparison in matchesUserSendReceipt.
      // A message into the running turn is sent only with Send. While ChatGPT thinks it offers
      // only Stop; 2.1.39 then stopped the turn for a fresh-turn continue, but a Stop while one of
      // the turn's tool calls runs made the model run that call again (measured 2026-10-18, #1662).
      // The app sends a continue while the call it is due at still waits for its answer; offered
      // no Send, this page sends nothing and the app withdraws it.
      const intoTurn = !!message.directTurn;
      if (intoTurn && input.purpose === 'rotation' && CLF_DOM.generating() &&
          !await waitPageView(() => !!CLF_DOM.sendButton(), onTarget, 3000)) {
        noteWithdraw('no-send');
        // Say so at once: the app holds the due call's answer for this continue, and a later tool
        // result, usually one without Stop, tries again (measured on Loop chats, 2026-10-20).
        await ask({ type: 'desktop_input', id: input.id, owner: input.owner, fail: true,
          error: 'Fresh-turn continue declined: no Send while ChatGPT works.', detail: 'no-send' }).catch(() => undefined);
        return false;
      }
      const scoped = input.model?.startsWith('cos-row-');
      let changedPicker = false;
      const checkPickerBeforeClick = scoped ? () => {
        if (useRunningModel ? !intoRunningTurn() : !receiptModel.current()) {
          changedPicker = true;
          return false;
        }
        sendAttempted = true;
        return true;
      } : null;
      const nativeSend = () => sendSubmittedText(sendingTarget, false, async sendCurrent => {
        // Preserve the outbox's revocable claim until the actual native Send is ready.
        if (input.recovery && !await recoveryPageUnfinished(() => sendCurrent() && onTarget() && draft.current(), withdrawWhy)) return false;
        authorizing = true;
        authorization = ask({ type: 'desktop_input', id: input.id, owner: input.owner, conversationId: target, authorize: true,
          ...(collectSelectionCatalog && catalogPageCurrent() && sendCurrent() && draft.current()
            ? selectionCatalog ? { selectionCatalog } : { selectionCatalogStatus } : {}) });
        const authorized = await authorization;
        if (authorized?.data?.ok !== true) noteWithdraw('app-refused');
        if (!sendCurrent() || authorized?.data?.ok !== true || !onTarget() || !draft.current()) { noteWithdraw(onTarget() ? 'lease-lost' : offTarget()); return false; }
        if (input.recovery && !await recoveryPageUnfinished(() => sendCurrent() && onTarget() && draft.current(), withdrawWhy)) return false;
        if (!scoped) sendAttempted = true;
        return true;
      }, (user, conversation) => {
        if ((!conversation && !temporary) || (target && !onTarget())) return false;
        // Named by the request this Send's own click made (#942): the row may never be readable,
        // but the id is ChatGPT's own for exactly the question that request delivered.
        if (user.sentRequest) {
          if (!conversation || user.id === previousUserId) return false;
          receipt = { conversation, user: { id: user.id } };
          return true;
        }
        const users = CLF_DOM.messages().filter(row => row.role === 'user');
        if ((!target && users.length !== 1) || users.at(-1)?.id !== user.id || user.id === previousUserId || !matchesSubmittedBootstrap(user, submittedText)) return false;
        // Freeze only identity while native Send still holds the proven row. React
        // may replace it before this async operation resumes; do not rediscover it.
        receipt = { conversation, user: { id: user.id } };
        return true;
      }, matchesSubmittedBootstrap, DESKTOP_RECEIPT_MS, noteWithdraw,
      // A person's message asking for a picture goes out without the mention (the app decides:
      // ChatGPT switches its own image tool off for a message that mentions an app).
      input.purpose === 'decision' || (input.coreMention === false && !input.recovery && !agent) ? null
        : input.recovery || agent ? currentCoreMention()
          // Plugins replaces Core only on ordinary prompts, and only this computer's own Plugins app;
          // when that app is not found the message keeps Core rather than going out with no app.
          // `automation` is 'off' on every ordinary message; only Goal and Loop sends are automated.
          : mentionPlugins && !input.finishOwner && input.automation !== 'goal' && input.automation !== 'loop' && input.purpose !== 'rotation'
            ? currentPluginsMention() ?? (mentionCore ? currentCoreMention() : null)
            : mentionCore ? currentCoreMention() : null,
      since => sentRequestSince(since, forEpoch), intoTurn, null, checkPickerBeforeClick);
      // #744: one retry when the editor was replaced before anything asked to send it.
      if (!(await nativeSend()) &&
          !(!authorizing && !sendAttempted && !receipt && !draft.current() && draftCurrent() && await nativeSend())) {
        if (changedPicker) return fail(t('content_delivery_model_unconfirmed',
          'Requested model or reasoning could not be confirmed'), 'model-unconfirmed');
        // Send was clicked, but no row proved it. Say so instead of keeping the claim open: the
        // app retires it as an uncertain send, never a replay, and this document takes the next
        // input. The reason is a fixed code the app recognises (see failBrowserInput).
        if (sendAttempted && !receipt) {
          // Proof that the click did not deliver: ChatGPT left this exact text in its composer and
          // showed no new user message. Clearing that exact draft lets the app send it once more;
          // anything less certain stays an unconfirmed send that is never replayed (#821).
          if (onTarget() && sendText(CLF_DOM.composerText()) === submittedText &&
              CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id === previousUserId) {
            let cleared = false;
            try { cleared = await draft.clear(); } catch { /* An unclearable draft is no proof. */ }
            if (cleared) return fail('Native Send did not take the message.');
          }
          // The app's own automatic continue is never the person's text. A rotation that fired as
          // the model finished collided with the turn's end: nothing was sent, ChatGPT redrew the
          // question, and the continue sat in the composer until the person's next message failed
          // on "an unsent draft" (2.1.40 release round). Still uncertain, so never resent, but an
          // exact copy of it is taken out of the composer.
          if ((input.purpose === 'rotation' || input.recovery) && onTarget() &&
              sendText(CLF_DOM.composerText()) === submittedText) {
            try { await draft.clear(); } catch { /* An unclearable draft stays where it is. */ }
          }
          return fail('Native Send receipt was not confirmed.');
        }
        // Authorized, yet never clicked: ChatGPT drew the editor again while the app answered, as a
        // fresh tab does when it moves to its project route (2.1.45 release round). Nothing went
        // out, but the claim read as a send that may have, so the message was never sent at all.
        // With this exact text taken back out of the composer the app sends it again. Continue and
        // after-turn pickups keep their own withdrawal below. Send can give up before the app
        // answers; its answer comes first, so a report never reaches the app ahead of its own
        // record, and an explicit no needs none. A lost answer may still have been recorded as yes.
        // No user row is compared: a fresh tab draws the chat's earlier questions after Send began.
        // This page never clicked, and withdraw() takes back only the exact text it inserted, never
        // touched by a person; a Send by anyone else would have taken that text or touched it.
        const answer = authorizing ? await Promise.resolve(authorization).catch(() => null) : null;
        if (authorizing && answer?.data?.ok !== false && !sendAttempted && !receipt && !input.recovery && !claimedSilence &&
            onTarget()) {
          let withdrawn = false;
          try { withdrawn = draft.withdraw(); } catch { /* Text not proven ours stays where it is. */ }
          if (withdrawn) return fail('Native Send was withdrawn before its click.');
        }
        return false;
      }
      if (!receipt || !sendingTarget()) return false;
      // Native Send listeners refresh the receipt; pin only that witnessed object.
      const witnessedSendReceipt = userSendReceipt;
      const deliveredConversation = receipt.conversation;
      sent = true;
      if (decision) {
        decision.messageId = receipt.user.id;
        decision.conversationId = deliveredConversation;
        decision.epoch = epoch;
        // The newer shell gives a temporary chat a real /c/<id> route shortly after Send
        // (measured 2026-09-26: `/c/6ab7e420…?temporary-chat=true`). A decision pinned to the
        // route-less page it was sent from then counted as off target for good, so the plan
        // ChatGPT wrote was never collected and the planner timed out. A temporary decision binds
        // once to the first concrete route after its own Send; any later move still leaves it.
        let boundConversation = deliveredConversation;
        decision.onTarget = () => {
          if (!alive || epoch !== decision.epoch) return false;
          const route = CLF_DOM.conversationId();
          if (temporary && boundConversation === null && route) {
            boundConversation = route;
            decision.conversationId = route;
            if (desktopDecisionSession?.temporary) desktopDecisionSession.conversationId = route;
          }
          return route === boundConversation;
        };
        desktopDecisionSession = { conversationId: deliveredConversation, temporary };
        if (temporary) rememberServedPlanner(message.id, input.owner);
        completeDesktopDecision();
      }
      // The claim remains inert if this ACK is lost; no duplicate send after a reload. A lost reply
      // is asked again: the worker journals the receipt by input id, so a repeat is the same ACK.
      // In Firefox the background event page can answer nothing while it restarts, and the row then
      // sat in "browser" for hours with its chat and queue blocked (2026-10-16).
      // The wait between attempts uses this script's own timer: a plain one was never seen to fire
      // in a background Firefox window, so the second attempt never went out.
      let acknowledged = null;
      for (let attempt = 0; attempt < ACK_RETRY_DELAYS_MS.length + 1 && alive; attempt++) {
        if (attempt > 0) await sleep(ACK_RETRY_DELAYS_MS[attempt - 1]);
        acknowledged = await ask({ type: 'desktop_input', id: message.id, conversationId: deliveredConversation, messageId: receipt.user?.id, owner: input.owner, lifetime: input.lifetime, ...(receiptModel.proof && {pickerProof:receiptModel.proof}), ack: true });
        if (acknowledged !== null && acknowledged !== undefined) break;
      }
      const accepted = acknowledged?.data?.ok === true;
      if (accepted && deliveredConversation && receipt.user?.id && sendingTarget() &&
          userSendReceipt === witnessedSendReceipt && witnessedSendReceipt?.text === submittedText &&
          (witnessedSendReceipt.conversationId === target ||
            (!target && witnessedSendReceipt.conversationId === deliveredConversation)) &&
          (witnessedSendReceipt.previousMessageId ?? null) === (previousUserId ?? null)) {
        // No age limit: the checks above prove this is the same live receipt for this send. A
        // background Firefox window stretched Send to the app's acknowledgement past 30 s, the
        // receipt went unaccepted and then expired, and the first turn never opened (2026-10-16).
        witnessedSendReceipt.accepted = { messageId: receipt.user.id, conversationId: deliveredConversation, epoch };
      }
      // Stop/composer-clear may precede the exact user row. This receipt, not that early
      // native acceptance, owns retirement of the still-untouched prepared draft. A
      // rejected/cancelled claim, trusted edit, replacement editor or route preserves it.
      if (accepted && sendingTarget() && CLF_DOM.messages().filter(row => row.role === 'user').at(-1)?.id === receipt.user.id) {
        try { await draft.clear(); } catch { /* Unprovable native cleanup preserves the draft. */ }
      }
      return accepted;
    } catch (error) {
      // An exception is the one exit with no reason of its own; the release still says it was one.
      noteWithdraw('page-error');
      throw error;
    } finally {
      if (claimedSilence && !sendAttempted) {
        await ask({ type: 'desktop_input', id: claimedSilence.id, owner: claimedSilence.owner, fail: true,
          error: 'After-turn pickup was withdrawn before Send.', detail: withdrawReason ?? undefined }).catch(() => undefined);
      }
      if (draft) {
        try {
          const cleared = !sendAttempted ? await draft.clear() : false;
          if (!sendAttempted && !cleared && withdrawableRecoveryDraft) draft.withdraw();
        }
        catch { /* Unprovable cleanup preserves the draft; never keep the input slot busy. */ }
        finally { draft.dispose(); }
      }
      if (!sent && decision && desktopDecision === decision) desktopDecision = null;
      desktopInputBusy = false;
    }
  }

  let modelCatalogBusy = false;
  let pluginRefreshBusy = false;
  function ownsPluginRefreshPage(id) {
    const url = new URL(location.href);
    // Either settings route (see background.js pluginSettingsRoute). The newer path-routed page
    // is owned so that its unreadable card is reported, not left as a silent, reopened request.
    const route = (url.pathname === '/' && /^#settings\/Plugins(?:\/plugin_asdk_app_[a-zA-Z0-9_-]+)?$/.test(url.hash)) ||
      /^\/(?:settings\/plugins-settings(?:\/plugin_asdk_app_[a-zA-Z0-9_-]+)?|plugins\/plugin_asdk_app_[a-zA-Z0-9_-]+)$/.test(url.pathname);
    return alive && !generating && !CLF_DOM.generating() && route && url.searchParams.get('cos-plugin-refresh') === id;
  }
  // `tickMs` re-reads on a clock too, for a read that waits on time rather than on the DOM.
  function waitPageView(read, current, milliseconds, tickMs = 0) {
    return new Promise(resolve => {
      let busy = false, dirty = false, done = false, tick = null;
      const finish = value => { if (done) return; done = true; pageViewChecks.delete(check); observer.disconnect(); clearTimeout(timer); if (tick) clearInterval(tick); resolve(value); };
      const check = async () => {
        if (done) return;
        if (!current()) return finish(null);
        if (busy) { dirty = true; return; }
        busy = true;
        try { let value = read(); if (value?.then) value = await value; if (current() && value) finish(value); }
        catch { finish(null); }
        finally { busy = false; if (dirty && !done) { dirty = false; void check(); } }
      };
      const observer = new MutationObserver(check); observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      pageViewChecks.add(check);
      const timer = setTimeout(() => finish(null), milliseconds);
      if (tickMs > 0) tick = setInterval(() => void check(), tickMs);
      void check();
    });
  }

  /** The page's own editor saves the title. The companion makes no provider API calls here. */
  async function renameWebChatFromMenu(request) {
    const { id, conversationId: target, expectedTitle, accountKey, title, expiresAt } = request;
    const startEpoch = epoch;
    const samePage = () => alive && epoch === startEpoch && conversationId === target && CLF_DOM.conversationId() === target;
    const current = () => samePage() && Date.now() < expiresAt;
    if (!current() || typeof title !== 'string' || !title.trim() || title.length > 120 ||
        typeof expectedTitle !== 'string' || !expectedTitle || typeof id !== 'string') return { reason: 'rename-canceled' };
    const accountFailure = async () => {
      const proof = await CLF_DOM.readRenameAccount(target);
      if (!proof.accountKey || typeof accountKey !== 'string') return proof.reason ?? 'account-unconfirmed';
      return proof.accountKey === accountKey ? null : 'account-mismatch';
    };
    const invalidAccount = await accountFailure();
    if (invalidAccount) return { reason: invalidAccount };
    if (!current()) return { reason: 'rename-canceled' };
    const observed = CLF_DOM.nativeConversationTitle(target);
    if (observed === title) return { title };
    if (observed !== expectedTitle) return { reason: observed ? 'title-changed' : 'title-unconfirmed' };
    const control = CLF_DOM.nativeChatRenameControl(target, expectedTitle);
    if (!control) return { reason: 'native-trigger-unavailable' };
    const { trigger, row } = control;
    trigger.click();
    const menuItem = () => CLF_DOM.nativeChatRenameItem(trigger);
    let item = await waitPageView(menuItem, current, 700);
    if (!item && current() && trigger.getAttribute('aria-expanded') === 'false' &&
        CLF_DOM.nativeChatRenameControl(target, expectedTitle)?.trigger === trigger) {
      // Some native triggers open on click, others on pointerdown. Only try pointerdown while
      // the same trigger is still closed so it cannot toggle a menu that already opened.
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
      item = await waitPageView(menuItem, current, 700);
    }
    if (!item) return { reason: 'native-menu-unavailable' };
    if (!current()) return { reason: 'rename-canceled' };
    // A modal menu can hide the sidebar from accessibility queries. The editor
    // still has to appear within the same row and contain the expected title.
    const menuTitle = CLF_DOM.nativeConversationTitle(target);
    if (menuTitle && menuTitle !== expectedTitle) return { reason: 'title-changed' };
    const previousInputs = new Set(row.querySelectorAll('input'));
    item.click();
    const editor = () => CLF_DOM.nativeChatRenameInput(row, target, expectedTitle, previousInputs);
    const input = await waitPageView(editor, current, 1000);
    if (!input) return { reason: 'native-editor-unavailable' };
    const invalidAtSave = current() ? await accountFailure() : null;
    const accepted = !invalidAtSave && current() && editor() === input
      ? await ask({ type: 'web_chat_rename_commit', id }, current) : null;
    if (invalidAtSave || !current() || editor() !== input || accepted?.ok !== true) {
      if (samePage() && editor() === input) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return { reason: invalidAtSave ?? 'rename-canceled' };
    }
    if (!CLF_DOM.fillNativeTextInput(input, title) || !current() || !input.isConnected || document.activeElement !== input) {
      return { reason: 'native-input-rejected' };
    }
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    const confirmed = await waitPageView(() => CLF_DOM.nativeConversationTitle(target) === title, current, 2000);
    return confirmed ? { title } : { reason: 'native-rename-unconfirmed' };
  }
  /**
   * Measured 2026-09-27 on ChatGPT's plugin page: the connector and its tools render about
   * 100 ms before the "Refresh tools" control, and the page keeps loading for a moment after
   * both. A read in that gap reported "no Refresh control", which the app records as needing
   * manual action and never retries. On that page a view is accepted only once its refresh
   * control (or its absence) has held for a while.
   */
  const PLUGIN_PAGE_SETTLE_MS = 1500, PLUGIN_PAGE_ABSENT_MS = 4000;
  function settledPluginView() {
    let seen, since = 0;
    return next => {
      if (!next?.settled) return next;
      const control = next.refresh || null;
      if (control !== seen) { seen = control; since = Date.now(); return null; }
      return Date.now() - since >= (control ? PLUGIN_PAGE_SETTLE_MS : PLUGIN_PAGE_ABSENT_MS) ? next : null;
    };
  }
  // The App Id a management page shows, under the old hash or the newer path route.
  function pluginViewAppId(href) {
    const url = new URL(href);
    return (url.pathname === '/' && /^#settings\/Plugins\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(url.hash)?.[1]) ||
      (!url.hash && /^\/(?:settings\/plugins-settings|plugins)\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(url.pathname)?.[1]) || null;
  }
  /**
   * Creates a new CoS project's native ChatGPT Project through ChatGPT's own dialog (#1176).
   *
   * Only the helper the app opened for this exact request does it: the Projects index (or legacy home) with its marker.
   * Before the click that creates the Project nothing can exist remotely, so any failure is a plain
   * failure. The app records `arm` before that click; from there a missing id makes the request
   * uncertain in the app, never retried on its own. The id is taken only from the new Project's own
   * page, which ChatGPT opens by itself after creating it.
   */
  let projectCreateBusy = false;
  /**
   * Archives one worker chat with ChatGPT's own reversible archive (#1460): the chat leaves the
   * chat list and can be restored from ChatGPT's settings. With `archive` false it restores one
   * the app archived, before that worker is woken (#1701). One request for one exact chat of the
   * signed-in account; nothing is deleted and nothing else is touched.
   */
  async function archiveWorkerChat(conversationId, archive = true) {
    const id = String(conversationId || '').toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return 'failed';
    const signedIn = await fetch(`${location.origin}/api/auth/session`, { credentials: 'include' });
    const session = signedIn.ok ? await signedIn.json() : null;
    const token = typeof session?.accessToken === 'string' ? session.accessToken : '';
    if (!token) return 'failed';
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    // A workspace chat belongs to that workspace's account, which ChatGPT names in this header.
    if (typeof session.account?.id === 'string' && session.account.id) headers['ChatGPT-Account-Id'] = session.account.id;
    const archived = await fetch(`${location.origin}/backend-api/conversation/${id}`, {
      method: 'PATCH', credentials: 'include', headers, body: JSON.stringify({ is_archived: archive })
    });
    if (!archived.ok) return 'failed';
    return archive ? 'archived' : 'unarchived';
  }

  async function createChatgptProject(request) {
    if (projectCreateBusy || !request || !/^[a-f0-9-]{36}$/i.test(String(request.id)) || typeof request.name !== 'string' || !request.name) return false;
    const marked = () => alive && (location.pathname === '/projects' || location.pathname === '/') &&
      new URL(location.href).searchParams.get('cos-project-create') === request.id;
    if (!marked()) return false;
    projectCreateBusy = true;
    const report = (action, extra = {}) => ask({ type: 'project_create', action, id: request.id, ...extra });
    const fail = async error => { await report('fail', { error }); return false; };
    try {
      // Claimed first, so that any failure from here is the app's `failed`, shown with Retry,
      // rather than a request offered to this page again on every pass.
      if ((await report('claim'))?.data?.ok !== true || !marked()) return false;
      let revealed = false;
      const control = await waitPageView(() => CLF_DOM.projectCreateControl() ||
        (!revealed && (revealed = CLF_DOM.revealSidebar()) && null), marked, 20_000, 250);
      if (!control) return fail('ChatGPT did not show its New project control');
      control.click();
      // A click can be lost while the page is still settling (1 of 13 live, 2026-10-10). Nothing is
      // armed yet, so one more click on the same native control is safe.
      let form = await waitPageView(() => CLF_DOM.projectCreateForm(), marked, 8_000, 250);
      if (!form && marked() && CLF_DOM.projectCreateControl()) {
        CLF_DOM.projectCreateControl().click();
        form = await waitPageView(() => CLF_DOM.projectCreateForm(), marked, 8_000, 250);
      }
      if (!form) return fail('ChatGPT did not open its Create project dialog');
      if (!CLF_DOM.fillNativeTextInput(form.input, request.name)) return fail('The Project name could not be entered');
      const ready = await waitPageView(() => { const now = CLF_DOM.projectCreateForm(); return now && !now.submit.disabled && now.input.value === request.name ? now : null; }, marked, 5_000, 250);
      if (!ready) return fail('ChatGPT did not accept the Project name');
      // The Projects ChatGPT already lists: the new one's id must not be among them, so another
      // Project's page reached some other way can never be taken for it.
      const existing = new Set(CLF_DOM.projectIdsShown());
      if ((await report('arm'))?.data?.ok !== true || !marked()) return fail('The app did not confirm the Project creation');
      ready.submit.click();
      // ChatGPT opens the new Project's page itself; that route is the only proof of its id.
      const id = await waitPageView(() => { const shown = CLF_DOM.projectHomeId(); return shown && !existing.has(shown) ? shown : null; },
        () => alive, 20_000, 250);
      if (!id) return fail('ChatGPT did not open the new Project');
      return (await report('done', { chatgptId: id }))?.data?.ok === true;
    } finally {
      projectCreateBusy = false;
    }
  }

  async function refreshManagedPlugin(request) {
    if (pluginRefreshBusy || !request || !/^[a-f0-9-]{36}$/i.test(request.id) || !ownsPluginRefreshPage(request.id)) return false;
    pluginRefreshBusy = true;
    const requestEpoch = epoch, requestHref = location.href;
    // Settings routes share a conversation epoch. A different marked settings URL is
    // still a navigation, never permission to act or attribute this page's failed read.
    const ownsRequest = () => epoch === requestEpoch && location.href === requestHref && ownsPluginRefreshPage(request.id);
    let schemaDiagnostic = null;
    const onDiagnostic = diagnostic => { schemaDiagnostic = diagnostic; };
    const fail = error => ownsRequest() ? ask({ type: 'plugin_refresh', action: 'fail', id: request.id, error,
      ...(schemaDiagnostic ? { diagnostic: schemaDiagnostic } : {}) }, ownsRequest) : null;
    const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
    const schemaKey = tools => Array.isArray(tools) ? canonical(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })).sort((a, b) => a.name.localeCompare(b.name))) : null;
    try {
      const current = () => ownsRequest() && CLF_DOM.pluginManagementIdle();
      const manualRecreation = request.observeOnly === true && request.manualRecreation === true && !!request.appId;
      const listUrl = new URL(location.href);
      const pathList = listUrl.pathname === '/settings/plugins-settings' && !listUrl.hash;
      if (pathList || (listUrl.pathname === '/' && listUrl.hash === '#settings/Plugins')) {
        const installedAppId = request.observeOnly === true ? request.appId ?? null : null;
        const installedSurface = request.surface ?? null;
        if (request.appId && !installedAppId) {
          const url = new URL(location.href);
          if (pathList) url.pathname = `/settings/plugins-settings/plugin_${request.appId}`;
          else url.hash = `settings/Plugins/plugin_${request.appId}`;
          if (!current()) return false;
          location.assign(url.href); return true;
        }
        let linkHref = null, unavailableInstalled = false;
        const installedButtons = () => CLF_DOM.pluginInstalledButtons(request.connectorName, installedAppId, installedSurface, true,
          ...(manualRecreation ? [true] : []));
        const buttons = await waitPageView(() => {
          const found = installedButtons();
          // Native discovery distinguishes no observed row from an installed target that
          // cannot be used. Let hydration resolve it within the existing wait, then report
          // the known failure rather than leaving the request silently pending forever.
          unavailableInstalled = pathList && Array.isArray(found) && found.length === 0;
          linkHref = found?.length === 1 && found[0].tagName === 'A' ? found[0].href : null;
          return unavailableInstalled ? null : found;
        }, current, 8000);
        if (!current()) return false;
        if (!buttons && !installedAppId && !unavailableInstalled) return false;
        if (!buttons || buttons.length !== 1 || (installedAppId && buttons[0].tagName !== 'A')) {
          await fail(t(
            'content_connector_identity_ambiguous',
            'Installed plugin identity is unavailable or ambiguous'
          ));
          return false;
        }
        const button = buttons[0];
        if (button.tagName === 'A') {
          // The native installed link already names an exact management route. Recheck
          // the same visible owner across the await and carry custody into navigation;
          // reading the destination's schema is a later step, not a prerequisite here.
          const found = installedButtons();
          if (!current() || !button.isConnected || found?.length !== 1 || found[0] !== button || button.href !== linkHref) return false;
          const url = new URL(linkHref, requestHref);
          const route = /^\/settings\/plugins-settings\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(url.pathname);
          if (url.origin !== listUrl.origin || !route || url.hash || (installedAppId && route[1] !== installedAppId && !manualRecreation)) return false;
          url.searchParams.set('cos-plugin-refresh', request.id);
          location.assign(url.href); return true;
        }
        button.click();
        // The provider's installed-row navigation drops the query marker. This
        // already-owned discovery may learn its resulting exact App Id, but cannot
        // claim Refresh until the management document has its marker again.
        const discovered = await waitPageView(async () => {
          const href = location.href, appId = pluginViewAppId(href);
          const next = await CLF_DOM.pluginRefreshView(request.connectorName, request.tools, null, request.surface);
          return appId && next?.appId === appId ? href : null;
        }, () => alive && epoch === requestEpoch && !generating && !CLF_DOM.generating() &&
          new URL(location.href).origin === 'https://chatgpt.com' && CLF_DOM.pluginManagementIdle(), 8000);
        if (!discovered || !alive || epoch !== requestEpoch || location.href !== discovered) return false;
        const url = new URL(discovered); url.searchParams.set('cos-plugin-refresh', request.id);
        history.replaceState(history.state, '', url.href); return true;
      }
      // Identity and Refresh paint before the tool declarations. A partial settings
      // panel is neither an old schema nor permission to click; wait on the existing
      // DOM observer and polling, with the same one-minute bound as post-refresh reads.
      // Slow native settings hydration can exceed 12 seconds; no click is claimed yet.
      const settle = settledPluginView();
      const recreationRoute = manualRecreation && /^\/settings\/plugins-settings\/plugin_asdk_app_[a-zA-Z0-9_-]+$/.test(location.pathname) &&
        pluginViewAppId(location.href) !== request.appId;
      const view = await waitPageView(async () => {
        const next = await CLF_DOM.pluginRefreshView(request.connectorName, request.tools, recreationRoute ? null : request.appId, request.surface, onDiagnostic);
        const appId = pluginViewAppId(location.href);
        return settle(appId && next?.appId === appId && Array.isArray(next.tools) && (next.tools.length > 0 || next.settled === true) ? next : null);
      }, current, 60000, 250);
      if (!view) {
        // Say so. `pluginSnapshot()` refuses for two different reasons — the page has not
        // rendered the card yet, and the page renders a card this build cannot read — and
        // returning false told the app neither. On 2026-09-11 that cost thirty hours: the
        // durable row carried no `error` at all, so nothing anywhere named a cause while the
        // request was retried. Reporting is not terminal — `failPluginRefresh` records the
        // reason and leaves maintenance free to reobserve — so the only thing silence bought
        // was the absence of a diagnosis.
        //
        // Gated on still owning the page. `waitPageView` also yields null when it stops
        // because this document is no longer the one the request belongs to, and a navigation
        // is not the page failing to render a card — blaming it for one would put a false
        // cause in the durable row, which is the opposite of the point.
        if (current()) await fail(t(
          'content_connector_settings_unreadable',
          'The plugin settings card could not be read on the page this request owns'
        ));
        return false;
      }
      if (!current()) return false;
      if (request.appId && view.appId !== request.appId && !recreationRoute) {
        await fail(t(
          'content_connector_settings_unverified',
          'Exact plugin settings could not be verified'
        ));
        return false;
      }
      const ownedEpoch = epoch, appId = view.appId, tunnelId = view.tunnelId || undefined;
      const stillCurrent = () => current() && epoch === ownedEpoch && pluginViewAppId(location.href) === appId;
      const before = schemaKey(view.tools), expected = schemaKey(request.tools);
      if (before === expected) {
        return (await ask({ type: 'plugin_refresh', action: 'current', id: request.id, appId, connectorName: request.connectorName, tools: view.tools, tunnelId }, stillCurrent))?.data?.ok === true && stillCurrent();
      }
      if (request.observeOnly) {
        await fail(t('content_connector_settings_unverified', 'Exact plugin settings could not be verified'));
        return false;
      }
      if (!view.refresh || view.refresh.disabled) {
        const error = t(
          'content_connector_schema_no_refresh',
          'Plugin schema differs, but ChatGPT exposes no Refresh control. Recreate or republish this plugin to load the current tool schema.'
        );
        return (await ask({ type: 'plugin_refresh', action: 'manual', id: request.id, appId, connectorName: request.connectorName, tools: view.tools, tunnelId, error }, stillCurrent))?.data?.ok === true && stillCurrent();
      }
      const claimed = await ask({ type: 'plugin_refresh', action: 'claim', id: request.id, appId, connectorName: request.connectorName, tools: view.tools, tunnelId }, stillCurrent);
      if (!claimed?.data?.ok || !stillCurrent() || view.refresh.isConnected === false || view.refresh.disabled) {
        await fail(t(
          'content_connector_refresh_claim_unconfirmed',
          'Plugin refresh claim or page ownership was not confirmed'
        ));
        return false;
      }
      view.refresh.click(); // the durable main-process attempt owns this one click
      // The page does not show the tool list, so the new tools arriving changes no element: a
      // wait that looked only on page changes saw them when the Refresh button turned active
      // again, about 10 s later, and gave up at 12 s. Measured on Windows 2026-10-13, it recorded
      // a refresh that had worked as failed in 2 of 3 runs. Look every half second, for up to a
      // minute (the worker leaves a busy tab open); the one click stays one click.
      const after = await waitPageView(async () => {
        const next = await CLF_DOM.pluginRefreshView(request.connectorName, request.tools, appId, request.surface, onDiagnostic);
        return next && before !== expected && schemaKey(next.tools) === expected ? next : null;
      }, stillCurrent, 60000, 500);
      if (!after) {
        await fail(t(
          'content_connector_refresh_schema_unchanged',
          'Refresh was requested, but a changed matching schema was not observed'
        ));
        return false;
      }
      return (await ask({ type: 'plugin_refresh', action: 'complete', id: request.id, appId, tools: after.tools, versionId: after.versionId }, stillCurrent))?.data?.ok === true;
    } catch {
      await fail(t('content_connector_refresh_unverified', 'Plugin refresh could not be verified'));
      return false;
    }
    finally { pluginRefreshBusy = false; }
  }
  function inputReuseSafe() {
    const rows = CLF_DOM.messages();
    const home = !CLF_DOM.conversationId() && location.pathname === '/';
    const marker = new URL(location.href).searchParams;
    return alive && !generating && !CLF_DOM.generating() && pendingTools === 0 && !desktopInputBusy &&
      !modelCatalogBusy && !pluginRefreshBusy && !desktopDecision && !commandAttempt && !commandJournalGate &&
      queue.length === 0 && !flushWork && CLF_DOM.composerVisible() && !CLF_DOM.hasComposerAttachments() &&
      !(CLF_DOM.composerText() || '').trim() &&
      (home ? !rows.length && !marker.has('cos-input') && !marker.has('temporary-chat') :
        !!CLF_DOM.conversationId() && rows.at(-1)?.role === 'assistant');
  }
  async function prepareDesktopInputPage(message) {
    if (!/^[a-f0-9-]{36}$/i.test(message.id) || !inputReuseSafe()) return { ready: false };
    const startEpoch = epoch, startConversation = CLF_DOM.conversationId();
    let interrupted = false;
    const interrupt = event => { if (event.isTrusted) interrupted = true; };
    document.addEventListener('pointerdown', interrupt, true);
    document.addEventListener('keydown', interrupt, true);
    const current = () => alive && !interrupted && epoch >= startEpoch && epoch <= startEpoch + (startConversation ? 1 : 0) &&
      (!CLF_DOM.conversationId() || CLF_DOM.conversationId() === startConversation) &&
      !generating && !CLF_DOM.generating() && pendingTools === 0 &&
      !(CLF_DOM.composerText() || '').trim() && !CLF_DOM.hasComposerAttachments();
    const failure = () => ({ ready: false, fallback: current(), preSend: true, url: location.href });
    desktopInputBusy = true;
    try {
      if (startConversation) {
        const control = await CLF_DOM.newChatControl(current);
        if (!control || !current()) return failure();
        control.click();
        const home = await waitPageView(() => !CLF_DOM.conversationId() && location.pathname === '/' && !CLF_DOM.turns().length, current, 5000);
        if (!home || !current()) return failure();
      }
      if (!(await CLF_DOM.prepareChatModelSurface(current)) || !current()) return failure();
      // A mounted editor can belong to a hidden/alternate surface. Do not stamp
      // it ready and strand the input there; the existing pre-send fallback owns
      // a clean New Chat when the native transition did not produce a usable one.
      if (location.pathname !== '/' || CLF_DOM.conversationId() || CLF_DOM.turns().length || !CLF_DOM.composerVisible()) return failure();
      const url = new URL(location.href);
      url.searchParams.delete('cos-model-catalog');
      url.searchParams.set('cos-input', message.id);
      url.hash = `cos-input=${message.id}`;
      history.replaceState(history.state, '', url.href);
      return { ready: true, navigationEpoch: epoch, url: location.href };
    } finally {
      desktopInputBusy = false;
      document.removeEventListener('pointerdown', interrupt, true);
      document.removeEventListener('keydown', interrupt, true);
    }
  }
  function catalogPageReady() {
    // A catalog covers every native version, not just the selected group's buckets.
    // Elect an idle composer before inspecting those groups and restoring selection.
    return catalogPageBlocker() === null;
  }
  function catalogPageBlocker() {
    if (!alive) return 'page_changed';
    if (desktopInputBusy || pendingTools > 0) return 'input_busy';
    if (generating || CLF_DOM.generating()) return 'generating';
    if (!CLF_DOM.composer()) return 'composer_missing';
    if (!CLF_DOM.composerVisible()) return 'composer_hidden';
    if (CLF_DOM.hasComposerAttachments()) return 'attachments';
    if (CLF_DOM.composerText().trim()) return 'draft';
    return null;
  }
  function catalogHelper() {
    return !conversationId && location.pathname === '/' &&
      /^[a-f0-9-]{36}$/i.test(new URL(location.href).searchParams.get('cos-model-catalog') || '') && !CLF_DOM.turns().length;
  }
  async function inspectAppModelCatalog(message) {
    const ownedEpoch = epoch;
    // Discovery never owns authored text, including a draft restored on its helper.
    if (modelCatalogBusy || !/^[a-f0-9-]{36}$/i.test(message.nonce) || Date.now() >= message.expiresAt) return false;
    modelCatalogBusy = true;
    try {
    const current = () => alive && epoch === ownedEpoch && Date.now() < message.expiresAt;
    // The owned helper registers before React mounts its composer. Hold this one
    // request on the existing DOM readiness observer instead of waiting for the
    // next 30-second service-worker maintenance pass.
    if (['composer_missing', 'composer_hidden'].includes(catalogPageBlocker()) && catalogHelper()) {
      await waitPageView(catalogPageReady, () => current() && catalogHelper(), 15000);
    }
    if (!current() || !catalogPageReady()) return false;
    // Work swaps the composer as well as its picker. Complete that owned transition
    // before binding the exact Chat composer used by the remaining inspection.
    const switchCurrent = () => current() && !generating && !CLF_DOM.generating() && !desktopInputBusy && pendingTools === 0 &&
      !CLF_DOM.hasComposerAttachments() && !CLF_DOM.composerText()?.trim();
    if (!await CLF_DOM.prepareChatModelSurface(switchCurrent) || !switchCurrent()) {
      if (switchCurrent()) await ask({ type: 'model_catalog', nonce: message.nonce, models: null, error: 'picker_unavailable' });
      return false;
    }
    if (!CLF_DOM.composer()) await waitPageView(catalogPageReady, switchCurrent, 5000);
    const composer = CLF_DOM.composer(), draftText = CLF_DOM.composerText(composer);
    const attachments = CLF_DOM.hasComposerAttachments();
    const route = location.pathname;
    // Busy state and request expiry stop inspection, but do not transfer the
    // same document's picker to another operation. The DOM adapter additionally
    // refuses cleanup after trusted user input or a replacement picker.
    const cleanupCurrent = () => alive && epoch === ownedEpoch && location.pathname === route && CLF_DOM.composer() === composer;
    const onTarget = () => current() && cleanupCurrent() && catalogPageReady() &&
      CLF_DOM.composerText(composer) === draftText && CLF_DOM.hasComposerAttachments() === attachments;
    if (!onTarget()) return false;
      // The locked Instant fallback (#2571) is a note beside the first failure reason, not a reason: both reach the app.
      let error, instantFallback = false;
      const models = await CLF_DOM.inspectModelSettings(onTarget, reason => { if (reason === 'instant_fallback') instantFallback = true; else error ??= reason; }, cleanupCurrent, message.catalogVersion === 2).catch(() => { error ??= 'inspection_failed'; return null; });
      if (!onTarget()) return false;
      const wireModels = catalogForDesktop(models, message.catalogVersion);
      const result = await ask({ type: 'model_catalog', nonce: message.nonce, models: wireModels, error: error ?? (models && !wireModels ? 'inspection_failed' : undefined), ...(instantFallback ? { instantFallback: true } : {}) });
      return result?.ok === true;
    } finally { modelCatalogBusy = false; }
  }

  // Older desktops strictly validate the provider-only schema. Never publish a
  // scoped picker ID as a provider or silently truncate an account's choices.
  function catalogForDesktop(models, version) {
    if (!Array.isArray(models) || !models.length || models.length > 128) return null;
    if (version === 2) return models;
    if (models.length > 20) return null;
    const projected = [];
    for (const { id, label, efforts, aliases } of models) {
      // Scoped IDs and their aliases do not convey the selected native row on
      // an old desktop. Keep its previous catalog and report a terminal failure.
      if (id.startsWith('cos-row-')) return null;
      projected.push({ id, label, efforts, ...(aliases ? { aliases } : {}) });
    }
    return projected;
  }

  /** Popup commands target this tab directly; no bridge credential is involved. */
  if (globalThis.chrome && chrome.runtime && chrome.runtime.onMessage) {
    const runtimeMessage = (message, _sender, sendResponse) => {
      // Recorder takeover revokes every browser-facing control channel, not only observation.
      // A predecessor left registered in this same isolated world can otherwise win a ping or
      // revival response race against its successor even though sendToWorker() is already inert.
      if (!alive) return false;
      if (!message || typeof message.type !== 'string') return false;
      // background.js uses this only to distinguish a live isolated-world recorder from the
      // dead context Chrome leaves behind when an unpacked extension is reloaded while the
      // ChatGPT document stays open. No page/session data crosses in this health check.
      if (message.type === 'clf-archive-chat') {
        void archiveWorkerChat(message.conversationId, message.archive !== false).then(outcome => sendResponse({ outcome })).catch(() => sendResponse({ outcome: 'failed' }));
        return true;
      }
      if (message.type === 'clf-stop-turn') {
        void stopAppTurn(message).then(ok => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
        return true;
      }
      if (message.type === 'clf-model-catalog') {
        void inspectAppModelCatalog(message).then(result => sendResponse({ ok: result === true,
          ...(!result ? { reason: catalogPageBlocker() || 'page_changed' } : {}) })).catch(() => sendResponse({ ok: false, reason: 'inspection_failed' }));
        return true;
      }
      if (message.type === 'clf-plugin-refresh') {
        void refreshManagedPlugin(message.request).then(ok => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
        return true;
      }
      if (message.type === 'clf-plugin-refresh-state') {
        sendResponse({ safe: !pluginRefreshBusy && ownsPluginRefreshPage(message.id) && CLF_DOM.pluginManagementIdle() }); return false;
      }
      if (message.type === 'clf-project-create') {
        void createChatgptProject(message.request).then(ok => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
        return true;
      }
      if (message.type === 'clf-project-create-state') {
        // The helper may close once it holds nothing of the person's: no chat, no draft, no work.
        const box = CLF_DOM.composer();
        sendResponse({ safe: !projectCreateBusy && !CLF_DOM.conversationId() && !CLF_DOM.generating() &&
          !(box && CLF_DOM.composerText(box).trim()) && !CLF_DOM.hasComposerAttachments() &&
          !CLF_DOM.projectCreateForm() &&
          (location.pathname === '/' || location.pathname === '/projects' || !!CLF_DOM.projectHomeId()) });
        return false;
      }
      if (message.type === 'clf-model-catalog-state') {
        const reason = modelCatalogBusy ? 'inspection_busy' : catalogPageBlocker();
        const ready = !modelCatalogBusy && (!reason || (reason === 'composer_missing' && catalogHelper()));
        // A borrowed chat must also have a picker the reader accepts; an owned helper is a fresh home page.
        if (!ready || catalogHelper()) { sendResponse({ ready, reason }); return false; }
        void CLF_DOM.modelPickerReadable().catch(() => false)
          .then(readable => sendResponse(readable ? { ready: true, reason: null } : { ready: false, reason: 'picker_unreadable' }));
        return true;
      }
      if (message.type === 'clf-input-reuse-state') {
        sendResponse({ safe: inputReuseSafe(), navigationEpoch: epoch });
        return false;
      }
      if (message.type === 'clf-prepare-desktop-input') {
        void prepareDesktopInputPage(message).then(sendResponse).catch(() => sendResponse({ ready: false }));
        return true;
      }
      if (message.type === 'clf-desktop-input') {
        void acceptDesktopInput(message).then((ok) => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
        return true;
      }
      if (message.type === 'clf-keep-awake') {
        sendResponse({ ok: true, held: setKeepAwake(message.on === true) });
        return false;
      }
      if (message.type === 'clf-route-changed') {
        // The extension saw this page take a new address. A hidden tab's own observe tick can be
        // held back for long; this observation runs now (2026-10-15).
        if (recorderHandle.healthy()) {
          try { observe(); } catch { /* The regular tick observes again. */ }
        }
        sendResponse({ ok: true });
        return false;
      }
      if (message.type === 'clf-recorder-ping') {
        // `busy`: this page is mid-turn or mid-handoff, so the extension must not reload under it.
        sendResponse({ ok: true, recorderVersion: RECORDER_VERSION,
          busy: Boolean(generating || CLF_DOM.generating() || CLF_DOM.approvalWaiting() || desktopInputBusy || pluginRefreshBusy || modelCatalogBusy || pendingTools > 0) });
        return false;
      }
      if (message.type === 'clf-repair-check') {
        void inspectRepairPage(message).then(sendResponse).catch(() => sendResponse({ safe: false }));
        return true;
      }
      if (message.type === 'clf-check-web-chat-title') {
        const current = () => alive && conversationId === message.conversationId;
        if (message.accountProof === true) {
          void CLF_DOM.readRenameAccount(message.conversationId).then(proof => {
            const confirmed = proof.accountKey && current() ? CLF_DOM.nativeConversationTitle(message.conversationId) : null;
            sendResponse(confirmed ? { title: confirmed, accountKey: proof.accountKey } : { title: null, reason: proof.reason });
          }).catch(() => sendResponse({ title: null, reason: 'account-unconfirmed' }));
          return true;
        }
        sendResponse({ title: current() ? CLF_DOM.confirmedConversationTitle(message.conversationId) : null });
        return false;
      }
      if (message.type === 'clf-rename-web-chat') {
        void renameWebChatFromMenu(message).then(sendResponse).catch(() => sendResponse({ reason: 'native-rename-unavailable' }));
        return true;
      }
      if (message.type === 'clf-image-export') {
        void exportNativeImage(message).then(sendResponse).catch(() => sendResponse({ error: 'fetch_failed' }));
        return true;
      }
      if (message.type === 'clf-resume-compaction') {
        const accepted = resumePendingCompactionFromRepair(message.conversationId);
        if (accepted || job?.stage === 'handoff-pending' || !alive || !message.conversationId || conversationId !== message.conversationId) {
          sendResponse({ accepted });
          return false;
        }
        // A desktop Compact hands its pickup ~90 ms after opening the ticket, before this page's
        // feed has carried the job. Declining then reloaded a healthy chat, and the handoff request
        // met a composer that was not ready yet (VM 2026-10-09). Read the feed once, then decide.
        // A request already in flight may carry the ticket: wait for it (#2245), up to four seconds. That
        // leaves four of the worker's eight seconds for the one read of the feed that follows, so the
        // reply is in time. Asking again while the first is open returns at once, and the page would
        // decide on the state from before that response.
        void (async () => {
          for (let wait = 0; pulling && wait < 40; wait++) await new Promise(resolve => setTimeout(resolve, 100));
          await pullActivity();
        })().catch(() => {}).then(() => sendResponse({ accepted: resumePendingCompactionFromRepair(message.conversationId) }));
        return true;
      }
      // Diagnostics report: which of ChatGPT's controls this page still has. Booleans only.
      if (message.type === 'clf-page-checks') {
        // The model picker's shape is read now (a structural miss is read again after five seconds): one word of a closed set.
        void CLF_DOM.pickerShape().catch(() => 'unknown').then(modelPicker => sendResponse({ ...CLF_DOM.pageChecks(), modelPicker,
          // The episode lets the app log one drift once, and a relapse again, whichever tab reports it.
          ...(String(modelPicker).startsWith('drift:') && CLF_DOM.pickerEpisode?.() ? { modelPickerEpisode: CLF_DOM.pickerEpisode() } : {}) }));
        return true;
      }
      // Popup diagnostics. Ids and counters only — no prose, no transcript, no page text.
      if (message.type === 'clf-page-status') {
        const assistantError = currentAssistantError();
        const approval = CLF_DOM.approvalWaiting();
        sendResponse({
          ok: true,
          // ChatGPT's own account that a response is streaming right now, as opposed to the
          // recorder's `generating`, which also holds while a turn waits on a local tool.
          // An active tool approval card also holds an open turn stream while hiding Stop.
          streaming: CLF_DOM.generating() || approval,
          approval,
          // Only the current recorder generation's still-visible recoverable transport error.
          // Historical failed turns can remain mounted in the DOM and must not authorize a
          // reload of a newer response.
          assistantError,
          recorderVersion: RECORDER_VERSION,
          runId: RUN_ID,
          conversationId,
          agent,
          epoch,
          generating,
          turnId,
          generations: genCount,
          queued: queue.length,
          queueBytes,
          ...currentRequestStatus(),
          overwrite: RENDER_STREAM === true,
          // #1752/#1837: a hidden page renders late; the report says whether it was, and since when.
          visibility: document.visibilityState,
          hiddenForMs: hiddenSince === null ? 0 : Math.max(0, Date.now() - hiddenSince),
          // Kept in the diagnostics shape for older popups. Native relabelling was retired;
          // app-owned activity now appears only in the canonical chronological stream.
          painted: false,
          bridge: { connected: status.connected === true, paired: status.paired === true },
          ...observed
        });
        return false;
      }
      if (message.type === 'clf-tab-close-check') {
        // A fresh chat the app opened, or the source chat it opened only to follow its Project link
        // for Compact & resume; both are the app's own tab for that one command.
        // The entry tab never binds its source chat as this page's own, so the chat it may show is
        // the one the app opened it on.
        const failedEntry = () => OPENED_PROJECT_ENTRY && !!OPENED_CONVERSATION && !conversationId &&
          CLF_DOM.conversationId() === OPENED_CONVERSATION;
        const failedBootstrap = message.failedCommand?.id === startupCommandId && message.failedCommand?.client === RUN_ID &&
          markerId() === startupCommandId && commandsHandled.has(startupCommandId) &&
          ((!OPENED_CONVERSATION && !conversationId) || failedEntry()) &&
          (!commandAttempt || (commandAttempt.id === startupCommandId && commandAttempt.phase === 'failed'));
        const shownConversation = failedBootstrap && failedEntry() ? OPENED_CONVERSATION : conversationId;
        // Maintenance carries the app's terminal tombstone for this exact claimed
        // document. Revocation is independent of whether the renderer is safe to close.
        const retired = (Array.isArray(message.cancelledDecisions) ? message.cancelledDecisions : [])
          .find(claim => claim.id === desktopDecision?.id && claim.owner === desktopDecision?.owner);
        const completed = desktopDecision?.response && message.completedDecision;
        const settled = retired || completed;
        if (desktopDecision && settled?.id === desktopDecision.id && settled.owner === desktopDecision.owner &&
            desktopDecision.epoch === epoch && desktopDecision.onTarget() && message.conversationId === conversationId) {
          desktopDecision = null;
        }
        void (async () => {
          const observedEpoch = epoch;
          const expectedTerminal = fiberTerminalMessageId;
          const terminal = !generating && CLF_DOM.generating()
            ? await confirmedProviderTerminal() : false;
          // A terminal probe may capture a newer final revision. Persist it before
          // authorizing closure; the final answer must survive the document.
          if (terminal) { await flush(); observe(); }
          sendResponse({ conversationId: CLF_DOM.conversationId(), navigationEpoch: epoch,
            safe: alive && epoch === observedEpoch && message.conversationId === shownConversation && CLF_DOM.conversationId() === shownConversation &&
              !generating && pendingTools === 0 && (!CLF_DOM.generating() ||
                (terminal && expectedTerminal === fiberTerminalMessageId && fiberTurnFor(currentAssistantTurn())?.endMessageId === expectedTerminal)) && !desktopInputBusy && !modelCatalogBusy && !pluginRefreshBusy && !desktopDecision &&
              ((!commandAttempt && !commandJournalGate) || failedBootstrap) && (!message.failedCommand || failedBootstrap) &&
              queue.length === 0 && !flushWork && !!CLF_DOM.composer() &&
              !CLF_DOM.composerText().trim() && !CLF_DOM.hasComposerAttachments() });
        })().catch(() => sendResponse({ safe: false }));
        return true;
      }
      // The extension closes the tab of a new chat's first message that was cancelled before Send.
      // Only this exact opening page, still on ChatGPT's start page, with nothing typed, sent,
      // attached or running, and no send of this page in flight.
      if (message.type === 'clf-close-cancelled-opening') {
        const id = typeof message.id === 'string' ? message.id : '';
        // A worker or handoff page carries its command's `clf` marker instead of an input's.
        const command = typeof message.command === 'string' ? message.command : '';
        let marked = false;
        try {
          const url = new URL(location.href), hash = new URLSearchParams(url.hash.slice(1));
          marked = id ? url.searchParams.get('cos-input') === id || hash.get('cos-input') === id
            : !!command && (url.searchParams.get('clf') === command || hash.get('clf') === command);
        } catch { marked = false; }
        sendResponse({ safe: marked && !CLF_DOM.conversationId() && !desktopInputBusy && !generating && !CLF_DOM.generating() &&
          pendingTools === 0 && !CLF_DOM.hasComposerAttachments() && !(CLF_DOM.composerText() || '').trim() &&
          CLF_DOM.messages().filter(row => row.role === 'user').length === 0 });
        return false;
      }
      if (message.type === 'clf-close-temporary-planner') {
        const users = CLF_DOM.messages().filter(row => row.role === 'user');
        const exact = (desktopDecision?.id === message.id && desktopDecision?.owner === message.owner) ||
          (servedPlanner?.id === message.id && servedPlanner?.owner === message.owner);
        // ChatGPT moves a sent temporary chat to /c/<id>?temporary-chat=true, dropping the
        // cos-input marker; the exact decision this page still holds proves the same helper.
        const routedHelper = exact && (desktopDecision?.temporary === true || servedPlanner?.id === message.id) && /^\/c\/[0-9a-f-]{36}$/i.test(location.pathname) &&
          new URL(location.href).searchParams.get('temporary-chat') === 'true';
        sendResponse({ safe: temporaryPlannerPage() && (location.href.includes(`cos-input=${message.id}`) || routedHelper) &&
          !generating && !CLF_DOM.generating() && pendingTools === 0 && !CLF_DOM.hasComposerAttachments() &&
          !(CLF_DOM.composerText() || '').trim() &&
          // A remembered helper whose decision is gone may still show its own one prompt. The app
          // inserted that prompt, so ChatGPT may store it Markdown-escaped, as its receipt allows.
          (users.length === 0 || (exact && users.length === 1 && (desktopDecision ? matchesSubmittedBootstrap(users[0], desktopDecision.text) : !!servedPlanner))) });
        return false;
      }
      if (message.type === 'clf-render-stream') {
        RENDER_STREAM = message.enabled !== false;
        renderPreferenceReady = true;
        paint();
        renderStreams();
        sendResponse({ ok: true, enabled: RENDER_STREAM });
        return false;
      }
      // A revival the service worker wants to hand to the document that already has this chat.
      // The response is deliberately delayed until `/commands/redeem` made this exact document
      // the durable owner. background.js may close the app-opened fallback only after that fact,
      // never merely because this listener managed to start an async function.
      if (message.type === 'clf-run-command') {
        const wanted = typeof message.id === 'string' ? message.id : '';
        const conversation = typeof message.conversationId === 'string' ? message.conversationId : '';
        if (!wanted || !conversation || CLF_DOM.conversationId() !== conversation) {
          sendResponse({ ok: false, error: 'wrong_conversation' });
          return false;
        }
        void runCommand(wanted, false, (claimed) => {
          sendResponse({ ok: true, claimed: claimed === true });
        }, { deferredRecovery: message.deferredRecovery === true });
        return true;
      }
      if (message.type === 'clf-activity-wake') {
        if (typeof message.conversationId === 'string' && message.conversationId &&
            CLF_DOM.conversationId() !== message.conversationId) {
          sendResponse({ ok: false, ignored: 'wrong_conversation' });
          return false;
        }
        expediteActivityPull();
        sendResponse({ ok: true });
        return false;
      }
      if (message.type === 'clf-overwrite-now') {
        if (!renderStreamAllowed()) {
          sendResponse({ ok: false, error: 'overwrite_disabled' });
          return false;
        }
        void pullActivity()
          .then(() => {
            paint();
            renderStreams();
            sendResponse({ ok: true, enabled: true });
          })
          .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
        return true;
      }
      return false;
    };
    chrome.runtime.onMessage.addListener(runtimeMessage);
    // The status says how long the page has been hidden; it is tracked wherever the status is answered.
    if (typeof document !== 'undefined' && document.addEventListener) {
      listen(document, 'visibilitychange', () => {
        hiddenSince = document.visibilityState === 'hidden' ? (hiddenSince ?? Date.now()) : null;
      });
    }
    if (typeof chrome.runtime.onMessage.removeListener === 'function') {
      rememberCleanup(() => chrome.runtime.onMessage.removeListener(runtimeMessage));
    }
  }

  // A marked page has exactly one job before ordinary page restoration: deliver the
  // bootstrap it was opened for. Do it first. Putting runCommand() behind ordinary restoration
  // made a fresh empty resume tab wait on completely
  // unrelated startup traffic before the handoff was even inserted. The command journal
  // gate stays closed until marker/identity commit, so beginning normal observation afterwards also
  // preserves the no-shadow-session ordering documented above.
  //
  // On an ordinary existing chat there is no marker and this resolves immediately, after
  // which the established reload handshake remains unchanged: resumeOpenTurn() is still
  // awaited before the first observe() so a reloaded live turn cannot be duplicated.
  const startupCommandId = markerId();
  // Fresh worker/resume pages still deliver before status restoration: they own an empty New
  // Chat and need no prior conversation lifecycle. A revival is the opposite. Let the recorder
  // restore this existing chat's durable open turn first, otherwise a reload during a Stop-button
  // flicker could call the page idle before it has learned that the previous turn is still open.
  const commandStartup = startupCommandId && (!OPENED_CONVERSATION || OPENED_PROJECT_ENTRY) ? runCommand(startupCommandId) : Promise.resolve();
  // The app's language catalog before the first injected control, so it never paints in Chrome's.
  // Folded into the existing step: without a catalog to wait for, startup keeps its exact order.
  const i18nReady = globalThis.CLF_I18N?.ready;
  void commandStartup
    .catch(() => undefined)
    .then(i18nReady ? () => Promise.resolve(i18nReady).then(loadRenderPreference, loadRenderPreference) : loadRenderPreference)
    .then(checkStatus)
    .then(() => resumeOpenTurn().catch(() => undefined))
    .then(() => {
      observe();
      commandReadinessInitialized = true;
      notifyCommandReadiness();
      injectControl();
      injectStage();
      if (startupCommandId && OPENED_CONVERSATION && !OPENED_PROJECT_ENTRY) void runCommand(startupCommandId);
    });

  syncTheme();
  wireTips();
  wireMenu();
  if (typeof globalThis.addEventListener === 'function') {
    listen(globalThis, 'wheel', notePresentationScrollInput, { capture: true, passive: true });
    listen(globalThis, 'touchmove', notePresentationScrollInput, { capture: true, passive: true });
    listen(globalThis, 'keydown', notePresentationScrollInput, true);
  }
  watchComposer();
  watchToolRows();
  watchTranscript();
  watchChatEnd();
  every(PROJECT_LIST_MS, reportProjectList);

  every(OBSERVE_MS, () => {
    recoverConversationLoad();
    observe();
    syncTheme();
    injectControl();
    injectStage();
    // Relabelling on the observe tick as well as the activity tick: the calls are
    // already known here, and ChatGPT rendering a block a second after we heard about
    // its call used to mean waiting for the next poll to see the real label.
    paint();
    renderStreams();
    foldBootstrap();
  });
  scheduleActivityPull(ACTIVITY_MS);
  if (typeof document !== 'undefined' && document.addEventListener) {
    const visibilityChanged = () => {
      if (document.visibilityState !== 'visible') return;
      // The transcript first: a tab brought back in front owes the app whatever settled while
      // it was hidden, and the pull that follows reports against that state.
      observe();
      resetActivityTimer();
      scheduleActivityPull(0);
    };
    listen(document, 'visibilitychange', visibilityChanged);
  }
  every(STATUS_MS, checkStatus);

  // Only now, with every binding above initialised, does this recorder answer for itself.
  // `chrome.runtime.id` is the exact orphan test: an invalidated isolated world keeps its
  // globals and its timers but loses that property, so a successor can tell a live
  // recorder it must not disturb from a dead one it must replace.
  recorderHandle.healthy = () => {
    if (!alive) return false;
    try {
      if (globalThis.chrome && chrome.runtime && typeof chrome.runtime.id === 'string') return true;
    } catch {
      // Runtime invalidation can throw instead of clearing id.
    }
    recorderHandle.stop();
    return false;
  };
  recorderHandle.stop = () => {
    // `alive` gates sendToWorker(), so this is what actually silences the old recorder:
    // no observation, evidence or command of its can reach the app afterwards. Its
    // intervals drain themselves on their next tick through every().
    alive = false;
    for (const check of pageViewChecks) void check();
    activityWakePending = false;
    resetActivityTimer();
    for (const cleanup of stopCleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // Detached DOM and an invalidated extension world are both normal takeover states.
      }
    }
    try {
      // Hand ChatGPT's own labels back before the successor paints its own.
      unpaint();
    } catch {
      // A detached/rewritten DOM is not worth failing a handover over.
    }
    try {
      hideTip();
      if (tipNode) tipNode.remove();
      tipNode = null;
      closeMenu();
      if (menuNode) menuNode.remove();
      menuNode = null;
      removeStagePanel();
      if (control && control.root) control.root.remove();
      control = null;
    } catch {
      // Presentation cleanup is best effort; ownership was already revoked by `alive=false`.
    }
  };

  /**
   * Handed to the extension regression tests, which run this file with a real DOM but no
   * Chrome. Nothing on the live page defines this hook, so nothing on the live page can
   * reach in through it.
   */
  if (typeof globalThis.CLF_TEST_HOOK === 'function') {
    globalThis.CLF_TEST_HOOK({
      controlState,
      stageView,
      goalStageView,
      settingsView,
      toggleMenu,
      closeMenu,
      renderControl,
      noteGoalTurn,
      maybeSendGoalReply,
      GOAL_STABLE_MS,
      INTERRUPT_WAIT_MS,
      emit,
      flush,
      observe,
      syncTheme,
      meterView,
      paint,
      renderStreams,
      foldBootstrap,
      injectControl,
      injectStage,
      pullActivity,
      activityPullDelay,
      currentActivityPullDelay,
      recoverConversationLoad,
      notePresentation,
      presentationPending,
      runCommand,
      startCompact,
      cancelCompact,
      refreshFiber,
      fiberFor,
      readDescriptor,
      /** Reading order, so a test can pin it against `src/shared/chronology.ts` directly. */
      chronological,
      streamTurnGroups,
      visibleStream,
      remountedStreamRecord,
      streamRootKeys: () => [...streamRootsByKey.keys()],
      /** So a test settles a turn by the real window rather than a copy of the number. */
      TURN_SETTLE_MS,
      APPROVAL_SETTLE_MS,
      DESKTOP_RECEIPT_MS,
      STALL_MS,
      GOAL_RETRY_MS,
      PRESENTATION_SCROLL_IDLE_MS,
      /** Test-only: production defaults ON; tests opt into renderer cases explicitly. */
      setRenderStream: (on) => {
        RENDER_STREAM = on === true;
        renderPreferenceReady = true;
      },
      renderStreamEnabled: () => RENDER_STREAM,
      setDesktopProjectInputForTest: (claim) => { desktopProjectInput = claim; },
      desktopProjectInputForTest: () => desktopProjectInput,
      desktopInputBusyForTest: () => desktopInputBusy,
      setShowTimes: (on) => {
        SHOW_TIMES = on === true;
      },
      setActivityWakeForTest: (on) => {
        testActivityWake = on === true;
      }
    });
  }
})();
