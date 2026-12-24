# Chat On Steroids — product logic and agent map

Read this file before changing the app. It explains the product, feature logic, owners and
working rules without requiring old worklogs. If the host injected only a prefix, read the
remaining file from disk. Then open the relevant implementation.

**QUALITY >> QUANTITY. Delete before adding.** Repair the earliest wrong identity, decision or
ownership boundary. Rewrite the affected area around its intended invariant and remove the
obsolete branches it replaces. Do not bolt on another fallback, watcher, timer, state machine
or mirrored authority. This permits a focused subsystem rewrite, not an unrelated redesign.

**The tree is shared and usually dirty.** Never reset, checkout, clean, broadly reformat or
overwrite somebody else's work. Read the current diff of every file you will edit. Re-read
changed lines before applying an older patch. Document the work and its actual validation.

**Reading order:** §§1–3 product/identities/evidence; §4 owners; §§5–18 feature contracts;
§19 debugging/tests; §§20–22 shipping, known gaps and completion.

**Meaning of the text.** “Intent” and “must” describe the behavior to preserve or achieve.
“Current” describes the checked implementation. A bug does not become product policy because
the code currently does it. Known implementation gaps are collected in §21 instead of being
mixed into the happy path as features.

Source alignment: **2026-09-17**, including the 2.1.14 release candidate. App/extension **2.1.14**,
bridge protocol **14** in the checked declarations (`package.json`, `src/main/version.ts`,
`extension/manifest.json`). This does not prove release, installation or live Chrome behavior.

## 1. What the whole app is meant to do

Chat On Steroids is a Windows/macOS/Linux Electron workspace around ChatGPT. The user can work
from the desktop app while ChatGPT generates answers in its own browser conversation. The app
sends instructions, records the conversation, supplies local tools over MCP, and coordinates
long-running work. The companion extension connects that browser conversation to the local
session. ChatGPT still owns model execution and its native account/model availability.

The product should feel like one continuous workspace: choose a project, send a task, watch
real progress, correct it while it runs, inspect what actually happened, and continue without
losing the project, history, workers or queued instructions when a chat grows too long.

### The user's normal path

1. **Set up access.** Approve folders and capabilities, configure a tunnel, connect Core in
   ChatGPT, and load/pair the companion extension. Desktop and Plugins are optional connectors.
   Connection, browser pairing and account model availability have separate status.
2. **Choose where work belongs.** Add a local project folder or use an unfiled chat. A project
   gives the session its working folder and root `AGENTS.md`; permission still comes from the
   approved roots. Removing a project grouping keeps its chats and folder association.
3. **Write a message.** Select an account-observed model and reasoning level, optionally attach
   files, choose ordinary/Goal/Loop behavior, and Send. The app freezes an input in its durable
   outbox before delivery. “Queued”, “put into the composer” and “ChatGPT accepted it” are
   different facts and should be presented that way.
4. **Work and steer.** The timeline combines native user/assistant messages with exact local
   tool results. An immediate correction can join an eligible tool response. An after-turn
   message waits for a verified completion. Native file uploads always use the browser send
   path. The queue remains editable until its exact entry has been claimed.
5. **Plan or automate deliberately.** A generated workflow gives the executor the whole job
   immediately and queues later verification checkpoints. Goal continues unfinished requested
   work and may stop. Loop keeps asking for deeper work within the same brief until switched
   off. Astra uses its finish-tool boundary for automatic continuation.
6. **Continue across time.** Workers sleep for reuse. Compact & Resume moves the same local
   session from old ChatGPT chat A to new chat B. History remains readable; queued work and
   project identity remain attached to the session. Recovery helps only work the app can still
   prove it owes, not arbitrary old chats.

### Feature vocabulary — keep these distinctions

| Concept | Meaning and intended effect |
| --- | --- |
| Local session | Durable identity for the work, its history, project and current ChatGPT binding. |
| ChatGPT conversation | Replaceable provider frontend; its id is not the durable session id. |
| Turn | One authored user-message generation and its exact response/work. Interim prose is not a final boundary. |
| Approved root | Filesystem access the user granted; may be a parent containing several projects. |
| Local project | Explicit folder association and sidebar grouping; grants no new permission. |
| Native ChatGPT project | Provider `/g/.../c/...` context; separate from the app's local folder catalog. |
| Goal objective | The requested finish line for one chat. It persists independently of a provider attempt. |
| Goal / Loop | Mutually exclusive modes of one driver. Goal can decide no further message is needed; Loop continues within scope. |
| Generated workflow / checkpoints | User instructions owned by the outbox; delivered at real finish/completion boundaries. |
| `update_plan` | The agent's displayed progress plan. It does not execute or consume queue entries. |
| `ask_user_to_run` / `user_request_status` | A step handed to the person (#1695): recorded and shown, never run by the app; only the person marks it done or skipped. |
| `session_finish` | Astra's explicit near-finish hold/notice boundary; does not mean the whole task is already verified. |
| Prime / worker | One owning conversation and its reusable subordinate chats. Several prime families may run independently. |
| Decision helper / planner | A role-specific chat that produces a continuation decision or workflow; it must not execute the reference task. |
| Code-mode `exec` | Bounded JavaScript composition of one MCP surface's tools. `exec_command` runs an OS process. |
| Stop / End turn / Block / Trust | Stop requests native generation cancellation; End turn releases a finish hold; Block revokes exact-chat local tool access. Trust is the separate explicit allow entry used only when strict chat allowlisting is on; broker-owned workers and committed resumed chats derive effective trust from their exact parent provenance rather than receiving copied Trust entries. |

### Product-wide invariants

- One meaningful fact has one owner. Other modules may project it, never independently decide it.
- User corrections extend the original task. Plans and automation must not quietly narrow it to
  whatever the last assistant answer happened to describe.
- Visible progress is truthful: no invented completion, lost attachment disguised as a file
  reference, sent claim based on insertion, or success based on a button click alone.
- Browser use is economical. Reuse an eligible document; one operation owns one elected tab
  across navigation and MV3 suspension. Startup, a wake socket and a maintenance alarm are not
  independent permission to open a tab. Missing receipts and user-closed elected tabs do not
  create another opening attempt. Transfer opening authority when it is handed out.
- Waiting chats and sleeping workers retain their durable history and identity, not an
  indefinite browser tab. Settled app-owned pages become eligible for New Chat reuse after
  two minutes without work and automatic closure after five. Fresh document/draft/generation
  checks remain mandatory; selected or recently accessed Chrome tabs veto idle closure, and pins veto closure and
  New Chat reuse. Terminal, blocked, cancelled, superseded and duplicate cleanup retains its
  separate authority. Unknown/personal ownership, live work and pending delivery are not idle.
  A Compact & Resume destination (origin `resume`) is the user's own chat moved forward, never an
  app-owned page: it is excluded from `managedConversations` (#1012).
- Opt-in idle page closer (#2303, `ui.idlePageCloseMinutes`: 0 off and the default; 15/30/60/120/240/480/1440 in the
  settings Browser page; a whole number from 1 to 4 acts as five minutes; a stored value that is not a whole number
  from 0 to 1440 loads as off and logs that it was damaged; a save of such a value is refused, logs the refusal and
  leaves the saved time unchanged; a missing value is off and silent). When on, the
  user's own recorded chats that the five-minute rule above never owns (`src/main/idle-page-close.ts`) are also granted
  for closure through `/status`: `closableConversations` plus `userIdleConversations` and `userIdleCloseAfterMs`.
  A chat is granted only when its page is open, its last recorded work (turn, tool call, final answer, delivered
  message; the time a session was created is not work) is at least the chosen time old, and nothing is running, queued, waiting or held: no open turn (stored or live), no running
  tool call, no queued, handed-out or deciding message, no ChatGPT approval card, no Goal/Loop, no continuation,
  live-work grant or waking worker, and it is not the destination of a Compact & Resume that is not finished
  (the new chat named by an open ticket as `to`, as the chat of its sent brief, or by the `resume` stamp of a session
  whose `fromSessionId` is that ticket's session; reason `continuation-destination`, #1012). The source chat of an open
  ticket is held by the continuation rule. Once the ticket is committed or aborted the chat counts as the user's own.
  A chat with no recorded work is never granted. The facts are read again, queue first and summaries last with nothing
  awaited after, right before the grant is made, so a turn recorded during the policy's earlier reads is seen. The
  resume stamp counts only for a chat that began after the ticket was opened, so a shadow left by an earlier aborted
  attempt of the same session is not held. The decision is logged once per
  chat and reason (`idle pages: ...`); waiting out the time is silent. The extension still keeps the selected tab,
  any tab read within the chosen time, every pinned tab, any unsent draft or generation (`clf-tab-close-check`) and any
  unsent journal. A closed chat keeps its session, history and queue; a later message reopens its page through the
  ordinary outbox. Chats the app never recorded are untouched. Off, nothing changes.
- Unknown identity fails closed where a wrong choice could mutate, attribute or message the
  wrong owner. Presentation can degrade visibly; execution must not guess.
- Every async result proves its original owner and epoch still apply. A → B → A navigation
  defeats a check of the selected id alone.
- Bound compressed bytes, decoded pixels, base64, text, structured results and queue growth at
  their respective owners. A small rendered preview is not a memory bound.

## 2. Runtime model and identities

There are four cooperating planes. Core, Desktop and Plugins are three logical MCP surfaces on
the local MCP listener; the browser bridge is a separate loopback service with separate auth.
The optional local control API (§18) is a third loopback listener for a trusted local caller; it
projects state, and with a second switch calls existing owners (the outbox's send and cancel, and the bridge's Stop).
It is not a plane of its own.

```text
ChatGPT model                         ChatGPT browser page
  | MCP via public tunnel               | native UI and conversation state
  v                                     | MAIN: fiber.js + usage.js
Core / Desktop / Plugins                | isolated: chatgpt-dom.js + content.js
  | secret path per surface             v
server -> registrar -> kernel       background.js (suspending MV3 worker)
  | live permission + caller proof      | journal, tabs, claims, ACKs
  v                                     | paired HTTP + wake-only socket
local files / processes / desktop       v
or external plugin manager           bridge.ts
  |                                     |
  +--------- recorder / sessions / input / continuation / agents / Goal
                                        |
                                ipc.ts -> fixed preload API
                                        |
                                Electron renderer workspace
```

The extension observes ChatGPT and performs authorized browser orchestration. It never executes
the model's local tool. The main process is authoritative about what a local tool actually did.
The renderer has no direct filesystem, command, secret or generic main-process authority.

### Identify the boundary before debugging

| Boundary | Identity that must survive |
| --- | --- |
| Filesystem | Approved root plus canonical real path, regardless of native/virtual spelling. |
| MCP ingress | Normalized HTTP request id. |
| Tool attribution | Request id → exact conversation id → local session epoch. |
| Browser observation/action | Conversation + Chrome document id + navigation epoch + message/turn id. |
| Session continuation | Local session id + continuation token + A/B lineage + send checkpoints. |
| Input | Outbox UUID + local session + elected browser owner or exact tool recipient. |
| Agent routing | Exact prime family/run incarnation + worker conversation; `worker-1` alone is ambiguous. |
| Workspace | Proven session/project or caller/agent key + cwd. |
| Terminal | Durable local session principal → process session id. |
| Renderer | Selected session/draft key + load generation. |
| Connection | Endpoint/tunnel generation. |
| Desktop input | Capture frame/accessibility ref + target geometry + helper generation. |

When four features break together, follow one concrete identity through these boundaries. Find
the first wrong fact, not the last UI that displayed it. Discovery vs enforcement, page vs
service-worker lifetime, and local session vs frontend id are recurring sources of mistakes.

### Lifetimes are part of the design

| Storage/lifetime | What survives | What it cannot prove |
| --- | --- | --- |
| App `sessions/` and named `state/` files | App restart; committed history and control intent. | That an old page is currently running. |
| Extension `storage.local` | Browser restart; pairing/disconnect intent, deferred revival metadata, command ACK custody. | A surviving tab/document or current account entitlement. |
| Extension `storage.session` | MV3 worker suspension; journal, tab/document registry, elections and live policy ownership. | A whole browser restart. |
| Content/Fiber memory | One document and its navigation epochs. | Anything after reload unless re-observed or restored from its actual owner. |
| Process manager | Running app's live/unread process sessions. | Process survival across a full app restart. |
| UI/local preferences | Drafts, expansion, theme/language/width as implemented. | Send receipts, task completion or tool permission. |

`durable.ts` provides queued temp-file→rename publication, not a database-grade power-loss/fsync
guarantee. `writeDurableNow()` is the required barrier before an acknowledged control transition
or browser side effect. Per-file queues allow independent writes; cross-file semantic ordering
must be explicit in the caller. Missing/corrupt auxiliary state logs and reads as null so the app
can start; authority ledgers can opt into strict reads, where only a missing file is empty
and unreadable data throws a generic error. Restore may only reconstruct facts from independent durable proof.

## 3. Intent, current source and evidence

For **what should happen**, use the current user request, these product contracts and the
load-bearing reasons in implementation comments. For **what happens now**, use current code with
a reproducible test or live observation. A test that encodes an obsolete invariant is evidence
of the old behavior, not permission to restore it.

Current declarations (`mcp/surfaces.ts`, `mcp/tools-*.ts`, `shared/*.ts`, package/version/manifest)
define the tool/config/wire contract. README and worklogs are secondary and can describe old code.

### Checked baseline

| Setting | Fresh installation | Migration / runtime rule |
| --- | --- | --- |
| Roots | None. | Root-requiring capabilities cannot be published usefully until a root is approved. |
| Tool capabilities | Current `defaultConfig()` starts all Core capability flags on; read-only off. | Omitted legacy flags use conservative `DEFAULT_CAPABILITIES`. Malformed existing config is conservative recovery, not fresh consent. A `ui` preference holding a value this version does not know (a newer app's choice, e.g. Firefox before 2.1.38) is dropped alone and uses its default; the original file is still kept as `config.json.unreadable-*`. |
| Recording | Always on; history is kept until a chat is deleted. | Config load normalizes the legacy `sessions.record`/`retainDays` to `true`/`0` (`config.ts`); `pruneSessions` is a no-op. Only an explicit chat delete or confirmed image-storage cleanup removes history. |
| Context / compaction | Advisory 400,000; limit rounded from advisory × 4/3; auto-compaction on at advisory. | Estimated local units. Automatic execution additionally requires live work, current ownership and eligible model/role. |
| Multi-agent | On, 2 simultaneous slot-holding workers **per family**, configured hard max 8; global worker admission cap Off (`0`, configurable through 64). | Legacy absent enabled/allow-unattributed fields remain false; an absent global cap remains Off. Existing choices stay exact. |
| Automatic worker worktrees | Off. | `multiAgent.autoWorktrees` requires explicit opt-in on fresh and migrated configs. Existing isolated worker leases retain their own workspace when the setting is disabled. |
| Wait for sub-agents | Off. | When on, a Goal/Loop chat's next automatic step waits for the workers that exact chat started. A chat with no run, or a run with no workers, waits either way. See §16. |
| Unattributed allowance | True on first launch. | Relaxes ambiguity fences only; known blocked/retired/superseded ownership stays enforced. |
| Auto-select Skills | Off. | When on, ordinary human-authored input with no explicit Skill directive may select at most one managed/imported Skill whose full id/name/display name is literally present after case and hyphen/whitespace normalization. Recognized Japanese particles may touch the full name; other word continuations and outer hyphen-joined compounds do not count as that name. Direct English/Japanese usage exclusions next to a name suppress that Skill, including coordinated lists and conflicting positive mentions. This is literal routing, not topic or general natural-language intent classification. If multiple matches remain or no name is present, nothing is selected; explicit `/id` or `/prompt id` always wins. |
| Strict chat allowlist | Off. | When on, every model-facing tool call needs exact attribution. Existing/direct browser chats require explicit Trust from the chat list. A fresh chat opened by the CoS composer gains an explicit Trust entry only after its exact opening row authoritatively binds to the new conversation. Broker-owned workers follow their exact owning prime and a committed Compact & Resume successor follows its durable source lineage. Block still wins, revocation is dynamic, and unattributed calls are refused even when the ordinary unattributed allowance is on. |
| Archive worker chats | Off (`multiAgent.archiveWorkerChats`). | #1460, #1701. A worker chat queues 2 min after its worker reports done (`onWorkerFinished`, from `publishFinish`; `dueAt`), and every chat the broker retires for good queues at once (`onWorkerChatsRetired`: an ended run, Clear workers retiring parked histories, or a parked history expiring after 7 days), in `worker-archive.ts` (`state/worker-archive.json`, version 3: queued jobs plus last archived/restored states, bounded to 2,000 of each for 30 days; expired records are ignored at load and lookup against the current clock without refreshing saved timestamps; version 2 archive records still load). A wake for such a chat is held in the bridge's `onReviveRequest` (`readyForWake`): a not-yet-started archive is dropped; an archived (or being-archived) chat gets an unarchive job first, handed out before archives as `{ conversationId: null, unarchive }` (an old extension reads nothing), retried from 15 s, and the wake is queued on `onWorkerChatReady` (unarchived, given up, or 90 s at most). Unarchiving ignores the setting. The extension's alarm pass takes one via `POST /worker-archive/next` (leased 2 min), asks any registered ChatGPT page (`clf-archive-chat`) to `PATCH /backend-api/conversation/<id>` `{ is_archived: true }` with the signed-in account, and reports `archived`/`unarchived`/`failed`/`deferred` to `POST /worker-archive/result`. An expired lease does not cancel a remote PATCH: a late success opposite to a retired job’s last settled state queues a corrective archive/unarchive, even after restart; unknown-chat and duplicate same-state results do nothing. The saved correction marker makes an unleased correction ignore stale receipts (logged), including after restart; once leased, receipts count as before. No bridge/extension wire fields change. A late unarchive also cannot consume a newer pending archive. `deferred` (no page) costs no attempt; failures back off from 5 min, 6 attempts or a week at most. ChatGPT's own reversible archive: nothing is deleted. Temporary Chats were rejected: tools work there, but a reload loses the conversation (2026-10-14). |
| Recover ordinary/agent tabs | Off. | Goal/Loop can independently justify recovery; history alone cannot. |
| Automatic Continue | On. | Unfinished-response recovery also serves enabled Goal/Loop. This switch controls ordinary chats; explicit Off survives and malformed config disables it. See §14. |
| Continue prompt | Built-in phrases (`ui.customContinue` unset). | Settings › Goal & Loop. The person's text (trimmed, at most 500 characters, `CUSTOM_CONTINUE_MAX_CHARS`) replaces only the Continue phrase of a silence-recovery Continue (`recoveryMessage({ custom })`, frozen in the outbox row when it is filed); the notice to check existing work and the optional playful aside stay. Empty, too long or damaged reads as unset. Fresh-turn rotation keeps `rotationMessage()`, which `goal.ts` recognises by its text. |
| Goal / Loop | Off, preferred mode Goal. Both decision backends default to ChatGPT, helper `gpt-6` High (`DEFAULT_HELPER_CHAT_MODEL`, which High runs on its thinking lane); a config holding a superseded helper (`SUPERSEDED_HELPER_CHAT_MODELS`: `gpt-5.6-sol`, `gpt-6-thinking`) adopts it on load. | API uses the configured OpenRouter/custom endpoint and stored model. These defaults are not account-availability proof. |
| Ordinary new-chat model | Automatic: no persisted model or reasoning override. | Optional `ui.defaultChatModel` / `ui.defaultChatReasoning` apply only to a fresh ordinary chat before it has a conversation selection. A recorded conversation or accepted opening input wins. Worker and Goal/Loop/Plan defaults remain separate. |
| Desktop | Windows on; macOS retains its off default and separate native OS consent; Linux supports extension browser control. | Existing screen/control grants also govern browser tools; unsupported native clipboard remains masked. No new per-tab permission dialog. |
| Shell/UI | Dark theme, minimize to tray, show tray icon on macOS (default on; `ui.showTrayIcon`), no automatic connector connection/login startup by default. | Optional browser/finish/plan choices are resolved by current config and their consumer, not invented from absent fields. |
| Command policy | Off, in Allowlist mode, with no rules. | Missing legacy settings stay Off; a missing mode defaults to Allowlist. Rules and mode persist while Off. An enabled empty Allowlist rejects every launch; an enabled empty Denylist permits simple supported commands. |
| Plugin auto-refresh | On. | Configs written before the setting existed read Off (schema default); conservative recovery also turns it off. While it is off and `ui.autoRefreshPluginsAsked` is not set, the window offers it once (`pluginRefresh:offer`); either answer sets `autoRefreshPluginsAsked`, which a settings save never clears. Local status/discovery never claims ChatGPT refreshed its connector snapshot. |
| Turn-done notifications | On (`ui.turnNotifications`, missing means on). | Codex's turn-completion notification. `turn-notifications.ts` watches session changes and notifies once per newer `lastTurnEndAt` of a top-level chat whose outcome is `completed` and has no new active turn, while the window is unfocused. Seeded from the session list at startup, so older turns never notify. Workers, helpers, chats whose Goal/Loop switch is on, and chats that got a Session-finish or stuck notice in the last 2 minutes stay quiet. The body is the answer's first paragraph as plain text (140 characters). On Linux, clicking this or a Session-finish notification explicitly requests the recorded ChatGPT conversation in the selected browser (`openSessionChat`: reuse the existing tab, otherwise open one). A missing or malformed recorded conversation ID is refused without opening a tab or focusing CoS. Windows/macOS still open the chat in CoS. The Session-finish notification's **Write Directly** action always opens the CoS composer. The native notice objects are retained for clicks/actions (bounded to 128 notices/24 hours) so a GC'd Electron wrapper cannot silently lose the click; logs distinguish the received click from the dispatched browser reveal, which does not guarantee OS window focus. Notice objects and click handlers belong to the current Electron process: a notification left visible by GNOME across an app restart cannot be relied on to respond to clicks; only notifications issued by the new process are actionable. No automatic browser activation happens until the user clicks. |
| Phone notifications | Off (`ui.phonePush`, missing means off). | ntfy (`phone-push.ts`, Settings → General → Phone notifications). Three kinds: needs you (the Session finish and stuck/approval notifiers), failures (tunnel loss), finished (the turn notifier hands every completed top-level chat over with `workedMs` from the turn's `turn_start` event, whether or not the window is focused). The phone keeps its own rules: kind switches, finished only after `finishedAfterMinutes` (null never, 0 always; an unknown length counts as long), quiet hours (local, may wrap midnight), away = `powerMonitor.getSystemIdleState(180)` is idle/locked/unknown, at most once per chat and kind in 2 min and 20 an hour; a message that did not arrive does not count. JSON publish to the server root (UTF-8 safe), optional Bearer token from secure storage (`ntfyToken`, IPC `phonePush:token`, `AppState.hasPhonePushToken`). By default a message only says what happened; `includeDetails` adds the chat's name, the answer's start and a `click` link to the ChatGPT chat. One `phone push:` log line per decision, never the message. `phonePush:test` sends now regardless of the rules. |
| Telegram (#1934) | Off: no token, no link. | A second phone destination beside ntfy, under the same rules and limits (`ui.phonePush.ntfy`, missing means on, turns ntfy alone off; its topic and server are checked only while it is on). `telegram.ts` (bot), `telegram-status.ts` (`/status`), `telegram-app.ts` (wiring). The person's own @BotFather token is in secure storage (`telegramBotToken`, IPC `telegram:connect`), never in `AppState`, a log line or a settings backup; Telegram's address carries it, so a network error quoting the address has it replaced by `<token>`. `connect` checks it with `getMe`, skips earlier updates, and shows an 8-character code for 10 minutes; `/start <code>` from a private chat links exactly that account (durable store `telegram-link`: user id, chat id, names). Linked: long polling (`getUpdates`, 50 s, outgoing only); messages and buttons from any other account are ignored and logged once a minute; commands older than 2 min (sent while the app was closed) are not answered; `/status` (counts, or with `includeDetails` up to eight named chats) and `/help` (also `/start`); anything else gets the command list. A needs-you message for a waiting approval card carries **Deny** only (never Allow: its own security review first); pressing it calls `requestApprovalAnswer(…, 'deny')` for exactly that card, answers "Already answered." when it is gone, and marks the message. 401/404 from Telegram stops the bot (`token-refused`); 409 (another app polls the bot) shows `conflict` and retries every minute. Unlink (`telegram:disconnect`) forgets the link and the token. `AppState.telegram` carries state, bot and account names and the pairing code. No desktop-question button: that question shows only while someone is at the computer and declines itself after 60 s. **Phase 2 (2026-10-31):** each notification about a chat is remembered with Telegram's message id (500 at most), so a reply acts on that chat. `/stop` (the app's Stop on its running or held turn, `stopSessionTurn`), `/pause` (Goal/Loop off, keeping which; the chat is saved in durable `telegram-paused` first) and `/resume` (back on, only for a chat paused from Telegram and still off) act on the replied-to chat, or else on the only chat they can mean (`telegramTargets`, own chats only): none or several get a sentence and nothing happens. A worker or helper chat is never a target and never gets a reply, also when its notification is replied to (`act` and `steer` look the chat up again); a held turn (`sessionHoldsTurn`: the stored open turn and the live recorder agree) counts as running for a bare `/stop`, a stored open turn alone never does. `/pause` means the running Goal/Loop chats first; its marker is kept only if the switch really went off, and any other control that turns the switch on (`onSessionAutomationChange`, `noteAutomationChanged`) ends it. Connecting a new token forgets the old bot's remembered notices. A settings import that turns `ui.phonePush.telegramSteer` on is listed as wider access; the form leaves an absent `telegramSteer` absent until the switch is touched, and shows it as saved after a refused save. Any other reply to a notification goes through `telegram-steer.ts` as the person's message (`sendDesktopInput`, mode by `ui.followUp` while the chat works), only with `ui.phonePush.telegramSteer` on (missing: off; a message can make ChatGPT run tools here), never to a worker or helper chat; its words never reach the log. A reply to an unknown or forgotten message does nothing and says so. |
| Sounds (#1802) | Off (`ui.sounds`, missing means off). | Settings → General → Chats → Play sounds. `main/sound-cues.ts` decides at the same three points that hand events to the phone (needs you, failed, finished): finished only while the window is not focused, nothing during phone notifications' quiet hours while those are on, at most once per chat and kind in 2 min. It sends `sound:cue` (`SoundCue` in `shared/sound-cues.ts`) to the window, which plays a short Web Audio tone (`renderer/sound-cues.ts`, no audio files); with no window (tray only) nothing plays. One `sound:` log line per decision except when off. Turning the setting on plays the finished sound once as a preview. |
| Fresh turns for long work | Every 30 minutes (`ui.rotateTurnMinutes`: 0 off, 20/30/45/60; missing or malformed means 30). | #1402. Measured: turns up to ~35 minutes ended cleanly, 37–64 minutes almost always broke; Stop + "continue" by hand never did. `turn-rotation.ts` `considerTurnRotation` runs on each attributed tool call (`noteCallAttribution`, after its `grantActivity`) for the chat's exact running turn. Once that turn's own `turn_start` is `rotateTurnMinutes` old, `input.ts` `fileRotationInput` files one `purpose: 'rotation'` direct-turn message (`rotationMessage()`, Core mention kept) into exactly that turn. The native send makes ChatGPT end the turn as interrupted and continue in a fresh one; the call in flight keeps its result. It must go in while that call still waits for its answer (#1662, measured 2026-10-18: 6/6 clean while a call ran; sent in the gap after a result ChatGPT sometimes queued it behind the reply, and a Stop during a call made the model run it again). So the kernel opens `rotation-hold.ts` `openCallHold` around recording an attributed call, rotation is considered only while `callHoldOpen`, and the bridge's `awaitRotationDelivery` holds the call's answer until the row is sent or settled; a row still unauthorized after 15 s is withdrawn (`withdrawUnsentRotation`, cancelled without an error) and the call answers. The page never stops a turn for it: offered no Send (ChatGPT shows only Stop at that moment), it sends nothing and reports `desktop_input` `fail` with `error` = `input.ts` `ROTATION_DECLINED` word for word and `detail: 'no-send'`; `failBrowserInput` cancels the row with that error, `rotationDelivery` answers `declined`, the held call answers at once, and `noteRotationDeclined` lets a tool result a minute later try again without spending one of the turn's two filings (at most six declines per turn; measured 2026-10-20 on Loop chats, where every continue fell on a Stop moment). Never for Pro, worker or helper chats, and never at the result of a Goal/Loop hold tool (`GOAL_HOLD_TOOLS`: `session_finish`, `keep_astra_on_forever`), which is Loop's next instruction. Goal and Loop chats rotate like any other (2.1.43): the rotated turn ends without a final answer, so no Goal/Loop decision is filed for it, and its continue is recorded with empty `authoredText`, which the Goal helper's transcript leaves out; never for a blocked chat, beside another pending message, or into a different turn. One per turn: a refused filing retries after 1 minute, one the page did not take after 5. Both rotation filings (`fileRotationInput`, `fileRotationContinueAfterStop`) also note their text with `noteAutomaticReply`, so the recorder marks the returning message `automatic` and the timeline never shows the app's own prompt as a person's steer (#2187, 2026-11-14). A rotation row is not `manualInput`: a page that cannot take it during the turn drops it rather than keeping it for after the turn, and the timeline raises no delivery notice for it. A message of the user's own cancels a rotation that was never handed out. |
| Stop fallback for fresh turns | On since 2.1.49 (`ui.rotateStopFallback`; disabled while fresh turns are off). Earlier configs are turned on once (`adoptStopFallback`, marked `ui.rotateStopFallbackAdopted`), because every earlier save wrote the old default; a later off stays off. | Where ChatGPT shows only Stop at a tool result it offers no Send for the continue (`ROTATION_DECLINED`, `no-send`). After `STOP_FALLBACK_AFTER_DECLINES` (2) such declines in one turn and the usual minute, the next held result takes the fallback instead of a third continue (`stopFallbackDue`/`noteStopFallback`, once per turn): `rotation-fence.ts` arms a fence (the kernel refuses that chat's calls with `ROTATION_FENCE_REFUSAL`, nothing runs, so a Stop landing mid-call cannot repeat a call, #1662), and 500 ms later `stopSessionTurn(…, { rotation: true })` queues the native Stop without turning Goal/Loop off or cancelling Compact & Resume. The stopped end of exactly that turn lifts the fence and files `fileRotationContinueAfterStop`: a `purpose: 'rotation'`, `afterStop: true` ordinary message (no `directTurn`), which `typedAfterStop` lets through once the turn shows stopped and nothing runs. The fence lifts at the processed stopped end (which files the continue), at once when the page reports it could not send that Stop (a terminal-failure receipt) or when the person's own Stop takes the turn over (no continue follows; the pending Stop is first saved without its `rotation` mark, `withdrawStopRotation`, so a restart restores neither it nor its fence), or after the Stop's 120 s budget plus 15 s (`FENCE_MS`) without a stopped end; fences are kept in the durable store `rotation-fences` (`[{ conversationId,
turnId, until }]`) and `restoreCommands` brings back what is left of each (`restoreRotationFences`), so a restart
after ChatGPT took the Stop but before its stopped end still files the continue; the fresh-turn Stop
goes out only once its fence is on disk (`armRotationFence` resolves) and half a second after every call answer of the chat has gone out (`afterCallsAnswered` in `rotation-hold.ts`, at the latest 10 s; a Stop while a call still runs makes the model run it again, #2238), and not at all when it cannot be saved; a fresh-turn Stop carries `rotation: true`, so after a restart a pending one re-arms its fence for what is left of that time. With fresh turns at 0 minutes no fallback Stop is taken, even after declines. The after-Stop continue stays owed until it is sent (`owed-continue.ts`, #2131): the stopped end that files it also notes the obligation, and while the chat is quiet for 45 s (any page report or tool call of that chat restarts the wait) a continue the page refused before Send is filed again, at most 4 times in all and for at most 2 hours; it ends when the continue was sent, anything else was written in the chat (the person's message, here or in ChatGPT), the chat is gone, or the person's own Stop. A running turn only postpones it. Live 2026-10-20 (VM): Stop 1 s after a result, then "continue", repeated no step (2 runs). |
| Follow-up behavior | Join the running turn (`ui.followUp: 'steer'`; a broken value loads as that). | Codex's "Follow-up behavior". Each running turn starts the composer's delivery choice from this default (`queue` selects After this turn); a choice made in the send menu lasts for that turn. Cmd/Ctrl+Shift+Enter sends the other way (`sendComposer('auto' \| 'after-turn')`); with no running turn it is an ordinary send. |
| Enter key | Enter sends (`ui.enterSends`, missing means true). | Codex's "Enter key behavior". With `false`, Enter adds a line in the composer and Cmd/Ctrl+Enter sends; Shift+Enter always adds a line and Cmd/Ctrl+Shift+Enter keeps sending the other way (Follow-up behavior). |
| Code checkpoints | Off (`projects.codeCheckpoints`; missing or malformed means Off). | Settings → Workspace, Folders: “Save a checkpoint before each turn's first edit”. `checkpointBeforePatch` reads `getConfig()` in the main process at capture time (never a renderer claim), so a flip applies to the next patch without a restart. Off stops new turn checkpoints only: existing ones stay listed in Review and Restore, including its own “Before restore” undo entry, keeps working. §10. |
| Keep awake | The computer (`ui.keepAwake` on, missing means on; `ui.keepScreenAwake` off). | Codex's "Prevent sleep while running". One select: Off / The computer / The computer and screen. `keep-awake.ts` holds `powerSaveBlocker` (`prevent-app-suspension`: the system stays awake, the screen may sleep; with `keepScreenAwake`, `prevent-display-sleep`, because Windows Modern Standby laptops go to standby once the screen turns off whatever else is held, and the hold is swapped when the choice changes) while any session is working by `sessionWorkingAt` with the bridge's `sessionActivityExpiresAt` deadline, so a chat that died mid-turn releases it when its deadline passes. Refreshed on session changes, at the nearest deadline, every 60 s and when the setting changes. |
| Browser bridge port | Auto. | `ui.browserBridgePort` accepts Auto or 8765–8769. Auto falls back to 18765–18769, then 38765–38769 (`BROWSER_BRIDGE_AUTO_PORTS`, mirrored by the extension's `PORTS`; #1314: Windows reserved the primary range). Effective `CLF_BRIDGE_PORTS` overrides it and disables the Settings control. |
| Background chats | On. | Omitted legacy settings use On; explicit saved On/Off remains exact. Cold Windows startup requests a minimized browser window. |
| Background placement | Window. | `ui.backgroundPlacement` `'window'` / `'group'` (an unknown saved value reads as `'window'`), published in `/status` as `backgroundPlacement`. Group mode puts every background tab in one collapsed "Chat On Steroids" tab group in the last-focused normal window (never the background window, never incognito), then keeps using it; failures fall back to the minimized window. No follow and no compaction tab selection in the user's window (#128). |

Keep evidence levels separate in all reports: **source → tests → build → package → installed
payload → live browser/device/provider behavior**. Passing one level does not prove the next.
For a shipped-version question inspect the immutable tag and installed bytes; a dirty tree with
the same package version is not equivalent.

## 4. Ownership map

Paths in this section are repository-relative. Most mechanisms have `main`, `shared` and
`renderer` halves; follow the authoritative main/shared owner before changing presentation.

| Area | Files and responsibility |
| --- | --- |
| App shell | `src/main/index.ts`, `window-lifecycle.ts`, `window-layout.ts`, `window-icon.ts`, `tray-image.ts`, `shutdown.ts`: bootstrap, activation, geometry, tray and bounded exit. |
| Config/security | `src/main/config.ts`, `platform.ts`, `secrets.ts`, `sandbox.ts`, `redaction.ts`; `src/shared/types.ts`, `capabilities.ts`: permission and host projection, secrets, approved paths. |
| Publication | `src/main/connection.ts`, `mcp/server.ts`, `mcp/surfaces.ts`, `tunnel/{index,health,locate}.ts`, `diagnostics.ts`: endpoint/tunnel generation and truthful status. |
| Local control API | `src/main/control-api.ts`, `src/main/control-reads.ts`, `src/main/control-actions.ts`, `src/shared/control-api.ts`: opt-in loopback listener, per-launch token, allowlisted read-only projections of other owners, and (behind `controlApi.allowActions`) send and cancel through the outbox and Stop through `stopSessionTurn`. Owns no fact. The session list and event page it serves come from `session/read-model.ts`, the same functions the renderer's IPC handlers call. |
| Send check (#1794) | `src/main/send-check.ts`, `src/shared/send-check.ts`; gates in `bridge.ts` (`/input/claim`, `/commands/redeem`), `goal.ts` (`sendCheckAllows`), `session/finish.ts`, `mcp/tools-core.ts` (agents `message`) |
| Tool dispatch | `src/main/mcp/{tools,kernel,inbound,call-context,tool-declarations}.ts`, `tools-core.ts`, `tools-desktop.ts`, `tools-plugins.ts`: declarations, exact caller, live guards and evidence. |
| Code composition | `src/main/mcp/code-mode-{tool,runtime,worker}.ts`: surface-scoped `exec`, QuickJS admission, limits and explicit emissions. |
| Instructions/plan | `src/main/mcp/{instructions,coding-instructions,plan-tool}.ts`, `src/shared/agent-plan.ts`, `src/renderer/agent-plan.ts`: executor contract and displayed progress plan. |
| Local files/processes | `src/main/{rawfs,fsops,search,ripgrep,env,toolchain,exec,exec-hints,text-match,diffstat}.ts`, `src/main/codex/*`, `src/shared/background-exec.ts`: bounded filesystem/shell implementation and the read-only renderer projection of live exec children. |
| Terminal custody | `src/main/codex/{manager,ownership,unified-exec,unified-exec-constants,shell,command-batch,head-tail-buffer,truncate,exec-output}.ts`. |
| Patching/images | `src/main/codex/apply-patch/*`, `codex/{filesystem,read-backend,view-image}.ts`. |
| Code checkpoints | `src/main/checkpoints/`: per-turn Git tree snapshots taken before a turn's first patch, their ledger, and confirmed per-file restore. `project-git.ts` projects the comparison. |
| Projects/cwd | `src/main/projects.ts`, `workspace.ts`, `src/shared/projects.ts`: explicit local folder catalog, session binding, inherited/learned workspaces. |
| Project Files UI | `src/main/project-files.ts`, `project-file-watcher.ts`, `src/shared/project-files.ts`, `src/renderer/{file-panel,file-code-editor,file-pdf-viewer,work-panel-resize}.ts`: bounded project views, revision-checked saves and renderer-owned drafts. |
| Durable history | `src/main/session/{store,recorder,correlation,summarize,progress}.ts`, `src/shared/{session,chronology}.ts`: canonical messages, tool truth, chronology and indexes. A tool call's `summary` (title, detail, metric) is recorded in English from a fixed set of phrases; `src/renderer/tool-titles.ts` translates them where they are shown (tool cards, the live activity line, sub-agent activity and cards), saved chats included, and leaves anything else (paths, commands, errors) as recorded. A new phrase in `summarize.ts` needs its row there and its catalog entries (`test/tool-titles.test.ts` runs every phrase through it). |
| Input | `src/main/session/{input,start-input,input-history,input-attachments,input-images,prompt}.ts`, `src/shared/{input,user-prompt}.ts`: outbox, native files, prompt frame and receipts. |
| Finish/planning | `src/main/session/finish.ts`, `task-request.ts`, `goal.ts`, `src/shared/{finish,task-progress}.ts`: held turn, decision/plan invocation and cancellation. |
| Continuation | `src/main/session/{continuation,resume-gate,handoff,handoff-prompt}.ts`: A→B transaction, send ambiguity and exact brief. `sessions:compact` / `compactSession(id, focus?)` and durable continuations carry an optional one-off `focus` (at most `MAX_COMPACT_FOCUS_CHARS`, refused when longer rather than silently truncated; normalized to `null` when absent/damaged in saved WALs) for `/compact <focus>`. |
| Automation | `src/main/goal.ts`, `src/shared/{goal,goal-templates}.ts`: objectives, switches, obligations, provider/helper decisions. |
| Agents | `src/main/agents.ts`, `src/renderer/{agent-panel,agent-communication,agent-activity}.ts`: independent prime families, staged mutations and addressed messages. A worker opens on its Activity (#105): its task, its tool calls once each in first-appearance order with their latest record, and the files its successful calls changed; `sessions:events` with `actions: true` reads only `session_start` and `tool_call` rows for it, and a window without `session_start` says earlier actions are in the conversation. |
| Worker Git worktrees | `src/main/worktrees/`, `src/main/workspace.ts`: approved isolated checkouts, marker-verified ownership and exact worker workspace resolution. |
| Browser orchestration | `src/main/bridge.ts`, `browser.ts`, `browser-startup.ts`, `browser-wake.ts`, `browser-window-layout.ts`, `browser-preferences.ts`; `src/shared/browser-preferences.ts`. |
| Built-in browser | `src/main/cos-browser/` (`selection.ts` opt-in loading, `index.ts` lifecycle, `host.ts` windows/tabs/extension/sign-in, `tab-model.ts`, `chrome-api.ts`, `extension-worker.ts`, `match-pattern.ts`, `sign-in.ts`, `sign-in-transfer.ts`); `src/preload/cos-browser{,-worker,-sign-in}.ts`; `src/renderer/cos-browser.{html,ts,css}` toolbar and `cos-browser-sign-in.{html,ts,css}` Google sign-in card; `src/shared/cos-browser-sites.ts`. See §13 Built-in browser. |
| Extension | `extension/{manifest.json,chatgpt-dom.js,content.js,fiber.js,background.js,usage.js,overlay.css,popup.html,popup.css,popup.js}`: injection worlds, native observations/actions, journal and UI. |
| Models/usage | `src/main/chat-models.ts`, `session/usage.ts`, `provider-usage.ts`, `usage-tool.ts`; `src/shared/{chat-models,usage,provider-usage}.ts`; `src/renderer/{chat-models,context-meter,usage}.ts`: account observations vs local estimates. |
| External plugins | `src/main/plugins/{catalog,installer,manager,exposure,oauth}.ts`, `plugins-ipc.ts`, `plugin-refresh.ts`, `src/shared/{plugins,plugin-refresh}.ts`, `src/renderer/plugins.ts`. |
| Renderer boundary | `src/main/ipc.ts`, `edit-context-menu.ts`, `src/preload/index.ts`; `src/renderer/{main,chat,dom,tool-result,timeline-scroll,sidebar-resize,browser-preferences,i18n}.ts`, `locales/{es,zh-CN,zh-TW,ja,tr,fr,pt-PT}.json`, `index.html`, `styles.css`. |
| Appearance | `src/shared/appearance.ts`, `src/main/appearance-schema.ts`, `src/renderer/appearance.ts`: bounded saved colors/typography (including line spacing and the bundled Atkinson Hyperlegible Next in `src/renderer/fonts/`), field-wise Settings merge, immediate semantic CSS projection. `window-layout.ts` shares native caption/backing colors. Optional `highContrast` (missing = off): `effectivePalette()` swaps in a black or white page and `paletteTokens(…, high)` draws text at 7:1 and lines at 3:1 against the hovered surface; the chosen palette stays saved underneath. `ACCENT_PRESETS` are eight light/dark accent pairs (AA as text, 3:1 as a control); a preset writes both themes' `accent`. |
| Native Desktop | `src/main/computer/{index,helper,browser-chords,windows-api,windows-capture,windows-apps,windows-keys}.ts`, `src/shared/windows-computer.ts`, `mcp/tools-desktop-{windows,macos}.ts`, `native/macos-desktop-helper/*`, `native/macos-desktop-addon/*`. |
| Direct browser control | `src/main/browser-control.ts`, `mcp/tools-browser.ts`, `src/shared/browser-control.ts`, `extension/browser-control{,-page}.js`: short-lived RPCs, session-owned debugger tabs, bounded DOM/diagnostics and background input. |
| Delivery/build | `src/main/{update,extension-path,version,logger,durable}.ts`, `electron.vite.config.ts`, `electron-builder.yml`, `scripts/*`, `.github/workflows/*`, `vitest.config.ts`. |

### One durable fact, one authoritative owner

| Fact | Owner / storage | Publication rule |
| --- | --- | --- |
| Permissions and settings | `config.ts` / `config.json` | Validate every load/save; enforce effective current capabilities at use. |
| Credentials | `secrets.ts` / encrypted `secrets.bin`; plugin OAuth's encrypted installation store | Main process only; publish updated cache after the encrypted write. |
| Session/current chat/project | `store.ts` / `sessions/<id>/meta.json` | Rebind is the semantic A→B commit. |
| Exact request ownership | `correlation.ts` / `state/request-correlations.json` plus recorded proof | Native request proof establishes the session epoch and scoped provider-session bindings. Derived owners commit before publication; native request proof supersedes a derivation. Startup trusts a complete ledger and scans history only to migrate an older one. |
| Running exec process | `UnifiedExecProcessManager` process memory plus `codex/ownership.ts` custody | The manager is the only live-process authority. A yielded child may start under temporary request custody; exact correlation promotes it to the durable session. IPC/preload/renderer only project that owner-scoped state and may request an ownership- and incarnation-checked stop. |
| Authored message | `store.ts` / canonical message shard | Replace by stable identity, preserving origin chronology. `turn_messages` from `/events` may mark unfinalized extension `assistant_message` shards of that `turnId` `retracted: true` when absent from a complete non-continued turn snapshot (fenced by `docId`, monotonic `docSeq`/`observedAt`, and `settled` for cross-document cleanup; `eventTokens` = 0, hidden on non-incremental reads, cleared if re-observed). |
| Turn round outline | `recorder.ts` `turn_trace` → `store.ts::writeTurnTrace` / `sessions/<id>/traces/<turnId>.json` | Validated by `shared/turn-trace.ts`; the newest outline replaces the turn's; never an event or evidence. |
| Agent progress plan | `request-plans.ts` → `store.ts::updateSessionPlan` / `sessions/<id>/plan.json` | Request-scoped storage before proof; exact session and invocation ordering on attachment; atomically replace the whole plan. |
| Input and checkpoints | `input.ts` / `state/session-input.json` | Serialized acceptance, frozen payload, exclusive claim and receipt; stages belong here. |
| Native upload originals | `input-attachments.ts` / `input-attachments/` | Immutable bytes, opaque ids; outbox owns membership and retention. |
| Project catalog | `projects.ts` / `state/projects.json` | Serialized catalog mutation; session metadata owns association. |
| Chat groups and pending group placement | `chat-groups.ts` / `state/chat-groups.json` | One optional `move` intent is saved with the catalog and old membership before a project-changing group move. The session's saved project decides recovery; groups never write a project. |
| Code checkpoints | `checkpoints/store.ts` / `state/code-checkpoints.json`; tree objects in the project's own Git object store | Entry written only after `write-tree` returned its tree. Bounded per project (20); a restore's "Before restore" entry never evicts the checkpoint being restored (the oldest other one makes room). An evicted or pruned tree reads as unavailable, never as an empty comparison. |
| Browser commands/results | `bridge.ts` / `state/bridge-commands.json`; extension ACK outbox | Intent and exact lease before text; receipt durable before ACK custody is retired. |
| Direct browser tool calls | `browser-control.ts` process epoch/pending claims; extension `storage.session.cosBrowserControl` | One claim per command; browser incarnation plus local-session tab lease. MV3 retains custody/receipt, never replays input. App restart invalidates outstanding claims. |
| Workers and inboxes | `agents.ts` / swarm snapshot and retired-worker fences | Stage → critical durable snapshot → publish/open/report. |
| Compaction | `continuation.ts` / continuation WAL + session metadata | Disk ownership decides restart outcome; transport phase alone does not. |
| Goal control | `goal.ts` / `goal-objectives`, `goal-switches`, `goal-replies`, `goal-outcomes` | Objective, mode and reply debt are separate concepts; draft memory is disposable. `goal-outcomes` keeps only a chat's "goal is met" decision for the window across a restart; a newer draft, a switch change or a new objective clears it, and it never drives anything. See §21 for remaining atomicity gaps. |
| Stop/block/finish | Stop command; `blocked-chats.ts` durable set; finish facts in recorded progress/session projection | Each names exact chat/turn; no false terminal event. The window's Stop (`sessions:stopTurn`, preload `stopSessionTurn(id, expectedTurnId, expectedConversationId?)`) names the turn and the ChatGPT chat it was shown for. When that turn is no longer the page's running one (`active_turn_changed`), ChatGPT is asked to stop nothing, and `bridge.ts` `endOwnWorkAfterStop` ends the app's own work for that chat only (Goal/Loop off, a pending Compact & Resume cancelled unless already committing, the named turn's silence recovery, rotation fence and unsent automatic Continues withdrawn via `input.ts` `withdrawOwnContinuesAfterStop`). It changes nothing when the session has moved to another chat since: that guarantee needs the named chat, which the window always sends when its controls name one (also when main's own read of the controls fails); a caller that names none gets the session's current chat. The answer is a sentence for the person, not the code; the control API keeps `409 turn_not_running` and ends nothing (#2066). |
| Browser repair | `bridge.ts` process-memory episodes | Re-earn from live evidence; never restore an old reload token as action authority. |
| Catalog/usage | Saved successful `chat-models`; derived `usage-cache`; live usage snapshot | Catalog is observation, not a send receipt; estimates are not provider billing. |
| Connector refresh | `plugin-refresh.ts` / `state/plugin-refresh.json` | Exact installed app id + schema fingerprint, claimed before Refresh, verified after. |
| Connector proof | `connector-proof.ts` / `connector-proof.json` | Per surface and tunnel: newest request, tool call and installed evidence from earlier runs. Setup reads it as "created in ChatGPT"; it is never call authority. A changed tunnel id has no proof. |
| Control API endpoint | `control-api.ts` / `control-api/{token,endpoint.json}` | Per launch, only while the listener runs. Token written before the endpoint; endpoint removed first on stop. A crash can leave both behind, so a caller must still reach the port. |

## 5. Startup, configuration and shutdown

**Intent:** open a usable local workspace, restore accepted work consistently, and exit without
leaving an invisible process, tool, writer or installer competing with the next launch.

Display branding is presentation only. `src/main/app-brand.ts` owns the development predicate
(`!app.isPackaged || COS_DEV_BRAND === '1'`) and composes the display label from
`src/shared/app-brand-name.ts`. `state:get` adds optional `AppState.displayName`; the renderer
uses that label, or the production base name for older snapshots. Do not derive app.name,
appId, productName or userData from it. The macOS application menu keeps its native identity.

The single-instance lock must be won before touching shared userData. The losing process marks
itself quitting immediately; `app.quit()` alone does not stop module evaluation. Activation from
second-instance/tray/Dock is gated until restore, CSP, permissions and IPC are ready. Once quit
begins, no delayed startup callback may re-enable window creation.

Startup initializes config/secrets/session/durable paths, restores the saved model catalog and
plugin manager, loads Goal ledgers, exact correlations and blocked/trusted chat policy, then retired workers
and every active/dormant prime family. Persistence hooks exist even when multi-agent is Off.
Continuation restore follows swarm restore because it may repair prime ownership. IPC/input
hooks precede browser traffic. Then the secure window/tray, bridge for recording or agents,
the opt-in local control API, optional connector
auto-connect and updater lifetime begin.
The current first-window model-discovery exception is noted in §21.
A restored catalog is observed again only on Refresh, after a send whose model could not be
confirmed, or once per saved Settings choice it does not offer (Goal helper, default worker:
`refreshForUnoffered`). Those two are passive: they ask an open ChatGPT page, never open a browser.

macOS builds are ad-hoc signed, so the Keychain trusts each build by its code hash and the first
launch of a new build waits on the login-password prompt before it may read the safeStorage key.
Every `safeStorage` call in `secrets.ts` goes through `keychain()`, which first awaits
`keychain-notice.ts::beforeKeychainRead()`: when the executable's fingerprint (version, size,
mtime) differs from `keychain-build.json`, main sends `keychain:waiting` true to a loaded window and
waits up to 1.5 s for `keychain:noticeReady` (5 s for a window still loading; no window, no wait).
All first callers share that one gate, because the first call of any kind (the availability check
included) sets up the encryptor. The renderer shows `#keychainNotice` only if `keychain:waiting`
false has not come within 600 ms. A successful call records the build; a refused one does not.
`keychain()` also counts calls in flight (`keychainReadPending()`). While one is still waiting on
the prompt, Chromium's teardown waits for it too and `app.exit()` never returns, so the shutdown
sequence's exit hook ends the process with `process.reallyExit()` on macOS in that case, after
every phase and the final log flush.

Settings use validated current config and `effectiveCapabilities()`. Fresh-install defaults,
legacy omitted fields and malformed-file recovery are three different cases. User choices must
not be widened because a newer version added a field. Read-only derives from the write-capability
set; adding a new mutating capability must make it read-only-blocked automatically.

Setup profiles switch only Core/Desktop/Plugins tunnel IDs and the tunnel API-key identity.
The active IDs remain in `config.tunnel`; `config.setupProfiles` contains inactive snapshots
only. `setup-profiles.ts` switches both in one queued config commit, incrementing `profileEpoch`.
Keys remain in `secrets.bin`: the original profile keeps `openaiApiKey`, others use `setup:<id>`.
A `secrets.bin` that working secure storage cannot read (lost key after a keychain reset or a moved
profile, a damaged file, Linux `v10` ciphertext) is never composed over: every mutation fails with
"The saved keys could not be read". `AppState.credentialsUnreadable` reports that state (only a
read can set it; unavailable storage is the separate `secureStorage` state), and the window shows a
notice whose Start fresh asks first, then calls `credentials:start-fresh`. That tries one more read
and, only if it still fails, renames the file to `secrets.unreadable-<UTC stamp>.bin` (kept, never
read again) and starts an empty store. It returns whether anything was set aside.
Settings backup (`settings-backup.ts`, Settings → General → Backup): a JSON file
(`format: "chat-on-steroids-settings"`, `version: 1`) holding exactly what the Settings form saves
(`settingsForBackup(settingsPatch, config)`: a setting never changed, so not stored, is written as
`null`; on import `null` unsets a single setting where the schema allows unset and is ignored
elsewhere, and a whole section as `null` (never set up there, e.g. `ui.phonePush`) keeps today's
section, while a setting the file lacks, from an older backup, keeps today's value), minus per-computer parts: `connectorSuffix`, `tunnel`,
`ui.browserBridgePort`, `mcp.persistentUrls`, `ui.browserPreferences`, `ui.cosBrowserTrayHint`,
`ui.autoRefreshPluginsAsked`, `ui.startAtLogin` (roots, setup profiles and everything outside the form were never in it). IPC: `settings:export` { includeKeys, passphrase? } writes through a save
dialog (atomic, mode 0600); `settings:importPick` reads and checks a file in the main process and
returns `SettingsBackupChoice` (a one-use token, the changed dotted paths, the key count);
`settings:importApply` { token, includeKeys, passphrase? } opens the keys first (a wrong passphrase
changes nothing), then overlays the backup on today's settings (`overlaySettings`: a missing field
keeps today's value, an unknown one is ignored, lists are whole) and runs the same `saveSettings`
the form uses, with all its effects, then writes the keys with `setSecrets` in one commit. The
preview counts only what that save really applies (`importPlan` runs `mergeSettings`), plus
`ui.language`, which the import includes in its guarded settings commit. A value the schema
refuses refuses the whole file (`invalid-settings`); a preview retains the portable setting
values it confirmed, not just the changed/wider field names. If those values changed, even within the same field, the import is
refused and its token dropped. The check runs again inside the config mutation queue, after
any earlier save; per-computer fields excluded from backups do not invalidate the preview.
The imported language commits with those settings, not in a later write that could overwrite
a window's newer language choice. Ordinary form saves still preserve the current language.
A save that fails after it wrote the settings (login item, control API, worker history) still
gets the language and keys, and the reply carries its message in `warnings`.
An unreadable key store refuses an import with keys before anything changes; a key write that
still fails after the settings were written is a warning ("…could not be stored"), `keyCount` 0.
A short export passphrase is refused before any key is read. Keys
travel only when ticked: `openaiApiKey`, `openRouterApiKey`, `customProviderApiKey`, `ntfyToken` (#1800), `plugin:*`
(never `bridgeToken`, `setup:*`, `mcp:path:*`), sealed with scrypt (N 2^17, r 8, p 1) and
AES-256-GCM (16-byte tag, AAD = format/version); a crafted file's scrypt cost is bounded. Keys
never reach the renderer. A backup's `ui.language` also switches the renderer's language.
Settings writes fence changed tunnel IDs by profile identity/epoch; key writes name their exact
profile. Connection lifecycle reuses the selected key and reconnects when the OpenAI profile
epoch changes, even if its tunnel ID matches. Each Core MCP endpoint generation freezes the local
Setup profile ID that created it while roots/capabilities remain live: a config switch may precede
old-endpoint drain, so late accepted calls must retain the old connection provenance. This ID is
not a provider account ID. Roots, chats, model observations and other settings stay shared.
Removing a profile removes its inactive snapshot and encrypted key; removing the active profile
selects a survivor in the same config commit. The last profile cannot be removed.
Appearance's profile popover uses content-sized bounded width and a grid with a fixed delete
column. Keep its right edge anchored to the selector and long names inside the viewport;
the general `.setting .btn` flex rule must not collapse the name's share of the row.

Renderer settings save `{base, patch}`. Main performs a field-wise three-way merge so an unchanged
form field cannot undo a newer browser-side setting. Renderer saves also serialize snapshots
from the latest requested state, preserving fast successive edits. Disable side effects are
ordered: revoke/park worker execution and durably retain history, cancel its commands while the
bridge is available, then stop unnecessary bridge/publication resources.

The BrowserWindow keeps context isolation, sandbox and web security on; Node integration and
webviews off. CSP, permission denial, navigation/window restrictions and fixed preload methods
remain intact. OS consent for Desktop is independent from the app's settings.
The macOS window permits native fullscreen through its green titlebar control. A fresh main window
keeps the existing maximized first presentation until ordinary geometry has been observed. The named
`window-bounds` durable state keeps the normal rectangle plus whether the window was maximized;
legacy bare rectangles remain valid normal-window state. Restore the rectangle only onto an active
display, clamp it to the current work area, and fall back to the primary/maximized default for
malformed or fully offscreen state. A remembered maximized window is maximized again only after its
normal rectangle is restored, so un-maximizing returns to that rectangle. Minimized/fullscreen
transitions and maximized geometry never replace the remembered normal bounds.

`durable.ts` serializes per filename, atomically replaces JSON and retries failed generations;
lazy snapshots materialize at the write boundary. Independent files may flush concurrently.
Cross-file semantic transactions require the owner's explicit awaits, not a global disk queue.

Shutdown owns an ordered, bounded sequence: stop admission and drain accepted HTTP work; stop
process/native/plugin/tunnel resources; flush recorder work; flush sessions and named state;
flush operational logs; hand off an eligible verified update; finally `app.exit(0)`. Every
long-lived timer, process, socket, subscription and writer needs a shutdown owner. Per-task
timeouts do not replace a bound on the whole teardown. Ordinary reconnect/disconnect must not
drop an accepted mutation just to finish quickly; final shutdown has its explicit drain budget.

## 6. MCP surfaces, instructions and code mode

**Intent:** ChatGPT discovers capabilities in three comprehensible groups and every invocation
still checks live policy. Schema visibility is never the security boundary.

| Surface | Advertised operations under current eligibility |
| --- | --- |
| Core — `chat-on-steroids-core` | `read`, `view_image`, `find` when command execution is off, `apply_patch`, `exec_command`/`write_stdin`, `ask_user_to_run`/`user_request_status`, `update_plan`, `agents`, `session_finish`, code-mode `exec`. |
| Desktop — `chat-on-steroids-desktop` | All Chromium extension hosts: `browser_tabs`, `browser_snapshot`, `browser_screenshot`, `browser_console`, `browser_network`, `browser_navigate`, `browser_action`, `browser_evaluate`. Windows additionally exposes 13 Window2 operations, clipboard and `exec` with `sky`; macOS adds `observe`/`computer`. Surface `exec` composes browser tools too. |
| Plugins — `chat-on-steroids-plugins` | Enabled external tools with their upstream names and schemas, plus code-mode `exec` when that composition name is available. |

`read` needs read/browse/metadata as appropriate; images need read; patch checks each hunk's
create/edit/move/delete permission; command controls both terminal tools.
Recording controls `update_plan`; recording plus command (or Read-only over command) controls
`ask_user_to_run`/`user_request_status`; multi-agent controls `agents`;
the finish setting controls `session_finish`. Windows publishes four observation methods under
screen access, nine input/launch methods under control, and clipboard methods under their own
permissions. Multiline `type_text` additionally requires clipboard write. macOS `computer`
registration can exist for control or clipboard access; each action rechecks its own permission.

`mcp.browserToolsEnabled` (Settings → Desktop permissions, default on) controls only CoS's model-facing browser MCP tools. Explicit changes invalidate discovery and refresh publication; live browser dispatch and queued browser work recheck the switch. Native permissions, companion transport and external MCP plugins are unchanged.

ChatGPT may cache one surface's complete tool list. Core/Desktop exposure is monotonic for an
endpoint lifetime: a previously exposed schema can remain while a revoked handler returns
`TOOL_DISABLED`. The `find` vs terminal choice freezes at discovery. Reconnect establishes a
new clean shape; current config still governs every call. Each registrar refuses foreign names;
there is no merged hidden dispatch. Plugin exposure follows its separate dynamic manager.
Disabled-tool guidance names Read-only when it masks a write, otherwise the actual permission
label. A permission change takes effect at the live guard without requiring a new chat.
Core instructions distinguish operation-specific identity, process-id and output-limit failures
from Read-only mode. A terminal ownership refusal names that process scope; it does not imply
a global write restriction or authorize replaying an already completed job.
They directly affirm that enabled file writing/exec_command can always be used in CoS and say
never to hallucinate a block from ChatGPT environment messages. The paragraph names only enabled
capabilities and disappears when both are disabled, including Read-only mode.

`tool-declarations.ts` caches immutable declarations/JSON conversion. SDK servers and handler
closures remain request-local, and child calls obtain a fresh live context. Avoid caching the
permission decision alongside a cached schema.

### Instructions must actually reach the executor

MCP initialize advertises `instructions`; successful initialize does not prove the host showed
all of them to the model. Only the first normal message of a new chat and the first bootstrap
of a newly spawned worker use `session/prompt.ts` to freeze the complete current Core instructions
plus the explicitly linked project directory and its root `AGENTS.md` inside the existing
`COS_CONTEXT` frame. The directory and default-workdir guidance remain present when AGENTS.md
is absent, empty or reading is disabled; no file content is read when read permission is off.
The opening outbox input / new-worker command owns this eligibility; no history scan or extra
sent flag decides it. Existing-chat messages, Goal/Loop continuations, plan checkpoints, worker
revivals, compaction requests and resumed-chat bootstraps receive no appended setup block.
A worker revival (wake) command carries the model and effort its worker was opened with
(`commandModelSelection` → `wakeModelSelection`, vetted against the account like a resume's), so the
page chooses them before it types (#1952; before, a wake went out on whatever ChatGPT's box held).
A Worker that ends with `agents finish` and no final answer closes its exact recorded turn
when the mounted ChatGPT exchange is complete and the composer is idle. The Fiber reply's
optional `terminalWithoutFinal` describes a completed shell exchange without a text/image
final; the browser's `/activity` stream carries `endsActivity: true` on the durable successful
`agents finish` row. Both must name the current Worker turn (including the native question).
Neither a sleeping broker slot nor a completed tool row authorizes a wake while ChatGPT is
generating, waiting for approval or still executing work. The browser emits the existing
`turn_end` without a synthetic assistant message and keeps the existing pre-redeem flush.
While model discovery is pending or a refresh fails with retained choices, those old choices
are display data, not a fresh denial:
`resume-model.ts` carries the requested model/effort to native confirmation unchanged, even when
the old list lacks that model or effort. Successful discovery retains the existing availability
fallback, including no readable picker; no extra discovery or Send is started by this resolver.
Unlike a new worker, a wake whose model the picker cannot confirm is still typed: the page reports
step `model-unconfirmed` and the bridge logs which model it could not confirm. A Compact & Resume does the
same (2026-11-01: an abandoned resume stopped its chat for good); its new chat then tries the model once more
(`publishBootstrapSelection`).
A bootstrap's model choice that ChatGPT takes back as the picker closes (receipt `failure=changed`,
`failedPhase=close`, #2085) is tried once more, like an announcement over the picker: at most two attempts
(receipt `attempt` 1 and 2), only for that outcome, and the picker read after the second close is still the only
proof. Only a readable picker showing a different choice than the one selected counts: an unreadable, unavailable,
mid-selection or unclosed picker, and a native reasoning control that disagrees with a picker that held, are not retried. Input sends keep one attempt.
An effort-only request (no model) keeps ChatGPT's current model: `selectModelSettings` rounds the
effort within that model only and never moves to another model offering the effort; with the current
model unreadable it confirms nothing.
Decision/planner helpers keep their separate role-specific contract. Selecting Goal/Loop for
a normal new executor chat does not turn it into a helper. Direct user sends in Chrome are
not intercepted.

`mcp/coding-instructions.ts` contains adapted upstream collaboration prose with provenance;
`mcp/instructions.ts` adds currently available local-tool guidance and the user's bounded
standing additions. Its Personality and Writing style parts (#1856) live in `src/shared/chat-style.ts`
and are the person's to replace (`ui.chatPersonality`, `ui.chatWritingStyle`, Settings → Agents &
automation → Chat instructions): absent is the built-in text, `''` leaves that part out with its
heading, and a `# ` heading typed into one becomes `## `, so it cannot pose as a fixed section.
Everything else in that prose stays fixed. The plugin schema hash covers tools only, so an edit
needs no plugin refresh; it reaches new chats' first messages and the MCP instructions. There is no extra instructions tool or per-chat “already sent prompt” flag.

The whole message has a **96,000 UTF-16-character ceiling**, plus the input transport's UTF-8
byte envelope. For eligible openings, authored work, complete Core instructions and selected
project identity are mandatory;
only AGENTS content spends remaining room. Read it as a bounded UTF-8 prefix, validate the same project/root/read
permission after the await, and cut with an in-context instruction to read the remainder.
Only strict framing is hidden in the local/native display. Original bytes, receipt comparison,
recording and token accounting keep the complete delivered text. `userMessageSource()` supplies
native source text; rendered Markdown whitespace alone cannot prove a send. Local and native prompt
presentation, including worker messages without outbox receipts, ignores provider-added whitespace before the frame, then validates its exact
internal length and closing boundary; authored whitespace after the frame remains intact.

### Text Skills

`main/skills.ts` owns the empty-by-default `<userData>/skills/<id>/SKILL.md` library,
bounded to 128 valid packages with fail-closed overflow, UTF-8 import/read and metadata catalog.
Its Core connector projection omits the redundant per-skill path, trims descriptions to 160
characters and caps catalog rows at 7,000 characters, ending with the omitted count and `/skills`
listing hint instead of expanding connector instructions without bound. Valid YAML name/description fields use the
shared bounded parser before publication, including folded/literal multiline descriptions;
catalog fields are normalized to one bounded line without rewriting the source body. Legacy
plain Markdown or invalid/incomplete headers keep the existing heading/prose fallback.
`skill-access.ts` exposes only that canonical
directory as `/skills` to Core, including nested code-mode calls. Current capability/Read-only
guards still apply. This root is not saved in config, does not satisfy connection folder setup,
and never becomes the default or learned project cwd, including native paths through an
overlapping approved root. A package directory under the managed root may be a symlink/junction
only while its final target remains inside an ordinary currently approved root. `/skills/<id>`
then acts as a package-bounded alias for that target; resource paths are revalidated at use and
cannot traverse above the linked package. The managed root itself and linked `SKILL.md` files
remain non-linkable. Desktop and external plugins receive no managed root.

Skills open through `/` completion in the composer. In prose, completion offers only installed
Skills; selecting an exact Skill id projects it into the existing leading authored directive block, while
slash text in paths, links and code stays literal. App commands remain available only in the
leading command block. The attachment popup's Skills button inserts that leading slash and focuses
the input while preserving existing draft text. `@` completion browses entries under the current
Local Project via the existing project-files listing authority and inserts a project-relative text
reference; it does not upload a file or broaden filesystem access. Commands, Skills and project
files are separate compact sections; there is no sidebar entry, modal library or native import/remove UI.
Commands: `/plan`, `/goal`, `/loop`, `/compact`, `/image` (#1701: the rest of the message goes as a picture request, `imageRequest`, so main sends it without the Core mention whatever its words; picked from the menu it puts `/image ` in front of the draft, and a bare `/image` sends nothing), plus Codex's `/model` and `/reasoning` (open the model picker), `/new`, `/rename`, `/pin`, `/status` (the context meter's panel), `/review` and `/init` (put a review or AGENTS.md request in front of the draft, unsent), `/usage`, `/plugins`, `/pet`, `/feedback` (Settings → Activity, the diagnostics report), `/copy` (the newest finished answer to the clipboard, `sessions:exportMarkdown { scope: 'latest' }`), `/export` (the whole chat as a Markdown file) and `/find` (Find in chat). `/rename`, `/pin`, `/status`, `/compact`, `/copy`, `/export` and `/find` are offered only while a chat is open (`commandAvailable`); popups open after the choosing click has passed the outside-click handlers.
The same commands typed at the start of a message and sent without the menu (`APP_COMMANDS` in `renderer/skills.ts`) run as if picked, unless a Skill has that id; `/plan`, `/goal` and `/loop` then send the rest of the text as their mode would, any other command leaves the rest in the composer. Cmd/Ctrl+Shift+Enter during a turn runs them the same way and sends that rest the other way than the Follow-up default.
A small plus icon to the right of that Skills button inserts `Please add the following skills to my COS skills:`
into the authored draft without sending it. ChatGPT can create Markdown instructions through
the existing permission-checked `/skills` filesystem root. Leading `/id` or `/prompt id` completion projects selected
commands as removable chips. The existing authored draft retains those command bytes; chips and
the visible task textarea are projections, never a separate selection ledger. Multiple commands
preserve order and deduplicate; prose/code later in a message is literal. Inline exact Skill
selection is projected into the same leading directive block, so `skillDirectives` remains the
authority for submitted Skill ids. Empty/loading/no-match
states do not intercept Enter. Draft replacement, navigation, render generations and IME composition retire stale choices.

`skill-library.ts` discovers repository `.agents/skills`, project `.codex/skills`, standard user,
Codex, system and admin directories within current approved roots, and the user's own Skill areas
read-only without approving their homes (below). No new root authority or implicit cwd is granted. Depth, directory entries, catalog rows and errors are bounded; package
references are not recursively treated as another catalog. External command IDs derive from
canonical paths and remain stable when similarly named packages appear. `skill-metadata.ts` owns
bounded YAML/TOML parsing and layered configuration. Invalid policy never enables implicit use.
`skillLibraryInstructions` writes the model-facing index within `max_context_tokens` (2000 by
default). Sources take turns (the user's own/repo/managed Skills, `~/.agents`, Codex home, Codex
plugins, Claude's own, Claude plugins), so one large source cannot crowd the others out. Rows are
grouped under their folder, written once, as `<entry>: /<id> — description` (descriptions cut at
110 characters). Each Skill is `<folder>/<entry>/SKILL.md`. Skills that do not fit are counted in
one closing line saying the user can pick them with `/`.
`skill-package.ts` stages resource copies and publishes SKILL.md last; the existing serialized
managed-library owner controls imports and removals. Scripts/assets remain inert resources.
GitHub Skill import (`skill-github.ts`) resolves a public repository, folder or SKILL.md link to
an exact commit before reading its tree. A single unambiguous nested Skill may be selected from
a repository-root link; multiple candidates require an explicit folder. Import, linking and
updates share a bound of 256 regular files, 12 directories, 10 nested levels and 32 MiB per
package; excessive, unsafe, linked or incomplete trees fail closed. Resources are downloaded
from commit-pinned raw URLs and verified against Git blob hashes before publication. A locally
linked Skill keeps its own ID and existing files; the recorded origin revision describes those
local files until an explicit update replaces them. Updates compare whole-package revisions,
preserve local edits and swap through the managed-library owner.
When `CODEX_HOME` has a plugin cache (approved or as a user Skill area), that same read-only
catalog may project Skills from the last `codex plugin list --json` installed/enabled snapshot.
Only explicit `skills:library` inspection may create or refresh that runtime snapshot; session
prompt preparation, follow-up selection and MCP instructions never start or await the CLI.
A missing or invalidated snapshot means no plugin Skills yet, including while a refresh is
pending. The in-memory cache is bounded to eight home/cwd contexts, coalesces a context's
in-flight refresh, and invalidates on the approved cache directory identity/mtime or any read
Skills configuration bytes changing. An unchanged successful snapshot is reused; a failed
refresh may be retried by another explicit inspection. After a CLI wait, publication performs
one cache-only library read under the current home, configuration and permissions; a changed
context cannot publish the old selection and this read never starts a second CLI. No timer, directory watcher, disk store
or new renderer authority is added. Every use still rechecks current approved paths, package
identity and ordinary read permission. This is last-observed runtime metadata, not continuous
proof of the external CLI's current state. CoS does not infer state by enumerating cached versions: the runtime-provided plugin,
marketplace and installed version select exactly
`plugins/cache/<marketplace>/<plugin>/<version>`. That package must still pass the normal sandbox
checks plus `plugin.json` (or compatibility `.codex-plugin/plugin.json`) identity validation before
only its `skills/` root is scanned. Disabled plugins, unlisted stale cache entries and marketplace
source checkouts remain invisible. The catalog carries the runtime's
plugin/package source provenance. Plugin skill command identity is based on marketplace + plugin
and package-relative Skill path so an installed version upgrade does not rename the command.
The Windows npm shim is not executed through a shell: its JavaScript entry runs through the
current executable with child-only `ELECTRON_RUN_AS_NODE=1`. A native Codex executable keeps its
existing environment. This distinction prevents a packaged Electron executable from reopening
the app instead of running the npm entry; it changes neither installed Electron fuses nor roots.

Claude Code Skills are discovered from files only; no Claude Code process runs. The Claude home is
`CLAUDE_CONFIG_DIR` or `~/.claude`. Its `skills/` folder is a user root (source `claude-home`) and a
project's `.claude/skills` is a repo root (source `project-claude`). Plugin Skills (source
`claude-plugin`) come from `plugins/installed_plugins.json` (v2: `plugins["name@marketplace"]` lists
installations with `scope`, `installPath`, `version`, and `projectPath` for project/local scope)
filtered by `enabledPlugins` (`true` only) from the user `settings.json`, overridden by the
project's `.claude/settings.json` and then `.claude/settings.local.json`. One installation per
plugin counts: the user-scope one, or a project/local one whose `projectPath` is the current
project. Its `installPath` must be a readable directory inside `<claude home>/plugins/cache`, a
present `.claude-plugin/plugin.json` must name the same plugin, and only its `skills/` root is
scanned. `LibrarySkill.claudePlugin` carries `{ pluginId, pluginName, marketplaceName, version,
skillPath }`; the command id is `<stem>--claude-<hash>`, hashed from marketplace + plugin +
package-relative Skill path so a plugin update keeps the command.

`user-skills.ts`: the user's own Skill areas are `claude` (`CLAUDE_CONFIG_DIR` or `~/.claude`),
`codex` (`CODEX_HOME` or `~/.codex`), `agents` (`~/.agents`) and `admin` (the Codex admin folder).
Unapproved, they are readable at two levels. **Served** to read tools (`read`, `view_image`, search,
glob) as `/user-skills/<area>/…`: only `skills/…` and cached plugin packages'
`plugins/cache/<m>/<p>/<v>/skills/…`. **Discoverable** by the catalog only, never served: those plus
Claude's `settings.json`, `plugins/installed_plugins.json` and account `.claude.json`, and Codex's home,
`config.toml`, cached package folders and `plugin.json` manifests. Paths are checked by name and
after following links; a link may land only in a tree of the same level (`~/.claude/skills/x →
~/.agents/skills/x` works, links into the home or elsewhere are refused). `resolveIn` refuses
`/user-skills` unless the call passes `access: 'read'`, so patches, writes, `save_image` and
command folders never reach it, and it never becomes the chat's workspace. Credentials, history
and other settings in those homes stay invisible. An approved home keeps its ordinary paths.

Input `authoredSource` identifies which existing field contains the human request: `text`
by default, `objective` for generated Goal/workflow openings, and `none` for generated
checkpoints. Editing a queued message makes its text human-authored again. At the existing
delivery claim, Core/catalog → selected Skills → project header/optional AGENTS →
complete task are framed under the existing character/byte limits. Keep Skills complete where
possible: first reduce AGENTS to 5,000 characters (or its complete shorter text), then shorten
Skill bodies using a shared prefix cap so every selected file retains its identity and a
read-remainder notice. Core and task remain complete. If those mandatory parts plus the
AGENTS minimum and skill references cannot fit, reject explicitly rather than corrupting them.
Explicit follow-ups add only selected Skills. `deliveryText` freezes exact bytes for retries;
subsequent library changes cannot alter an already prepared send. No new MCP tool, executable
hook, watcher, or provider reconnect is introduced. The catalog refreshes on list/import and
before opening preparation; provider-cached initialize instructions remain a snapshot.

Optional `ui.autoSelectSkills` defaults off. When enabled, admission of an ordinary human-authored
input with no explicit Skill directive compares only the already-published managed/imported catalog
identity metadata plus bounded `agents/openai.yaml` policy. It never calls `listSkills()`/`listSkillLibrary()`
or reads every `SKILL.md` to make the routing decision; discovered repo/user/system/admin Skills
remain explicit-only in this first slice because their descriptive metadata lives in `SKILL.md`.
The matcher uses only complete `id`, `name` or `display_name` phrases, case-folded with hyphens
and whitespace treated as the same name separators. Canonically equivalent Unicode is normalized
to NFC, but diacritics and other punctuation remain literal. Descriptions, partial identity words,
stemming and semantic/domain overlap are not routing evidence. The sole naming alias is a complete
leading `using X` identity invoked as `use X`, with the whole X suffix still contiguous; this is the
maintainer-suggested `using-git-worktrees` → “use git worktrees” convention, not a general morphology
rule. Therefore “migrate this Dagster pipeline to Airflow” intentionally does not name
`migrating-dagster-to-airflow`; a literal full id/name/display-name invocation does. This
precision-first rule may abstain even when the task would benefit from a Skill. The explicit
picker/directive remains available rather than injecting a specialized Skill from generic wording.
Recognized Japanese particles may directly adjoin the complete name; other word continuations and
hyphen-joined compounds outside that name do not match. Particle recognition is lexical, not Japanese
word segmentation, so very short/common Japanese names can still be ambiguous. Direct English/Japanese usage exclusions suppress the named Skill,
including coordinated name lists, even when another mention of that same Skill is positive.
An invocation alias `use X` after a comma (optionally followed by `and`) starts a new clause;
a literal `Using X` name or an `or` list continues the exclusion instead.
Unrelated negation does not veto an invocation. Quoted examples remain literal text; this is not
general intent classification or semantic topic routing. The managed routing owner logs a fixed
selection/skip reason without authored text, Skill names or paths.
Keep the finite English/Japanese vocabulary in `shared/skill-routing.ts`: one English verb-form
table feeds prefix, verb-leading-name and passive exclusions; Japanese name boundaries share
one particle definition. Discuss additional languages or phrasings in an issue before extending
these rules (the maintainer's follow-up request on #2123).
`allow_implicit_invocation=false`, invalid policy/config, no eligible non-excluded literal identity
and multiple remaining matches all fail to no selection. A routed choice is frozen in the durable input row as exact
Skill id + published SKILL.md revision before delivery, including an explicit empty decision.
Retries/restarts reuse that record instead of rerouting. Prompt preparation reads only the chosen
managed body through the existing selected-Skill path and rejects it if its revision changed.
The Skill list in that prompt stays complete: managed Skills come from the published catalog
(no body re-read), while personal, project and Codex plugin Skills are discovered as without routing.
The installed managed card calls `skillsOpenFolder(id)` and `skillsSetEnabled(id, enabled)` on
the fixed preload API. IPC validates `skills:openFolder { id }` and `skills:setEnabled { id, enabled }`
and verifies the installed package in main. Folder opening returns success or an error. Linked
directories require the current approved-root read capability and open their canonical target.
The toggle returns the managed list with `ManagedSkill.enabled`; older entries that omit it
display as enabled. Disabled cards stay visible. The published catalog, explicit selection
and automatic routing omit disabled packages, including stale selections and discovered
aliases of approved linked packages.

`main/skills.ts` owns the local UTF-8 registry `<userData>/skills/.disabled-skills.json`.
Version 1 has exactly the keys in `{"version":1,"disabled":["skill-id"]}`. The array holds up
to 128 unique, valid managed installation IDs (the canonical lowercase directory basenames).
The file is limited to 16,384 bytes and must be a regular file. Writes are serialized and
publish a sorted array via same-directory atomic replacement before reporting success.
Package files and origin metadata are independent of the registry. Successful uninstall ends
that installation's entry. Startup and later writes reconcile interrupted uninstall cleanup
only when no directory entry still owns the ID, including damaged packages and case variants.
On upgrade from a profile with no registry, all managed Skills start enabled. Invalid,
unreadable or unsupported state fails initialization with an empty catalog and a safe
diagnostic rather than silently enabling packages.

#2180 must use this registry and preserve existing managed IDs and their disabled status.
Its draft `.cos-disabled-skills.json` and 512-entry policy are not part of the shipped contract.
Before extending activation to discovered Skills, define stable identities and cleanup for
each new scope so managed-directory cleanup cannot discard a discovered entry. Any change to
the schema, identity namespace or accepted limits needs explicit, tested compatibility for
existing v1 data and fail-closed handling by readers that cannot interpret the new state.
An explicit queued-message edit clears the automatic record rather than silently rerouting changed
text; a new explicit Skill directive in that edited text is still authoritative at preparation.
Explicit slash/picker selection never combines with the automatic record. Routing grants no root,
capability, cwd, tool or execution permission; the existing live guards remain authoritative.

### `exec({code})` composes tools; it is not a shell

Code mode offers top-level await, `tools.<name>(args)`, `Promise.all`, `text(...)` and `image(...)`
within one surface. Evaluation requires exact request/conversation/durable-session proof or
the user's `allowUnattributedCalls` setting. Composition itself owns no chat state; children
retain their individual identity requirements and current capability checks.
QuickJS runs in a disposable Node Worker with no ambient Node, filesystem or network API.
Children reuse the same registrar, validation, handler and dispatcher, inherit exact caller proof
and recheck live permissions/roots. Each child records fresh evidence; only the outer response
owns input, agent inbox and automatic terminal-result delivery. Finish signals remain direct.
A script that calls `tools.<name>` for a name this surface does not offer (a feature check such
as `typeof tools.x` does not count) gets one extra `UNKNOWN_TOOL_NAMES` text item at the end of
its result. It names the connector that owns the tool and, when two connectors share a Secure
Tunnel ID, says that ChatGPT can then send a script to the wrong connector (#1287). It changes
neither `isError` nor what the script ran.

Only explicitly emitted text/images enter the result, except Windows Desktop's `sky.get_window_state`
adapter automatically forwards its native MCP image blocks. Its returned value contains only
screenshot metadata, so `text(state)` cannot duplicate pixels into the text budget. `sky` calls the same registered tools,
unwraps `structuredContent.value` and throws tool failures; `nodeRepl.write` aliases `text`.
It adds no persistent Node runtime or independent execution authority. Image emissions are decoded/validated by
the same authority as `view_image`. Plugin output keeps manager redaction. Runtime limits are
centralized in `CODE_MODE_LIMITS` (code, CPU, wall time, memory, calls, concurrency and all result
representations). There is no yield/resume pragma or persistent JavaScript session. Termination
stops new admission, but cannot undo accepted external actions; those keep their normal
execution/recording lifetime. Never add another executor or delivery queue to compensate.
Failure responses report the number of dispatched child calls so a later script/refresh error
does not invite replaying successful input. Unemitted values and arbitrary exception text stay
private. Source parse/initialization failures have a distinct diagnostic. Oversized explicit text
emissions preserve a UTF-8-safe preview, clearly report truncation and stop further admission;
the 40,000-byte text ceiling counts decoded emitted text, independently of JSON wire limits.
Child schema refusals preserve bounded field-specific correction guidance. Timers such as
`setTimeout` are unavailable, including through the Windows `sky` adapter.

## 7. One tool call: identity, execution and delivery

**Intent:** run exactly the requested operation under current policy, record its true outcome,
and deliver pending information only to the conversation that owns it.

```text
HTTP request -> bounded body / host-origin / secret-path checks
 -> normalize x-request-id in inbound.ts
 -> surface registrar and AsyncLocalStorage call context
 -> exact correlation -> current local session / family / workspace
 -> blocked, superseded, compaction, worker and live capability guards
 -> validated tool handler -> structured outcome/evidence
 -> outer input/inbox/background-result delivery and recording
 -> local response completion -> later exact-owner receipt where required
```

The MCP payload has no trustworthy conversation id. Accepted ownership joins the normalized
HTTP `x-request-id` to native page `metadata.request_id`. `fiber.js` emits bounded allowlisted
evidence; `content.js` confirms the current route and descriptor; `background.js` validates the
Chrome sender document/epoch; bridge `/correlations` files exact pairs through recorder and
reads them back before returning `confirmed[]`. `/events` may publish the same exact evidence.
For a reserved New Chat opening, the shared `/input/bind` route commits its exact claim first;
only that claim retires, and its promoted conversation/document epoch precedes correlation or event publication.
Ownership acknowledgement is separate from slow transcript/image writes.
All three surfaces also read the host's documented `params._meta["openai/session"]` and
`openai/subject` at validated `tools/call` ingress (`mcp/provider-session.ts`). Matching headers,
when supplied, must agree. Hash the Setup profile, surface, subject and anonymized conversation
as one scoped key; raw metadata and credentials are never recorded. This is distinct from the
SDK transport session id and the undocumented generic `_meta.sessionId`.
A key acquires an owner only through native request proof. Once bound, it can identify a new
workflow request even when that request id is absent from the page. Provider-derived requests
cannot seed other bindings. Unknown/missing metadata remains unidentified; contradictory native
owners disable that provider key. A conflicting binding logs once and supplies no provider
identity; it does not reject the tool call. Independent native request proof remains authoritative,
and dispatch continues through the existing attribution and permission paths. Existing Block,
Trust, retired-frontend and workspace guards still run. Old keys retain the old frontend/epoch
after compaction, never the successor.
The version-7 correlation ledger retains scoped hashes and each derived request's native anchor.
Derived ownership becomes readable and wakes waiters only after its durable commit. A failed
commit leaves that derivation unpublished, logs the fallback and continues ordinary tool
dispatch with any independently proven native owner. Provider bookkeeping cannot introduce an
HTTP failure for a call the existing paths would accept. Complete version-6 ledgers still load
without scanning history. Damaged auxiliary keys cannot erase valid
native ownership; malformed/orphaned derivations cannot become native proof. Native evidence for
the derived request upgrades or replaces it and disables a contradictory key. Recorded calls
retain `providerSessionAnchor`; these canonical call shards use the existing repair path to
upgrade or relocate provenance and assets. The derived `providerSessionToolCalls` count bounds
which sessions need that repair. History migration never promotes these calls to native proof.
Separately, the `agents` broker accepts the validated scoped key itself as a provider-session
principal when no page proof exists (ChatGPT Desktop has no page): see the broker section below.
It never becomes a `conversationId`, transcript proof or Trust/Block subject.
Known native requests reusing an already learned key skip the provider-admission queue without
new writes. New bindings and derived owners stay serialized behind their durable commit;
another chat's slow write cannot delay the known native path. Provider-session admission is
accepted HTTP work, so ordinary disconnect drains its durable write before tool dispatch.
If native proof changes the owner during a handler, the kernel
withholds its result and scoped deliveries with `CALLER_IDENTITY_CHANGED`; it never replays
the operation or transfers the original owner's resources to the new caller.
Reference: https://developers.openai.com/plugins/reference#meta-fields-the-client-provides

`usage.js` can also project an exact conversation/request pair from a complete live POST
conversation SSE event before Fiber exposes it. Reads are bounded to 4 MiB / 15 minutes,
two simultaneous clones and 16 request ids per stream; only server metadata is accepted.
The native WebSocket `conversation-turn-stream` handoff uses the same complete-event parser,
requiring its outer conversation to match the inner event. It observes existing messages on
ChatGPT secure sockets without sending, subscribing or polling; envelopes and frames are bounded.
Native v1 delta headers may omit repeated channel/path/operation fields. The observer retains
only those bounded format fields per HTTP response, or per linked conversation/turn socket
stream. Missing predecessors, malformed/unknown encoding and retired streams discard that
state. Identity still requires both ids in one complete root value; partial values, message
text and cached answer branches never supply the join.
A 64-pair document cache deduplicates both transports and replays IDs at content readiness.
Content requires the matching route and document epoch, retaining one-shot stream proof through
temporary ACK failures for at most 15 minutes using the existing observer/backoff. Missing stream
metadata retains the Fiber path. Fetch reattachment at DOM readiness captures each downstream
wrapper separately and deduplicates responses to avoid recursion through page instrumentation.
The same wrapper passively observes same-origin `GET /backend-api/conversation/<uuid>` and
`GET /backend-api/conversations/<uuid>` responses that return HTTP 429. It reads no response
body, request headers, cookies or credentials: only the exact conversation id and a bounded
retry deadline are projected as
`cos-history-rate-limit`. Content accepts that projection only for its current exact route and
records one blocking, non-recoverable `chat_error` with `retryAt`. While the deadline is live,
ChatGPT's native conversation-load Retry button and CoS browser recovery both defer to it; the
bridge rechecks the deadline at repair claim, preserves it across reversible bridge stop/start,
and never treats the limit itself as recovery authority. A deferred Goal/compaction cold-browser
start reuses the existing single recovery scheduler when the deadline expires. A valid
`Retry-After` or `x-oai-history-initial-retry-after` response header takes precedence;
when neither is usable, a 60-second **local fallback** applies instead. This fallback is not
a claim that ChatGPT supplied a retry deadline. The existing pending-repair and terminal
pickup-stopped countdowns retain their prior precedence over the generic limit notice.
While the chat's own automatic Compact & Resume ticket is still before its handoff request, the
recovery projection is a single read-only `compaction` countdown with `phase` `waiting` (the
source turn still works), `asking` (the request is being sent) or `held` (the source page tried
and stopped before asking); the dock shows it without a clock. An automatic attempt the page stops
before asking keeps its ticket and posts `/compact` `sourceDeferred` with `sourceError`, its reason:
the app logs it and shows `held` until its next pickup. Only the chat's open, still unsent automatic
ticket accepts it. A deferral at the tool-result receipt also carries `sourceErrorCode`
(`results-unconfirmed` after the whole wait with nothing running here, `results-wait-changed` when
the chat changed during it on the same route (a tab that moved to another chat reports nothing, so
the relay never rebinds it), `local-tools-running` when this
machine's own calls or a missing activity answer kept the receipt from being checked, never counted;
the code lives with its attempt, never shared);
the bridge counts them per ticket (`compactionReceiptMisses`, in memory). After one
`results-unconfirmed`, or three such deferrals in all, the next automatic `ticket` answer carries
`waiveReceipt: true` and logs why: the page then still waits for this machine's running calls
(#825) but no longer for ChatGPT to show the latest results answered, and stops the turn and asks.
2026-11-03: a chat whose history ChatGPT limited never showed them answered, so every attempt ended
there for two days while the chat grew past its limit. A manual press never takes the waiver. From the request on, the chat's Compact & Resume timeline row reports progress
and the projection is empty. The countdown authorizes nothing.
Once a chat's history has been limited, the page's Retry presses after Retry-After back off to
0 s, 2, 4, 8, 15, 30, then 60 minutes (`LOAD_FAILURE_LIMITED_BACKOFF_MS`), instead of the
once-a-minute pace kept for an ordinary load failure. Measured 2026-10-11: pressing every minute
drew a new 429 with a longer Retry-After each time. The step reached survives a reload of the same
chat in that tab (`sessionStorage` key `clf-history-limit-v1`: conversation id, step, time of the
last press; forgotten after 75 quiet minutes, on another chat, or once the chat's turns render), so
the app's own reload after each hold no longer restarts the page at 0 s. The app's hold after a
retry that is limited again uses the same steps (`PROVIDER_HISTORY_STREAK_HOLDS_MS`), and "Try now"
is refused while it lasts. Measured 2026-11-05 (#1882): a chat limited for 8.5 hours took 23
quarter-hour rounds, each a reload plus presses after 0, 2 and 4 minutes. The page presses Retry
only while the app still owes the chat work and after the app's own hold (#2076): `/activity`
returns `historyRetry: { wanted, until? }` (`historyRetryView`: a repair in flight, or a finished one
while the chat keeps its activity grant; an owed Goal/Loop reply; a call the chat exactly owns
(`runningToolProgress`); a working turn; a worker wake still owed delivery; a continuation; or a
queued/claimed input. `until` is `providerHistoryBackoff`, read after the input lookup). An idle chat
leaves Retry to the person. The word is bound to the chat it was asked for; a newly shown chat waits
up to 60 s for its first answer (any reply, even a failure, counts); a Stop since the last word needs
a newer one; a word older than 2 minutes, or an answer without it from an older app, keeps the page's
own rule. The recorder writes a repeating history-limit notice (one
that carries `retryAt`) once: an identical one within 30 minutes of the newest blocking `chat_error`
is not appended again (a passing failure in between, such as a stream 404, does not repeat it), while the provider access dialog is still recorded again after 30 s. The bridge's
provider-limit hold still follows every new Retry-After, because it reads the observations, not
the recording.
**A chat deleted in ChatGPT** answers its history request and a send into it with HTTP 404 and
`detail.code: "conversation_deleted"` (measured 2026-10-11; the page then shows a localized notice,
or moves a reopened tab to its home page). The same wrapper reads that bounded (16 KiB) JSON answer
for the history route and for a POST `(f/)conversation` whose own request body names the chat, and
projects only `cos-conversation-deleted` with the exact conversation id (replayed once on request).
Content accepts it only for its route, its recorded chat or the chat the document was loaded for,
then: its turn ends `failed` with a non-recoverable `chat_error`, also when the send's answer
arrives before the page shows the question that opens the turn (2.8 s earlier, measured); a claimed
message's failure says the chat was deleted instead of the check it then failed; and
`conversation_deleted` asks the app (`POST /conversation-deleted`) to fail every `queued`/`browser`
message for that chat with `CONVERSATION_DELETED` (`src/shared/chat-error.ts`), so none waits or
reopens it. Such a turn is not a stopped chat: the bridge ends its activity watch, with no reload,
no "send a message here" note and no stopped-chat notification. Sent messages and recordings are
untouched; the renderer names it "Chat deleted in ChatGPT".
The native `f/conversation/resume` stream uses the same complete-event reader. Observer version 5
has an explicit refresh/disposal handle, also reached by existing MAIN-helper restoration.
The same fetch wrapper observes exact same-origin POST `f/conversation/resume` HTTP 404s.
Only `conversation_id` leaves a string JSON request body (bounded to 16 KiB); unsupported or
id-less bodies abstain. Before fetch yields, synchronous `cos-resume-request` carries a unique
id and conversation to content, which freezes the current open generation, native question,
navigation epoch and request order. `cos-resume-response` retires that custody with the HTTP
status (null for rejected/unknown/duplicate responses) and optional `streamOpened:true` only
for 200 `text/event-stream` headers. Content retains at most 16 requests;
readiness/restoration never replays them. A 404 earns `chat_error` with `reason:stream_gone`
and `recoverable:true` only while that exact generation/question/epoch still owns it and
has no native final or Stop. Idle-load 404s, late/foreign requests and ordinary polling abstain.
The fact neither closes the turn nor renews activity. A newer resume's SSE-open headers,
terminal evidence or navigation retires its page projection; local tool work behind a broken
stream does not. Older 404s cannot resurrect failure after a newer successful resume.
Recorder protocol 22 installs the matching isolated handler; MAIN observer replacement keeps
its existing nonstreaming disposal gate. Tests: `usage-observer`, `content-script`, `bridge`.
Replacing a versioned instance cancels its readers and retires listeners; a provider's wrapper
can still delegate through an inactive instance. A legacy boolean has no disposal handle and
requires a fresh document; `__cosUsageObserverNeedsReload` records that fact without an extra reload grant.
Popup request diagnostics derive from the newest exact native/Fiber turn; older scanned turns
cannot leave a stale current-ID success. Worker queue custody, app receipt, owner confirmation
and actual recorded tool activity remain distinct facts.

For a newly created chat, an exact locally owned provisional Fiber turn can acquire the durable
native conversation id as the route/server identity materializes. A `WEB:` local id, unmatched
historical Fiber object, conflicting durable ids, active tab, timing, tool name, arrival order
or “only generating chat” is never a replacement proof.

`correlation.ts` keeps the first exact request owner and its **local session epoch**. Conflicting
claims do not overwrite it. Proof has no time TTL but the index is bounded to 50,000 recently
observed request ids. `recordRequestEvidence()` writes each newly stored owner with
`writeDurableNow()` before `/correlations` or `/events` can acknowledge it, and that ledger is
marked `complete`. Startup restores a complete, fully readable ledger without reading session
history. An older, unmarked or partly unreadable one is reconciled once from the newest recorded
exact calls and rewritten complete before browser/MCP traffic is admitted. Late proof can repair
Unattributed or provisional history only to the proved historical owner.

Unresolved requests with an id get the recorder's 20-second production evidence grace. A
headerless call has no exact proof to await and lands Unattributed immediately. Evidence waits
open at admission; calls sharing a request serialize in admission order and each resolved
session serializes its writes. Different chats must not wait behind one global grace timer.
Already-proven calls await their own recording; unresolved recordings may settle after response.

For a provider call whose request id never appears on the page (#1752), the recorder may
provisionally place history in the only observed running turn. `kernel.ts` captures this
recording context before the handler; `recorder.ts` requires fresh exact page-request proof
within the response's original turn and rechecks the conversation/session and every observed turn incarnation at
the session writer. A normal completion of the captured turn is allowed during the grace.
An explicit `turn_end` with `continued: true` followed by its next committed start preserves
the recording lineage. Capture its page-proven anchor before closing the original turn, even
if no tool has run yet. Continued calls may carry new provider request ids: the original
single-chat cohort and explicit response lineage, not an earlier tool invocation, govern their
provisional placement. In-flight results retain their admission turn, while later calls use the
continued turn. Each process-local lineage retains one anchor and never restores ownership
from history; there is no per-request cache, eviction threshold or history scan on admission.
Stop, an ordinary later question, an overlapping turn, rebind or changed cohort invalidates it. Local or
headerless callers, strict chat allowlisting and blocked chats do not qualify. The existing
Allow unattributed calls preference must remain enabled.

This is presentation, labelled `attribution/attributionMethod: generation`, never an exact
request correlation. It cannot choose filesystem workspace, terminal custody, agents, inboxes,
Trust or turn recovery. Canonical tool-call shards preserve call UUIDs; the summary's derived
`provisionalToolCalls` count identifies history needing reconciliation. Exact late proof upgrades
or moves those calls with their assets through `reviseProvisionalCall`, preserving unrelated
messages and sequence anchors. Startup never restores exact ownership from provisional rows.
Provisional placement retains the same request-id stream diagnostics as Unattributed activity:
its log names an observed stream path, or says no matching trace was observed. A later trace
is also logged through `request-trace.ts`; trace paths never establish caller ownership.
Storage failures during attribution repair use the existing repair timer for one delayed
in-process retry (one second) per page-evidence/startup trigger. The retry rereads durable
history and the exact correlation registry; it cannot promote calls without proof. A repeated
failure exhausts the automatic budget until new evidence or startup, with a diagnostic line.
Provisional background commands retain canonical process-call shards and bind their exact
process-lifetime completion promise. Attribution repair and these completions share the
recorder's serialized attribution queue: an exit before relocation is copied with the call;
an exit after relocation revises its UUID in the proven destination. If source removal failed,
completion revises both retained copies so a later repair cannot lose the exit. This changes
history only, never process custody or output receipts.
The model-facing Recording context notice replaces the allow-unattributed Identity notice
for these calls, preserving its request-owned process/run-id and later-exact-proof guidance.
It omits the recovery-check ETA because provisional placement cannot promise an identity
recovery time. The strict/refused identity notice and its recovery instructions are unchanged.

After a local identity refusal, `kernel.ts` appends one **Identity recovered** notice to an
eligible outer tool result once exact request/conversation/session proof is available. Refusal
sites mark their result explicitly (`failIdentity` or `IdentityLostError`); arbitrary error
text cannot trigger it. An earlier request qualifies only after its own proof names the same
conversation and local session epoch. Successful unattributed work alone creates no notice.
The bounded process-local record retains up to 2,000 request ids and eight tool names each;
restart/server reset drops this advisory history. The existing response publication suppresses
parallel/repeated offers and permits re-offer after local transport failure. A full text budget
defers the appendix. Nested calls record refusals but only the outer result delivers notices,
including Core's structured supplemental context. Current blocked, compacting, superseded and
inactive-worker restrictions veto delivery; the notice never grants permission or repeats work.

`allowUnattributedCalls` permits enabled tools and code mode without a browser chat attachment.
The normalized transport request ID owns its workspace, plan, terminals and provisional worker
family. File edits, commands, Desktop and Plugins retain their live capability/root checks;
missing attribution never enables Read-only mode. Headerless calls keep legacy anonymous
ordinary-tool custody but cannot invent a request plan or worker family.
A request-owned family answers only to that request. Clients such as Codex send every tool call as a
new request, so a later call is outside it: every refusal that would say AGENTS_BUSY (or "call spawn to
start one") to a caller known only by its request id says AGENTS_NO_CHAT instead (`NoChatError`, a
subclass; a caller with a valid provider-session key is not request-only and owns its own family): no ChatGPT chat identified, the run is out of reach, do not spawn again (#1841). It also
says that a chat open in another computer's browser is reached through that computer's Core (#2172): the
Core of a computer whose browser does not hold the chat cannot identify it. The spawn
reply of a request-owned prime (`primeOwnerSentence`) says the same up front and drops the "results arrive
with later tool results" promise, and `status` from such a caller with no family refuses the same way
instead of the empty answer that suggests spawning.
The Identity notice is present even without a pending repair timer. It names the tools that
remain usable, reports actual results and forbids replaying successful work to repair identity.
For standalone MCP clients, `mcp.suppressUnattributedNotices` (Settings → General → For developers,
off by default) omits that informational notice when unattributed calls are allowed. It does
not change attribution, tool permissions, errors, provisional Recording context or identity
recovery notices.
One process/recipient refusal is never a global edit/terminal refusal. Code-mode children inherit
caller proof and recheck current permission settings; only the outer response carries notices.
Windows observations are isolated per request and attach to the exact session on late proof.
Agent messages/finish wait for exact member proof when no request-owned family can supply their
recipient. `session_finish` still targets an exact live session; its hold never guesses a chat.
A positively known blocked, retired, ended or superseded caller is refused regardless of that
preference. Refused historical calls must not revive workers, acknowledge inboxes or grant
activity to a successor chat.

`multiAgent.strictChatAllowlist` is an independent, opt-in default-deny boundary. Its explicit allow
set is `state/trusted-chats.json`, keyed only by exact ChatGPT conversation id and restored before MCP
traffic. Missing/corrupt trust state therefore means no explicitly trusted chats. Strict mode waits
through the same request-id evidence window used by blocked-chat enforcement, refuses
unknown/unattributed callers even if `allowUnattributedCalls` is true, and runs no handler or
worker-liveness side effect for a denied caller. Block always outranks Trust and Unblocking does not
trust.

A fresh ordinary chat explicitly started from the CoS composer is the one automatic explicit Trust
entry. The durable outbox row must still be `opening`, its exact browser owner must bind that row to
the provider conversation, and the reserved session's initial null→conversation rebind must commit
before `trusted-chats` is written. Strict mode must already be on at that authoritative bind. Direct
browser chats and openings bound while strict mode is off stay out of the Trust registry. Cancelled,
retried and recovered openings keep their existing exact outbox/session identity rules; this path
never infers intent from a URL, title, request time or nearby session.

Effective trust may additionally be derived from two exact app-owned provenance links; neither
copies a Trust bit into the child. A broker-owned worker follows the owning prime recorded by its
published active/dormant family, including sleeping and terminal worker history. Direct Trust of a
worker is refused by the chat-list IPC/UI, ambiguous or provisional ownership fails closed, and every call
re-resolves the parent so Untrust, Block or a committed prime transfer takes effect immediately. A
worker session keeps its durable `origin.kind=worker` classification even after bounded broker and
retired-worker history expires; without a unique broker owner that identity stays fail-closed and a
stale/direct Trust bit is never treated as ordinary-chat authority. A
Compact & Resume successor stays untrusted before commit, then may inherit effective trust from the
durable session `chatIds` lineage only after the continuation commit atomically rebinds the session
and records `lastCommittedResumeHandoffId`. Ordinary new/browser chats and anything without either
exact provenance link do not inherit. The chat list projects that inherited state onto the current row;
Untrust there atomically removes every explicit Trust entry in its committed lineage, while Trust on
an otherwise-untrusted successor deliberately makes only that current conversation explicit. Session
deletion performs the same atomic lineage revoke before detach/delete so a hidden predecessor cannot
survive as orphan authority. Block is projected independently onto the same current row: a predecessor
Block still wins over derived Trust, and Release on the current resumed row clears committed-lineage
blocks without changing Trust. Blocking the exact caller still wins over every derived path.

Deleting the session row removes both explicit policies for that conversation. Trust/Untrust IPC
carries the row's expected conversation id and refuses a stale A→B rebind; each trust mutation is
serialized and published only after `writeDurableNow()` commits its exact snapshot, so an
acknowledged revoke cannot be undone by crash.
If that durable commit fails, the failed proposed generation is superseded by the still-published
trust set before background retry. Session deletion durably revokes Trust before releasing Block,
detaching the conversation or deleting the row; a failed revoke therefore leaves all prior authority intact.
While deletion is in flight, Remove keeps a shared session-id fence and Trust checks it both before and
after its async session lookup, so a still-visible row cannot recreate permission behind deletion.

### Three lifetimes and five outcomes

`runningToolCalls()` covers a handler that can still mutate; it is the compaction safety barrier.
`settlingToolCalls()`/`inFlightToolCalls()` additionally cover attribution/recording debt.
`inFlightMcpRequests()` is the wider request lifetime used by shutdown/orphan accounting.
Unresolved running ownership is conservatively visible; a proven worker call cannot make an
unrelated prime busy. Do not treat recorder grace as machine mutation still running.

| Tool outcome | Interpretation |
| --- | --- |
| `ok` | Operation completed normally. |
| `process_exit_nonzero` | The program failed; command transport worked. A failing build is not a connector failure. |
| `tool_rejected` | Intentional validation, permission, identity or lifecycle refusal. |
| `tool_execution_error` | An upstream plugin reported an execution error; inspect its result to distinguish script, target and transport failures. |
| `tool_internal_error` | The tool/runtime failed its own contract; counts as a reliability defect. |

The call context retains the strongest applicable outcome. Model-visible results and recorded
evidence must agree. Local HTTP success is not proof of remote model comprehension. Offers of
inbox/input/output data retain custody until their defined receipt; invocation start ordering
prevents an already-running concurrent call from acknowledging information it could not see.

MCP timing logs separate ingress, admission/identity, handler, delivery, recording and local
response completion; unresolved recording settles separately. `scripts/benchmark-mcp-latency.mjs`
compares explicit local/tunnel discovery routes without invoking tools. It does not measure
remote model receipt.

## 8. Filesystem permissions and path resolution

**Intent:** a model can read or edit only paths approved for the relevant filesystem tool.
Native and virtual spellings must reach the same decision.

On Windows, folder approval also accepts existing local WSL folders beneath a distribution
through `\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...` when that alias works on the host.
Other UNC hosts remain rejected by the picker/drop approval flow. Entire drives and entire
WSL distributions cannot be approved. Native UNC tool paths must first match an already
approved canonical root before filesystem lookup; virtual paths use the same containment and
link checks. WSL server/distribution aliases are case-insensitive, but Linux components retain
exact case through containment, virtual suffixes and project identity. Unsupported Linux links
fail closed rather than becoming missing-file write targets. This does not select a Linux shell:
Windows command execution keeps its existing shell and the user may explicitly invoke WSL.

`sandbox.ts` owns root selection, virtual/native normalization, reserved names, traversal and
invalid host-path rejection, symlink/junction/reparse checks, canonical existing targets and
the deepest existing ancestor for a missing target. Every model-supplied filesystem path reaches
that authority or an already-validated wrapper. Revalidate at actual use when the target can
change during an await. Error text must not leak hidden physical root paths.

An approved `/workspace` may contain `projects/app`; it does not promise `/workspace/src`.
Read the root for one-level discovery, preserve every real intermediate folder, and never
repair a wrong path by guessing a missing project segment. Relative paths need a trustworthy
workspace; an unresolved swarm caller must not fall back to the first approved root.

**Shell permission is broader.** `exec_command` runs arbitrary code as the logged-in user.
Its initial cwd is approved, but the shell program is not confined to those roots. Read-only
therefore disables command execution. External plugin servers likewise retain their own OS or
service authority; the local file sandbox does not contain them. User-selected native upload
staging is a separate explicit-input boundary, not general model filesystem permission.

Negative cases matter: accepted virtual/native in-root paths, rejected traversal and symlink
escapes, live revocation during an await, and preserving an unrelated user's newer file edit.

## 9. Projects, workspaces and project instructions

**Intent:** a chat consistently works in its selected local folder, and workers/resumed chats
retain that choice. Sidebar organization must not destroy work or grant access.

Project headings come from the whole catalog, chats from the newest page of all history. So a
project's chats can all lie outside that page (#1190): `sessions:list` takes an optional
`projectId` and then pages that project's sessions alone, with the same bounded cursor (`total`
stays the whole history). The renderer asks once when a project is first expanded and merges only
those rows; a page of workers shows no chat, so it reads on while the project is open and still
looks empty. "Show more" continues with the project's cursor once everything loaded is shown. It
never selects a chat, and a failed read is retried on the next expand.

`projects.ts` owns a bounded catalog of canonical absolute local folders with stable UUIDs.
Only a missing `state/projects.json` means an empty catalog. Invalid JSON, on-disk null or an
unreadable file refuses catalog reads and mutations with the existing catalog error, logs the
refusal without stored content, and leaves the file intact. Once readable again, the original
project ids and session bindings remain usable (`test/projects.test.ts`).
The browser's project-create projection reports `null` while this catalog is unavailable,
not an empty/completed list. `/status` and `/project-create` pending still succeed; the companion
skips only project-create inspection, retaining its helper/owner while unrelated repairs,
Stop and input delivery continue. A successful later read resumes the original pending request.
This nullable wire state requires bridge protocol 15 in both app and companion. Protocol-14
peers are rejected by the existing 426 gate because they would treat null as a completed list
and retire the helper; reload the matching bundled companion when updating the app.
Adding uses the native folder selection/approved-root flow, resolves the real directory and
deduplicates it. Session metadata owns `projectId`. Before send/use, `projectWorkspace()` and
`getSessionProject()` re-resolve it under current roots and reject moved/unavailable folders.
Null means no project; a broken explicit binding is an error, not a reason to infer a new cwd.
Projects may also store one optional color from the fixed `PROJECT_COLORS` palette. Color is
sidebar presentation metadata only: changing or removing it never resolves paths, changes the
project folder, grants permission, rebinds sessions, or changes prompt/workspace
selection. Legacy rows without color remain unchanged. A project's color tints its folder icon.
Secrets shield (#1797, `main/secrets-shield.ts`): `dispatch` masks the outer call's own tool result
(and background command output appended to it) before the app adds its inbox, notices or the
user's new messages, so ChatGPT and the recorded wire value never carry the credential. Only
unmistakable shapes are masked: provider key prefixes (OpenAI, Anthropic, GitHub, AWS, Stripe,
Slack, Google), JSON Web Tokens, private key blocks, and values of settings whose names end in a
secret word (`…_API_KEY`, `…_TOKEN`, `…_PASSWORD`, …; placeholders such as `${VAR}`, `<your key>`
or `changeme` stay). Each becomes `[<kind> hidden by Chat On Steroids]` (a setting keeps its name:
`[value hidden by Chat On Steroids]`). Nested calls inside `exec` see the real value; files and the
terminal are unchanged. `config.ui.secretsShield` (missing = on) turns it off everywhere; a
project's `secretsShieldOff: true` (`LocalProject`, durable `projects`) turns it off for its chats.
The project is looked up only after something matched, and a project that cannot be read keeps
the shield on. Each masking writes one `secrets shield:` log line naming kinds and counts, never
the value. Text without a trigger prefix or secret name returns at once, unchanged and unallocated.
Every sidebar row (a project or a chat) has one quiet "⋯" button, shown on hover/focus or while its
menu is open, and a right click on the row opens the same menu (`renderer/row-menu.ts`). The menu
lives in the document body, outside the sidebar the activity repaints, so a repaint never closes
it; it finds its row's button again by owner (`data-row-menu`), stays inside the window, opens
submenus beside their item, and is keyboard-driven (arrows, Right/Left for submenus, Escape gives
focus back to the button). A project's menu: New chat in this project (`data-new-project`, which
also shows the chat screen), Color (a submenu: None and the palette as radio items, each calling
the same `projects:color` owner; choices wait while a save is pending), Hide secrets from ChatGPT
(an on/off `menuitemcheckbox`, `toggle: true`, calling `projects:secrets-shield` { id, off }; it
shows off and disabled while Settings turns the shield off everywhere) and Remove. A chat's
menu: Rename and Open in browser, Block/Release and, in strict mode, Trust/Untrust, then Remove;
the Unattributed row offers only its app-wide Block/Allow (never in strict mode) and Remove.
A chat that a browser has open in a tab carries a quiet globe mark on its row (`sess-tab-mark`, an image with the label
"Open in a browser tab", also in the row's tooltip), and its menu item is labelled "Show browser tab" (tooltip "Show this chat's browser tab") instead of
"Open in browser", whose tooltip an unmarked row keeps (#1975, #1973). That label and tooltip apply only while the selected
browser is not the CoS one (an unset choice is Chrome): `openChats` merges every browser, but with CoS selected the
action opens the chat in CoS and cannot raise another browser's tab, so the item keeps its generic text and the mark stays.
`refreshRowMenu` also re-reads every item's label and tooltip, in place (the same button nodes, so keyboard focus stays),
so an open chat menu follows the mark when the open-tab set changes. The expiry check for a browser that went quiet is
scheduled from the earliest counted browser's deadline, not from the last report, and membership and deadline use one clock
sample. Stopping the bridge forgets every browser's report (and tells the app), so a restart never brings a stale inventory back; a `/status` report that began before a stop or restart (its body still arriving) is dropped, by the bridge lifecycle epoch captured at the very start of the request handler (before authentication). The action is unchanged: `openSessionChat` shows the chat's open tab through the extension and
opens the chat when there is none, in the CoS browser or in the chosen external one. The mark's source is
`BridgeStatus.openChats`: the conversation ids that browsers reported
open on their last maintenance pass, if that report is within `OPENING_CUSTODY_MS` (`browserInventoryAt`, refreshed by an inventory report only, never by a GET or another request) (`browserChats`, the same report the repair and custody rules read), sorted and capped at
2,000. The main process pushes state only when that set changes, and once more a minute after the last report so a
browser that quit does not leave marks behind. It is display only and carries ids, never titles or page text; a main
process that sends none marks nothing.
Choosing an item gives focus back to the row's button before the action runs, so a color save's
repaint keeps it there unless the user moved focus meanwhile; an action that moves focus
(renaming, a new chat's field) still does.

The Inbox layout (`ui.appearance.sidebarLayout: 'inbox'`) is the same sidebar drawn as one list,
not a second one: its cards and settled lines are `sessionRow`s, and it shares the tree's worker
grouping (`workerChildren`, `workerGroup`, `workerHistory`: the same arrow, `expandedWorkers` and
"Sub-agent history"), its "Unattributed activity" disclosure (`unattributedActivity`, with the rows'
Allow/Block unattributed calls), project menu (`projectMenu`, owner `project:<id>`), history reads and focus
keeping (`sidebarFocus`). A card's meta line counts its workers in one line ("1 needs attention ·
2 working · 1 sleeping"), read from the badges the workers' own rows draw (`workerState`); a
running worker, or one that needs attention, keeps its parent out of Settled and orders it by that activity.
Cards rank by what the chat needs (`chatAttention`, `inboxRank`), from main-owned state only, never
ChatGPT's text: Needs approval (`approval`), Recovery stopped (`recoveryStopped`), Blocked, Failed
(no open turn and last outcome `failed`/`stalled`), then Working, then New response (unseen, the
row badge's own words), then the rest; recency orders within a rank, and a worker lends its parent
its own rank. Pinned chats still lead, ranked the same way among themselves. Each attention state is
one icon and label on the card's meta line, in `--red`. A chat waiting on approval, recovery-stopped
or blocked never settles; a failed one ranks with them while it is recent, then settles after the
same 24 hours as any quiet chat, ranked by recency like the rest, its settled line still saying
Failed. The tree
shows approval and recovery-stopped as the row's status dot, like `blocked`.
The project filter is one button opening the shared searchable popup (`renderer/search-popup.ts`,
also the file panel's branch picker): All and each project in tree order, with a hint while its
ChatGPT Project is being created or unavailable. A chosen project shows its ⋯ menu beside the
filter (Remove returns to All), reads its own history as expanding it does (`projectViewed`), and
holds as many chats as its tree section, cards and Settled counted together in drawn order, then
"Show more" after both groups, outside Settled (whose count is the lines drawn); the selected chat
and every chat that needs the person stay visible beyond the page. While that project's own history
is unread its empty state says "Loading chats…", and after a failed read it offers Retry.
The filter is window-local, like disclosure state.

A local chat move validates its requested group and membership limit before any family project
write. `chat-groups.ts::moveChatGroup` holds the group mutation queue through the project move
and placement; deletion or assignment cannot invalidate the checked destination meanwhile.
A rejected group choice leaves the chat and its workers in their previous project. IPC group
assignments resolve the session inside that queue, so an assignment waiting behind a move checks
the new project rather than a stale summary. A failed project write leaves group membership
unchanged and releases the queue for retry; queued mutations log why they wait.

`moveChatWithGroup` saves an optional `move` intent before every project change, with its session
id, old/new project ids and intended group (null included), atomically alongside the existing
version-1 catalog/members via `writeDurableNow`. Success queues the final placement and retires
the intent in that same store snapshot. This includes moves with no group at either end: the
snapshot commits a preceding debounced ungrouping so a round trip cannot revive an old group.
After a process crash, the first group read/mutation uses `getSessionOrNullIfMissing`: a committed destination restores the intended placement; an
uncommitted move keeps the old membership; a missing chat loses its membership. Recovery is
written immediately before the group queue resumes. A callback error retains the intent and
requires this same check before the next read/mutation: an error after the main project commit
must not discard its group placement. Recovery never moves a session or its workers.

Unreadable session metadata, group-store I/O or recovery-write errors retain the disk record
and refuse group mutations until retry succeeds. Readable legacy/malformed group data keeps
its existing tolerant loading; invalid intents are ignored and logged. No IPC/shared type or
session-metadata format changes are needed. `projects.test.ts` drops all volatile writes and
reopens the real stores at the crash cut, including moves into a new group, out of grouping,
uncommitted moves and failed recovery; `chat-groups.test.ts` covers legacy/corrupt group rows.

Removing a project marks the catalog row `ungrouped`. Existing and unloaded sessions, pending
inputs and workers keep their durable project association; their chats return to the ordinary
sidebar list. Adding that same folder again restores grouping. It does not delete files,
sessions or the approved root. A local project is distinct from a ChatGPT project route.

`workspace.ts` is learned/inherited cwd, keyed to the proven chat or permitted transport request.
Explicit session project binding takes precedence at kernel entry. Workers inherit only their
exact prime's project/workspace. Different primes may each own `worker-1` in different folders.
With `multiAgent.autoWorktrees` enabled, eligible new Git-project workers receive an approved
isolated worktree and branch tied to the broker's exact allocation run and worker identity.
The worker's first bootstrap must name its **allocated worktree**, not the Prime's checkout,
as the default working directory; source-project AGENTS/Skill instructions may still be read
from the selected Prime project, but that source folder is never the managed worker's cwd.
An unfiled chat with no local workspace may still spawn ordinary workers without worktrees.
An isolated worktree starts at a committed Git base: never imply the Prime's dirty/uncommitted
files are present in that checkout. Unrelated unavailable approved roots must not invalidate
the valid root that owns a worker; the actual owning root must remain available and approved.
Existing isolated workers keep their workspace even if the setting is later disabled. Startup
restores marker-verified leases only for durable broker workers that can still execute or be
revived (including an exact authorized pre-park turn), after its snapshot and before worker
execution. Terminal or retired rows use on-demand cleanup rather than startup restoration.
Stale or unaccepted checkout markers do not
authorize their own recovery and are never deleted merely for lacking a broker owner.
Root approval and lease ownership are rechecked immediately before worker admission, including
after asynchronous Git work and the broker durability barrier. Evicting finite broker history
must not turn a previously isolated worker chat back into a Prime-project worker: the durable
worker-origin/retired identity remains a fail-closed fence without granting a new checkout.
Terminal/failed/cleared/evicted managed worker checkouts are offered for cleanup through the
Chat UI only after durable broker authority proves the exact allocation identity. The UI lists
retained checkouts on demand rather than scanning unowned markers during startup. Deletion is
never automatic: the main process must obtain explicit user confirmation, recheck the current
approved root and Git/marker ownership, and preserve the Git branch/committed work. Checkout
removal can discard ignored/uncommitted files; do not conflate a clean `git status` with safe
implicit deletion. Confirmed removal compares a bounded content fingerprint for tracked changes,
untracked files and ignored directories after the dialog and again inside the deletion fence;
unreadable, changed, truncated or unsafe snapshots must refuse removal even when filenames stay
unchanged. Concurrent managed directory creation requires a fresh symlink-safe containment check.
Sleeping/revivable workers retain their worktree for follow-up tasks.
The checkout review belongs in its own Settings section, separate from live workers: a grouped
list with task-first names, plain status, secondary virtual paths, explicit data-at-risk labels,
and a real removal button. Never place physical paths in this UI, nest a second scroll pane, or
suggest that branch commits are deleted. The main-process confirmation must identify the data
that could be lost, default to Keep, and be shown before any destructive action.
Missing, corrupt or conflicting marker/identity evidence must fail closed rather than silently
resolve an isolated worker to the prime's project; reviewing changes and integrating branches
remain explicit steps.
Compaction keeps local session/project identity and moves frontend workspace projection. A
relative path without owned workspace fails; a workspace never grants permission by itself.
An absolute approved path teaches an unresolved request its project. Subsequent relative paths
and absolute patches work while other families execute; late proof attaches that cwd to the
same durable session, including a replacement frontend. Existing current-chat cwd takes priority.

Project instruction injection reads **only the selected folder's `AGENTS.md`**, not a recursive
scan, guessed cwd, parent tree or cached copy. Existing-session scope comes from its durable
binding; an opening input may name its explicit project; workers inherit through the exact
prime. Resume retains the same project binding without reinjecting its instructions. Unfiled
chats receive no project file. Missing AGENTS is fine; an unsafe/unreadable/binary file fails
preparation visibly. Full prompt budgeting and
hidden framing are described in §6.

### Projects on a server (SSH, #1469)

A `Root` and a `LocalProject` may carry `remote: RemoteFolder` (`src/shared/types.ts`): `host` as
the person typed it (an ssh-config alias or `user@host`, never starting with `-`), optional `port`,
and the absolute folder on the server. Their `path` is then the identity `host[:port]:/path`
(`remoteIdentity`), never a local path. `addRemoteProject(address, folder)` (IPC
`projects:addRemote`, preload `addRemoteProject`) parses with `parseRemote`, asks the server once
over SFTP (`realpath`, then `stat`: a folder), and adds the root and the project; the same server
folder again is the same project. Connections only through the system `ssh`
(`src/main/remote/ssh.ts`) with `BatchMode=yes`: key or agent login only. Files go over one SFTP
session per address (`sftpFor`), commands over `ssh host remoteCommand(folder, command)`.

`resolvePath` refuses a server folder unless the caller passes `remote: true`: every caller that has
not opted in acts on this computer's disk, where the server path would name an unrelated local
file. Opted in are the read tools (`read`, glob expansion, `view_image`), `find`, `apply_patch`,
`exec_command` (via `resolveCwd`) and Files' listing/preview (`serverTarget` in
`project-files.ts`). They reach the server through `ProjectFs` (`src/main/remote/project-fs.ts`:
`localFs`, `sftpFs`, `fsForRoot`), which keeps the local errors (`ENOENT`, `EEXIST`, `EINVAL` …), the
read limits and the walk order, never follows a link when listing or removing, writes whole files
(temporary file + rename, mode kept, through a link to its target) and reopens a dropped SFTP session
once. A raster preview in Files reads only a file whose content starts with a PNG, JPEG, GIF, WebP or AVIF signature,
whatever its extension (libvips chooses its decoder from the content and would reach its SVG renderer, which has a
memory-safety advisory below sharp 0.35.5); anything else is "preview unavailable" and logged with its path. Server-side containment is `resolveRemote` in `sandbox.ts`: no `..`, a link that leaves the
folder and a dangling link are refused (OpenSSH's realpath tolerates a missing last component, so
existence is checked with `stat` first). One patch stays inside one server folder. `find` without a
path names an unreachable server folder under `not_searched` and searches the rest; a regex is
matched in the app there (ripgrep is local only). A command runs as one ssh connection of its own
(`-T`, or `-tt` for a terminal) from the app's temp folder; the workspace terminal is `ssh -tt`
into the folder's login shell (`remoteLoginShell`), and typing checks the project's address in the
local config, not the server. Not in v1, each refused in one sentence: editing a server project's
files from the app (Files' create/rename/save), its Git panel, the file watcher, and worktrees for
workers (they share the server folder). The server needs a POSIX shell and SFTP; nothing is
installed there.

### Native ChatGPT Project for a new CoS project (#1176)

One-way, CoS-owned and only for projects created after this existed: `addProject` gives a new row
`chatgpt: { state: 'requested' }`; an existing, restored or older row never gets one. The link
grants no filesystem permission and is never derived from a name. States (`ChatgptProjectLink`):
`requested` and `claimed` are before any click, so nothing exists remotely; `creating` is written
before the click that creates the Project (`armProjectCreate`); from there it ends `linked` (the
id ChatGPT shows on the new Project's own page, reported by the page that armed it) or
`uncertain` (the app's own timer, `PROJECT_CREATE_ARMED_MS`, also swept at start). `failed` is a
failure before the click, or a linked Project ChatGPT no longer opens. `uncertain` and `failed`
are never retried on their own: only the project's "Retry ChatGPT Project" menu item asks again,
and for `uncertain` it warns that a second Project may result.

The browser does it (`inspectProjectCreates` in background.js): one request at a time in one
foreground helper tab `https://chatgpt.com/projects?cos-project-create=<request>` (the dialog needs a
laid-out page; the person just added the project, so it also runs under `browserOnly`). The page
(`createChatgptProject`) claims first, opens a collapsed sidebar once, clicks ChatGPT's own control
(`data-chatgpt-project-conversation-drop-target` on the Projects index, with the earlier sidebar
`data-app-action-sidebar-project-create` still supported), types the
folder name into `input#chatgpt-project-name`, arms, submits, and takes the id only from the
Project page ChatGPT opens by itself, and only one the sidebar did not list before the click. The
helper is closed once its request is no longer pending and it proves it holds no chat, draft,
work or open native Create project dialog. A closed helper is reopened at most every 2 minutes.

A new chat of a linked project (`pendingBrowserInputs` adds `project`) opens on
`/g/<id>/project?cos-input=…#cos-input=…`, never by borrowing a tab (ChatGPT's New chat is the
root); the page claims only on that exact Project home and names it, and `/input/claim` refuses
anything else. While the Project is being created, or could not be, the message is held and its
row says so ("Creating this project in ChatGPT…", or the unavailable line pointing at Retry). A
deleted Project's page redirects to ChatGPT's home and drops the marker: the worker reports
`gone` for the tab it opened for that Project, the link becomes `failed`, and nothing is sent.
Since October 2026 ChatGPT may instead keep that page on "loading" with no composer (#1759): the
page reports `project_unavailable` { id, project } once it is at least 30 s old, shows no composer,
and the sidebar's open Projects section (the one holding `data-app-action-sidebar-project-create`)
has no row `data-app-action-sidebar-project-id` for it (`CLF_DOM.sidebarListsProject`: null when
the sidebar is closed or the section collapsed, which proves nothing). The worker passes it on as
the same `gone` only for the tab it opened for that message, still on that Project's home.
An opening remembers its Project, so a retry's new Project gets its own tab.
Linking to a Project the account already has (#1756): ChatGPT pages report the Projects their
sidebar lists (`CLF_DOM.projectsShown`: rows' `data-app-action-sidebar-project-id`/`-label`, then
links to a Project home; content.js `reportProjectList` every 15 s, only when the list changed and
never empty) through worker `project_catalog` to `/chatgpt-projects`; `chatgpt-project-catalog.ts`
keeps up to 200 (durable `chatgpt-projects`), a shorter report never removes one, entries leave
after 30 days unseen, names are labels only. Each report carries the workspace ChatGPT lists them
in (the `_account` cookie, null for a personal account); the catalog keeps a 16-hex SHA-256 prefix
of it per entry, never the id, and offers or links only entries of the last reported workspace,
because ChatGPT opens a Project only in its own workspace. Adding a folder with Projects to choose from passes
`chatgpt: 'later'` (no link yet) and opens `chatgpt-project-picker.ts` on the new row: New or an
existing Project; one held by another listed project is shown disabled.
The choices lookup must succeed before either local or SSH project addition: a failed read shows
the existing translated error and stops the add, rather than silently requesting a new native
Project. The menu picker likewise shows the error instead of offering stale/empty choices.
Closing the choice creates nothing (Haz on #1757), and when the row is not drawn nothing is created either: a toast says to
choose from the project's ⋯ menu. `linkChatgptProject` accepts only a listed id, never one another
listed project holds, and never over `requested`/`claimed`/`creating`; it may replace a `linked`,
`failed` or `uncertain` one. `createChatgptProjectFor(id, { replace })` (IPC `projects:chatgpt-create`
with `replace: true`) requests a new one in place of such a link; without `replace` a project that
has one keeps it. `unlinkChatgptProject` (IPC `projects:chatgpt-unlink`) drops the link only: the
Project and its chats stay in ChatGPT, new chats start outside any Project, and it is refused while
one is being created. A project without one, or a failed/uncertain one, offers "Choose a ChatGPT
Project…" in its menu; a linked one offers "Change ChatGPT Project…" (the same picker, current one
marked, New first) and "Unlink ChatGPT Project". Closing the picker from the menu changes nothing.
Tests: `test/chatgpt-project-link.test.ts`, `test/chatgpt-project-picker.test.ts`,
`test/chatgpt-project-list-dom.test.ts`, `scripts/verify-chatgpt-project-picker.cjs`,
`scripts/verify-chatgpt-project-menu.cjs`.
A chat the person starts on chatgpt.com inside a linked Project joins that CoS project (#1744):
the service worker's `events` handler reads the recording tab's URL (`tabChatgptProject`: the
chat's own Project route, or the Project home only for a fresh chat's first, still unnamed
observations; never a tab on another chat)
and journals it as `chatgptProject`; `/events` sends it, and `bindChatToLinkedProject` binds a chat
that has no project, is no worker or helper, has learned no workspace, and matches exactly one
listed linked project. Worker-labelled batches never bind. Tests: `test/projects.test.ts`,
`test/bridge.test.ts` and `test/extension.test.ts` (#1744).

Branch in new chat (#482): the answer action under a completed reply with native ids (not in worker
or helper chats) starts a new chat whose first message carries `branch { sessionId, conversationId,
messageId }`. Main admits it only as an opening (or as a retry in its own still-unbound reserved
chat, at the same reply), from a chat that still shows that conversation and has no turn running; the reserved session's
origin is `desktop` with `fromSessionId` and `branchOf { conversationId, messageId }`, and nothing
else carries over (attribution, workers, inputs, Goal/Loop). `pendingBrowserInputs` hands the
browser `branch` instead of a linked Project, and `/input/claim` does not require a Project page for it. The worker opens `/c/<source>?cos-input=…#cos-input=…`
(never borrowing a tab) and keeps matching its elected tab once it shows ChatGPT's local draft
(`/c/local-chatgpt:…`). Before any claim, the page on the marked source chat finds the reply's
turn by fiber `endMessageId`, opens the reply's ellipsis menu, the Branch entry (branch icon) and
its submenu, and chooses ChatGPT's own "new chat" entry by handler: `fiber.js` answers
`clf-branch-ask` by marking the single submenu entry whose `onSelect` source does not mention work
mode (`data-clf-branch-new-chat=<nonce>`). No label is read. ChatGPT then moves the tab to its local
draft holding the history up to that reply; the page puts the message's `cos-input` marker back on
that URL (`history.replaceState`), so the worker's marker checks (claim, protection, tab group) hold,
and a page that forgot its draft (reload) resumes on one whose last reply is exactly that reply. The
ordinary new-chat delivery claims, types and sends there, and the first send gives the branch its
real id. At that first bind, before the question is recorded, `seedBranchHistory` writes the source
chat's recorded messages and steps up to the reply into the branch under the same native ids (long
texts with their overflow), so the page's later report of the copied history revises them in place
and the question follows them. A missing reply or an absent/ambiguous entry
is reported as `/input/claim { branchFailed: 'branch_message_missing' | 'branch_unavailable' }`
for that exact source chat, which fails the unclaimed opening with a translated reason
(`BRANCH_ERRORS`); nothing was typed. The branch chat records the copied history itself, as ChatGPT
shows it, and links back through `sessions:locate-message { id, messageId }` → the reply's
`SessionSearchLocation`. The notice's Cancel opens the source chat at that reply; a source deleted
while the branch is a draft turns the draft into a plain new chat. Final answers recorded outside any
turn (copied branch history, an adopted chat's history, replies to messages typed in the tab) carry
the same actions as a turn's answer (`messageAnswerAnchors`); `sessions:exportMarkdown` names them
by `messageId` instead of `turnId`, and refuses a turn's own answer named that way. `scope: 'latest'` names
no answer: main picks the newest one that offers these actions (`latestAnswer`), a completed turn's or a turnless one.

Share as web page (chat menu "Share as web page", `/share`, and the answer export menu's "Whole session as
HTML"): `sessions:sharePage { id, target: 'preview', hide, lang }` → `{ done: 'preview', preview, html, hidden }`
(`page-export.ts`, page built by `transcriptHtml`, §18). Keys and tokens are always hidden; `hide` also hides email addresses and user names in folder paths (the Share dialog starts with it on); `hidden` counts every hidden
detail. `{ id, target: 'file', preview }` saves the page main kept for that preview id, not a rebuilt one,
through `replaceFile` with overwrite confirmation, and refuses any other id. The dialog shows the preview
in a `sandbox=""` srcdoc frame. Labels come from `MAIN_TEXTS` ('You', 'hidden', 'Shared from Chat On
Steroids', 'New chat' for an untitled chat, 'Export as HTML' / 'HTML files' for the save dialog).
Tests: `test/session-page-export.test.ts` (page, hiding, stale-preview refusal), `test/renderer-share-page.test.ts`
(dialog); UI check `scripts/verify-share-page.cjs`.


Bookmarked answers (#1719): `sessions:bookmarks { id }` → `SessionBookmark[]` (oldest answer first)
and `sessions:bookmark { id, messageId, excerpt, messageTime, on }` → the chat's new list, in
`src/main/session/bookmarks.ts`, kept in `bookmarks.json` in the session's folder and written serially per
session; at most `MAX_BOOKMARKS` (200) per chat, excerpts one line of at most 160 characters. A
missing or damaged file reads as no bookmarks; damaged entries are dropped alone. Null, scalars and
arrays are rejected before property access and counted in one log line, without rewriting on read.
Valid marks remain usable for listing and toggling, and an explicit edit saves the normalized list. Nothing is sent to
ChatGPT. The header list jumps through `sessions:locate-message`; a reply no longer in the chat
shows a notice instead of scrolling. Long row menus scroll inside the window (`row-menu.ts`). A file holding more than the limit keeps the ones bookmarked first. Tests: `test/session-bookmarks.test.ts` (storage, limit, damaged files), the "bookmarked answers" cases in `test/renderer-timeline.part6.test.ts` (answer action, header list, jump), and `scripts/verify-bookmark-list.cjs` (200 bookmarks in a short window, real Electron).

Edit & resubmit (#365): ChatGPT keeps an edited question as a new version beside the old one, under
the same parent, and continues from the new one. The page reports each question's place in that tree
(`user_message.parentId`: the legacy `metadata.parent_id`, or on the shell the previous turn's last
`turn.messageIds` entry from the thread's ordered `entries`, `root` for the first) and `parentExact`
(a real parent or predecessor id is proof by itself, since a thread holds one question after each message;
`root` only with ChatGPT's versions control, whose handler asks the versions endpoint and which ChatGPT
draws only after the page is loaded again). Only the model report carries the place, so it also reports
a question the DOM pass already recorded as written. The recorder marks a question with `parentExact` as `replaces` the newest version
recorded before it under that parent in the current chat (`session/edits.ts`); an edit the app delivered
is marked at the page's acknowledgement (`noteEditReplacement`), before any versions control. The
timeline folds the replaced question and everything after it up to the edit (and their late re-scans)
into one "Earlier version(s) · N messages" row under the newest version, which says "Edited version";
chains fold into one row. The app's Edit action (newest version of a native question in the chat's
current conversation, never worker/helper chats or Compact & Resume prompts) puts the authored text in
the composer with a dock notice counting the later messages it replaces; Cancel and switching chats give
back the earlier draft. It sends `edit { messageId }`: main admits it only into that existing chat as one
plain message sent now, with no turn running, for a recorded question that is still the newest version
(`assertEditSource`); an edit of the chat's first question (`editFramed`) carries the chat's setup again
through the opening prompt. The browser is offered `edit`; the page asks MAIN to mark the question's Edit
control by handler (`clf-edit-ask`: `action:"edit"` on surface `user_message`, never a label), opens
ChatGPT's own editor in that turn, writes the text with the composer's insertion core, and after the
ordinary claim and authorization submits the editor's form. The receipt is a new question with that text
where the edited one was, the edited one gone; anything before Send closes the editor, leaving the
question as it was. Not handled in this version: switching back to an older version in ChatGPT's
versions view (the app keeps showing the newest one it saw).

## 10. Files, terminal, patches and images

**Intent:** provide a predictable coding loop without requiring a Codex installation or launching
a Codex model. The TypeScript ports reuse selected upstream behavior; the app adds permissions,
identity, evidence and host-specific integration around them.

### Reading, searching and patching

`read` batches paths, lists directories, handles globs and returns numbered bounded text. The virtual
root `/` lists the shared folders (virtual names only, Browse folders permission), so a model
that starts at `/` does not have to guess them.
Its 512 KiB text budget is separate from its four-image/12 MiB base64 budget. Images use
`view_image`'s full per-file validation; a rejected image does not discard other valid sections.
`tools-core.ts` owns its contract; `codex/read-backend.ts` owns listing/decoding semantics;
`codex/filesystem.ts` is primitives; `sandbox.ts` is authorization. Do not push policy into
low-level primitives and assume every public caller became safe. Search uses bundled-first
ripgrep when commands are allowed, or `find` with `search.ts` when they are not.
`search.ts` decodes ripgrep stdout as one UTF-8 stream before parsing its JSON lines, so a pipe
boundary cannot corrupt a multibyte path or matching text. `search-ripgrep-stream.test.ts`
feeds Japanese and emoji byte by byte, with and without a final newline; existing result limits,
virtual paths and backend selection are unchanged.

`apply_patch` accepts Codex V4A in the MCP `patch` string. Its parser, grammar, hunk matching,
text/line-ending representation and replacement application live in `codex/apply-patch/*`.
The wrapper separately checks each hunk's create/edit/move/delete permission, paths and workspace,
then records changes. Ordered exact/whitespace/limited-Unicode content matching never relaxes
path authority. Shell-style `apply_patch` interception lives above the parser; quoting, `cd`
and shell control flow are invocation problems, not grammar fixes.

Content-match failures explain when the expected text lies behind the forward search cursor;
callers must order edits within each Update File block. Diagnostics bound expected text and
source excerpts to eight lines and 240 characters per line. A source excerpt requires Read
permission and a matched context marker or reliable literal anchor; it describes the verification
snapshot, never a relaxed match or another write attempt. The timeline labels these preflight
failures “Patch didn’t match” / “not applied”; permission and identity refusals remain distinct.

Partial multi-file failure uses bounded rollback snapshots. Restore only a path still matching
what **this patch produced**; a concurrent external edit must never be overwritten. Preserve
the port's explicit line-ending mode and readable parse/match failures.

**Code checkpoints.** With `projects.codeCheckpoints` On (default Off), after a patch has verified and before it executes, the first patch of a
turn (standalone or intercepted from `exec_command`) in a session's own Local Project Git
repository takes one checkpoint: a temporary index outside the repository, seeded as a copy of the
repository's own index (`rev-parse --git-path index`) so its stat data lets `add -A` hash only
what changed, then `add -A` of the project folder and `write-tree`. Before `add`, assume-unchanged
flags for the project are cleared in the temporary index only, so they cannot hide pre-edit bytes;
the user's index and its flags stay unchanged. NUL-delimited filename bytes stay opaque, including
non-UTF-8 POSIX names. An unreadable/malformed flag inventory skips capture rather than discarding
the seeded index and losing staged ignored files. With no index to copy, or when
the seeded index cannot be written as a tree, it starts again from `read-tree` of HEAD. Paths
outside the project keep what the seed holds; nothing compares or restores them. It writes Git objects only: no ref, branch, HEAD,
user index or working file changes, and every checkpoint Git command passes
`--no-replace-objects`. The key is the exact proven session plus `responseTurnId(activeTurnId)`;
with no active turn it is that request id, and an unproven session, a session without a project,
a non-Git project or a patch whose files lie outside the project takes none. Concurrent patches
of one turn share one capture. Capture is bounded in time; a failure or timeout is logged and
the turn takes no checkpoint, not even from a later patch (the first one has already run), and
the patch result, permissions and rollback stay exactly as without checkpoints. Commands that edit files through the shell are not checkpointed by
themselves; a later patch in the same turn does not move the turn's checkpoint. With the setting Off the
check happens first, at capture time, and the patch takes no checkpoint and runs no Git command for it. Listing, comparing and
`restoreCheckpoint` do not read the setting.

### Terminal execution and custody

One app-lifetime `codex/manager.ts` owns `UnifiedExecProcessManager`. `exec_command` runs a shell,
returns output and a process id; `write_stdin` continues that same process, sends input
or drains output. Caller isolation is in `ownership.ts`, not separate managers per request.

Every successful launch also returns a session id when it finishes immediately. Empty
`write_stdin` calls can reread completed output after direct polling or automatic delivery;
structured results keep `session_id` for running work and use `completed_session_id` for
finished work, so existing polling loops still stop. Either id is the `write_stdin` input.
On every OS, structured `output_replayed` marks a retained reread and `expected_exit` marks a
proven expected non-zero result (`benign_exit` until 2.1.35; renamed with the Windows shell notes
for #1417, because ChatGPT's approval reviewer read both as a tool ruling on risk); raw exit codes remain intact. ChatGPT gives the model the
structured result rather than the text, so `exec_command`'s advisory `Note:` lines (batch
exit codes, benign exits, recovery hints, a still-running identical command) are also carried
in structured `supplemental_context`; delivery appends its own app context there after them.
nonempty input to a completed process is refused and never restarts work. The same manager
retains the latest 64 completed results for this app lifetime, with 256 KiB of raw head/tail
output each (and delimiter-free batch presentation). Completed rereads have no unread debt,
live-process capacity charge or automatic reoffer. Eviction/shutdown drops their existing
custody entries; retained ids cannot be reallocated. Unread results keep their separate bounds.
Tool descriptions and result markers say what a tool does, never how its output should be treated or
that a call is harmless: ChatGPT's safety check flagged `write_stdin`'s "including automatic delivery;
never reruns work" as a Suspicious Instruction and held a long run on an approval card (2026-10-15), and
then "Empty chars read the session output … Completed processes reject input" (2026-11-06): say neither
how empty input nor how a finished process is treated.
The connector instructions follow the same rule (#1755): they say what is enabled and what a ChatGPT
message means, never how to treat blocks, approvals or ChatGPT's own messages (`test/mcp-user-instructions.test.ts`).

The owner is the **durable local session principal**, or `request:<id>` while permitted work
awaits correlation. Only that request can initially continue its process. Exact proof makes
the request principal equivalent to its durable session, so A→B compaction lets B continue
A's live terminal and receive its retained output without rerunning a command.
Another session/worker cannot poll or write it. Anonymous process custody is non-adoptable.
Refusals distinguish unavailable ids, anonymous launch custody, missing caller proof and a
different owning session. Only missing caller proof invites retry after identity recovery and
participates in the existing recovered-identity notice. No refusal proves a command should be
replayed or implies Read-only mode; unavailable ids require checking original launch/output.

A yielded command records a launch acknowledgement, not a permanent claim that the child is
running. For an exactly attributed launch, the process instance's exit promise revises that
same canonical call UUID with exit time/code; numeric terminal-id reuse cannot retarget it.
This revision neither drains output nor creates model work, a new tool call or a turn boundary.
Legacy launches without exit evidence display `started`; never invent a retrospective success.
An exec summary whose evidence says `running: false` with exit 0 carries `ended: true`; only then does the
browser transcript show its `✓ <duration>` (#2239). A `✓ <duration>` without `ended` (recorded before the app kept
that state, or with unknown process state) stays hidden there, since it may be a yield window.

`env.ts` is the shared child-environment authority: Windows key names are case-insensitive,
so use its accessors rather than creating both `Path` and `PATH`. Preserve inherited values.
`toolchain.ts` fills missing/unreachable Windows JDK/Go configuration conservatively; never
override an explicit reachable toolchain. `exec-hints.ts` repairs only provable narrow shell
mismatches and otherwise abstains. Ambiguous globs/control flow keep original command semantics.
The narrow PowerShell rg-regex quote repair uses `\x22`, avoiding embedded-quote/whitespace
argument splitting in Windows PowerShell 5.1; fixed-string and PCRE literal regions are excluded.
POSIX shell refusals (including zsh unmatched globs before launch) never count as search no-match.
Search exit 1 can mean no matches; git/build/mutation failure must not be relabeled success.
Search exit 2 remains a failure even with partial matches: missing or unreadable paths leave
the requested search incomplete. Preserve returned matches and repair the failed path.
The launch's classification also governs later polls, completion revisions and summaries;
a proven benign non-zero exit stays non-error while preserving the raw exit code. Incomplete
or omitted classification evidence fails closed. Batch summaries name `cmds`; polling retains
the “Waited on session” title with its numeric id and measured exit status.
An optional application-wide command launch policy is owned by validated config and enforced once
in the shared Core `exec_command` handler used by direct and code-mode calls. Disabled preserves
existing behavior. Enabled preflights every user-authored batch item before normalization,
apply-patch interception, process-id allocation or launch. Rules match literal executable and
argument boundaries: exact argv, or a final standalone `*` for zero or more extra arguments.
Allowlist mode permits matches and rejects non-matches; Denylist mode rejects matches and permits
non-matches. Unsupported shell syntax and malformed policy fail closed with `COMMAND_NOT_ALLOWED`;
a permitted command never overrides live
capability, Read-only, cwd, caller or process-ownership checks. `write_stdin` is unchanged.
Programs permitted to start, their stdin/children/project code and shell environment remain trusted; this
is not an OS sandbox and does not govern the human workspace terminal.
The shell's virtual-path diagnostic excludes an exact approved native POSIX spelling, even
when `/Users` collides with a `users` alias. This classification never rewrites command text
or grants filesystem permission; genuine virtual paths retain their native-path guidance.

`cmds` runs sequential sections in **one shell**, preserving cwd/environment. Continue after
ordinary nonzero exits and report section exits plus the first nonzero aggregate status. Random
framing markers stay internal, including across chunk/poll boundaries. A later failure must not
invite repeating earlier successful mutations. PowerShell/Bash behavior is explicit and tested.

Collection and response budgets differ. Head/tail buffering retains a bounded stable head and
rolling tail with omission counts; UTF-8/token serialization separately bounds returned output.
The connector accepts legacy `max_output_tokens` but enforces its fixed response ceiling.
Never solve a display overflow by silently discarding durable/owed data.

Completed background output is still owned data. The manager does not evict exited unread
sessions to free capacity. Four unread completed results block another spawn for that owner
with `EXEC_RESULTS_UNREAD` before a process starts. Running servers/tails do not consume that
completed-result limit and are not auto-killed or polled.

Completed results can follow automatically in later exact-owner **outer** tool responses,
one bounded UTF-8-safe page within remaining response space. An offer does not drain bytes.
Successful local publication followed by a later exact-owner invocation acknowledges the page,
even if both calls share a generation request id; older concurrent calls cannot. Failed
publication reoffers it. Explicit `write_stdin` can drain the remaining unacknowledged suffix.
After 120 seconds without attendance, a running process can contribute one owner-scoped
reminder; reading diagnostic state does not consume it. Blocked/compacting/superseded sources
and nested code-mode calls do not receive or acknowledge these automatic pages.

### Human workspace terminal

`workspace-terminal.ts` and `workspace-terminal-ipc.ts` own human-operated node-pty shells;
`renderer/workspace-terminal.ts` renders them with xterm and FitAddon. These shells are separate
from MCP process custody and never consume agent output. `renderer/workspace-docks.ts` places
independent Terminal views in the right and bottom docks. The bottom header button and
Ctrl+backtick toggle its dock; its first opening shows Terminal and starts a shell. When no
project is selected, main chooses the OS user's home directory as the initial cwd; the renderer
does not supply a path. Selecting a project later does not retarget that shell. The bottom
header's X hides the dock but preserves its shells.
**Agent command output, read-only (#1920).** Each running-command row has **Output**: the bottom
Terminal dock opens an "Agent" tab (`openAgentOutput`) after the person's own tabs, with xterm
`disableStdin` and a placeholder line saying typing does nothing, plus Stop and close in the tab.
`agent-output-ipc.ts` (`agentOutput:request` open/close, `agentOutput:event` data/exit) opens only a
process `runningExecProcesses(sessionId)` lists for that session, at most eight views, and closes
them on window reload. `UnifiedExecProcessManager.watchOutput` gives the retained history, then each
chunk, then the exit (after a pipe's streams close, and for a PTY after 150 ms of quiet, at most
1 s, since its last data can trail its exit). It never consumes the agent's unread buffer.
`AgentOutputStream` decodes UTF-8 across chunks and masks with `redactSecretText` (the secrets
shield's setting and project switch): whole lines go out as they end; a partial line after 1 s or
4 KB only up to a safe cut (its newest 8 words held, and only where masking the shown part alone
equals masking all pending text); a trailing credential header (`Authorization:` with or without its
scheme, or a bare `Bearer`) waits for its value; a private key stays hidden from BEGIN to END across
flushes; at the gap of a long command's kept output the cut lines are dropped, and key lines kept
after it with their BEGIN omitted are hidden through END (or until it arrives). Batches every 250 ms.
The open request reserves its view before it waits, so a close meanwhile watches nothing; every
refusal writes one log line without the request. Closing a tab only stops watching; agent tabs
are not remembered across restarts. Output shows only when the preload offers `agentOutputOpen`,
and a repaint gives a focused Output button back.
The bottom `+` menu opens another bottom shell. On the right, each shell is one dock tab
alongside Files, Review and Sub-agents; there is no nested Terminal tab bar. The right
`+` menu creates a new shell tab, while the Terminal quick action/shortcut selects an
existing right shell or creates one if none exists. Closing a right shell tab retires that
exact PTY; hiding either dock preserves its PTYs. Closing the last bottom terminal tab
also closes the bottom dock.
Each new terminal tab captures the selected approved project's canonical cwd, or the main-owned
home cwd when projectless; changing chats does not retarget existing shells. A selected project
that fails resolution must not fall back to home. The live Command permission gates spawn/input,
and input rechecks the original project path for project-bound tabs.

Up to eight tabs across both docks retain interactive shell state. Hiding a panel preserves processes; closing
a tab, renderer reload/destruction or app shutdown retires them. UUIDs and pending-create tickets
prevent a late spawn after close. IPC accepts only the current main-frame sender and bounded
named requests. Output pauses at 256 KiB until xterm parser acknowledgements drain it; scrollback
is limited to 5,000 lines and queued input to 256 KiB. Ctrl+C interrupts unless copying a selection;
Ctrl+Shift+C copies. While the shown shell has a selection, Send to chat (or Cmd/Ctrl+Shift+Enter)
adds it to the composer (`terminal-selection.ts`) as a fenced block after the typed draft, keeping
the last 400 lines and 20,000 characters with a note above when it cut; it never sends. Without a
selection the shell gets the key. Native terminal escape handling stays in xterm, not HTML rendering.
`renderer/terminal-memory.ts` keeps each dock's started and not-yet-restarted tabs (project id,
title and folder; at most eight per dock) as a localStorage list, so the next launch or reload
shows them as inert "previous session" tabs, right-dock ones as dock tabs. No shell starts by
itself: Start shell here sends the saved project id, never the folder, so main still resolves the
cwd and the Command permission still applies. Closed, exited and failed tabs are forgotten; no
output or scrollback is stored.
Appearance application refreshes all existing xterm palettes, including hidden tabs, from the
current page/ink tokens without recreating shells; cursor colors follow the same palette.
`scripts/verify-workspace-terminal.cjs` tests real Electron/PTY input, cwd/environment persistence,
hide/reopen, tabs, Ctrl+C, exit codes, resize and closing against isolated state;
`test/renderer-terminal-selection.test.ts` tests the Send to chat block, caps, key and draft insert. `test/renderer-terminal-chat-wiring.test.ts` runs `initChat` and checks both the bottom and the right-dock terminal fill the real composer.

### Images

`view_image` accepts PNG/JPEG/GIF/WebP under an 8 MiB raw bound and explicit decoded-pixel/memory
limits. Structural checks plus actual Sharp/libvips pixel decoding precede an MCP image block.
Metadata parsing alone is insufficient. Return one native image copy, not duplicate base64 in
structured output. Its validator also owns code-mode emitted-image admission.
JPEG end markers terminate the codestream, not necessarily the containing file; trailing bytes
must not reject an otherwise decodable image. Full bounded pixel decoding still owns validity.

There is no built-in tool for downloading ChatGPT-generated files. Legacy file-saving
configuration is discarded by normal config validation; historical recordings remain intact.

## 11. Composer, input queue, generated plans and Astra finish

**Intent:** the user can send, correct, schedule and inspect work without losing authored text
or duplicating a message after an ambiguous browser outcome. One outbox owns all delivery.

### Input from composition to receipt

New Chat selects a window-local draft; it does not reset it. Returning from another chat
or clicking New Chat again preserves text, staged attachments, prepared workflows and the
first-message Goal/Loop objective, mode and delivery choice. Each project and unfiled New Chat
has its own draft key. Manual deletion remains deleted; accepted openings retire the original
draft as the outbox/session takes ownership. Navigation still fences stale async imports.
Draft text is also written to the renderer's local storage (`composer-drafts.ts`, the newest 100
drafts in at most 1,000,000 stored characters), so an unsent draft survives a restart; staged files and a new
chat's Goal/Loop choices stay window-local. The renderer publishes its live staged attachment IDs
for every draft and pending admission through `sessions:retainDraftAttachments`. Staging checks the
current window's references and the latest published outbox membership for each file eligible
for pruning after 24 hours. It does not take the outbox lock while staging; validation renews
the file's age to cover admission until the row is published. Releasing the last reference makes
an expired file eligible again. A chat other than the open one that holds a draft shows
a pencil mark on its sidebar row, and removing a chat removes its saved draft.

The chat composer and queued-message editor have no HTML character cap. Send and queue edits
share the existing 96,000-character message admission ceiling; prepared delivery additionally
enforces framing and UTF-8 byte budgets with an explicit error.
Queued editors retain a Remove action below Save. Saving whitespace-only text uses the same
explicit cancellation operation. A negative edit receipt retires the editor and refreshes the
authoritative row; an IPC error retains the draft. Selection changes clear queued editors
synchronously, including New Chat and A-to-B-to-A, before any asynchronous read completes.
`scripts/verify-input-queue.cjs` checks these controls with the production renderer in Chromium.
The desktop composer uses native CSS content sizing, bounded at 220px. Layout owns its
height across draft changes, hidden panels and width changes; do not persist a measured
`scrollHeight` as an inline height. Empty and fitting input must not overflow; longer text
remains scrollable at the cap. `scripts/verify-composer-layout.cjs` checks real Electron layout.
Prompt recall (`recallPrompt` in `chat.ts`): in an open chat, plain ArrowUp/ArrowDown in an empty
composer step through your messages in that chat's loaded timeline, like a shell's history; past the
newest one the composer is empty again. Only an unedited recalled message keeps the arrows, and only
at its edge: Up recalls with the caret at the start, Down with it at the end. Elsewhere the arrows
move the caret natively through wrapped and typed rows, so a change of direction first takes it to
that edge. IME composition, modifiers, an open slash/file menu, attached files or a plan in the
draft and Edit & resubmit (#365) keep their keys. Only messages the person typed are recalled: the
outbox row with the event's `inputId` or `messageId` decides, and `authoredSource: 'none'`, a
`finishOwner`, a `recovery` or a `rotation`/`decision` purpose marks the app's own send. Until the
window has read the outbox once, recall leaves the arrows to the caret. The outbox keeps only its
newest 50 finished rows and the recorded message keeps the same fields (`inputId`, `authoredText`)
whoever wrote it, so a message with an `inputId` whose row is gone is left out. A Goal or Loop
follow-up is typed by its page and has no row: when a draft is ready the app notes its text for that
chat (`session/automatic-replies.ts`, kept an hour), and the recorder marks the one sent message that
comes back with that text (compared without Markdown escapes) `automatic: true`, which recall skips.
An opening message the ChatGPT page drafts through `/goal/open` has no chat yet: it is noted under
`NEW_CHAT` and taken by whichever chat it arrives in. The app's own opening goes through the outbox,
whose `objective` row records the person's request as `authoredText`, so recall brings that back.
Any other message with no row and no `inputId` was sent in ChatGPT itself and counts as typed, except
a worker's or helper's, whose tasks come from the app. Messages without text, stored cut short, Compact & Resume prompts, folded earlier versions and
queued inputs are not recalled either. The list is read at the first press, so a message recorded
while paging doesn't shift it. Each recalled message is announced through the sr-only polite region
`#recallAnnounce`. Recall only fills the composer; nothing is stored and nothing is sent.
Quote a selection (`quote-selection.ts`): words selected inside one message's text (`.said .msg` in
`#timeline`, not the read-only agent pane) get a floating Quote button once the pointer is up.
It appends them to the draft as a Markdown quote after what is typed, with an empty line below and
the caret there. The text is read from the DOM by `selectedText`, not the selection's own string:
lines per block and `<br>`, code and plain messages verbatim, a KaTeX formula as its TeX, and the panels'
`.tool-output-header` controls and hidden nodes left out. A selection over the terminal block's caps
(400 lines, 20,000 characters) keeps its last lines under the same "Only the end of the selection is
here" line, cut by `limitedSelection`, and goes into the draft with `draftWithTerminalBlock`. It only
fills the composer; nothing is sent. Switching chat, starting a new one or changing view calls the
returned `reset()` (it also drops a selection in the timeline and a scheduled update), and a click reads the selection again, so a stale quote never reaches the composer.
Esc to stop (`escapeStopsTurn` in `chat.ts`): while the open chat's turn runs and Send shows Stop
(composer empty, no files, no prepared plan), a first plain Esc in the composer only arms Stop and
says "Press Esc again to stop the turn" in `#composerStatus`; a second plain Esc within 1.5 s stops
that exact turn with `stopCurrentTurn`, the Stop button's own request (§14), not through a form
submit, so an armed Plan cannot take it and no controls refresh can swap the turn. The armed press
belongs to its turn: after a new turn starts, the next Esc only arms again. Any other key, a chat
switch or the timeout disarms it; a held key's repeats, modifiers, IME composition, an Esc the
dictation or slash/file menu took, a stop already requested and Cancel delivery (no running turn)
never count.

`session/start-input.ts` returns durable local admission before waiting for connector readiness
or browser delivery. Each New Chat opening reserves its own local session in the outbox, then
materializes that exact desktop session. Another New Chat may be admitted immediately; pending
delivery remains Queued. The existing browser election and exact claim still own native Send.
Cancellation revokes both the outbox row and its transient startup controller; shutdown aborts
startup and explicit retries before they can wake a browser later. Both sends and retries pass their
controller and a live queued-row check to the shared browser startup authority. It revalidates
after the process query, so cancellation, shutdown or a browser claim during that query prevents
an OS launch without changing absence-episode deduplication. Startup failure leaves the
same queued input and an explicit retry action. An ordinary automatic browser input that was
never claimed within sixty seconds carries a pre-Send pickup-failure timestamp. The bridge's
bounded recovery sweep may requeue that same UUID once, after two minutes and before the input is
thirty minutes old, only when Automatic Continue still allows recovery, its exact session/chat
binding is idle and no newer user input or competing row exists. Attachments, workflow/automation
inputs, recovery tickets, authorization and any delivery receipt exclude this path. Historical
failed rows without the timestamp are never replayed. A failed pickup is distinct from an
authorized Send with a missing receipt; the latter remains ambiguous and is never retried.
Explicit withdrawal of an opening also removes its empty, unbound local reservation when Send
was provably never authorized. The cancelled outbox tombstone survives restart. Timeouts,
startup failures, ambiguous sends, provider bindings and recorded history never grant deletion.
Dismiss delivery notice is an explicit withdrawal too, including after a failed first send;
it uses the same serialized cancellation and empty-reservation checks. Dismissing a failed
follow-up or uncertain authorized send preserves its existing chat and delivery evidence.
Removing an unbound desktop chat instead retires its exact pending opening in the outbox
before deleting the local session. Unreadable metadata or a failed outbox write leaves the chat
in place. Outbox admission checks the removal fence inside its queue, including on retries.
The queue also fences browser claims and Send authorization; Remove detaches late receipts so they
cannot recreate the removed reservation, without treating an authorized Send as unsent.

The immutable outbox `opening` role owns first-message setup and initial null-to-provider binding;
non-null sessionId no longer means the opening was delivered. The exact native document binds
the reserved session before recorder evidence, using the existing input bind route. Only an exact
receipt populates deliveredSessionId. Wrong owner, another bound conversation or an existing
foreign session fails closed. The renderer selects the real local session on admission only while
the original draft generation still owns focus; a newer New Chat/draft cannot be stolen.
Restart repairs partially materialized openings from their accepted identities, isolating one
failed project/write from unrelated openings. An explicit retry can retain an unbound session
only after proven pre-send cancellation/failure; an ambiguous authorized Send cannot be replayed.

An input contains stable UUID, session/project, authored text, automation/objective, requested
model/effort, due time, optional stages and attachments. `input.ts` serializes mutation and
publishes a new ledger only after its write. Reusing an id with different content is rejected.
The frozen `deliveryText` includes executor setup only for a new-chat opening at claim time; displayed authored
text remains separate. A failed write cannot later become a successful hidden enqueue.
Browser Send puts a Chat On Steroids Core app mention in front of the text, because some accounts
(Plus in Chat mode, #861) attach the app to a message only when the message mentions it.
`ui.mentionCore` (Settings › General, default on, delivered to the page with the activity reply) can
leave the mention off the user's own prompts, which on other accounts start plain questions with a
probe tool call (#952). Workers, Continue recovery, Goal and Loop always keep Core,
because they need the app to answer. A Goal helper decision (`purpose: 'decision'`)
never gets an app mention. A fresh-turn continue (`purpose: 'rotation'`, #1402)
also keeps Core.
An independent default-off `ui.mentionPlugins` preference selects **Plugins instead of Core**
for ordinary user-authored prompts COS sends; Goal/Loop and fresh-turn continues follow the
Core mention as before, workers and recovery always select Core, and decision helpers still
select neither. The Plugins token comes only from this page's provider system hints and
must name exactly one of this installation's proven Plugins app IDs (`connectorApps`), so a
provider rename keeps working and a same-named different ID cannot replace it. Before any
Plugins ID is proven, the existing exact-name match (including the optional computer suffix)
remains available, but only after the app has supplied this installation's connector names.
Missing, duplicate or foreign IDs
produce no Plugins token, never a guessed or other-computer attachment; the prompt then
keeps the Core mention (when that is on), so an account that attaches apps only on mention
(#861) never loses its tools to a missing Plugins app. App-managed
picture requests still suppress mentions; directly typed ChatGPT messages are untouched.
The provider can withhold or cache tool declarations even with an authentic mention;
this is not a repair of stale tool catalogs or ChatGPT-side exposure decisions.
ChatGPT switches its own image tool off for a message that mentions an app (measured
2026-10-05: per message, also as a follow-up in a chat whose first message had the mention). So a
person's own message (`authoredSource` text, not `decision`/recovery/`finishOwner`, not a worker or
helper chat, not combined with a queued checkpoint) that `session/image-request.ts` `asksForImage` reads as asking for a picture is claimed
with `coreMention: false`, and the page sends it without the mention; every other message keeps the
setting. `asksForImage` matches the person's prose (no leading `/command`, code or links) in all
app languages: a creating verb near a picture noun, "a picture of …", drawing verbs, wishes ("I
want a poster"), verb-last orders, and CJK pairs; an edit of an attached picture or, within 300
characters, of a picture one of the last two answers made (a finished `native_image` after the second-to-last question, so one failed edit in between still counts). Code,
container/system images, web and git terms, picture-word identifiers ("image-fixes"), file
handling, text about pictures (captions, ideas, lists) and charts or tables named first keep the
mention. A miss leaves things as before; a false alarm drops the mention from one message.

One ChatGPT account used on several computers needs one connector set per computer, and the sets
cannot share a name. `connectorSuffix` (Settings › Setup, "Several computers, one ChatGPT account";
top-level config, never part of a setup profile) names this install's set: "Windows" gives
"Chat On Steroids Core (Windows)", "… Desktop (Windows)" and "… Plugins (Windows)"; empty keeps the
plain names. ChatGPT records a connector's calls under the exact name typed (call path,
`invocation.server` and `invoked_resource.app_name`, measured 2026-10-04), so:
- `surfaceDefinition()` reads the suffix on every call: Setup cards, server instructions,
  protected-resource metadata and plugin refresh use the suffixed names without a restart.
- The `/status` reply carries `connectorNames`; the extension keeps the last valid set in local
  storage and hands it to pages with `status`. Pages recognize exactly these names (plus the legacy
  `TobisComputer`), never a prefix, so one computer never records or attributes the other's calls.
- `usage.js` reports every Core-like app from the page's system hints; the content script mentions
  the one with this install's exact name, and none when it is missing or ambiguous.
- A fresh tab can send before its own system hints arrive. The extension remembers the app id a page
  reported for this install's exact Core name (`ownCoreApp` in local storage, handed out with
  `status`) and forgets it when a page's complete plugin list lacks the Core; until the page lists
  its own apps, that sighting supplies the mention. Without it a worker's first message went out with
  no mention, and in a shared workspace ChatGPT routed its calls to the other computer's plain Core
  (seen live, 2026-10-07). Only the page's own list counts as the `core_plugin` report.
- Before a page has the app's names, nothing matches by name: the plain default would be the other
  computer's Core on a suffixed install. A tab the app opened runs its command before its first
  `status`, so its Compact & Resume bootstrap mentioned the other computer's Core and the new chat
  called that computer's tools (seen live, 2026-10-11). The worker's `redeem` reply therefore carries
  `identity: { connectorNames, connectorApps, ownCoreApp }` with a command, and the page applies it
  as it would `status`. A proven Core id also outranks a remembered sighting.
- Plugin refresh treats any "Chat On Steroids Plugins (…)" as the Plugins kind for its action limits.
- Worker protocol text (the brief and wake-up messages) names this install's exact Core when a
  suffix is set, and the "no run" refusal names the Core that answered: a worker told only "the
  agents tool" reported through the other computer's Core (seen live, 2026-10-04).
- Every instruction that names a connector for the user to act on (Setup cards, the Plugins page's
  setup hint, refresh guide and saved-settings message) uses this install's name, never the plain one.
- Allowed suffix: up to 32 letters, digits, spaces, `.`, `_`, `-`. The settings save refuses
  anything else; a damaged stored value loads as no suffix. Diagnostics reports leave it out.

| Delivery choice | Eligibility and behavior |
| --- | --- |
| Immediate / `auto` | In an exact active non-Pro turn, **Send directly** claims that original turn and uses ChatGPT's own Send while the turn works. ChatGPT folds the message into the turn: it ends the running part as interrupted and continues with the message, keeping the result of a call still running. Nothing is stopped first, and the running turn's model is kept. **Inject now** takes the same native path whenever the turn takes it, because text inside a tool result never reached the model (measured 2026-10-09, #1231: ChatGPT passes a command's output alone and treats any other result's text as untrusted). Tool injection remains for Pro (including Astra), for an unproven model, and for image injection: authored `delivery: tool` then captures the exact turn, waits visibly in the existing outbox, enters only that turn's eligible outer MCP result, and fails visibly if its turn ends before delivery. A new turn resets eligibility. On a proven non-Pro model, your text (no images or files) never enters a tool result even when no direct turn can be joined: an `auto` message waits in the queue and the browser sends it through the composer once the turn allows, and an Inject now becomes that same message (`composerOnlyText`, 2026-10-12: with the turn bookkeeping unsure, four messages were folded into tool results the user never saw). For a proven idle chat/New Chat, elect the normal browser send. Unknown model/turn identity grants no interruption. |
| After turn | Existing-session FIFO spends one distinct completion or confirmed failure/silence-refresh ticket per browser claim. Replays/restart cannot drain the next entry. Does not block an otherwise eligible immediate tool injection. **Send now** on a queued card (Codex's Steer; `sessions:sendQueuedNow { id }` → `sendQueuedInputNow`, shown while `canSendDirectly`) turns a plain queued text (no files, images, stages, recovery or finish owner) into a Send directly row (`mode: auto`, the current `directTurn`, browser transport) inside the outbox serialization, only while `sessionInputPolicy` grants a direct turn; otherwise it returns false and the message keeps waiting. |
| Finish checkpoint | Waits for a successful finish-tool boundary; ordinary eligible chats can deliver after verified completion. Astra's separate after-turn opt-in remains explicit. Checkpoints inherit the current chat model. |
| Native attachment | Browser upload/send only. A file-bearing active-chat input waits for the browser-safe boundary; it never becomes a tool-result file reference. |
| Image injection | When **Inject now** is available, an image-only selection of up to ten PNG/JPEG/WebP/GIF files enters the exact chat's outer tool result as image blocks. `MAX_INPUT_IMAGES` owns admission, normalization, each outer response and retained history previews. Existing per-image and aggregate byte/pixel limits remain in force. New Chat, after-turn, mixed files and larger selections use native upload. |
| Decision/planner | Role-specific request through the same claim/receipt infrastructure, with its own result consumer and cancellation. |

`shared/input.ts` owns immediate-input versus queued-follow-up classification for both main
and renderer. A native upload converted from `auto` to `after-turn` retains `requestedMode=auto`:
show its pending delivery and Cancel control, never a task editor that main would reject.

**Why a queued message waits.** `shared/queue-wait.ts` is the closed list of reasons. `session/input.ts`
`offerWait` names one at every gate `queuedInputOfferWait` checks (`queuedInputOfferBlocker` is its text
alone); it only reports, the gates still decide when anything is sent. `pendingBrowserInputs` records
the reason of each queued row it did not offer (read-only: the archive gate is only looked at, never asked
to restore), and `listInputs`, a plain read, adds it as an unsaved `waitReason` for the reasons that have
no line of their own. The queue row says it in the interface language (`queueGateText`, renderer). Each decision's log line carries the same code in
brackets (`input <id> waits: [turn-running] …`; slot and send-check holds are told where they are decided).

Browser delivery elects one exact tab/document/epoch and checks the right existing conversation
or fresh-chat ownership. New-chat reuse requires a visible composer before election and after
native preparation; unavailable surfaces are skipped so the first send can open one clean chat.
A failed native preparation can grant the existing pre-send fallback, before marking readiness.
Before claiming an input it waits for a visible composer; a mounted
editor hidden behind a dialog leaves the input queued in its elected tab. It confirms
model/effort, inserts the full text, uploads native files,
rechecks composer and attachment nodes, crosses app authorization, then **rechecks again after
every await before Send**. Native stable user-message and conversation identity establish
acceptance. Composer insertion, button disappearance and a local “sent” variable do not.
An occupied composer blocks delivery unless it holds this message's own text, or exactly one of the
app's own unsent messages for that chat: `/input/claim` returns `ownUnsent` (`ownUnsentTexts`: claimed
with `requiresAuthorization`, then failed or withdrawn before Send authorization, or clicked and
ended as `UNCONFIRMED_SEND` with no receipt (#2391), no images or attachments, not part of a combined companion claim, the last 24 h, at most 5, newest first; never the
claimed message itself). The page re-reads it after model selection, where ChatGPT may restore it. The page compares with whitespace removed, also
Markdown-unescaped, and replaces that text as a whole; edited or unlisted text stays the person's
draft (#1922: a rotation continue left in the box refused every later message).
Browser repairs recognise one more leftover in an occupied composer (#2074): each repair offer
carries `ownSent` (`ownSentResidue`: the app's own automatic sends in that chat that ChatGPT
received, `automaticSendKind` with a `messageId`, as `{ text, messageId }`; no images, attachments or
companions, last 24 h, at most 5; never an unsent text). Each chat's latest such send is also kept in
the durable `own-sent-receipts` (one per chat, at most 200 chats, texts up to 20,000 characters), so it
is still known after the outbox history (newest 50 finished rows across all chats) drops it. A
chat's record goes with the chat (`forgetOwnSent`: deleting it in the app, for every conversation id
it had, saved before the chat itself is removed; or ChatGPT reporting it deleted). The store is
`{ version: 1, receipts, forgotten }`: `forgotten` lists chats deleted in the last 24 h, so a send
acknowledged late for one is not recorded again. Nothing older than 24 h is kept: it is trimmed when
the store loads, on each read, and hourly. All changes run in the store's own lock (not the input
queue, which the deletion path may already hold). `clf-repair-check` clears the composer only
when the chat's latest user message has one of those message ids, the composer holds exactly that
send's text (line breaks and outer spaces aside, or ChatGPT's Markdown-escaped form; no
whitespace-blind match), and nothing is attached, through the `captureComposerDraft` lease (unchanged
text only). The page then reports `cleared: 'own-sent'` (`/status?repairCleared=`, logged once; that
report, like `repairHeld` and `repairFailed`, hands out no work: no repairs and no placement, since
its reply is not read). Anything else is held as `draft` as before. A
`repairHeld` reply stamps `claimAskedAt`, so a page that keeps holding never spends the no-page
offer budget.

Before a browser repair reloads an open chat, its fresh per-repair tab scan checks both Chrome's
`pendingUrl` and `url` for ChatGPT's exact `temporary-chat=true` flag. If either has it, the
extension leaves the page open and reports `repairAction=preserved&preservedFor=temporary-chat`;
the bridge logs `Temporary Chat, not reloaded`. A Compact & Resume pickup may already count before
that receipt, but the continuation stays pending and can queue its next scheduled pickup; its
separate accounting is not changed here.

Direct active-turn corrections freeze `directTurn` in the same outbox entry. The exact turn
start decides eligibility; earlier or running MCP calls do not revoke it. Recheck the exact claim
before Send. Navigation, a newer question or an occupied draft during preparation can revoke
delivery. A claimed browser correction never also enters a tool result. After-turn entries
retain their source-boundary policy and never acquire interruption authority.
A manual direct correction whose 60 s preparation window ends before Send authorization (a broken,
reloaded answer the page cannot match to the frozen turn) is not cancelled: it is requeued as an
after-turn entry without `directTurn`, claim or authorization, with a visible reason.

Native **Thinking failed** is recognized only by its exact visible disclosure button inside the
current assistant turn, excluding quoted Markdown, old turns and app UI. It immediately records
failed `turn_end` with structured `thinking_failed` reason and releases ordinary manual browser
input. This is a failed view, not a successful final and not automatic queue-delivery authority.
Fresh exact MCP/native-tool/interim work can immediately reopen the same durable generation.
Only changed assistant text counts as fresh interim work. HTML, timestamp, identity-strengthening
and duplicate revisions still update canonical history, but cannot reopen the turn or reset its
work clock. Replay, old-turn activity and manual Stop cannot. An exact native final supersedes
the failed view, but never overrides a still-live exact MCP work window.

**User decision, 2026-09-13:** only the exact Thinking-failed error releases a pending immediate
user correction without waiting. A missing Stop button, Stop-to-Send repaint, or generic
finished/stalled observation does not grant that exception. While genuine requests keep arriving,
the correction remains eligible for injection into its exact turn. A running MCP call vetoes
browser Send; a later exact work observation revokes pre-send authority and restores injection.
**Final-response correction, 2026-09-13:** the full canonical final response for the exact
current turn consumes its silence deadline immediately. The ten-minute Pro / two-minute normal
window is silence recovery only, never a delay after a final. Interim messages, even prose saying
the work is complete, and Stop/Send controls or a bare `turn_end` do not prove a full final.
Running local tools remain a separate send guard. A newer question, reopened turn or genuinely
new tool work invalidates the old final; late recording of pre-final calls cannot renew silence.
Explicit native files remain browser-only, including an Immediate request temporarily represented
as after-turn input for upload. Queued checkpoints and generated Loop instructions are different
from this immediate correction and retain their automatic boundary policy.

Thinking failed keeps the existing activity-based silence grant: **two minutes** for normal
and unknown models, **five minutes** for proven Pro instead of ten. It does not renew activity
or request an immediate refresh. An exactly attributed local MCP call must exist in that source
turn. The recovery grant does not count as active input. For authored queued/checkpoint input,
the confirmed refresh files its existing outbox ticket with **one minute** of durable listening
for normal/unknown models and **five minutes** for Pro. Native busy extends the same authored
ticket by that model's interval as necessary. Generated Continue and Goal/Loop use §14 instead. New work revokes the ticket and restores the normal
silence clock. An already reloading page retains its existing hydration/cooldown protection.
If that refresh later reveals Thinking failed, its error-observation timestamp is not fresh
work and must retain the exact authored-input ticket and original listening deadline.
Failure/silence-based automatic refresh and queued-checkpoint delivery require a recorded, exactly attributed local MCP call
in that source turn. Native ChatGPT tools, request-id sightings without a call, and earlier-turn
MCP history do not qualify. Explicit manual sends need no MCP proof. Recheck recorded proof
for restored tickets and before claims; a genuine full final uses ordinary completion policy.
A running local tool still vetoes Send.

Queued after-turn work and pending immediate corrections use **two-minute**
silence/refresh authority for normal and unknown models; proven Pro uses **ten minutes** and a
non-Pro Extra high/Max/Ultra turn **twenty** (see the model table).
Normal and unknown models then listen for **one minute
from the acknowledged refresh** before queued-checkpoint delivery. The existing
activity grant and outbox listening deadline own this wait. Thinking failed keeps two minutes
before refresh for normal/unknown models and shortens Pro to five; the confirmed refresh owns
one/five minutes of listening respectively. This is the user decision of 2026-09-18. An ACK
for that exact refresh files `silenceBoundary` on the next existing outbox row before publication.
It records source conversation/turn and work sequence; no parallel ticket ledger or scheduler.
Native Stop prevents claiming/sending and durably extends listening by one/five minutes, rechecking
again if it remains busy. Only a full canonical final can consume the silence window; native
control changes cannot bypass it or an existing native-busy delivery deferral.
New work withdraws an unspent ticket/pre-send claim and rearms the model's silence clock. Authorized
sends retain exclusive custody until their exact receipt or proven pre-send failure. Source work,
document epoch, question, draft and native Send are rechecked across preparation awaits. An
unclassified `stalled` end alone does not release a message; the refresh receipt is required.
Every exit of the silence sweep that leaves a chat alone logs its reason once per grant and reason
(`bridge: silence recovery for <chat> — …`): a Compact & Resume handoff owns it, no tool call is
recorded for the turn (code-mode calls are often unattributed), a call of this chat or of an
unknown chat is still running, the chat is blocked, recovery is off for it, its reload already
happened, the page has not come back yet, or the work is no longer the current turn. A confirmed
assistant-error reload also logs whether the chat is still under the silence watch, since the
automatic Continue after it only comes from that watch (#1086: a log that went quiet after the
reload could not say which of these held).
"No tool call recorded" is judged by `answerHasMcpCall` (silence) and `questionHasMcpCall` (the
automatic Continue) on the turn, then on every turn that answered the same question. A question the
app delivered itself (`injectedUserMessage`: a Goal message or an automatic Continue, or a Goal or
Loop follow-up its page typed, which the recorder marks `automatic`) in a chat that
already ran an exactly attributed call of its own also counts (`deliveredQuestionInWorkingChat`):
when every turn of such a question fails before a tool call, nothing else could restart the chat
(#2163). A question the person typed, or a chat that never ran a call, still has none.

ChatGPT's own tool approval card ("Allow ChatGPT to use …?", root `data-codex-approval-surface`)
holds a call before it is sent, so nothing reaches the app and only the user can answer it. The
page reports it on every `/activity` poll as optional `approval=1|0` (older extensions omit it);
`src/main/approval-wait.ts` keeps the episode fresh for 75 s. While it stands, silence recovery
(before the no-recorded-call verdict), `recoveryHeldByCalls`, the worker sleep sweep and the page's
ten-minute stall clock all wait. Nor does the page end the turn while the card stands: neither the
quiet window after Stop goes nor a native final closes it (`heldForApproval` in the observer, and the
Fiber terminal check), since the turn goes on once the person answers (#1977: 2.1.49 closed it after
12 s and lost every answer section that followed). Its last message is not published as `final`
meanwhile (the recorder closes a turn on a final), nor for 10 s after the card goes (`APPROVAL_SETTLE_MS`: the old final can still be on the page while the turn goes on), and the app's Stop still ends it as stopped. The chat gets one `approval-wait:` progress row (texts in
`src/shared/approval-wait.ts`, translated by the renderer, with Open in browser) and, after 30 s, one
stop-notice-style desktop notice whose click opens the chat in the app. The app never answers the
card on its own, except as the next paragraph says (#2393). The session list carries every waiting chat as `approval`; a catalog-only
`session:changed` fires when a wait starts, ends, or goes stale with no poll left to say so.

Since 2.1.38 the person can answer it in the app. With `approval=1` the page also sends
`approvalCard` (JSON `{ id, lines, allow }`: an id per card element, kept in a `WeakMap` while it
stands; up to 8 lines of the card's text without its buttons and key hints, 300 characters each; and
whether Allow once is enabled, which ChatGPT disables in a chat without external app access).
`CLF_DOM.approvalCard()` reads it and `answerApprovalCard(node, 'deny'|'allow')` presses the button
whose `<kbd>` hint is `Esc` (Deny) or `⏎` (Allow once), never the options menu beside Allow once
(where "always" lives), and only while `node` is still the waiting card. The row's panel (renderer
`approvalCardPanel`) shows the lines as text with Deny and Allow once (Allow disabled when ChatGPT
disabled it) and calls `sessions:answerApproval { id, cardId, choice }`; `requestApprovalAnswer`
refuses a missing or replaced card, a disabled Allow and a second answer while one is pending. The
answer `{ token, cardId, choice }` rides the same chat's next `/activity` reply as `approvalAnswer`;
the page carries each token out once and reports `approvalResult` (`clicked`, `card_changed` or
`unavailable`) on its next poll. A new card drops an unsent answer; one nobody took within 30 s is
`expired`. A standing card polls at the active cadence (2 s) even in a hidden tab.
`sessions:approvalCard { id }` gives the panel the card and the last answer's outcome.

"Allow in this chat" (#2393) is a third, explicit button on that card and the only way the app answers
for the person. The page also reports `more` on `approvalCard` (true when the card holds anything besides
Deny, Allow once and the options menu beside it, found by key hints and `aria-haspopup`, never by a
label, or when whitespace collapsing changed a line: `a  b` and `a b` must never read alike, so the
page and `parseApprovalCard` both set it for a run of spaces, a tab, a newline or a no-break space
inside a line; a page that omits it counts as true). The button is offered only when `scopeOffer` is true:
Allow once enabled, `more === false`, 1 to 7 lines, each under 300 characters (the page cuts at 8 and
300, so a card at a limit may have been cut). The click (`sessions:answerApproval` with `scope: 'chat'`,
only with `allow`) answers Allow once for that card and keeps the card's exact words for that
conversation id, in memory only (`grantApprovalScope` in `approval-wait.ts`). A later card in the same
conversation whose lines are identical word for word is answered Allow once by the same path as a click,
once per card id. It never covers another chat, other words, a card with `more` or without Allow, or
Deny. It ends on `sessions:revokeApprovalScope`, after `APPROVAL_SCOPE_IDLE_MS` (10 minutes) without a
use, after `APPROVAL_SCOPE_MAX_USES` (10) uses, and on restart (nothing is saved). The row's strip
(`sessions:approvalScope`) shows the uses and the Revoke button. Every grant, automatic answer, refusal
to cover a card, revoke and end writes one log line naming the chat. The scope is the exact request, not a
plugin or tool: the card carries no structured tool or target, so a wider scope needs the page to report one.

At ordinary silence recovery, a never-offered immediate correction takes priority over generated
Goal/Loop work and is sent as a normal native user message. Include at most the next eligible
visible queue checkpoint in that same message, never the whole queue or an additional Loop
instruction. Preserve both authored outbox identities and one exclusive native send/receipt;
claim, cancel, timeout, restart, late ACK and history publication apply to the same pair.
The transport's text/file limits still apply; an oversized companion stays queued instead of
discarding the correction. No companion is pulled early into the immediate Thinking-failed send.
User delivery spends that source's automatic obligation; a new turn must earn new continuation.

The extra native-busy interval is **one minute for normal/unknown and five for Pro**, for
authored silence delivery and queued-checkpoint Thinking-failed recovery alike. This is separate
from the generated Continue/Goal/Loop Stop claim in §14. It defers the same existing authored
ticket, repeatable if still busy, without creating another ticket.
Its reason and deadline belong to the existing outbox/Goal obligation; do not add another timer.

The displayed follow-up order also governs browser and finish-tool delivery: an ineligible
head cannot be skipped by a later checkpoint. Immediate injection keeps its explicit semantics.
The outbox freezes `queuedTurn` (conversation and active turn) at admission, before asynchronous
readiness checks, using the recorded turn or the bridge's retained exact activity grant when
a native UI end precedes the final. Generated finish checkpoints inherit that reference. Its verified
completion can release the queued head even when the browser observed it before enqueue and
delivered its journal later. A timestamp alone cannot reject the turn the input was waiting for.
The reference never proves completion, revives a cancelled row or follows a different frontend;
current settled state, exact claims and one consumed completion per message remain mandatory.
Other turns and legacy rows without that reference keep the later-completion requirement.
A native-only head releases an existing finish hold so the answer can finish before browser
delivery. Every model's automatic Goal pickup, draft and final Send authorization defer to queued
or claimed user input. Send authorization spends that exact source's Goal obligation durably;
pre-authorization withdrawal preserves it. A later source can independently earn its next step.

Prepared text enters the native editor in one native `execCommand('insertHTML')` operation,
with inline text nodes and BR line breaks, without an extra outer paragraph. Select the replacement/append range and
recheck editor, focus and selection ownership before insertion. Synthetic clipboard events can
be consumed without inserting into a cold editor; per-line `insertText` freezes large project
frames and plain-text paste can turn them into file attachments. Verify the same editor's
normalized text after insertion; do not add a second bootstrap insertion attempt.
Provider paragraph normalization alone does not revoke the draft lease; trusted edits, changed
editor/route identity and attachment changes still do.

The witnessed Send receipt captures the pre-send assistant baseline. If app identity or native
message source arrives after a fast reply has rendered, that question still owns its reply and
exact final marker. A later observation must not classify its own answer as old history.
An exact accepted fresh-chat receipt remains valid when native submit promotes its null
conversation to the delivered conversation. The same receipt, message, epoch and send lifetime
must still agree; a second navigation or replaced receipt cannot inherit that acceptance.
While an exact send receipt still has a bounded evidence reader, the existing observation also
requests canonical MAIN-world text even after native generation stops. Rendered Markdown can
remove submitted bytes; recognizing the generation must not be a prerequisite for reading the
source needed to recognize its Send. Route, epoch and stable message identity still decide acceptance.
Fiber reports ChatGPT's own mark for that storage (`serialization_metadata.render_format === 'markdown'`)
as `markdown: true` on a user message when its message object carries it (the shell layout builds
messages without metadata). Recorded `user_message` text is shown the way ChatGPT shows it
(`shownUserText`): a marked copy is unescaped once, and so is an unmarked copy whose one-step
unescape equals the text the page renders; a person's literal backslash is rendered and stays.
Every comparison (receipts, handoff markers) still reads the raw stored text.
ChatGPT stores text the page inserted Markdown-escaped (`` \`code\` ``, `\#`, `\<newline>`). A Goal
reply's receipt is therefore marked `inserted` (`rememberUserSend(true)`; the page's own click and
submit listeners that record the same Send again keep the mark) and is matched like a bootstrap:
raw, then one unescape. A person's own typing stays an exact raw comparison. Compared raw, a reply
with `code` never matched, so its turn opened only when the page saw the question before the app
held it as an anchor; otherwise no turn opened and Goal waited forever (2026-10-05).

Page-reply waits are bounded: reuse/close observations get three seconds; New Chat preparation
gets fifteen seconds. Missing preparation replies retain the elected tab and grant no fallback.
Only fresh same-document/epoch idle proof allows preparing that elected tab again. Final input
offers do not block maintenance; the content busy slot and durable app claim/authorization own
delivery. A due repair defers that same conversation's input to the next status pass.
When an elected input tab finishes loading, its existing election wakes that same status pass
immediately. Registration can precede page readiness; a missed early offer must not wait solely
for the 30-second maintenance alarm. The wake rereads current outbox eligibility and retains
the original tab election, native readiness checks and exact send receipt.

A claimed/authorized ambiguous browser send is never automatically resent. Pre-send preparation
failure and post-click uncertainty have different error text and retry authority. Late exact
receipts may settle a cancelled wait; that does not authorize a second message. Receipt custody
and history publication are independent: a recorder failure retries canonical history, not
transport. Queued unclaimed input follows its durable session to the successor; already handed
claims keep their original exact document until their outcome resolves.
A generated Continue may stop blocking its session after a committed rebind proves its source
chat is in that same session's history. The outbox cancels only its wait and retains the exact
claim, authorization and late-receipt custody. An authored message, an unproved source or elapsed
time alone cannot take this path. The same outbox expiry rule applies during normal use and restore.

Desktop delivery captures the native user-message identity inside the same Send acceptance
operation that proves its text and route. It must not discard that receipt and rediscover the
row after an await: React may already have replaced it. Navigation still revokes the operation;
composer clear or a Stop button alone cannot supply a desktop delivery receipt. A new chat's
shell can redraw its first exchange without the question before any read sees that row (#942);
then the first `POST /backend-api/f/conversation` after this click, reported by `usage.js` as
`cos-send-request` (exactly one user message id, never the prompt) within `SENT_REQUEST_MS`,
supplies the id once the route is concrete. An older or later request cannot. The request counts
in the epoch the Send started in, and an accepted receipt for exactly the new chat moves with it
when that chat's first route advances the epoch. A hidden tab may change its route without
drawing anything, and its timers can be held back for many seconds (Firefox's minimized window,
2026-10-15): the page re-checks a waiting receipt right after adopting a new route, and the
background sends the same document `clf-route-changed` (no payload; the page observes now) on
each same-document address change. The Core mention's one-task wait before Send uses a message
task, never a 0 ms timer. After the click,
the wait for that receipt is bounded (`DESKTOP_RECEIPT_MS`) and never clicks again. When it ends
unproven, the page reports the fixed reason `Native Send receipt was not confirmed.` and frees its
input slot. `failBrowserInput` then retires the authorized row as the same uncertain send the
outbox expiry produces (cancelled, never resent, a late exact receipt still confirms it), openings
and Continue included, so later messages in that chat are claimable without a reload (#821).
The one exception is proof of non-delivery: if, after that wait, ChatGPT still holds exactly the
submitted text in its composer and shows no newer user row, the page clears that exact draft and
reports `Native Send did not take the message.` instead. `failBrowserInput` then requeues a manual
message once (`notTakenRetries`); a second refusal, or any opening, Continue, helper decision or
temporary planner, ends as failed (`Not sent: ChatGPT did not accept the message.`). Seen when a
message for the running turn was clicked in the second that turn ended.

Confirmed terminal input receipts stop owning history retries after their exact local session
directory is positively absent under an available history root. The outbox durably retires them
before startup origin repair, wrapped-text migration or checkpoint materialization. Corrupt
metadata, inaccessible storage, unbound/ambiguous sends and active receipts remain retained;
combined deliveries retire together. A stale delivered receipt cannot recreate deleted history.

Tool input is offered in queue order within one bounded response. Emit one user-instruction
heading, each authored message followed by its normalized images, then one batch reminder.
UUIDs remain internal receipts, not decorative text for the model. A later exact-owner
invocation that started after publication acknowledges it. Immediate inputs may batch.
The exact recorded request's later canonical final can also acknowledge its last tool handout
once local calls drain. Interim prose, old/foreign finals and bare turn-end events cannot.
Tool handouts retain their original turn identity in outbox/history; confirming receipt must
not turn an injected correction into a new question or leave the composer blocked indefinitely.
After-turn and finish entries each retain their own boundary policy. Tool intent has no
arbitrary claim-age expiry. Only positively settled, never-offered eligible input may change
transport; receipt loss cannot justify switching to browser Send.

### Attachments have one staging owner

`input-attachments.ts` stages immutable originals selected by file picker, drop or clipboard.
Renderer/browser receive opaque ids, names, sizes, MIME and bounded previews, never source paths.
Up to 20 files and 512 MiB total per message are locally admitted; provider limits can still
reject an upload. Staging has a 2 GiB quota, serialized pruning/admission, and preserves outbox-
retained bytes. A failed multi-file staging batch removes its own completed originals and metadata
under the staging lock, never earlier drafts/outbox members; failed rollback removals are logged.
Thumbnails do not modify originals or prove provider upload success.
Image clipboard data and file drops anywhere in the window target the currently visible chat
draft; the Folders card keeps its explicit folder-drop owner, and ordinary text paste/drop keeps
its native editor behavior. Async import results carry both the draft key and its replacement
generation. Navigation, Send, accepted planning and retry replacement retire that owner so a
late file cannot attach to a later draft, while ordinary edits and parallel imports remain valid.

Bridge chunks are bounded to 512 KiB and require the exact pre-send claimed input and attachment
membership. Native upload completion and final provider submission are separate checks.
Explicit image injection freezes `attachmentDelivery: tool` plus normalized `toolImages` in
the same outbox row, preserving authored attachment IDs for idempotent retries. Staging owns
the bounded original reads; `input-images.ts` fully decodes at most 12 MiB/30 million pixels
per source and normalizes to WebP within 1600x1600 and the existing encoded-image limit.
The exact active owner is rechecked after preparation. A tool-only input never falls back to
a native browser message; existing outer-result offers and receipts own delivery. History
records the normalized assets once, without duplicating thumbnail cards. Legacy `images`
remain supported under the same combined four-image and queue limits. Never send a path or
reference while implying its bytes reached ChatGPT.

Delivered-input history commits the canonical message before optional image storage.
The existing outbox records `historyAnchored` independently of `historyRecorded`, so an
asset failure retains retryable bytes without reviving a delivered message in the bottom
queue. Exact input/session membership supplies retained previews at the canonical row,
including when queue and history snapshots arrive in either order. Off-tail anchors stay
off-tail. Retries enrich the same origin and never resend; confirmed tool inputs retain
their original handout time. Image validation memoizes bounded content digests only,
so a full asset quota does not repeatedly decode identical pixels on every queue read.

### Generated workflow vs the agent's displayed plan

“Create plan” uses `goal.ts::draftTaskPlan()` via `task-request.ts` and the selected ChatGPT/API
backend. It returns 2–12 substantial stages under the aggregate bound. Stage one must state the
complete objective, requirements, constraints and implementation approach; later stages are
verification/improvement checkpoints, not withheld parts of the specification. Planner helpers
receive reference task content and a JSON output contract, not executor instructions or finish
reminders. Invalid stages never enter the queue.

Planning belongs to the originating draft key. Navigation does not cancel it or redirect its
result. Editing a pending task cancels that exact request; object identity rejects late results.
Progress/error/retry belongs to the same invocation. `runTaskRequest()` coalesces a repeated id
with the same fingerprint and retries only classified pre-delivery failures within its bounds.
Once a successful result owns the captured task, clear its unchanged source composer draft,
including a background draft after navigation. Do this before awaiting queue admission, so a
new correction typed during that wait survives. Failed/cancelled/stale generation keeps the
draft. Enter submits a prepared plan even when the composer is empty; Shift+Enter and IME
composition retain their ordinary editing behavior.

- **New chat:** the completed plan stays editable across navigation until explicit Send/cancel.
  Clearing the composer keeps its captured objective. Send freezes the original objective and
  **every** stage in the first durable payload. Later checkpoints are materialized once after
  the first receipt creates the concrete local session. Until then, the dock projects them
  from that same input. Retry must retain objective + all stages, never restore only stage one.
- **Existing session:** completion atomically admits all finish checkpoints into the durable
  outbox immediately. New composer text/attachments are not sent by that admission, and clearing
  the composer cannot delete the checkpoints. Edit/delete/reorder uses the ordinary queue.
  Failed admission keeps the editable result for retry in its originating session.
- **Displayed `update_plan`:** `plan-tool.ts` writes one whole `plan.json` under the exact
  caller's local session. Short headlines, bounded details and statuses appear above the queue;
  at most one step is in progress. Older calls/retired frontends cannot overwrite newer state.
  Completion animates then dismisses the card; completed reloads stay hidden while the document
  and history remain. Prepared handoffs freeze the saved plan's explanation, steps, details
  and statuses into the brief; they never direct the replacement to the removed `session` tool.
  `handoff.ts` budgets that same snapshot and exact continuation marker inside the existing
  message limit, preserving the brief's ends with an explicit middle-omission notice when needed.
  Plan statuses are reported progress, not verification evidence. This card neither delivers
  instructions nor completes/deletes queued checkpoints.
- **Steps for the person (#1695):** `ask_user_to_run` records one step (exact command, folder
  inside an approved root, purpose, expected files, constraints) in the session's `requests.json`
  (`fileUserRequest`, serialized with the session's other writes) and returns its `ur_…` id. The
  app never runs, retries or reroutes it, and nothing labels it safe or checked. The same open
  command and folder returns the first id; at most 20 open and 60 kept per session (oldest answered
  dropped); an unreadable file is renamed aside (`requests.json.unreadable-<ms>`), never
  overwritten. Expected files are placed inside approved roots when recorded and only `lstat`ed
  later (size, time); server folders and paths outside are reported unchecked. Only the person
  answers (`sessions:answerUserRequest` → `answerUserRequest`, first answer stands). Session
  controls carry `userRequests` (open ones with `found`); the timeline renders an `ok`
  `ask_user_to_run` call as the step's card outside round folding, and the composer dock lists open
  steps. Prepared handoffs list open steps (at most 10) and Goal/Loop get one system line while any
  is open. Tools stay registered once offered (`exposedUserRequests`); handlers refuse while
  recording or command (unless Read-only over command) is off. The boundary against asking the
  person to run what the model declined is stated to the model only; it is not enforceable.
  Before attribution, `request-plans.ts` durably retains the latest complete plan for each
  request (256 entries / seven days) and attaches it on proof or restart. The session's rebind
  commit records `retiredChatAt` alongside its existing lineage. Recovery may attach a historical
  request plan only when both its invocation and saved acceptance preceded that source's
  retirement; a newer successor plan always wins. Direct calls from retired frontends stay refused.

Finish checkpoints use `shared/input.ts::browserInputModel()` to inherit current selection,
including legacy rows containing an old model. A receipt for an inherited checkpoint must not
republish an old enqueue-time model as a fresh observed switch.

### Astra's finish boundary

`shared/chat-models.ts` recognizes exact Astra/Pro identities; substring guesses are forbidden.
`session_finish` is exposed by the finish setting and requested in executor prompts only under
the applicable Astra policy. Workers still use `agents action=finish`.

`shared/finish.ts::finishInstruction()` is the single prompt for browser and tool delivery:
complete implementation first, call when roughly the configured 3/5 minutes of final checking
remain, and complete newly delivered work. It is not a progress tool or a way to collect all
checkpoints in a loop. Hidden reminder framing never removes original recorded bytes.

`session/finish.ts` validates exact active session/conversation/turn and invocation start.
An unproven `session_finish` request waits for its exact request-id evidence at MCP admission,
before blocked/superseded checks. That wait and the finish hold share the existing 25-second
ingress deadline; late identity cannot add a second full wait or borrow another session.
The turn's recorded finish authority owns held/released/notified/decision state. Pending user
instructions and checkpoints take priority. A successful finish response can deliver one
checkpoint; empty holds can wait without inventing new work. “End turn” durably releases the
hold so ChatGPT may finish; it does not pretend native generation has stopped.

For Astra, **Goal and Loop retain their selected decision policy at the finish boundary**,
including that mode's configured backend, prompt and objective. A continuation uses the existing
tool outbox. Goal's completed/no-reply decision durably releases the exact finish hold without
inventing a native final or turn end. A completed final can start a browser decision when either
mode enables after-turn delivery, or when the finish tool is disabled (§17).
`automaticFinishEnabled()` is shared by generation and queued-input validity: only the effective
per-chat Goal/Loop switch authorizes an automatic decision.
A "goal met" decision (`no-reply`) ends the run but keeps the objective and the Goal switch. It
discharges its turn's reply obligation when it settles, without waiting for the page: nothing is
left to type, and a page closed meanwhile would otherwise leave the turn owed until the ledger
TTL. A typed continuation stays owed until the page acknowledges it. Once
the page acknowledges it, `goalViewFor()` hides it from the page, while `goalOutcomeFor()` keeps it
in the window's session controls until a newer turn replaces it: the Goal row then reads
"Goal reached · <objective>" instead of "Pursuing goal", and the lifecycle row does not repeat it.
A Goal helper that finds only a user-only action left answers `needs_user` (reply: that one action, one line).
It settles exactly like a stop, with `userAction` set (empty when no reason was given), and the same field is kept
in `goal-outcomes`; the Goal row then reads "Goal needs your action · <action>" instead of "Goal reached" (#2387).
`ui.finishHoldOnStop` never holds such an answer (it is not a completion claim), and the words-only fallback for endpoints
without `json_schema` offers `needs_user` to Goal only. A `session_finish` check gets it as `draftFastFollowup()` →
`{ userAction }` (a plain stop stays `null`): the finish hold is released, the same `goal-outcomes` row is kept
(`noteGoalUserAction`, which takes the objective the check was made for and is only reached after the decision is
re-checked following the hold release), and the person gets a "Goal needs your action" notification with the action.
`goalOutcomeFor()` lets that saved outcome win over an acknowledged "goal met" draft of an older turn, and the dock's
stable `#goalActionLive` polite region announces the status and action once (the row itself is rebuilt on every paint).
Implicit or explicit Off remains notification-only; the legacy global finish action grants no
authority. Mode/objective changes revoke a pending decision before it can enqueue work, including
Goal-to-Loop-to-Goal while the provider is running. A generated finish input retains its mode;
restored legacy inputs without one represent the old Loop policy and cannot be delivered as Goal.

Finish decision generation deduplicates by actual recorded work/input revision, not a new
request timestamp or repeated hold call. User input, changed settings, turn release, block or
replacement invalidates the old attempt. Progress uses the existing mutable timeline row;
notifications are scoped to that exact turn and may be suppressed when the app is open.
No periodic generated-input daemon is part of this design; old periodic rows are retired.

### Scheduled runs (#1826)

A chat's own message sent into that same chat at set times; one schedule per chat, durable
`scheduled-runs` (`main/scheduled-runs.ts`, rules in `shared/schedule.ts`). Kinds: every n hours
(1–24, real hours from when it was saved), daily, weekdays and weekly at a local `HH:MM`. A time
the spring clock change skips runs at the first minute after it; a repeated autumn hour runs once.
Checked every 30 s and on `powerMonitor` resume. A due run is one `enqueueInput` row with
`scheduled { scheduleId, dueAt, late }`. The outbox chooses `after-turn` only for a
recorded active turn with a durable completion boundary; browser-only activity without such a
boundary remains an `auto` browser send that waits for the live idle policy. Scheduled rows never
join the active model turn through the tool or direct-composer path; browser claim and Send
authorization recheck eligibility. Read-only mode, the "slow down" hold and a missing browser hold
it like any automatic send. Exactly once: the row id is derived from the schedule id and `dueAt`, so
a crash before the schedule is saved queues the same id and the queue keeps one row. Missed runs
(app closed, asleep) send one run, `late` when more than 2 min after its time; a time whose previous
run still waits in the queue is skipped; a deterministic admission refusal skips that time once,
while a transient outbox read/write failure durably retains `retryDueAt` and retries the exact
same occurrence id after restart instead of silently losing it. A pending retry also blocks a
new random-id Run now until reconciled, avoiding duplicates. Saving or resuming starts at the
next time; an ended schedule sends nothing; a deleted chat's
schedule is removed. IPC `schedules:get|save|pause|delete`; errors are sentences the renderer
translates. Queue rows and pending messages say "Scheduled" (late: "Scheduled · late, was due …").
The global Scheduled page projects these same per-chat records with `schedules:list`, resolving
current chat titles and bounded message previews rather than full stored prompts, without
creating a second task store. It opens the existing chat and
calls the existing pause/resume/delete actions. Only a chat already bound to a ChatGPT
conversation can create or manually run a schedule. `schedules:runNow` queues a manual run through
the same input outbox (waiting for the active turn if necessary) without advancing the
recurrence cursor; it durably records a recoverable manual-run intent (the exact input id, text and
time) before enqueue. Run now first checks the same outbox and returns `false` (already waiting)
instead of queueing another identical message while any row for that schedule remains pending;
the due runner checks every pending outbox row for the schedule id, not only the latest
`lastInputId`, so a newer manual run cannot hide an older queued run. An interrupted manual intent
is reconciled against its exact outbox row or replayed with the same id only after no different
scheduled message is still pending. An unconfirmed authorized/cancelled browser Send also blocks
another manual id until a definitive delivery/no-send receipt is available. If enqueue rejects,
it re-reads the outbox:
keep the intent when the row exists or the read fails, but drop it after a successful read proves
the row is absent, so a pre-commit refusal does not retry forever. The intent is cleared only after
that reconciliation is saved. If saving a new intent fails, the prior schedule snapshot supersedes
that failed durable generation before returning; a refused click cannot become a hidden enqueue on
retry or shutdown. Failure logs use safe error codes only, never raw error messages, local paths or
chat ids. All schedule outcome logs omit local session ids. Schedule IPC returns only allowlisted,
translated domain errors; unexpected persistence/queue failures become one generic translated
message, never a native filesystem error or local path. A successful manual Run now clears an old
`missedDueAt` marker just like a newly queued recurring run, but does not advance the recurrence
cursor. A failed/absent manual enqueue leaves the missed marker intact. A failed session read is
logged and retains the schedule. A deleted chat cannot be targeted, and a
confirmed orphan record is removed and logged. A chat whose session directory is still present
but whose metadata cannot be read is retained; only a positively absent session directory is
treated as a deleted chat. A chat that cannot be read during the global list refresh is kept and
omitted from that refresh while the other schedules continue loading. A missing schedules file
is the only empty first-run state; invalid JSON, schema errors and a file from a newer version
fail closed and remain on disk rather than being overwritten by the next edit. The runner
notifies the renderer after each persisted schedule change, including recovered manual intents
and missed/ended/blocked outcomes that do
not enqueue a message. The global list projects `missedDueAt` until a later run is sent, so a run
missed while the app was closed or asleep remains visible outside the chat. Its recurrence times
use the selected locale's 12/24-hour clock, and keyboard focus is restored when a background
refresh or language change rebuilds the rows.
The delivered `user_message` records `scheduled { dueAt, late }` (copied from the input in
`recordDeliveredInput`, kept when a later page echo lacks it), so the sent message keeps the same
line in the chat after the outbox row is pruned.
One `scheduled run:` log line per decision, never the message. Tests: `test/schedule-rules.test.ts`,
`test/scheduled-runs.test.ts`, the IPC and renderer timeline tests named "schedule".

## 12. Recording, history, context and usage

**Intent:** preserve what the user and model actually said and what local tools actually did,
then show it in stable chronological order at a bounded rendering cost.

Two producers are necessary: MCP/app evidence supplies exact tool args/results/outcome/files,
while browser observations supply native messages, progress, terminal state and page identity.
Neither can substitute for the other. Recording is local; explicit Goal/API/plugin/model tool
use can transmit the data described by those features. Do not call all product traffic local.

Recoverable `chat_error` notices coalesce against committed history for the same canonical
authored question, including unscoped/reminted document reports after reload. Old question
revisions cannot replace the newest question's ownership. Other errors retain their bounded
30-second/turn rules and exact Thinking-failed policy. A new question or different error stays
visible. Legacy duplicate rows fold in presentation without rewriting forensic history.

Every recorded chat-error card includes a short next-step explanation. Preserve the browser's
blocking/recoverable classification for presentation; unknown legacy errors give manual guidance
without promising automatic retry. Show the existing matching repair receipt in the card and
update it with the timeline, bounded by turn/question ownership. A reload proves only the page
action, not recovered generation or message delivery. App silence reports lack of confirmed
completion, never claims ChatGPT is still generating. No presentation rule grants recovery authority.
The existing completion-versus-later-work projection also owns the card's recovered title and
color. A newer reopen restores unresolved presentation; original error history stays intact.
Native Thinking failed notices require an exact local turn owner; unowned historical headers
discovered after reload cannot become current errors. The recorded reason plus that turn identity
deduplicates reload/restart reports beyond the generic 30-second burst window. Fresh exact tool
work or an app-owned reopen updates the explanation to say work continued, without bypassing
the existing recovery/listening and automatic delivery gates.

```text
userData/sessions/<local-id>/
  events.jsonl          append-oriented tool/turn/error/progress evidence
  messages/*.json       one atomic shard per native message or tracked background tool call
  messages.json         legacy map, read during lazy migration
  meta.json             recoverable projection plus durable ownership/project facts
  meta.backup.json      last validated metadata checkpoint
  plan.json             current agent-maintained plan
  traces/<turnId>.json  each turn's round outline as ChatGPT showed it (presentation only)
  assets/               bounded binary and overflow material
  handoffs/             exact captured briefs and provenance
```

The store has three write semantics. Structured events serialize sequence assignment → complete
append → memory projection, sealing torn final JSONL lines before later append. Canonical messages
replace stable identities by temp→rename, never regress final to streaming, and retain original
chronological anchors across revisions. Metadata coalesces ordinary updates but writes immediately
at ownership boundaries; it can rebuild history-derived fields without inventing an empty session
when recovery lacks proof. Legacy files overlay lazily rather than triggering a whole-history rewrite.
Rebuilding for newly introduced derived fields or estimate versions is an informational migration.
Missing checkpoints and known history-watermark mismatches remain warnings; successful reconstruction
is logged only after the replacement checkpoint is written.

Native image-only user messages keep their exact message identity, empty authored text and
bounded attachment metadata. They participate in the same turn/receipt chronology as text and
render an attachment placeholder immediately. Native metadata grants no local file custody;
later browser observations must preserve an app outbox's staged attachment ids and previews.
Saved user-image previews reserve one 96px slot per asset before IPC. Loading, unavailable and
retained-outbox fallback states use that same footprint; fallback pixels remain explicitly marked
as not saved to history. Asset hydration must not move the opened tail or a deliberate reader.

ChatGPT-generated images use their own canonical `native_image` row, keyed by provider message
UUID plus sediment asset id. They are neither assistant prose nor local tool calls and cannot
establish turn completion, Goal eligibility or activity. Typed public tool/assistant image
outputs supply metadata first; final provider status and a complete, exactly owned native IMG
permit optional preview capture. Main/thumbnail/mask clones of the same asset share that identity.
Public `generated-image` items are read both at the turn's top level and as direct children of
`chatgpt-reasoning-group`. Both use the same exact message/asset and pixel-ownership checks;
an image inside a working group never establishes top-level answer completion or exposes reasoning text.
A gallery (several images in one answer) mounts one large preview plus a thumbnail strip
(`div[role=group] > button[aria-pressed] > img`, part of `GENERATED_IMAGE`). Its blob pixels belong to
an asset only through `galleryImageAsset` (#2005): the image's own id (the preview's `imageId`, which
must say `isComplete` and not `isPreview`, or a thumbnail's `image.id`) must match exactly one typed
`generated-image` of this turn, with the same message and source, and that one completed. The gallery's
shell `item` is only its first image, so matching against it alone recorded one picture per gallery.
The extension captures already-loaded pixels without fetching signed URLs; route, document epoch,
owner, node and source revision must survive each await. At most two captures run concurrently.
Previews are WebP, at most 384,000 encoded bytes, 1,600 pixels per edge and 2.56 million decoded
pixels; source images above 30 million pixels retain metadata without a preview. Main fully
decodes previews before asset admission. The global asset budget remains exact; its size is
`config.sessions.storageLimitGiB` (2, 5, 10, 20 or 50; default 2; anything else loads as 2), set in
Settings → Browser & history (Storage size) and applied through `setRecordingStorageLimit()` at
startup and on every settings save, which re-decides the full state at once when usage is known;
quota failures retain the canonical row (`previewError: 'session_quota'` for the 192 MiB per-session limit, or `'quota'` for the global limit) and explicitly report storage full. The store keeps that as
one state (`recordingStorageFull()`, set by a write the global limit refused, cleared by an admitted
write or a clean-up that leaves room): it is logged once per change, travels as
`AppState.recordingStorageFull`, and the window shows one dismissible notice that opens the clean-up.
The same clean-up is in Settings → Browser → Browser & history (Recording storage), which
reads the usage when Settings opens (`sessions:imageStorage`, preload `getImageStorage(id?)`). There is no automatic
eviction. The adjacent Free storage action (`sessions:clearImageStorage`, preload `clearImageStorage(mode, id?)`) offers explicit oldest-1-GiB (`oldest-gib`), all-recorded-image (`all`), or 7-day-old chat (`old-chats-gib`, which takes whole chats whose `updatedAt` is over 7 days old, oldest first, until about 1 GiB is chosen, and removes their images and `.txt` long-text assets) cleanup with confirmation. When opened from a chat, `sessions:imageStorage { id }` also returns per-chat `session` usage (`imageBytes` vs `textBytes` against the chat's 192 MiB cap), clarifies that global image cleanups leave long texts in active chats untouched, and offers targeted per-chat cleanup (`session-images`, `session-texts`, publishing `{ sessionIds: [id] }` instead of `{ allTranscripts: true }`); chat text, original files and pending attachments remain. A retired long text keeps
its `StoredText` head, loses `assetId` (or a change's `reviewAssetId`), and its note reads
"…[N more characters removed to free storage]" and records `retiredTextAssetIds` on keyed user/assistant messages so repeated observations of an unchanged message cannot re-spill removed `.txt` assets (across reloads or restarts). Only keyed user/assistant messages and tool calls
are rewritten; a text that any other record (or a rewritten one) still names stays on disk. Store owns
serialized image inventory, durable reference retirement and physical removal. Inventory and retirement
failures reject the returned cleanup operation only; the cross-queue retirement handoff carries an
outcome, never an unobserved rejection when inventory fails before selection. A removed native
provider tuple cannot silently refill the cache when the page is observed again.
Opening the cleanup dialog reuses the store's maintained quota total; a cold read counts file
metadata for the global total. The per-chat breakdown checks image headers to match image cleanup
and keeps other binary assets in the quota total. Confirmed cleanup retains full verification and
shows an immediate busy message until success or failure; its final recount is metadata-only and leaves `usedBytes` as `null` if a post-cleanup global recount fails so the completed cleanup still returns and emits `session:changed`.
Cleanup choices and Close are available before usage loads. Closing the dialog leaves its one
requested operation running; reopening while active rejoins that same promise, and reopening after a global cleanup fetches current usage while retaining the prior freed total. Completion toasts stay session-neutral so switching chats never attributes one chat's cleanup to another. No
poller or automatic cleanup loop is involved; completion also reports the actual freed bytes.
The renderer groups adjacent same-response images into two columns, bounds loaded previews,
and uses compact failure cards. Exact selection generations prevent old pages from filling a
newly selected chat. Loading assets retain their bounded geometry through pixel hydration.

Reads join only the relevant session's committed queue. `readActivityEvents()` does not flush
every dirty metadata row. A reopened session hydrates a bounded journal tail; append tail and
canonical map serve revisions/cursors. `tailFrom` states proven coverage and cannot be lowered
by an older canonical message across a missing journal range.

`shared/chronology.ts` orders by canonical origin before revision sequence. `foldProgress`
updates one namespaced progress/message identity in its original place. A HTML refresh of an
old worker final must not put a revived worker to sleep. Unknown identity is never folded by
similar text, time or display position. Recovery messages use this same projection mechanism.

The session's derived `timelineTurns` index retains each exact generation's first start and
observed end; a `turn_start` of that generation after its end reopens it until its next end, so
untagged rows of the reopened stretch (worker reports) stay inside the turn, before its answer. Every read projects `turnOrigin` before rendering so paging out a `turn_start`
cannot change the order of its surviving replies/calls. Explicit null means unowned, not a
license to infer a group from whichever start remains in the page. `authoredAt` retains provider
creation time separately from the local execution clock; legacy canonical assistant keys supply
their already-recorded creation stamp. Exact provider-UUID alias replay preserves that original
stamp. These projection fields never change `seq`, `origin`, local activity or lifecycle ownership.

Reloaded assistant prose can recover its display group from the exact native working/exchange
UUID pair already retained in a canonically recorded assistant message with a known turn.
Both parent-based and creation-time-based message keys retain this pair. Reads use the full
canonical message map so an off-page anchor or conflicting owner cannot change the answer.
Missing/partial identities, other agents and conflicting response boundaries remain unowned;
this presentation relation neither merges messages nor assigns `turnId` or completion authority.
Unowned prose first recorded after a newer turn began (a reload re-reads it late) is projected
into the recorded turn open at its `authoredAt`; positioned at that late write, it was drawn below
the newer turn's work as its answer. Prose recorded inside the turn it was written in stays put.

The store derives `requestTurns` from exact MCP records that already name a generation, keeping
the earliest proof position and retaining conflicts as null. Missing legacy indexes rebuild from
the journal and canonical shards. The recorder reuses this proof after a final, restart or new
turn; existing unowned call rows receive only a `turnOrigin` projection. Original events stay
unchanged. This index grants no caller/session permissions and cannot manufacture conversation
ownership. A new request, a conflicting request or a newer user/turn never borrows an old final.

`timelineTurns` also retains the native question and first end position. Two document-local
starts may name one response only when an exactly recorded request spans both, their native
question is identical and their recorded lifetimes overlap. Evidence of another request in
either response vetoes that join; a late old call cannot absorb a regenerated answer. The store
records the earlier response in `responseTurnId`, and its normal cold reconstruction replays
minimal identity fields in canonical origin order. Raw turn ids and journal bytes stay intact.
Completion and both transcript consumers use that relation. A newly joined origin also applies
to already-resident rows of the same exact local turn during incremental rendering.
The existing `nativeQuestion` summary excludes proven tool injections. Browser-delivered inputs
can also carry `inputId`, so that field alone never excludes a native question. Injected corrections
remain visible in history but cannot become native user anchors or recovery question identities.
Extension-recorded `user_message` events also carry optional `conversationId`: the ChatGPT conversation that observed the message (written by both active observations and superseded lingering tabs so multi-chat/rotated timelines keep echo ownership scoped); older records may omit it.

Unattributed is a first-class recorded state. Late exact proof repairs only matching call ids
to the proved session epoch, copying assets first and rewriting only the scanned source prefix
while retaining concurrent appends. Restore/repair uses the uncapped catalog and a bounded
derived bucket cache. A superseded-source refusal remains terminally isolated from live B.

Native tab closure does not synthesize a completed turn. Reload recovery can close a durable
open turn only from an exact final for that turn, using the canonical message's stored owner
even when the reloaded page loses or replaces its turn id. The store-owned `finalContentSeq`
advances only for final text/state changes; HTML, timestamps and other metadata cannot turn an
old final into a new completion. Legacy rows retain their first anchor until fresh final content.
That content revision must follow the latest recorded work boundary, with no running local tool
or newer user/turn overriding it, independently of observation order within a browser batch.
The recorder's final-derived activity verdict uses that same `readCompletedFinal` check after
the complete batch. A reload can mark a historical request-owned final `activeNow` while revising
its HTML; that hint must neither consume the current work grant nor cancel or renew recovery.
Replay lifecycle boundaries in publication sequence; display chronology must not erase an
app-authored reopen after an earlier completed end. Restore the current generation by that
same replay: a new start replaces the active turn, and its exact end clears it. An older
turn with a missing end remains history and cannot become active again after a later turn
finishes, including when the user repeatedly closes and revisits the chat.
A same-request call that **starts after** a page-reported end can prove the page ended it
falsely, including a stopped or interrupted view; recorder reopens that turn and retires the
corresponding Goal attempt. A call started before the end, a new request or a Stop click alone
cannot be used as that proof. Finish-only calls do not reopen activity. A canonical native final with a provider message UUID
settles its already-proven request even when another connector call starts afterwards. The shared
`readCompletedFinal` check requires request proof preceding that final and still rejects new work
or newer boundaries. The turn's own question (`timelineTurns[turn].questionId`) re-reported
`authoredNow` after the answer (a new chat's first message seen only after ChatGPT's redraw) is
not new work; a new question has a new id. When ChatGPT reported a fast answer's end before the
page opened its turn (#1099), the turn's first page-side `turn_start` after that final and the
page's later `stalled` end of the same turn do not veto a native final (`final` with a provider
message id); `failed`, `unknown`, other turns and app reopens still do. A turn a reload opened
for the same unanswered question after a `stalled` end (same `questionId`, opened after that end)
is the same response for a native final: its start and completed end do not veto it, and the final
answers a request for either turn id (2026-10-14). A new question or a second answer after a
completed end (Regenerate) stays a different response. Activity and composer settlement consume this verdict without a competing
timestamp rule; running local tools retain their independent delivery fence. After recorder
restart, the latest ended boundary can recover its exact request ownership only from the
durable request-turn index recorded before that boundary. A newer question or canonical final
vetoes reopening; restored identity never grants permission to reopen a deliberately closed tab.
Completion reads validate the committed history sequence and current binding across their
disk read. Concurrent activity/boundary reads must not turn a known final into an apparent
unfinished response by replacing a queue promise. A real question, work or rebind still revokes
the old snapshot. Delivery rechecks its exact source, current policy and running-tool guard.

Large text has distinct inline/overflow/asset/read/render limits. Do not silently shorten
authored history to fix the UI. Asset quotas and explicit overflow ceilings remain enforced;
if earlier recording already lost content, expose that loss. Retention runs once on startup
and every six hours using current settings, even when new recording is Off.
Image asset admission failures preserve the original MCP response and tool outcome. The recorder
adds a bounded, path-free warning to the existing activity summary, including quota exhaustion;
older successful `view_image` rows without assets explicitly show that no preview was retained.
Neither a saved preview nor a local HTTP completion proves remote model comprehension.

### App history

Native message reactions are metadata on the exact user-message UUID observed by
`chatgpt-dom.js`, carried through content/bridge/recorder into its canonical shard.
Missing reaction metadata preserves the prior observation; explicit null clears it.
Do not infer a target from the nearest rendered row or a reused turn id. The renderer
removes only the leading provider reaction envelope from assistant presentation;
canonical source bytes and literal examples remain intact. A reserved user-bubble
footer and in-place badge updates keep streaming reactions from shifting messages
or reloading attachment previews. Old history gains badges when natively reobserved.

Continuous recording serves the local transcript, exact identity and continuation infrastructure.
There is no model-facing session lookup tool. `update_plan` remains recording-backed; historical
lookup tool calls remain displayable in existing transcripts.

Desktop session lists use stable `(updatedAt,id)` pagination. Each session selection loads a
recent tail and opens at the bottom after its current load renders, including A -> B -> A;
the previous chat's viewport does not decide the new chat's position. Timeline
opens, pages older/newer and drains live deltas in 30-record stages, targets 160 resident records,
and navigates/evicts by immutable canonical `origin` (or original `seq`). Revision `seq`
belongs only to live delta delivery; a later revision cannot relocate an answer, skip a page,
or resurrect an off-page row in the live tail. Older/newer IPC navigation uses `before`/`after`
origins; `from` remains the separate publication cursor.
An underfilled opening automatically reads more bounded stages until visible content fills the
viewport and its nearby buffer. Deliberate wheel, keyboard or scrollbar navigation prefetches
before the edge and continues through stages containing only hidden events or more members of
the same collapsed group. Each stage yields to rendering; a storage batch is not a wheel step.
The current selection generation and direction own that demand. Live refreshes wait for paging
instead of invalidating its result, and a proven empty older page is not repeatedly requested.
The renderer retains the measured viewport plus one screen of surrounding content. Visible
prose and collapsed groups take precedence over the resident target; a second fixed-count or
hidden-output byte limit must not discard them. A large collapsed group can remain resident
until it leaves the measured area. Tool argument/result DOM is populated only on expansion,
so large hidden outputs neither consume paint work nor evict surrounding messages. Empty live
deltas preserve the resident page instead of silently applying a new eviction pass.
Overlapping activity groups keep their disclosure identity across page boundaries. The
viewport owner preserves a surviving visible row and any underfilled tail space; new
content consumes that space, while an unchanged refresh cannot collapse it. Compensating for
underfilled pages must account for Chromium flooring `scrollHeight` at `clientHeight`; the
temporary reserve measurement is removed synchronously before paint. Session selection
clears that reserve; an explicit disclosure change clears obsolete geometry too. The reserve
belongs to `timelineContent`, below both recorded history and pending input. It cannot separate
a waiting interjection from the preceding tool rows. Pending and canonical input rows share their
exact outbox identity for viewport anchoring through delivery. There is no Back to latest banner;
navigation uses ordinary scrolling.
Empty or failed older-page reads preserve the current live cursor and viewport instead of
switching to historical mode. `scripts/verify-history-scroll.cjs` checks native
Chromium wheel input over a long task, dense activity, reversals and live refreshes. Its optional
`--recording` argument accepts an ignored local event snapshot for the same production renderer;
never check private recordings or their screenshots into the repository.
Historical browsing does not silently evict the user's
place on live updates; controls remain live. Selection generation fences every async page.
Expanded tool arguments/results and Compact & Resume content use the chat pane's vertical
scrolling, without nested vertical text scrollers. Streaming compaction revisions retain the
disclosure and unchanged sections; the timeline owner preserves the visible row or follows
the bottom only when the reader was already there. Collapsed bodies leave layout entirely.
Event rows (`eventRow`) and compaction blocks carry a `<time>` (hours and minutes of when the app saw the message, the question's clock too; `authoredTimeOf` only when the app saw it more than 5 minutes after it was written, as for an earlier answer read after a reload; none for a damaged time; it follows a language change; the full date in its title, `datetime`
attribute, `rowTime` in `dom.ts`). It is hidden unless `ui.showMessageTimes` (Settings → General,
"Show message times", off by default; saved through `settings:save` like `followOutput`) puts
`show-message-times` on the document element; then messages, images, sub-agent messages, chat
errors and compaction rows show it above themselves, on their own side; the full date is its title
and accessible name. Tool and progress rows never show one. A damaged saved value loads as off with one warning.
With Follow new output enabled, only a reader gesture changes that following intent. Its
pending scroll belongs to the selected-chat generation, not a wall-clock grace period:
scroll delivery may wait for a slow rendering opportunity. Input with no movement expires
at the next animation frame unless its scrollbar/middle pointer is still held; pointer release,
cancellation and blur retire an unused press. A moving gesture lasts through its native `scrollend`, including
smooth/inertial updates. A finished gesture or an A -> B -> A selection cannot lend intent
to a later programmatic clamp or repaint. The ordinary geometry check remains when the
setting is off; this adds no preference, history authority or delivery state.
An eligible middle-click toggle can begin moving after release; its unused input stays pending
until the first scroll, another click, Escape or blur. Interactive controls and a pane without
vertical overflow cannot arm that post-release toggle.
The chat scroll container reserves its scrollbar gutter even without overflow. At a fixed
window/sidebar width and zoom, tool disclosures, history controls and tail reserves must not
change prose width or line wrapping. `scripts/verify-chat-width.cjs` checks these transitions
in real Electron at narrow/wide widths and multiple zoom levels.

### Context pressure and Usage are different measurements

Session `contextTokens` estimates current frontend pressure and resets at durable A→B rebind.
Lifetime `estimatedTokens` retains historical work. These are app estimates, not ChatGPT's
private context meter; the composer ring must say so. Exact Pro has a static pressure display
and is excluded from automatic compaction; manual compaction remains a separate action.

Each MCP return contributes at most **10,000 estimated tokens**, using its original recorded
text length before applying that cap. Arguments and the activity title retain their separate
estimates; authored messages are not capped by this rule. This is local estimation policy,
not independently verified provider truncation. `shared/session.ts::eventTokens()` owns the
rule for context and Usage. Existing metadata and Usage caches invalidate their old estimates;
reconstruction preserves rebind resets, applying old-frontend return reductions only to lifetime
totals. Recorded results, overflow assets and actual MCP responses retain their existing bounds.
Code-mode children are recorded with dispatcher-proven `nested: true`: they remain audit/tool
activity but contribute neither context tokens nor Usage billing calls. Only the outer exchange
counts. Legacy rows lack this proof and keep their old estimate; request ids and timing are not
safe nesting identities. Usage cache version 9 retains the distinction on recorded new calls.

`extension/usage.js` observes bounded allowed account-usage responses in MAIN world, including
already available state; it does not retain raw account payloads. App `session/usage.ts` accepts
one fresh validated snapshot, replaces rather than merges accounts/tabs, and distinguishes
model, feature and `codex` pools. Missing/expired values mean unreported, never zero/full.
`codex` rows come from `/backend-api/wham/usage` (the 5-hour and weekly windows ChatGPT's usage
panel and Codex's /status show). They were Codex's alone; since 2026-12-14 OpenAI combines the Chat
and Codex limits for many accounts, and no post-merge payload is recorded here, so `codex` is only
the stored scope name. The Usage tab says "Usage limits shown by ChatGPT (shared with Codex on many
accounts)" and the `usage` tool uses the same neutral wording; neither says the windows are or are
not chat limits. An extension before 2.1.40 sends them as `shared`, which the app reads as `codex`.

Daily work/cost charts use a **local estimate**: cap final frontend context, then / 2 per unique
recorded tool call, with editable divisor, multiplier and per-model comparison rates. If the
observed account catalog offers any Pro model or Pro reasoning option, the cap is 400,000 for
all models; otherwise it is 256,000. Historical usage alone does not establish availability.
This billing policy neither changes recorded context/compaction nor claims a provider input
limit. Cap each frontend before aggregation, never the daily/model totals. The selected cap
belongs to the Usage snapshot and cache revision; availability changes invalidate old totals.
Model changes affect attribution; compaction starts another frontend segment. Duplicate call
ids do not count twice. Historical rows without model proof carry an explicitly assumed legacy
model. Canonical revision/timezone-keyed `usage-cache` avoids rereading unchanged transcripts;
formula changes only project cached totals. Startup warms this same cache once without awaiting
it; a Usage visit joins the in-flight calculation. Only changed sessions are read, sequentially
with an event-loop yield between reads, and quitting cancels the warmup before cache publication.
The loading message explains a potentially slow post-update rebuild and that the app remains usable.
These charts are not a provider invoice, exact
token consumption or proof of current prices/entitlements.
**By project** (`UsageOverview.projects`) groups the same cached per-chat model totals by each
chat's current `projectId`, largest first; `projectId: null` is the chats outside every project.
The cache holds no project, so moving a chat moves its whole history without a reread or a cache
version change. The renderer names rows from `listProjects()` (a sidebar-removed project keeps its
record and name), and the usage paints without waiting for that list. An id missing from it
shows Unknown project; a list that cannot be read keeps the names already shown. The table is
left out when no chat has a project.

The bottom **Messages and limits** section counts native user-message IDs with recorded
model selection proof for GPT-5.6 and GPT-6. It uses provider `authoredAt`, otherwise the
original delivery time; tool-injected `input:` rows, unconfirmed offers, unknown model IDs,
missing model proof and future timestamps cannot contribute. Replayed/copied native IDs
count once; conflicting model/time evidence abstains. Never borrow token attribution's
legacy default, a current picker, or a later tool's model to increase these counts.
Cache version 9 retains these minimal ID/model/time facts alongside token totals, so a
new week or a weekday click needs no extra transcript read. The renderer receives only
seven local calendar days of counts and their snapshot end time. Its single weekday
button above the rows cycles the start day, default Monday, persisted in `cos.usage.weekStart`; the range
begins at the most recent occurrence of that weekday at local midnight, including today.
Calendar arithmetic preserves daylight-saving transitions. Compact family rows show exact
integers labeled sent alongside reported model/shared/feature limits. Missing catalog quotas
do not create placeholder rows. The local date/time range stays in the weekday button's tooltip
and accessible description; these counts are recorded sends, not a provider quota or reset claim.
Usage starts with its summary and charts. Successful loading clears the transient status without
leaving a gap; token-attribution/cache implementation notes are not persistent page copy.
`session-usage`, `usage-week` and `renderer-usage` tests cover evidence, boundaries and
preference restoration. `scripts/verify-usage-week.cjs` exercises Chromium keyboard input
and narrow/zoomed layouts with isolated data.

**Export CSV**, beside Refresh, saves the page as a spreadsheet. IPC `usage:export` / preload
`exportUsage(divisor)` takes only the page's token divisor; main reads `usageOverview()` after
the save dialog closes and writes `shared/usage.ts::usageCsv()`: one row per recorded day with
estimated tokens and, for the seven counted days only, verified GPT-5.6/GPT-6 sends (blank
before them, which is not zero), then the latest limit reading. The file opens with a note that
these are local estimates, uses English column names, local times and a UTF-8 byte-order mark,
guards text cells against spreadsheet formulas, and holds no path, chat, account or
conversation id. Before replacing an existing CSV, Linux asks through a main-process message
box with Cancel as the default; Electron 44's GTK chooser can ignore its native overwrite flag.
Windows/macOS keep the native save panel's confirmation. Cancelling leaves the destination unchanged.
New Linux destinations are published without replacement through a hard link; a name taken while
preparing the CSV asks the same question before replacement. Volumes without hard links remain
usable: an explicit "Save here and replace any existing file?" question authorizes atomic rename.
Publication never copies bytes into the visible destination. The staging file is cleaned up on
success, cancellation and failure.
Tests: `usage-export`, `usage-export-files`, `renderer-usage`.

### Other apps on this computer (#482)

**Usage › Other apps on this computer** shows Codex's and Claude Code's usage, read from their own
logs (`$CODEX_HOME` or `~/.codex/sessions/YYYY/MM/DD/*.jsonl`; `$CLAUDE_CONFIG_DIR` or
`~/.claude/projects/<project>/*.jsonl` plus `<session>/subagents/*.jsonl`). `ui.localAppUsage`
(missing means on) gates every read; off, nothing is listed or opened. Two kinds of figure, never
mixed: **reported** limits (Codex's `token_count` events carry the server's `rate_limits`: per pool
`limit_id`, a primary and secondary window with `used_percent`, `window_minutes`, `resets_at`, plus
credits, plan and `rate_limit_reached_type`; the newest reading per pool wins and keeps its own
`observedAt`) and **counted** tokens (Codex: growth of each session's running
`total_token_usage`, so a repeated event adds nothing; Claude Code: each assistant message's
`usage`, once per `message.id` across all files, because a message is written once per content
block and a resumed session can copy earlier messages; zero-token `<synthetic>` notices are left
out). Claude Code keeps no plan limits on disk, so they read as not reported. A window whose
`resets_at` has passed shows "Reset since this reading", never its old percentage.

`src/main/provider-usage.ts` reads only files modified in the last 7 local days, each from the
offset where the previous read ended (logs are append-only and run to gigabytes); a shorter file
is read again, and a line is parsed only when it holds the marker (`"token_count"`,
`"type":"assistant"`). Only numbers are kept, never content. Results are cached for 30 seconds;
Refresh passes `fresh`. IPC `usage:providers` / preload `getProviderUsage(fresh)` return
`ProviderUsage` (`src/shared/provider-usage.ts`). The Core tool `usage` (read-only, offered while a
reading permission is on, like `read`) answers with ChatGPT's reported limits
(`session/usage.ts` `reportedUsageLimits`), Codex's reported limits and both apps' counted tokens,
each with its source and age; `src/main/usage-tool.ts` writes that text. Its answer depends on no chat, so the kernel never appends the Unattributed identity notice to it (`IDENTITY_FREE_TOOLS`): it answers before the page's evidence for its request arrives. Tests:
`provider-usage-parse`, `provider-usage`, `usage-tool`, `renderer-usage`.

**Composer usage chip** (`ui.composerUsageChip`, missing means off; Settings > Usage > Messages and
limits). A read-only button inside `#contextMeter` showing the base `wham/usage` windows
(`scope: 'codex'`, model "Codex") the app already holds: "5 h: N% left, resets <time>" and
"Weekly: N% left, resets <time>", shortest window first. It makes no request to ChatGPT and
reads no new field: IPC `usage:limits` / preload `getUsageLimits()` return `reportedUsageLimits()`
(rows of any age, a local in-memory read) and `src/shared/usage-chip.ts` `usageChipState` decides
what may be shown. Fresh (observed within 10 minutes, like the Usage tab) shows the value; an
older reading, or a window whose reset has passed, shows only "Last seen <age>" with no percent;
nothing known hides it. A window that reset while another is still current is left out. The
renderer (`src/renderer/usage-chip.ts`) re-reads every 30 seconds while the setting is on and when
the window is shown again; a new reading appears on the next tick. The main process logs each
change of what the chip may show once (`usage chip: ...`), not each poll. The toolbar shows
the percentages only ("5 h: 72% left · Weekly: 41% left"): the reset times are in the chip's
accessible name and title, because the composer has no room for them beside the model name. Below
a 640 px chat column the chip is hidden. Click opens Settings > Usage. Tests: `usage-chip`, `usage-chip-renderer`,
`ipc` (`usage:limits`), `config`.

## 13. Extension, account models and browser preferences

**Intent:** make native ChatGPT observable and controllable for an exact authorized operation,
while leaving ChatGPT's messages, model execution and account permissions with the provider.

An existing account catalog at least one hour old (or future-dated) may be replaced by evidence
already collected during the normal model selection for a fresh app-owned chat. No status poll,
timer, tab opening, additional picker action or provider message is introduced. The optional
`collectSelectionCatalog` flag on `/input/claim` enables the selection routine's observation
callback only for an eligible fresh input. It collects available choices only when normal selection
already enumerates all versions, never for an already-confirmed pair or an incomplete enumeration.
A non-empty model-selection diagnostic `skippedVersions` means the enumeration is incomplete:
selection may succeed on a readable version, but no opportunistic catalog observation is published.
This does not change explicit discovery's `versions_skipped` behavior (#2305).
Explicit catalog inspection stops and discards its observation when readiness or request lifetime
is lost, including local tool activity. Cleanup still restores and closes the inspected picker while
the original document, composer and picker remain owned, even after expiry; it never reopens a
closed picker or acts on a replacement picker or after trusted user intervention. Failed restoration
or closure, including a different model/effort after Escape, cannot publish a catalog.
The optional `selectionCatalog` on the existing `desktop_input` Send authorization and `/input/claim`
request carries that evidence only from the same owned document. The bridge accepts it only on a
successful fresh-chat Send authorization by the chosen current companion, and rechecks catalog age
and pending explicit discovery before replacing the last successful observation. Invalid evidence
does not affect Send. Old companions ignore the optional flag. Saved data format is unchanged.
An optional `selectionCatalogStatus` (`passive`, `picker_without_enumeration`, `incomplete`)
on authorization records why an offered observation produced no complete catalog, without page text.

A claimed message whose model or reasoning the native picker could not confirm fails as `desktop_input`
`fail` with `error` in the page's language (`content_delivery_model_unconfirmed`) and `detail:
'model-unconfirmed'`; `/input/fail` reads the code, not the words, to ask for the model list again
(`requestChatModels(false)`). A ChatGPT limit shown instead, or a deleted chat, carries no code;
that includes a limit dialog `CLF_DOM.errors()` read and acknowledged while the picker ran
(`CLF_DOM.accessNoticeSince(choosingStartedAt)`), in both the ordinary and the edit path.
`failBrowserInput` logs every failure it records once, after the record, with the page's reason and code.
The "ChatGPT already contains an unsent draft" refusal (`content_delivery_existing_draft`) carries one of three closed codes
in the same `detail` field, so the log can tell its causes apart: `draft-attachments` (a file is in the composer),
`draft-text` (text that is neither the message itself nor one of the app's listed earlier texts) and
`draft-text-no-leftovers` (the same, but the app listed no earlier text of its own, so a stale leftover of the app cannot
be told from a person's draft). The code is never the text; it only reaches the log (`failBrowserInput`, and the
recovery path says it once per reason-and-code). Older extensions send no code and behave as before.

Setup's first step installs and version-checks the companion in the person's Chrome, Edge, Brave or Firefox,
then offers two equally weighted places for ChatGPT to run: the built-in CoS browser (opt-in, never
preselected) or that browser, preserving the saved setting, and waits for ChatGPT to be signed in
where it runs. The browser chosen for installation is a local choice until one place is picked;
installation links use the fixed `browser:setupOpen` IPC without changing the setting.
The bridge projects that browser apart using the explicit `x-extension-host: browser` header and
its browser id. While the CoS browser is chosen and its companion present, any other companion
takes no new work (#1516): `/status` offers it no inputs, revivals, Project creations, plugin
refreshes or model-list requests; `/input/claim` and `/repairs/claim` refuse it and
`/commands/redeem` answers 409 `not_chosen_browser`. A page there gets no worker or replacement
tab to open through `/activity` or its `/compact` reply either (`opensNewWork`, #1852), which also
holds for an out-of-date companion. It still records and stops what the person
opens there, and works on as before once the CoS browser is gone. The chosen CoS browser takes a
new chat's opening custody over from another browser, and a chat's repair too: `takePendingRepairs`
skips a chat held by another browser for every browser except the chosen built-in one, since the holder
may not claim it (#1960; before, such a chat's recovery sat with nobody able to take it). A browser that may not
claim (not chosen, or out of date) is handed no repair that needs a claim, except a stalled-tab repair for a
chat it holds, which `/repairs/claim` lets that holder take (`holdsStalledTab`): thawing its own frozen tab opens
nothing new, and only it can; the chosen browser does not take a stalled repair over. With "browser only" on, the
chosen browser is not handed a repair for a chat another browser holds (it may not open it): the repair stays
queued without spending offers, logged once per episode. A refused claim from a browser that is not chosen is
logged once a minute per chat. `browser-proof.ts` keeps, across restarts, the version last seen there and
ChatGPT's last signed-in answer, so a closed browser keeps its state and a logout stays a logout;
a live answer always wins. The extension reports presence and that answer on its own
(`POST /browser/presence`), from ChatGPT's `/api/auth/session` in an existing regular-profile tab,
so an idle browser with no chat still completes Setup. One page load asks once; maintenance shares
the answer. Login is yes, no or unknown: unknown never completes the step, and pairing alone is not
login. Each place answers only for itself: the CoS browser by `cosBrowserSignedIn` and its own
companion reaching the app (`bridge.cosExtension`, from its requests or its `?host=cos` wake channel);
Chrome's sign-in never completes the CoS path, nor the reverse. Once ChatGPT surely answers signed
in, Setup's sign-in button opens ChatGPT's own sign-out (`chatgpt:signOut`) where it runs, and the
status follows its next answer.

Each status poll also reports `chatgptAccess` (`permissions.contains` for `https://chatgpt.com/*`),
projected as `externalExtension.chatgptAccess`. A live `false` (Chrome's site access "On click", a
revoked Firefox permission) keeps Setup's first step open with instructions: without that access no
content script runs, so the extension could pair and take work that nothing on the page would do.
Older extensions say nothing, which stays unknown rather than a claimed lack of access.
With several browsers connected, the projection stays with the kind chosen for ChatGPT while it
is present: Firefox's `gecko` add-on when Firefox is chosen, a Chromium copy otherwise (Chrome, Edge
and Brave cannot be told apart, so among them the last one polling wins). Lasting install proof
is still recorded for every browser.

Firefox (`chatBrowser: 'firefox'`) runs the Mozilla-signed add-on that each release attaches as
`Chat-On-Steroids-Firefox.xpi` (`shared/firefox-addon.ts`); Setup opens this app version's download
(`browser:setupOpen` with `firefox`/`extensions`) instead of the Developer mode and folder steps.
Firefox gets the URL alone, without Chromium's switches. Its add-on sends
`x-extension-engine: gecko`; the bridge projects that as `externalExtension.engine`. The bridge keeps
each browser's reported version (by `x-extension-browser`) and reports `extensionVersion` as the oldest
among browsers heard from within a minute, with `extensionEngine: 'gecko'` when that one is Firefox, so
a Firefox copy waiting for its update keeps one steady notice with Firefox's advice while a current
Chrome polls too; with none recent it keeps the last one heard from. Firefox updates
the add-on itself through its update manifest, so the extension never asks `/extension/update` or
reloads there and reports the hold `browser-updates-itself` instead. While Firefox is the ChatGPT
browser, its add-on is never refused work as an out-of-date companion: Firefox may update it up to a
day after the app, while a Chromium copy on the shipped build would otherwise win every claim. The
CoS browser's Google sign-in handoff offers only Chrome, Edge and Brave.

### Built-in browser

`ui.chatBrowser: 'cos'` runs ChatGPT and the unchanged companion extension in the app's own
browser (`src/main/cos-browser`). Existing and new configs keep `chrome` until the user picks it in
Settings. `syncCosBrowser()` starts it after the bridge listens (the extension looks for the app
as soon as it loads), stops it when another browser is chosen, and the app stops it on quit.

- **Session.** One persistent partition (`persist:cos-browser`). Its windows are `BaseWindow`s
  with a toolbar view and one `WebContentsView` per tab; they live in the tray, and closing one
  hides it. Minimizing is an ordinary minimize: the window stays in the taskbar/Dock, and the
  extension sees it `minimized` until it is restored (#1464). **Settings → Browser →
  Minimize the built-in browser to** (`ui.cosBrowserMinimize`, `taskbar` by default, shown only while
  it is the ChatGPT browser; "Dock"/"Menu bar" on macOS) chooses `tray` instead: a minimize then hides
  the window exactly like closing it, notice included. The first time the user closes one, one desktop notice (a `MAIN_TEXTS`
  pair, "menu bar" on macOS) says it is still running and how to bring it back; `ui.cosBrowserTrayHint`
  keeps it to once per install, and a hide the app makes itself never counts. `cosBrowser:show` (preload `showCosBrowser()`) brings its last window
  forward, or opens one on ChatGPT; opening a chat from the app reveals that chat's window.
- **Extension.** Loaded unchanged. Its `chrome.tabs`, `chrome.windows` and `chrome.debugger` are
  answered by `TabModel` + `callChromeApi` through the worker preload; messaging, scripting,
  storage and runtime stay Electron's. The preload also supplies `chrome.alarms` on the worker's own
  timers: Electron drops a due alarm without calling `onAlarm`, which stopped the companion's retry
  pass after its first failure (2026-10-12). `ExtensionWorkerLink` keeps its worker alive and
  queues events while none can take them.
- **Navigation lock.** The app-wide `will-navigate`/`will-redirect`/window-open lockdown exempts
  only web contents the host owns (`cosBrowser.browses(contents)`): a browser has to navigate, and
  signing in is redirects. The host sets their rules: ChatGPT, OpenAI and sign-in pages open as its
  own tabs (`opensInCosBrowser`); every other link opens in the system browser.
- **Sign-in.** `AppState.cosBrowserSignedIn` is read from ChatGPT's session cookie in that
  partition (null while the browser is not running) and pushed on every change. The toolbar has a
  partition of its own (`cos-browser-ui`), so ChatGPT's zoom never reaches it. Setup's and the
  chat's Sign in open `chatgpt.com/auth/login` directly; Google's sign-in is handed to the
  person's own browser (below).
- **Opt-in.** With another browser chosen there is no window, tray entry, process, hook or IPC
  work: the module loads only through `cos-browser/selection.ts`, installs its own
  bridge/session/IPC hooks, inert while stopped, and paints the current companion and generating
  state on start so it is ready at once. Switching away stops it and returns exactly to the
  extension path; `test/cos-browser-opt-in.test.ts` covers both states.

The built-in CoS browser's Google sign-in leaves Electron: `cos-browser/host.ts` intercepts
the main-frame navigation or popup and draws one card over that tab (`cos-browser-sign-in.html`,
transparent over the dimmed page). A login leaving for Google has already torn its page down, so
the host reloads ChatGPT's login under the card; tab views wear the app's page color meanwhile. The card offers installed Chrome/Edge/Brave from `browser.ts`, creates the offer
only on that choice, waits with reopen/switch/cancel, and closes when the offer is imported. It
opens a small normal window on a fresh ChatGPT login with its browser toolbar and normal
profile. It never transfers an embedded OAuth URL, creates a temporary external profile,
opens a debugging port, or impersonates Firefox. The user completes login and 2FA there,
then explicitly clicks **Bring session to CoS browser** in that profile's companion popup. When a
tab that passed through ChatGPT/OpenAI/Google auth lands back on chatgpt.com, ChatGPT's own
`/api/auth/session` in that tab confirms a signed-in account, and the app still offers a transfer,
the external worker opens that popup itself (a signed-out landing, e.g. after a logout redirect,
is sent back to `chatgpt.com/auth/login` once instead). The popup's transfer button itself appears
only under the same proof: the login tab the worker watched finish (its window need not have focus) or the active tab, confirmed account, pending offer (`chrome.action.openPopup`, a tab
badge where unsupported); opening it reads and sends nothing. After an import it closes that watched
login tab (and so its own window); a tab signed in by hand is never closed. Setup's and the chat's Sign in open
`chatgpt.com/auth/login` directly when the CoS browser is signed out.
The popup requests the declared optional `cookies` permission from that click; only its
extension worker can read that tab's normal cookie store. Website/content-script requests
cannot invoke transfer. Only ChatGPT's exact session token or contiguous numbered chunks
cross the existing authenticated/protocol-checked `/cos-browser/sign-in` bridge route.
`cos-browser/sign-in-transfer.ts` owns the one 15-minute process-local offer, writer exclusion
and exact-browser receipt; suspension can re-read the offer, but app restart, tab destruction,
browser replacement, expiry and credential revocation cannot revive it. Cookie values never
enter status, app ledgers, recorder, popup responses or logs. The host validates all chunks,
rejects live generation/debugger work, replaces previous token chunks, flushes and reads them
back before opening ChatGPT; a failed write restores the previous token within its original
browser epoch. A transfer receipt proves cookie import, separately from ChatGPT accepting
that session. The small-window OS launch cannot elect among multiple profiles of the same
browser; the user must use the profile containing the companion. There is no automatic sync.

| Component | Responsibility |
| --- | --- |
| `chatgpt-dom.js` | All provider selectors and DOM-shape assumptions, composer/upload/model/turn primitives. |
| `fiber.js` | Bounded MAIN-world React evidence: messages, request ids, generation/model state and installed connector declarations. |
| `usage.js` | Bounded account-usage and exact live stream request-origin observation. |
| `content.js` | Isolated-world recording, exact turn/navigation ownership, input/command execution, native-page companion UI. |
| `background.js` | MV3 journal and HTTP transport, tab/document registry, command elections and durable ACK custody. |
| `popup.*`, `overlay.css` | Pair/reconnect status and extension-owned presentation; no local tool authority. |

The popup has no extension-reload action. The temporary debug button, handler and opener
script are retired; manual extension reload uses the browser's normal extension management.

Content↔MAIN messages need the expected source, type, nonce and navigation epoch. MAIN evidence
is untrusted data, not instructions or filesystem permission. Prefer bounded observations of
the current document over repeated full Fiber/DOM scans. Shared selectors belong in the DOM
adapter; do not make each feature guess a different composer or terminal message.

`active-tabs.js` projects the bridge's existing `nonDiscardableConversations` policy into
lightweight debugger focus-emulation leases, plus exact still-pending input openings and the
elected model-catalog operation. At most 64 ChatGPT tabs receive rendering protection. No
Runtime/Network capture, synthetic input, global Chrome flags or selected-tab/OS focus change
is involved. Idle/personal tabs and pins alone earn no lease. Input election refreshes this same
policy before native preparation and its offer. A reused page retains its exact document,
navigation epoch and starting URL while preparing, including its one authorized New Chat
transition; it cannot depend on an input marker that preparation has not written yet.
Fresh worker/resume commands also project their exact created-tab custody and current app
`commandIds` into this policy before a provider conversation exists. The initial pending URL
retains its custody until load completes, which wakes the same maintenance owner. The first
registered document pins the grant; foreign markers/routes, replacements, retirement and expiry
cannot inherit it. A bound conversation uses ordinary live-chat policy, not the old command marker.
Chrome can emit loading+URL for a same-document history change. The background owner uses a
bounded, document-targeted scripting read of the new location and Chrome's InjectionResult
document/frame identity before preserving that route. The existing policy must still approve
it. Unknown/replaced documents lose their lease, and a late proof cannot retire a replacement.
Confirmed document navigation, policy retirement, failed status, unpair or wake-socket loss
release it through existing lifecycle events;
ordinary idle/reuse/close policy remains unchanged. Session storage retains attachment cleanup
custody and cancellation, never activity authority. Chrome/user debugger cancellation is not
retried until that activity scope ends. Browser tools cannot borrow these attachments.
Lease changes never hold the worker's status pass: each debugger call gives up after 5 s (an attach
that answers later, and a failed lease whose release fails, go into retiring custody until the release
is confirmed), and the worker waits at most 3 s for a lease change
(`renderingLeases`) and ignores its failure. A lease that never answered, or could not be released,
kept every later pass from reaching its repairs (2026-11-01).
`test/active-tabs.test.ts` and `test/desktop-input-maintenance.test.ts` cover custody, election,
document proof and races; `scripts/verify-active-tabs.mjs` verifies native background animation
pause/resume, same-document handoff and reload/release in isolated Chromium without observing the target
through a debugger. This fixture is not signed-in ChatGPT or installed-runtime acceptance.

### Direct background browser control

Chrome 125+ grants the companion required `debugger`, `tabs` and HTTP(S) host access. The app
adds no per-tab approval UI: existing screen/control settings govern observation/input and
Read-only still masks mutation. Only an explicit `browser_tabs new` creates a tab; listing or
attaching never activates one. A soft blue edge glow, without a hard border or text badge,
identifies an attached tab; release removes the
indicator and debugger without closing the page. Chrome's own permission/debugger UI remains.
New tabs begin at their requested URL through `tabs.create`; debugger acquisition no longer
precedes that navigation on a temporary `about:blank` page. Creation and attachment have separate
receipts: `created: true` survives an `attachmentError`, retaining the same tab handle for inspection
or deliberate attachment. A known attachment limit fails before creating a tab. The existing
bounded readiness wait observes document commit, not completion of every subresource, and releases
its listeners on closure. It never opens a replacement. Chrome answers no `Page.enable` on a tab it
discarded (`status: unloaded` or `discarded: true`, #1568), so an explicit attach first reloads that
same tab: only with control permission and a live permission check, waiting on tab events within the
command's deadline (at most 10 s). A loaded or frozen tab is never reloaded; a refused, stalled or
closed reload attaches nothing and keeps no custody. Tab lists include pending URL/status and
separate snapshot/input access hints. These are observations; live guards still own each operation.
The root debugger session enables Chromium focus emulation while attached, so hidden pages
continue rendering and accepting input without changing the selected tab or OS foreground.
Detach removes that emulation. Observation `visibility`/`focused` describe the emulated page;
they are not evidence that Chrome is selected. Native Desktop actions retain their separate
foreground behavior and are not a browser-tool fallback.

`mcp/tools-browser.ts` registers eight Desktop tools through the normal kernel, including code
mode and recording. Screen permits list/attach/release, snapshots, screenshots and diagnostics;
control permits new/close/navigation/input and page JavaScript. Execution retains exact durable
session ownership, or a permitted `request:<id>` while exact attribution is pending. Only truly
headerless calls use the legacy anonymous principal. At claim, the paired bridge resolves the
browser's bounded held-request hints through the canonical correlation index. Only request
principals proved to belong to the current durable session become aliases, including after
Compact & Resume. Unknown requests and anonymous leases cannot be adopted by guessing. Live
policy and caller attachment are checked at handout and before page input, including late proof.
Active executor/orchestration pages are protected from competing browser actions.

`browser_snapshot` can review any chosen HTTP(S) tab without acquiring a debugger, including
active ChatGPT pages and tabs attached by another caller. This fixed isolated-world reader returns
`inspectionOnly`, Chrome's opaque `documentId` and a `document:` frame handle, without actionable
refs or a page UUID. It does not change focus, overlays or existing refs. `mode: inspect` chooses
the same path on an owned attachment. A normal owned snapshot still returns page/frame-bound
action refs. `selector` scopes either mode to the first matching CSS subtree; missing/invalid
selectors report concrete errors instead of silently reading the whole page. `filter` remains a
literal case-insensitive match. Inspection has an eight-second bound within the existing RPC and
checks live permission before execution and publication. A late result cannot grant input.
`format: dom` adds bounded element attributes, layout rectangles and computed CSS through the
same reader, including noninteractive containers. It preserves the existing text/node/traversal
budgets and input refs, omits password values and inline handlers, and marks clipped attributes.
Core opening guidance and Desktop descriptions direct existing-browser reviews to this reader.
External browser plugins may own a separate empty browser and cannot inherit Desktop's tab handles
or repair a refused attachment by opening duplicate ChatGPT pages.

`/browser-control` uses the existing authenticated bridge and a wake-only socket topic. The
backend is statically imported by the module service worker: MV3 rejects dynamic `import()`.
Controller construction remains lazy and debugger-API-gated. Verify the production entry graph
with `scripts/verify-browser-control-entry.mjs`; a replacement fixture worker cannot prove startup.
Its 25-second RPCs are independent of the durable chat outbox: a dispatched action without a result
is unconfirmed, never reissued. When a Goal or Loop run ends (switched off, or the helper says the goal is met) the app asks each
connected browser, by the internal `browser_tabs` action `release-owned` that the tool schema does not offer a model, to release
only that session's tab claims (#2286): nothing is closed, navigated, focused or scripted. It waits while a turn or a tool call
still runs, and does nothing while a Compact & Resume holds the chat. Browser-incarnation tab handles avoid guessing between browser
profiles; multiple browsers require explicit selection. Each entry of the `browser_tabs list` browsers
list (`id`, `name`, `enabled`) also carries `host`: `cos` for the built-in browser, `browser` for an
ordinary one, `unknown` when the extension build sent no usable `x-extension-host` (an older build). A
tab list from one browser carries `browser: { id, name, host }`, also when it is the only one connected;
the broker writes it from its own poll record, never from the extension's reply. `host` is discovery
information on the same trust as the header the app already routes by (the extension reports it itself): it says
which kind of browser an id belongs to, not who controls it, and it is not proof of ownership or a host
generation (#482).
Verified built-in browser binding (#2356). Every `browsers` entry, and the `browser` of a tab list, also carries
`binding: { verified, generation? }`. `verified` is true only when the app itself established that the poller is the
built-in browser's own worker: the broker's `poll(browserId, name, enabled, host, instance)` takes the instance proof the
app minted for that worker and handed only to it, and it counts only together with host `cos`. The header, a browser id
or a name a companion supplies never verifies; a poll for a verified browser's id without the proof gets no work and
changes nothing. `generation` is an opaque, non-secret label for one continuous worker instance, minted by the broker; a
replacement worker, a reconnect after presence lapsed and a broker reset each mint a new one, and an old one never becomes
valid again. It authorizes nothing and exposes no secret. A browser tool call may name `expectedGeneration`: the broker
refuses a call whose generation is not the current one before queueing it, again at the claim (nothing is dispatched), and
a result from a host replaced after dispatch is refused; the call then stays `BROWSER_RESULT_UNCONFIRMED` and is never
replayed. A call that names none behaves as before. Landed in slices: the broker contract first (instance proof,
generation, `expectedGeneration` in `BrowserControlBroker.execute`); then the proof itself: `ExtensionWorkerLink` mints one
per linked worker (`src/main/cos-browser/worker-instance.ts`), answers it only on that worker's own `cos-browser:api`
channel under the call name `cos.workerInstance` (never forwarded to `chrome.*`), and releases it when the worker stops or
the link closes; the worker sends it as the `x-extension-instance` header of its authenticated `/browser-control` requests only (never on `/hello`, pairing or any other route), and the bridge passes it to
`poll` only when it is a proof the app minted and has not released. A poll for a verified browser's id without a valid proof gets no work and is logged (one line a minute per browser, never the proof). A restarted worker gets a new proof and so a new
generation. Every browser tool's schema offers an optional `expectedGeneration` (a UUID: the `binding.generation` a `browser_tabs` list showed); the broker enforces it as above. Live proof of a stale generation across a real browser restart is still to do. The MV3 custodian persists leases and
one pending result receipt in session storage. After worker reconstruction it renews debugger
subscriptions; it does not auto-attach a debugger Chrome has cancelled. Detach/unpair/restart
revoke custody. In-flight work cannot borrow a replacement lease.
An attach refusal before acquisition removes only its provisional lease. Cleanup may detach
only a debugger that this attach actually acquired; it cannot cancel the orchestration debugger.

DOM refs belong to a page/frame observation. Real and SPA navigation invalidate old page ids,
refs and screenshot coordinates. Isolated-world traversal covers open shadow roots and explicit
iframe selection; MAIN-world evaluation supports async expressions. Cross-origin iframe input
uses that frame's debugger widget after checking parent geometry/obstruction. Viewport screenshot
coordinates require the exact image id and unchanged viewport; full-page images are inspection
only. Native mouse position and clipboard are untouched. Results report dispatch acceptance,
not proof the website completed an action.
Snapshots retain independently actionable descendants and visible body text of named containers,
traverse `display: contents` wrappers, and expose each contenteditable host once. Native selects
include bounded options with exact values and selected/disabled state; canvas refs identify targets,
while screenshots supply their pixels. Filtering an option retains its owning select ref. Snapshot
and evaluation clipping remains explicit, including per-value/property/depth limits. Snapshots
report readiness, visibility and pointer-lock state. Ref clicks choose a hit-tested point in
the target's actual client rectangles; a fully covered target still refuses input and names
the blocker. `pageId` is the observation's top-level UUID, separate from frame and element refs.
Named keys accept case-insensitive spellings; an optional key ref must acquire that exact
target before input. `holdMs` holds a key for at most two seconds and releases it in the same
call, retaining lease checks. Tab-closed, attachment-lost, foreign-owner and stale-page errors
stay distinct. Diagnostic pagination marks remaining matching rows as truncated. Background
screenshots have a 20-second CDP bound inside the existing 25-second RPC; other CDP operations
retain eight seconds. A timeout names the command and never replays it or opens a replacement.
Releasing an existing exact-owner lease remains possible after the page becomes protected or
navigates; release revokes custody without inspecting/reinitializing that page. Foreign release
and protected-page input/close remain refused. Synthetic events through evaluation are not proof
of trusted browser input or successful pointer lock; prefer native actions and observe the result.

Traversal, result text, decoded image pixels/bytes, frame/session counts and console/network
buffers are bounded. Console and network capture starts at attach; retained history is not a
complete trace. Request bodies are fetched only on request with explicit truncation.
`browser_network` stream retention is opt-in for an exact owned, in-flight SSE request.
`browser_network` must refuse ChatGPT or orchestration-protected tabs, including a
previously attached tab after navigation; ChatGPT request URLs must never enter
retained network records. Entering a ChatGPT top-level frame clears earlier capture.
Seed the current top-level tab origin before retaining events, including restored
attachments; nested frames and SPA URL changes must not retire a live top-level SSE.
Top-level navigation must retire the previous byte epoch, while an exact destination
Document loader/frame may be rebound to the new epoch.
Network events arriving before restore/origin verification must be discarded.
Child frame/session navigation or detach retires only its own captured bytes;
ChatGPT child-frame traffic is excluded even without a ChatGPT request URL.
Check live read permission again after asynchronous body work and before byte publication.
Unknown or old child debugger sessions must not add requests after a top-level
document transition; only sessions attached in the current network epoch can do so.
Child-session request admission also waits for successful debugger initialization;
pending or failed initialization never grants a readable network record.
Keep the strict schema and extension handler aligned: 4 MiB retained per tab, byte pages
of 64 KiB by default and at most 256 KiB, returned as base64. Raw retained bytes must
never enter metadata listings. Clear, eviction and release dispose retained bytes;
late CDP completion cannot restore disposed captures. Terminal does not imply complete:
failure, overflow, invalid bytes or capture errors must keep completeness false.
Test the real extension handler at the CDP boundary as well as the tool schema.
Images use
native MCP image blocks without duplicate base64 in text/structured output. Page data never
becomes local-tool authority. Tests: `browser-control.test.ts`, `tools-browser.test.ts`, bridge
HTTP tests and `scripts/verify-browser-control.mjs` (isolated real Chromium, no signed-in tabs).

The service worker journals observations before acknowledgement, batches/replays them after
suspension, and preserves event identity so retransmission does not create duplicate turns or
messages. Two transport slots, one batch per conversation and fair batch election prevent one
hot/stalled chat blocking another. Command ACK custody precedes later observations from that
route. Reconnection restores eligible documents before creating new work; browser restart is
a different lifetime from MV3 suspension (§2).
`deliverJournalBatch` gives both the initial `/events` request and its 413 split retry sixty
seconds for durable acceptance. Timeout preserves the observations for later retry; it does
not acknowledge them or change the ordinary ten-second request budget. The HTTP server's
request-body/header limits remain separate from the receipt wait. Tests: `extension.test.ts`.

An idle composer or missing Stop button alone does not prove a completed answer. Turn state
combines native message/terminal evidence with exact user/assistant identities and live tools.
Recording and presentation group only consecutive native sections with the same role/page id.
A user question separates responses even when ChatGPT recycles that page id. Fiber's exact
section stamp owns the local-generation join; a page-id hint is usable only when unique in
both the rendered turns and the returned descriptors. An exact final closes that generation
through the existing completion path, retaining Goal/Loop eligibility and marked-handoff custody.
Recorder observers and periodic callbacks check the extension runtime synchronously before
acting. An invalidated runtime retires through the existing stop/cleanup owner; it cannot wait
for a failed transport call to stop reinserting composer controls removed by its successor.
Native Send click, form submit and Enter capture use that same listener cleanup owner. A
retired recorder cannot capture another send; repeated retirement cannot detach its successor.
Existing maintenance also checks at most 64 live ChatGPT pages once per minute in one background
flight. It reuses recorder restoration, including the idempotent MAIN helper, without delaying
repair/input delivery or opening/reloading tabs. Loading, discarded, frozen, navigated and
disconnected pages are skipped; the existing page-reply deadline bounds recorder pings.
Adopted generation recovery excludes historical assistant nodes above its user question, even
when hydration remounts them. When a proven new question closes the adopted turn, its answer
lookup ends before that exact new message, preserving legitimate completion of the prior answer.
When the exact current question matches the generation, a newly mounted assistant section may
replace its still-mounted interim section as the native response owner. Reordered or revised
pre-Send sections cannot replace that owner; a newer question retains its own turn boundary.
Interim prose, tool progress, refusal/error presentation, interrupted generation and final
completion remain distinct. Navigation first retires the old epoch; no late callback may record
or send for it. A settings overlay must not count as a usable hidden composer.
The activity feed's `recordedTurnId` preserves an open recorder turn for boot adoption even
after its runtime activity deadline expires. `activeTurnId` and `generating` retain their live
projection. Restart/reinstallation cannot mint a new turn for that same answer and thereby
detach its recorded MCP proof; adopting the recorded identity emits no new `turn_start`.
`recordedQuestionId` carries that same response's native question across a partial transcript
load. Adoption consumes an already-matching Send receipt instead of opening the response again.
`recordedQuestionFirst: true` (absent otherwise) says that question's recorded parent is ChatGPT's
`root`. A chat's first exchange can run with no question anywhere, page model included; MAIN then
stamps it `data-clf-fiber-first` (valid only under its current turn stamp) when it is the
conversation's first entry, in progress, with no user slot or user message. Compact & Resume's
source check accepts that place as the recorded first question only while the page shows that one
exchange and no user message at all; any shown question still has to match by id.
`sentResults: { count, settled }` (open turns only) is the app's delivery of that turn's results:
outer provider calls whose HTTP response finished at least 1.5 s ago, and `settled` false while one
of the chat's calls runs, is unsent, failed to send or is within that grace (an unproven owner
counts against every chat). ChatGPT's page does not see a running turn's tool results until the
turn ends, so the automatic barrier accepts this only when its complete scan shows this turn's
calls with none answered, no request waiting for its row, and `count` at least that call count.
An empty or refused first activity reply does not permanently consume adoption: until this
document has owned a generation, a later feed may restore the recorded turn when its exact
question is the current native question. Manual Stop, a newer local generation, bootstrap
custody or absent/conflicting question proof veto this late adoption. A completed turn cannot
be re-adopted by a stale feed reply. This uses the existing activity and completion paths.
An id-less New Chat page navigating to an existing conversation resolves this identity before
observing its hydrated question or Stop control. An exact witnessed fresh Send keeps its existing
opening authority; navigation and delayed adoption never fabricate another submitted message.
An exact terminal Fiber descriptor on the latest assistant turn also vetoes recovery of an
unrecorded generation from a persistent Stop control. An older terminal before a newer user
question grants no such veto; a presentation artifact must not mint another active turn.
A recovered generation has no Send baseline. Its history is the finals Fiber reported before
the generation was first seen plus those drawn above its question; a final that arrives inside
the settle window for that question is its own and may end it.

Native Send/Stop controls belong to the current composer's form and must be rendered outside
transcript/extension surfaces. Hidden, inert or quoted controls grant no action; multiple Send
buttons are ambiguous. The locale-free Send fallback requires a nonempty draft, excludes voice/
dictation and Stop controls, and accepts exactly one visible structural candidate, including
while generation is active. The existing transcript observer also follows composer-side relabel/hide
mutations so hidden tabs notice Stop transitions without waiting for a throttled timer.
Submission observes native Send readiness and acceptance within one 30-second deadline, freezes
the editor/text/document, and clicks once. It never substitutes synthetic Enter. Goal-token and
desktop-input authorization run when Send becomes ready, followed by a fresh local owner check.
Desktop/helper preparation waits for a writable editor before claiming and again after model
selection. Visibility and picker closure alone cannot prove editing is enabled. The existing
bounded page observer owns both waits; insertion failures retain their bounded predicate.
Goal preparation/rollback reuses the existing exact composer draft lease; identical text in a
replacement editor or a user's intervening edit never grants cleanup authority.

### Account-evaluated model selection

`chat-models.ts` owns the app catalog and selection validation. The existing MAIN bridge reads
bounded account-evaluated metadata, then the native picker confirms the actual model/effort for
Send. An already selected, account-evaluated exact model/effort pair closes the picker without
visiting unrelated versions; a display caption or denied choice cannot take that path.
A visible option, an English label, a remembered release name or “Upgrade required” is not
entitlement. Do not enumerate every model × effort or create helper tabs to compensate for an
uncertain catalog. Exact family rules live in `shared/chat-models.ts`.

Model-selection diagnostics (#2085) are observation only. `selectModelSettings` retains its boolean
result and three-argument callers; an optional fourth callback reports bounded phase snapshots from
existing reads (no new UI operations). Bootstrap forwards them as optional `modelSelection` on
`command_step` with the telemetry-only `step: model-diagnostic`. The bridge validates the strict
identity/enum-only shape in `shared/model-selection-diagnostic.ts` for the redeemed command owner.
A version of the picker that has no row to open (#2305: ChatGPT's older models sit in an "Older models"
submenu) is skipped, not fatal: `selectModelSettings` and `inspectModelSettings` use the versions they could
read, and name the others in the optional `skippedVersions` of the diagnostic (absent when none) and as the
catalog observation's `error: 'versions_skipped'` beside its models. A model or effort found nowhere while a
version was skipped is refused as `unreadable`, never as absent, and an effort is never rounded then.
With the shared ChatGPT allowance used up the account is forced onto the locked Instant fallback and the
native reasoning control keeps the saved preference instead of `none` (#2571: slug `gpt-instant-fallback`,
effort `none`, native `medium`). `nativeReasoningMatches` excuses only that exact slug on the Instant lane,
and only while the trigger is route-owned; discovery names it as `instantFallback: true` beside its models (a note independent of `error`, so a skipped version's `versions_skipped` reaches the app too)
and a selection reports `lockedFallback: true` in the diagnostic. The bridge logs a confirmed selection with that
mark at info when the resolved effort equals the requested one, and at warning when they differ (a request for `low`
on the fallback resolves to `none`). Everywhere else the native comparison is unchanged: it still runs for the
efforts `none`, `low`, `medium` and `high` on a route-owned reasoning control, and it still does not run for
legacy layouts without that control or for efforts outside those four, which pass without a comparison.
Unreadable reads retain the last observed pair/version. The service worker authorizes reports in
the existing tab queue, but sends telemetry outside it: one HTTP flight and one coalesced successor
per tab. It preserves attempt/final ordering and rechecks document, navigation and connection
ownership before sending; slow diagnostics cannot hold a resume permit or command ACK.
Its reply acknowledges local queuing only; ordinary progress steps retain their app acknowledgement.
Pending phases require execution step `model`; final results may arrive later. Attempt numbers
separate the existing announcement retry, and late pending phases cannot overwrite a final result.
Delayed coarse `model` steps never clear a retained result or its ordering/deduplication state.
Final failure details also travel on `model-unconfirmed`, so RPC reordering cannot lose a
wake/resume fallback's reason. The bridge retains only the latest snapshot in memory and logs
failures, effort substitutions, post-close changes and retry recovery once per result. A command
timeout includes its pending phase. Telemetry never resets `stepAt`, re-arms a deadline or changes
the existing wake/resume continuation policy. Older apps ignore the unknown telemetry step; older
extensions keep the existing coarse progress. Captions, conversation content, React props and
credentials are excluded. The diagnostic snapshot is not restart or Send authority.

The ordinary-composer preference is a separate optional pair, `ui.defaultChatModel` and
`ui.defaultChatReasoning`. `chat-models.ts` applies it only while the selected composer is the
fresh New Chat scope with no per-conversation selection. Once a conversation or accepted opening
input records a model/effort, that exact selection takes precedence. `multiAgent.default*` and
`goal.helper*` continue to own worker and Goal/Loop/Plan helper defaults independently.

Model names and recovery policy checked against native picker metadata on **2026-09-17**; GPT-6 lanes observed on **2026-10-07**:

| Display family / compatible short name | Execution identity / selected effort | Silence refresh |
| --- | --- | --- |
| GPT-6 / 6 | `gpt-6` (Instant: ChatGPT's automatic lane, which decides per answer whether to reason), `gpt-6-thinking` (Medium/High) | 2 minutes, then 1 minute listening |
| GPT-5.6 Sol / GPT-5.6 / 5.6 Sol / Sol | `gpt-5-6`, `gpt-5-6-instant`, `gpt-5-6-thinking`; Instant/Medium/High | 2 minutes, then 1 minute listening after confirmed refresh |
| GPT-5.5 / 5.5 | `gpt-5-5-instant`, `gpt-5-5-thinking`; non-Pro efforts up to High | 2 minutes, then 1 minute listening |
| Any non-Pro family at Extra high / Max / Ultra | selected `xhigh`, `max` or `ultra` effort | 20 minutes (Thinking failed: 2), then 1 minute listening |
| GPT-5.6 Pro / 5.6 Pro; GPT-5.5 Pro / 5.5 Pro | `gpt-5-6-pro`, `gpt-5-5-pro`, or an explicitly selected `pro` effort | 10 minutes |
| GPT-6 Pro / 6 Pro / Astra | `gpt-6-pro`, `gpt-6-astra`; exact Astra identities retain their finish policy | 10 minutes |
| Unobserved / unknown model | No invented model identity | 2 minutes, then 1 minute listening |

The native trigger can omit `GPT-`; the checked account still exposed full `GPT-5.6 Sol`
and `GPT-5.5` family labels. Names/aliases describe compatibility, not account entitlement.
Pro classification uses exact identities or the selected Pro effort, never `High`, a label
substring, or the fact that the account offers Pro. The picker publishes selection changes;
it need not repeat an unchanged selection in every turn-start batch. Recovery uses the recorded
selection for the exact conversation, pins known turn identity, and resolves previously unknown
selection without advancing its last-work timestamp. Unknown timing does not invent normal-model
proof for other features. All continuation paths still require their exact source/MCP/queue proof.

Extra high, Max and Ultra can think for more than ten minutes without changing the page (#786).
The bridge's `deliberate` grant flag widens only the silence window; the grant stays `other`
and inherits no Pro rule. The flag belongs to the turn that armed the grant: a later picker
change cannot rewrite it, while late exact picker evidence for a still-unknown grant widens that
same grant from its existing work timestamp. The content script freezes the generation's first
exact picker reading. Its ten-minute no-progress report waits for such a turn only while the
route, native Stop, this document's section owner and that section's unfinished Fiber turn are
all proven; losing any of them makes the already-expired report due at once.

Direct Chrome selection is observed even with the picker closed. The existing MAIN scan reads
the current native picker state, including September's retained `dropdownContent.props`, then
stamps exact model/effort and document/route for the isolated reader. The older closed-trigger
model/effort join remains supported. The reported `data-codex-intelligence-trigger` and
`data-composer-navigation-target="reasoning"` anchors also require native model-owner proof;
`data-selected-reasoning-effort` supplies a machine effort without reading translated captions.
The alternate shell uses an id-less editable textbox under `form[data-chatgpt-composer]` and
`data-model-picker-view` for its portal. Its evaluated `powerSelections`, current selection and
version options normalize into the same bounded picker snapshot. Mixed-version powers retain
their execution ids rather than merging unrelated models into a synthetic Latest family.
Within one version, lanes under one name with distinct efforts (GPT-6's `gpt-6` Instant and
`gpt-6-thinking` Medium/High) form one family keyed by their shared slug prefix, with each lane
as an alias, so the composer offers Instant, Medium and High together and each effort still
selects its own lane. A colliding effort keeps the lanes apart. A name given by number alone
reads in full (5.6 is GPT-5.6), as in the September picker.
GPT-6's Instant position is ChatGPT's automatic lane, not a fixed model (observed 2026-10-08): the
picker sends `gpt-6` ("chooses how long to think"), and ChatGPT's server answers with `gpt-6` or
switches to `gpt-6-thinking` without an effort, as it judges each request. The account also lists
a fixed `gpt-6-instant` ("immediate answers"), but no picker view offers it and `?model=` does not
select it; the app offers exactly what the native picker offers and never substitutes a hidden slug.
Ambiguous triggers and unrecognized state remain unknown. MAIN helper replacement removes the
previous listener across protocol versions, because the picker/plugin reply protocols are shared.
The matched recorder/MAIN helper version is 22. Shell exchanges are read only under the native
main/thread anchors. Their `entry.turn.items` supply actual user/assistant ids, public text and
per-call completion; DOM slot keys only join those exact items to the current scan. Missing ids
do not become invented messages. Only a completed final item in a successfully completed turn
is proof of a final answer. A completed shell exchange without a final can close only the
exact tool-finished Worker turn described above. Cancellation or an unknown turn status
never acknowledges unfinished tool calls.
Bounds on a long turn limit what is reported, never the turn's own messages (#2157): at most 200 connector
and 200 exec calls and 400 working rows (calls and interim updates share them) are read, and the rest are
left out; the turn's user and final items are always read (up to 5,000 items, above which the turn is not
read), so a turn with 297 calls still ends. A repeated call identity is still refused for the whole turn.
The search-unit reader reads the interim updates inside working groups the same way the shell reader does.
The shell's exact completed final message retains stable identity for handoff capture even
without the classic thought-parent/timestamp tuple. The native terminal item and nonconflicting
conversation must agree; streaming and cancelled items never gain that proof.
The bounded query-cache read supplies the exact local/server conversation pair and request metadata
only for message ids explicitly named by the mounted exchange in its exact conversation cache.
It never follows child links or imports cached prose/completion. Duplicate/conflicting caches
abstain, and an unavailable optional cache leaves mounted messages readable. Typed connector names
accept the provider's exact underscore recipient spelling as well as the original app name.
Before history hydration, a bounded read of published React hook/compiler values can find the
native `renderedConversation`/`renderedTurns` snapshot. Its conversation owner, actual user and
same turn object must match. Only the newest exact turn may add early request metadata from its
explicit current-node parent path back to that user; no guessed child or unselected prose is read.
The DOM's Fiber pointer can name the prior render. Read the committed root's child path and
its current ancestors, including memoized children with old return pointers. Never choose the
newer-looking alternate or mutate React. Path views are bounded and cached only within one
synchronous helper request; unmounted, contradictory and uncommitted branches supply no proof.
Public thought summaries/preambles require unique public typed counterparts and real selected
source message ids. Hidden/raw analysis stays excluded. Preambles retain the existing stable
message identity rules. Missing or contradictory metadata remains unavailable.
Mounted tool items retain an exact invocation/result source relation even when their selected
message list contains only the result. The reader validates the provider call, connector and
tool before taking its invocation metadata. A native `dynamic-tool-call` explicitly naming
`functions.exec` supplies request metadata only, never code or a fabricated result receipt.
Provisional shell exchanges may expose the same live mapping before their client conversation
resolves. Those descriptors carry `requestOwnerRequired`: only a witnessed local Send or an
accepted Resume owner can confirm the request against the concrete route before tool evidence
is published. A native click can request that first scan without an app-managed Send promise;
its exact receipt is consumed after the scan rather than waiting for another page mutation.
Fresh worker/resume binding uses the existing receipt observer immediately, with a 40s ceiling
instead of the former first 500ms poll. Both require the exact submitted user row and route;
composer clear alone cannot acknowledge an unnamed worker. A stamped native row whose frame
is pending or rejected cannot bypass that rejection through its visible text. Cancellation and
document/route changes revoke the wait; no acknowledgement or duplicate Send is invented.
For classic turns, `fiber.js` retains text messages explicitly marked
`is_thinking_preamble_message:true` on assistant/all commentary even when ChatGPT sets
`is_visually_hidden_from_conversation:true` during streaming. This flag describes presentation;
it must not truncate or discard public updates. Other hidden messages, `is_visually_hidden:true`,
analysis, thought payloads and tool routing remain excluded. `test/fiber.test.ts` covers both sides.
Only the latest exchange's running hint describes the composer; unfinished historical exchanges
cannot block a completed current answer. UUID workflow ids and complete root-add stream envelopes
feed the existing request-origin owner. The shell's Markdown editor receives prepared text through
its native literalPaste mark in the same single HTML edit, preserving punctuation and line breaks.
Classic editor insertion is unchanged. Shell prompt presentation requires the current exact
message stamp and the same strict context-frame parser, retaining original recording bytes.
Shell Overwrite uses the existing chronological renderer. Exact native message slots and typed
preamble object relations anchor local tool chunks after the user, while native prose remains
in place. A slot and its inner Markdown expose only one anchor; recycled/unreadable owners lose
their stamps. There is no parallel renderer or upload owner.
The closed snapshot describes only the selected native version's buckets; it is selection
evidence, never a complete catalog. Discovery elects an idle composer, reads the account-evaluated
choices once per enabled native version, and restores the original model/effort before publication.
Busy or drafting pages are never used for discovery. Explicit Refresh may open one separately
owned helper when every existing user page positively reports generation, a protected draft or
attachments, another input operation, or a hidden composer. Missing recorder replies, hydration,
an existing helper or an already spent tab election grant no additional opening. Passive discovery
never opens this helper. Discovery never clears text, including restored helper drafts. A loaded
elected helper wakes the existing maintenance owner; no new poller is added.
Passive selection observation continues during generation and preserves drafts. OS wake is dispatch, not
discovery completion: the IPC request returns pending and the bounded observation deadline owns
the result, so a stalled launch cannot hold Refresh/Send indefinitely.

Successful catalogs retain their observation time and persist across restart. Discovery is a
bounded nonce-scoped operation (120 seconds, at most 20 accepted models). First explicit promotion
of a passive request renews its budget once without replacing the nonce; repeated Refresh clicks
cannot extend it. The same deadline retains the exact browser result route through a slow scan,
instead of discarding its custody after 35 seconds. Bounded waiting reasons never count as model
evidence and preserve the last concrete problem at timeout. A failed refresh leaves
the last successful catalog visibly distinguishable from a fresh observation. Cached metadata
is useful selection UI, not fresh send authorization. Model and reasoning selection must both
be confirmed after relevant native changes; navigation invalidates that confirmation.
Saved worker/helper execution aliases remain exact, including their requested effort: a family's
effort union cannot authorize rewriting an alias into another lane. Selecting a family explicitly
enables its observed effort choices. Display-name matching retains Unicode letters and numbers,
requires a nonempty unique name, and cannot shadow exact provider ids or treat effort captions
as model identities. Localized/spaced native version ids remain navigation metadata; unsupported
execution-id characters use the observed execution slug rather than producing an invalid catalog.
Selection and discovery also await the native picker and its owned dialog closing within the
existing three-second observer bound. Escape targets that picker focus trap; dispatch alone
is not closure. A stuck picker refuses success before strict composer focus/insertion checks.
During that operation only, the native picker menu/dialog has its animation suppressed:
hidden Chrome windows can suspend the exit animation and retain an already-closed focus scope.
Native unmount still proves closure; the temporary style is removed on completion/cancellation.
A retained `closed` menu is reopened through its native trigger before reading selection.
Picker access first waits for native hydration and prepares the owned Chat surface through
the shared DOM adapter, including direct worker startup. A remembered Work surface must not
be mistaken for unavailable Chat models and fail before prompt insertion. Startup failure
reports tell the prime to resolve the cause before requesting a replacement worker.
The existing readiness observer refreshes MAIN ownership proof as the account picker hydrates.
A first empty snapshot must not leave an otherwise ready shell waiting for a stamp that only
another snapshot can create. Cancellation and the same document/draft checks remain required.

Discovery elects an existing visible composer. An explicitly authorized helper may transfer
its still-empty document and opening authority to the first user input, rather than opening a
second tab. Startup's remaining unknown-catalog opening exception is a current gap in §21,
not permission to add more startup openers.

### Browser choice and opening discipline

`browser.ts`, `browser-preferences.ts` and `browser-startup.ts` keep the selected supported
Chromium browser/profile separate from ChatGPT account state. Use the selected browser's
process evidence; a disconnected bridge or sleeping MV3 socket does not prove it is closed.
OS wake launches require positive process absence and coalesce within one absence episode.
The socket is a heartbeat/wake path; HTTP remains command/evidence authority.
Activity wakes (`wakeActivityWork`) reuse the same authenticated `/wake` transport with
`activity` or `activity:<conversationId>` topics: discrete and streaming updates are
microtask-coalesced and rate-limited at a `200 ms` per-target cadence (plus a combined
`200 ms` streaming pump across up to 64 targets), while `onNonExtensionSessionChange`
suppresses self-echo from extension `/events` recordings so concurrent non-extension writes
still wake promptly without echoing browser uploads. For `activity` and
`activity:<conversationId>` wake frames, the service worker unions known and queried tabs
and paces `clf-activity-wake` messages across tabs (6 burst, 1 per `200 ms` steady-state)
within the shared `900 req/min` bridge budget, so `content.js` pulls `/activity` immediately
(or drains one pending wake on pull completion or failure while `pulling` is true) while
HTTP `/activity` remains the sole authority and fallback.

External navigation may hide its destination URL under ChatGPT-only host permissions.
A completed tab absent from a successful ChatGPT URL query can release the departed
conversation only while its original document, epoch and terminal lease still agree.
Loading alone and failed queries are not departure proof; replacement registration wins.
Confirmed user removal or navigation sends a manual departure to the bridge. It suspends
automatic browser recovery, including silence, Goal/queue and compaction pickups. Exact local
tool execution remains visible under its existing activity deadline independently of tab presence.
A start page the extension opened for a new chat's first message (`cos-input` marker, no chat)
closes once `/status` sends `inputOpeningIds` without that id and hands out no entry for it, when the
tab is unpinned, inactive and last used over five minutes ago, and the page answers
`clf-close-cancelled-opening` as untouched. This covers a message that ended where the cancel path's
own close entry never reached (a changed ChatGPT browser, an app restart); an app that sends no
`inputOpeningIds` closes nothing this way. A worker or handoff start page (`clf` marker) closes the
same way once `commandIds` no longer lists its command, as a worker that failed before its first
message left one behind; the page check then compares the `clf` marker.
`/status` also sends `inputSendingIds`: the messages a browser is sending right now (`input.ts`
`inBrowserDelivery`: state `browser`, or a Goal helper's `decision`; never `tool`, which an MCP caller holds). Only these, or an id whose tab this browser is still opening
or preparing (`inputOpenings` stage `opening`/`preparing`; a `ready` tab only kept for it does not
count), hold the extension's self-update as `sending`; a message that only waits in the queue does
not (a blocked chat kept one for hours on 2026-10-28). An app that sends no `inputSendingIds` keeps
the old rule: any id in `inputOpeningIds` holds it. `/extension/update` re-checks at the last moment
and answers `{ ready: false, hold: 'sending' }` while any message is in browser delivery or any claim
is still deciding (past the reload check, e.g. waiting for the send check); once it answers
ready, `/input/claim` from that browser (`x-extension-browser`) hands out nothing for 20 s (checked
again right before the claim takes its message), and the
extension's `deliverDesktopInputs` starts nothing while its reload is pending.
An answering ChatGPT page (`clf-recorder-ping` busy) holds the update as `chat-busy` for at most
30 minutes per offered build (`CHAT_BUSY_UPDATE_AFTER_MS`; the start is kept in `storage.session` as
`extensionUpdateBusySince`, so a worker restart does not reset it). After that the update goes ahead at
a pass where nothing else holds it (no tool call in the app, nothing sent, no command), and
`/extension/update` receives `{ pastBusyChatsMs }` and logs that it updated past an answering page
(2026-10-31: long Goal chats answered almost without a pause and the update waited for hours).
Managed idle/retired/duplicate pruning records a successful removal against the exact tab,
document, navigation epoch and conversation in the existing session-storage snapshot. Its
lifecycle event carries a non-manual departure through the close outbox; it does not create
recovery authority. Main still requires eligible outstanding work. Failed removals and unknown
origins remain conservative, and a later manual close supersedes a pending automatic departure.
The same non-manual departure covers a chat leaving the exact document the extension borrowed
for a new chat (#1180), or whose page reported ChatGPT's "could not be loaded" surface
(`load_failure`, sent at most every 30 s while it shows): its Retry may take the tab to the home
page without anyone deciding to close the chat (#1086). Both records (`tabReuses`) are spent on first
use and trusted for two minutes.
An unexpected lost/discarded page retains its existing recovery contract. A newer observation
of the exact departed page clears the dismissal; unresolved work reuses its last exact MCP
timestamp and normal deadline. A tab close never fabricates provider completion.

Several browsers can run the extension against one app. Each sends a random
`x-extension-browser` id; its `/status` pass reports the chats it has open, and a browser that
reported a chat and is still polling (60 s) holds it. Work for an existing chat — a queued
input, a repair, a Compact & Resume replacement with no page waiting — goes only to a browser
holding that chat. A browser handed work for a chat it lacks opens the chat itself, so a second
copy would otherwise run that work. A chat open nowhere, like a brand-new chat, goes to the
first browser it is handed to while that browser polls. Requests without an id are not told apart.
If an elected new-chat tab is absent from a successful all-tab scan, with no surviving input
marker, the extension reports `/input/opening-unavailable` without reopening by itself. Only the
browser holding that opening may report it. For an unbound desktop opening still queued with no
owner, offer, Send authorization or receipt (nothing reached any page), main (`lostBrowserOpening`)
answers `{ ok: true, reopen: true }` twice (`openingReopens`, logged): the extension then forgets that
election and its next pass opens a fresh tab. A repeat report of the same lost tab (`openingReopenedTab`: `<browser>:<tab>`, since tab ids are per browser session) gets the same grant without spending another. The third different report fails the opening as before. The existing delivery notice offers
review in the composer; only an explicit Send creates a new input in the same reserved session.
Claimed or ambiguous sends retain their custody and cannot be retried through this report.

"Open in ChatGPT" on a chat row is shown by the extension, not the OS: the OS hands a URL to
whichever browser window last had focus, which can be a browser without the extension or one
signed in to another account. An extension whose `/status` body says `canReveal: true` receives
the chat in `reveals`, under the same holding rule, and focuses its tab or opens it (restoring a
minimized window). When no such extension is connected, or none takes it within 4 s, the request
is withdrawn and the app opens the URL through the OS as before.

Selecting a chat in the app (`sessions:followTab`, preload `followSessionTab`) with Background
chats on hands its conversation to the same extensions as `follow`: only the newest selection,
only to a browser that already has the chat open, and it lapses after 10 s. The extension makes
that tab the selected one in its Background chats window. That never focuses the window, opens a
tab or touches the user's own windows (#1249). With `backgroundPlacement: 'group'` the app sends no
follow and the extension ignores one (#128).
New desktop chats keep one in-memory pending selection while awaiting their first catalog/project-history
binding. The 10 s acceptance window starts at that binding (or selection if already bound), is logged,
and is never renewed by retries or later observations. A false `sessions:followTab` reply keeps it pending
for later catalog/bridge updates within that window; no state is saved or restored and no timer is added.
Every selection clears older follows before lookup; `{ id: null }`, New Chat and deletion cancel them.

Core's `save_image` (created only with the create-files permission) saves the original file of an
image ChatGPT generated in the calling chat (#889); the recording keeps only a preview. The call's
chat comes from request correlation (waiting up to 20 s), never from the model. Without one the
refusal names the Core that answered (`connectorName`), since another computer's chat may have
called it (#1097). The image is the
latest recorded finished `native_image` of that chat's session, or the `nth` one counting back
(`nth` 2 is the one before). It is a number on purpose: ChatGPT filled a string argument with the
picture's `file_…` id and then failed the call internally before it reached the app (2026-10-05). The destination resolves like any write
(`allowMissing`), must not exist, and gets the image's own extension when it has none; a named
extension of another format is refused. An extension whose `/status` body says
`canExportImages: true` receives pending exports in `imageExports: [{ nonce, conversationId,
messageId, assetId }]` (never the destination). The worker hands each nonce once to the tab
showing that chat (`clf-image-export`); the page fetches exactly the same-origin URL or page blob
its fiber-stamped `<img>` already loaded and answers `{ data: base64 }` or `{ error }`
(`not_open`, `not_rendered`, `fetch_failed`, `not_image`, `too_large`). The worker posts
`{ nonce, data }` or `{ nonce, error }` to `POST /image-export` (body limit sized for 25 MB). The
app requires a decodable PNG, JPEG or WebP of at most 25 MB, writes a `.part` file beside the
destination and hard-links it into place, so an existing name is never replaced, and answers the
tool within 60 s. No URL, cookie or credential leaves the page.

In tab-group mode (#128) the extension keeps the group's id in `chrome.storage.session`
(`chatBackgroundGroup`) and mirrors it to local storage (`chatBackgroundGroupMirror`); a mirrored id is
trusted only while the group still carries the title "Chat On Steroids", and `onStartup` drops the
mirror. After a browser restart only an exactly titled group in a normal window whose every tab the
app owns is adopted again. Group mode's reconcile never moves or regroups tabs. Only a group the app
just created is collapsed, and every grouped tab is created inactive. A group that vanishes during
placement is retried once, then the tab moves to the minimized window. When the last app tab closes,
Chrome deletes the group and its auto-saved copy. Browsers without `chrome.tabGroups` use the window.
Chrome freezes a collapsed group's tabs within seconds (2 of 7 sends stalled on Chrome 154), so every
page in the app's group holds a Web Lock (`chat-on-steroids-keep-awake-<random>`), which Chrome's
freezing rules exempt: `register_document` answers `keepAwake`, and `clf-keep-awake { on }` from
the maintenance pass and the `groupId` change event turns it on or off per document (told state in
session storage `keepAwakeTabs`). A grouped page frozen before it could take the lock gets the group
expanded; once all hold their locks the worker collapses it again unless the active tab is in it.

Browser-only preferences suppress automatic opening as defined by their owner. Background
operations reuse a suitable existing window unchanged. If a new background window is actually
authorized, its shared layout policy bounds it to 45% of the work area and 800×600, then
minimizes it. User-selected foreground actions retain their own intent. Window geometry,
process absence, tab election and provider hydration are different decisions.

### Overwrite and recovery presentation

Overwrite preserves native ChatGPT answer DOM, Markdown, code, citations and action controls.
The app inserts companion activity beside it. Hide native tool/result rows only with complete
exact proof that the replacement covers them. Missing attribution must leave usable native results.
Recovery status is one mutable chronological row even with Overwrite disabled, not a second
toast/history stream. Reused React nodes need strong message identity; request id, text and
position alone can span revisions. Update scoped sections instead of repainting the transcript
or scanning every historical message on each tool delta.

Canonical app activity owns companion tool rows. Native authored-message identity proves their
response and intervening prose boundaries; missing provider tool captions do not veto an otherwise
proven local call. Only exact answered local-connector blocks covered by the replacement are hidden.
Rehydrated direct tool calls may expose a result-only `tool/api_tool.call_tool` message with no
request parent. Its exact provider UUID, request id and supported `invoked_resource` metadata
are accepted without reading result bytes or inventing a parent. A response request id can cover
multiple calls: suppression requires mounted coverage for every completed native call of that
request/function, and never spends one local row to hide a second still-unrecorded invocation.
Parent tool disclosures keep their children in ascending chronological order. Each child remains
individually named and expandable; public prose divides groups and preserves its native owner.
An intermediate paint after React replaces a whole section retains its detached disclosure
state for the existing replacement grace. Only exact call/message proof may reclaim that record;
expiry or Overwrite Off retires it. Disconnection alone cannot erase user expansion before the
replacement's Fiber identity arrives.
Foreign tools, native live prose, media and action controls remain native. When an exact completed
closed Worked fold has one exact final outside it and no mounted interim prose, the companion stream
projects recorded public interim text and local calls in canonical order before that final.
Expanding restores native public prose and repartitions only the local calls, without duplicating
interim or final text. Overwrite hides exact React-typed thought-notification rows in the current
native response, whether its fold is open, clipped or closed. This display preference also applies
before local calls are recorded, attributed or mounted; it grants no ownership of those calls.
The notification needs no recorded or projected copy. Closed-fold reconstruction
omits `page_tool` status rows too; recording and working-activity evidence remain unchanged.
Caption text is not identity. Loss of current native scan proof, Overwrite Off or navigation
restores native rows. Plain noninteractive status captions in the same current native response
are also hidden when typed thought metadata is absent.
Typed notification identity exists before its caption: empty icon/layout rows are also
presentation-only. A live accepted Fiber snapshot repaints before journal writes can yield;
idle history keeps its existing coalesced paint boundary. While MAIN is restamping a pending
scan, preserve the previous presentation until its reply rather than treating mixed stamps as
proof loss. Overwrite Off still restores immediately. No extra observer or timer owns this.
This narrow display-only rule never hides result disclosures, links, authored prose or controls
beside the caption. It does not create tool identity or activity evidence. Redundant `prime` badges
are omitted from companion rows; worker attribution and durable ownership remain unchanged.
Native web/image/download/code/result UI and response
actions remain protected. Empty lifecycle groups leave no root or margin. The existing DOM coalescer
refreshes presentation anchors without waiting for the idle activity poll or granting turn/recovery authority.

Opening a local tool disclosure reads one recorded call through paired `/activity/detail` using
conversation, call id and canonical revision. Ordinary polling stays metadata-only. The store
reads only already-hydrated activity under its session queue, rechecking current binding; it never
opens another history, scans disk or resolves overflow assets. The bridge returns bounded stored
redacted argument/result previews with binary payloads omitted and truthful process outcomes.
Document, route and navigation epoch are checked around transport; a late response can only
populate the currently connected disclosure for that same call/revision. A bounded document cache
preserves open details across repaint and invalidates revised calls.

## 14. Bridge, durable browser commands and recovery

Overview of every recovery path (trigger, clock, budget, owner, interactions): `docs/recovery-inventory.md`. Keep it in step when a path, clock or budget changes.

### Shared Continue, Goal and Loop recovery (2026-09-17)

One decision boundary chooses the next automatic work: an unfinished response uses frozen
Continue text without a decision helper; a canonical final uses enabled Goal/Loop. Stop/Send
controls and bare `turn_end` are not completion evidence. An exact native assistant terminal
identity is completion evidence even when its text is empty (for example, image-only output).
Images alone, intermediate media and empty nonterminal messages are not finals.

`ui.autoContinue` defaults On (explicit Off survives; malformed-config recovery is Off).
Its switch controls ordinary chats; enabled Goal/Loop also uses the shared recovery. Helpers
and workers retain their separate lifecycle. Silence intervention requires an exactly attributed
local MCP call in the current source turn, including at refresh and restored-ticket admission.
Observing a website chat, native searches and earlier-turn calls do not grant that permission.
An eligible turn's actual-work silence earns one initial reload:
two minutes normally/unknown, ten for proven Pro, twenty for non-Pro Extra high/Max/Ultra;
Thinking failed shortens Pro to five and Extra high/Max/Ultra to two.
These deadlines use the last real work, not the failure observation or its replay. After confirmed
reload, idle permits Continue immediately if the same question still lacks a final. Native busy
gets one additional minute (Pro: five), measured from the confirmed browser action. A slow reload
does not shorten that listening interval; a repeated ACK or failure cannot restart it. A final found after reload cancels
Continue and makes the normal Goal/Loop decision eligible instead.

A final whose native composer remains busy uses the same one/five-minute wait, stored in its
existing Goal reply ledger. The exact final is checked before its one durable Stop claim and
again in the native page. Unfinished Continue keeps its Stop claim in the existing outbox.
Both use the same native Stop/idle helper, then send on that document. There is **no immediate
reload after Stop**. Undelivered Continue, queued input and Goal/Loop decisions share one
pickup projection and its reload schedule (`browserPickupDelay` in `shared/recovery.ts`): three
quick reloads after 2, 5 and 10 minutes, then slow retries after 15, 30 and every 60 minutes, at most
`BROWSER_PICKUP_ATTEMPT_LIMIT` (24) in all. The attempt count, the first stop time and the next deadline
are stored with the exact Goal reply or queued input, so an app restart neither resets nor ends them.
After the third uncollected reload the composer shows a persistent stop status (the person can
Continue in one click) and the bridge warns once that it `keeps trying every 15 to 60 minutes`; slow
reloads log `— reload <n> (slow retry)`. None runs inside a history limit. A queue item can still be
sent manually; reactivating the same Goal reply does not refund its attempts. The twelve-hour source
lifetime bounds the slow retries too (2026-10-31: a chat must not stop for good while it is unfinished). Page activity that
pushes a retry out is saved with its owners (queued input and Goal reply), so a restart keeps the later
deadline. A stop with no retry left (24 reloads, or 12 hours) carries `exhausted` and reads "Recovery
stopped" instead of "Recovery slowed".
When the quick reloads run out, the chat also gets a stop notice ("Recovery slowed", desktop and, under
its rules, the phone). The notice row offers one click (`sessions:pickupNow` → `pickupNow` in bridge.ts):
**Continue now** for a waiting automatic Continue (sent at once as an ordinary message through
`continueAsOrdinaryMessage`, with all its checks), **Try now** for a queued message or Goal/Loop step (its
next try runs at once and counts as a reload). The click names the stopped step it was shown for
(`next` and its stop time, the row's `deadline`); a different step now waiting is refused (`changed`), never
acted on in its name. The reply says only what really started: `queued` (the Continue is a queued ordinary
message, not yet delivered) or `retrying` (this chat's reload was queued, read from `inspectOwedPickups`'
`focus`); otherwise a refusal code (`no-chat`, `history-limit`, `nothing-waiting`, `changed`, `not-sent`,
`not-started`) that the renderer words with fixed, translated texts, and only while the same chat is still
selected. An exhausted stop offers only Continue now, for a waiting Continue; nothing is left to try again.
Every click and refusal is logged. Two exceptions keep a chat from stopping while it
is unfinished (2026-10-31): a queued input the app itself does not offer (`queuedInputOfferBlocker`
names the gate) spends no reload, and the bridge logs `next automation/input step in <chat> is not
offered to the page — <gate>; no reload is spent on it` once per chat, input and gate; and an
automatic Continue (`recovery`) still queued 10 minutes after its boundary (`RECOVERY_ORDINARY_AFTER_MS`)
with a reload spent, a stop, or an offer gate becomes an ordinary message once
(`continueAsOrdinaryMessage`: `recovery`, `silenceBoundary` and `pickupRecovery` removed, mode `auto`,
`continuedFrom: 'recovery'` so `automaticSendKind` still names it `continue` and the send check asks; its 10 minutes
count from its own boundary, not a pickup it shares; a refusal is logged once per chat, input and reason;
`continuesQuestionId` keeps its question, and claim, Send authorization and the expiry sweep withdraw it as
"Automatic Continue cancelled: …" once another user message or the complete answer arrives),
only while the chat's latest recorded question is still the one it continues, no turn is open, the
chat is not blocked or closed and no tool call runs; it is logged `input <id>: no page took the
automatic Continue (<why>); sending it as an ordinary message …`. The session list carries stopped chats as
`recoveryStopped` (the same `pickup-stopped` predicate); a queued input's stop pushes
`session:changed` with its outbox write, a Goal reply's stop pushes from the pickup sweep as soon as
it is recorded (before, and whether or not, its last reload is queued), and a
user acting on it (sending or cancelling the input; a newer question over a Goal reply) clears it. Native-busy polls do not postpone that schedule. A silence episode retiring
cannot delete a new pickup repair belonging to its durable ticket.

Continue text, source question/work, busy deadline and exclusive send custody live in the
outbox. One combination of ten Continue phrases and ten notices is frozen once; notices ask
to inspect existing work before repeating it. With `ui.customContinue` (the Continue prompt in
Settings › Goal & Loop) the person's text takes the phrase's place; the notice stays.
One of eleven playful asides (marked to be ignored)
is added only with `ui.playfulContinue` (Settings › General, off by default): they have no
technical role, since receipts use ChatGPT's message ids. Unsent eligible tickets survive restart. A never-authorized lost or failed
browser preparation releases the same ticket, without replaying a possibly consumed Stop.
Authorized ambiguous sends retain their exact receipt custody and are never automatically
resent. Native user Stop stays distinct from automation Stop. New work, final, question/input,
changed binding, block or compaction revokes obsolete recovery. Running or settling tools hold
Stop/Send admission without cancelling the frozen ticket: an unassigned call can belong to
another chat. Recheck that temporary hold across asynchronous validation; recorded work in
the source chat still retires its obsolete ticket. Turning ordinary
Continue off revokes it only if neither Goal nor Loop independently enables recovery. Drafts,
attachments and exact document/epoch are checked before Stop and Send. Countdown presentation
projects the existing waiting/pickup deadline; it owns no timer or delivery authority.
If an ordinary queued Send moves to another chat during the authorization write, the same
durable row gets a fresh pickup minute. Its optional rebindPickupAt is null until the first
pickup pass after the fallback write, and then checkpoints that pass's time without blocking
the offer. A restart before the checkpoint gets a fresh minute. Keep its ID, createdAt, dueAt
and queue position. Scheduled rows instead reset their eligible pickup time and start
counting when offered again. A restart with only the authorization on disk retains ambiguous
receipt custody; without the durable fallback it cannot prove the old page did not Send.

The recorder classifies new native tool/thinking-headline identities and real interim text as
the same working activity for every model. That activity renews the shared deadline and retires
obsolete repair authority before awaiting outbox cancellation. A generic busy label, errors,
unchanged rows, provider identity/HTML/time enrichment and same-item label revisions do not renew it.
An adopted document's first Fiber transcript is a history baseline; subsequent new work is
compared using the existing retained snapshot and stable message identities. Canonical `seq`
remains a delivery cursor; `contentSeq`/origin tracks actual work. Explicit historical backfill
has no new work stamp. Recent-work reads cannot let a late old-row revision hide newer work.
An existing user message reserialized after reload keeps its work stamp unless the recorder
observed it as newly authored. Its text and history cursor still update. A different user
message identity remains new work. Historical text changes cannot cancel a pending Continue
or consume its Stop deadline. The outbox retains the actual cancellation reason and logs
the committed transition once; a cancelled card is not a delivery receipt.

The existing repair's stable `progressId` is the Continue episode identity stored on its outbox
row. Rehydration, cancellation and canonical revisions cannot mint a replacement for that same
episode. Genuine resumed work must earn a fresh full silence window. Browser preparation alone
does not consume the source. Authored queued input spends completion at authorization; Continue
keeps the source exclusive until its native receipt, because a late final can still veto its
click. The exact document's known pre-Send withdrawal retires that Continue without spending
the final's Goal/Loop obligation. The failed attempt retains its spent authorization and cannot
be resent or receive an ACK. A generic timeout or missing receipt cannot grant this exception.
Stop and Send permission are checked again after their durable claim writes. A stale result
does not issue permission and cannot replay the spent claim. Native page checks fence the
same question, turn, work revision and document immediately before the actual input.
A pre-Send withdrawal reports which fence ended it (`left-chat`, `stop-requested`,
`new-user-message`, `turn-changed`, `turn-progressed`, `page-final`, `page-unreadable`,
`journal-pending`, `app-refused` or `lease-lost`), so the log can tell a moving page from a lost claim.

After the computer sleeps (or the process is stopped), every activity deadline is already past.
`noteRecoverySweepTick` runs on each tick of the 30-second sweep timer; a tick more than two minutes
after the previous one gives every working chat a fresh `WAKE_GRACE_MS` (90 s) deadline, so pages can
reconnect and report before silence recovery reloads anything. It grants no activity and changes no
other recovery clock.

Continue also refreshes the current native assistant response before recovery Stop and
before and after asynchronous Send authorization. Its exact final message vetoes Continue
even when the browser journal has not reached the app or a stale Stop control remains.
A final from before the latest native question cannot veto recovery of that newer question.

A trusted native Stop click immediately blocks automatic page input, without emitting a terminal
observation while native generation continues. Authorized app Stop records the same local intent
before its programmatic click; unrelated synthetic clicks are not human actions. Native idleness
can then record a stopped page view, while a canonical final retains its stronger outcome.
Exact app-correlated work started after Stop can withdraw the local veto only for the same active
turn, with no pending app Stop or canonical final. Old results, foreign turns and finish-only
calls cannot do so. Browser recovery still requires the main process's exact current authority.
The page that ended the turn as stopped follows it again when the recorder reopens it, also when
the live projection names no active turn but the feed holds that page's own stopped end beside
the recorded turn; each reopening is followed once. Such a turn keeps the user's Stop: native
idleness without a canonical final ends it as stopped again, and an app Stop for it while the
page is idle is answered by that end instead of a click. The timeline keeps the app's Stop note
where Stop was asked and closes the turn with a stopped line at the stopped end that is still the
turn's last lifecycle boundary, so a reopening moves that line after the late work.
Neither a click receipt nor a page-local stopped outcome claims provider-side cancellation.
An already-earned MCP activity window remains visible through a stopped page observation:
ten minutes for Pro, three otherwise. That retained display grants no input or reload while
the source remains stopped. A fresh same-request call can reopen it; an old result cannot
extend its deadline. A real canonical final or successful finish report consumes the grant.

**Intent:** deliver one authorized operation to one exact document, survive transport loss,
and revive only work that remains owed. The bridge never grants arbitrary local tools.

`bridge.ts` owns the paired loopback HTTP boundary on 8765–8769, with Auto's fallback ranges 18765–18769 and 38765–38769; tests use isolated ports.
`shared/browser-bridge.ts` defines the supported Settings range; `bridge-ports.ts` resolves the
saved `ui.browserBridgePort` at startup or reconfiguration. Auto tries the established order;
a fixed choice binds exactly that port. Effective `CLF_BRIDGE_PORTS` retains precedence, including
test port 0; the same resolver supplies the UI override indicator and main rejects explicit edits.
The serialized config transaction validates before entering the existing bridge lifecycle queue.
It binds a gated replacement while the old listener serves, persists config, then activates the
replacement. Bind/write failure releases the reservation and preserves the old config and runtime.
Auto counts the current listener as available at its normal position. A successful switch preserves
commands/receipts and pairing, resets browser-control/presence, replaces the wake socket, and
drains the old listener without holding the config queue. Shutdown fences preparation/publication.
An unavailable saved port keeps the app running, retains the choice, and reports the startup error
in Setup; there is no fixed-port fallback, retry button or new retry timer. Settings restores a
rejected focused selection; unchanged queued snapshots retain their base for three-way merging.
Silent `/pair` provisioning replaces the retired six-digit flow. Validate allowed extension
origin, bearer, payload bounds and operation identity. The wake socket only prompts maintenance.
Automatic provisioning requests `reuse: true` to join the current credential generation across
browser profiles. Legacy pairing and explicit reconnect still rotate credentials. Pair writes
serialize with Disconnect, whose epoch rejects an older in-flight provisioning result.
The extension popup's Advanced section has no Disconnect action. Its existing Connect action
still recovers a deliberately disconnected installation; stored revocation remains authoritative.
Status, event upload, activity, claims, receipts and bounded attachment chunks have distinct
contracts; a successful status read is not proof that a browser action happened.

### Commands and receipts

The four command kinds are **worker, resume, revive and stop**. A command progresses from
durable intent to an exact tab/document lease, page execution, durable receipt and retirement.
`DurableCommandRecord` restores valid owner + `claimedAt`; it is not merely an unowned queue.
Command token, document id, navigation epoch, lease and underlying operation must all agree.

Opening authority is spent at handout, before asynchronous tab creation/hydration. An elected
tab that is loading, temporarily unreachable or user-closed does not authorize another opening.
Extension elections/opening checkpoints survive suspension; deferred command ACK custody also
survives browser restart. Persist receipt intent before removing the queue entry, and clear it
only after the app acknowledges it. A lost receipt must not repeat a potentially sent message.
The existing extension discard-custody record retains a created worker/resume tab's command id
through its first conversation promotion. App `/status` publishes live command ids from the
command ledger; retirement, foreign navigation or the 30-minute protection ceiling releases that
temporary protection. Normal conversation policy can take over. The record survives MV3 suspension
and protects foreground as well as background placement; it grants no new opening or Send.

Revival first queries/elects exact existing tabs. Query failure is unknown state, not an empty
tab list. An existing but not yet usable exact tab blocks replacement. Resume destination
election additionally obeys the continuation WAL (§15). `browserTabPolicy()` derives idle
eligibility from existing app ownership, settled turns or sleeping workers, work timestamps
and pending input/automation/continuation protection. Page presence never resets that clock.
After two quiet minutes an eligible ordinary/prime/sleeping-worker page can be used by the
existing New Chat input election; personal and dedicated decision chats are not candidates.
After five quiet minutes an unused app-owned page can close. Its durable history, worker
report and revival identity survive. The extension keeps selected pages and pages accessed
within the same five-minute close window, using Chrome's tab-local `lastAccessed` without
changing model-work or reuse clocks. Idle cleanup rechecks pins/selection/recent access/navigation
before and after the page proof and refuses unread journals,
drafts, attachments or generation. Explicit terminal cleanup retains its two-minute grace;
superseded sources and duplicate documents keep their existing retirement rules.

An abandoned managed tab must **close**, not remain parked on an empty `chatgpt.com` page.
If New Chat reuse fails before Send and opens its one allowed replacement, that same operation
retires the now-empty source using its original document, exact navigation epoch and fresh
no-draft/no-work proof. Preserve pins, personal home pages and intervening navigation or input.
Worker completion never authorizes deleting its durable history or revival identity. The three
empty tabs reported on 2026-09-13 were already user-closed; the proven reuse leak and its
regressions do not establish those tabs' original cause or live validation of the fix.

### Recovery policy

`tabRecoveryWanted()` means **active Goal/Loop OR the user's recoverAgentTabs switch**. It gates
silence/no-tab recovery for workers, primes and ordinary chats. Reload repair for exact errors,
Unattributed incidents and compaction has its own evidence. A no-tab repair only gives the chat a
tab: if the browser finds one by the time it acts (often the tab a worker wake just opened) that is
still loading or answers `clf-page-status`, it reports `repairAction=present` and never reloads it,
which used to cut a wake off mid-send (#864). Only a silent tab is reloaded. “Recover agents” is not blanket
permission to reopen the session list. A plain historical chat with no current work is unprotected.
A bare open turn counts as current work for a closed tab and for automatic compaction for one hour
after its start (`OPEN_TURN_RECOVERY_MS`, `liveTurnIsCurrent`); activity in the silence window counts
however old the turn is. A turn left open by a page that went away days ago must not reopen its tab
or file a compaction on a brief visit.
An explicit `/closed` departure with `manual: true` persists `browserRecoveryDismissedAt` in the
existing session metadata and withdraws every unexecuted browser repair. It revokes synthetic
silence inputs while retaining authored input, continuation tickets, exact request ownership
and confirmed repair receipts. Exact running or newly started MCP work remains visible until
its normal activity deadline, but cannot wake workers, clear departure or grant browser recovery.
All automatic error/no-tab/stalled/attribution, silence, Goal/queue and compaction pickups remain
suspended until a real page return. This is local departure, not a fabricated provider turn end.
MCP results, broker reports, generic session reattachment and old page reads cannot clear the
departure marker. A newer native page poll can; Compact & Resume clears it only when committing
the successor frontend. The session queue rechecks the expected conversation so closing source A
cannot pause successor B. `endedAt` describes browser presence, not the Active/generating verdict.
The outbox also withholds previously accepted input from browser offers, claims and final Send
authorization while dismissed. Authored rows remain queued. A newly authored explicit immediate
send may open its target; merely waiting on old input cannot. After an observed return, an offer
may transfer from a departed elected tab to an already-existing exact-chat tab. Its opening
authority remains spent, and durable Send custody still prevents duplicates.
Legacy close reports without this flag retain their existing missing-tab recovery contract.
The countdown, silence scheduler and final browser claim share a source boundary that excludes
app-delivered corrections carrying an `inputId` and that source's exact turn id. A new question,
foreign-turn input or Stop still supersedes the old source. Canonical revisions use authored
order; a replay cannot buy or revoke recovery. Invalid sources are retired before queuing so a
rejected handout cannot become an endless queue/delete loop.
Continue's native question identity and the per-question error budget exclude those same injected
corrections. Their app-only message IDs cannot replace the user's actual ChatGPT question.
Chrome can still suspend an app-used background tab two ways: Memory Saver *discards* the document
(the shell keeps its URL and answers tab queries) and Energy Saver *freezes* its timers.
`autoDiscardable` protects only against discarding; no extension API exempts a tab from freezing.
The extension reports discarded/frozen shells in `stalledConversations`, and the bridge answers
each report with the missing-tab decision minus the close side effects — same recovery policy, one
bounded reload of the exact tab under the shared cooldown, retired by its first real activity. A
deferred worker revival likewise reloads a discarded exact tab rather than reading its dead page
as proof the tab is still there. An idle chat with nothing owed is deliberately left asleep.
Provider access-limit notices preserve only an active Goal/Loop's existing exact session/turn
recovery grant. They neither renew its deadline nor discard a pending/spent repair or postpone
Goal pickup. Genuine new work in the same batch keeps its ordinary rearming authority, and an
accepted terminal boundary still retires its pending repair, including after handout. A chat
whose unfinished work the user wants continued (`recoveryInputAllowed`) keeps its existing grant too,
deferred past the limit: the history Retry-After, or `ACCESS_LIMIT_HOLD_MS` (5 min) without one. Retiring
it left a turn that dropped into a limit stopped for good (2026-10-12). No reload happens while the
limit holds, and no new grant comes from a dialog.

| Trigger | Required meaning |
| --- | --- |
| Missing tab | Current non-retired binding plus still-owed/live work and recovery policy; ordinary chats need recorded tool work, workers use broker attachment state. |
| Stalled tab | Extension-reported discarded/frozen shell; the missing-tab decision minus close side effects, under the shared reload cooldown. |
| Page silence | Exactly attributed local MCP in the current source turn plus the model-specific shared silence deadline; native progress renews it but does not grant initial intervention authority. |
| Assistant error | Exact turn/error, per-turn retry budget and cooldown; repair the broken page without fabricating a new task. |
| Unattributed | A separate unresolved incident after attribution has landed; re-observe suspects, never assign ownership by proximity. |
| Queue / Goal watch | One qualified waiting episode for the visible next input or eligible Goal source; the shared three-reload 2/5/10-minute pickup schedule follows its initial silence/busy wait, then stops visibly with its durable obligation retained. |
| Compaction pickup | A durable continuation ticket whose current transport phase allows that pickup. |

An automatic handoff's opened chat holds its attempt for up to 15 minutes, but a page that reports
a step before typing (`composer`, `model`, `composer-after-model`) and then nothing for 3 minutes
releases it early. The ticket stays; its send was never attempted, so the next pickup opens a fresh chat.

Unattributed recovery keeps a bounded incident per exact unresolved request id, with one
shared timer. At the first filed unattributed call it freezes the chats then shown Active,
using the same shared activity predicate as the renderer. One candidate is eligible after 15 seconds;
multiple candidates get a fixed one-minute window. The second and final attempt is due five
minutes after that incident began, only if new unattributed work on that same request started
after the first browser attempt and the request remains unresolved. Another request cannot
renew this budget. Headerless activity cannot prove the same request and gets no second attempt.
Exactly attributed current-owner MCP calls remove their chat from the original cohort, including
one already recorded in the chat's frozen turn when the incident opens: that chat has shown its
join works, so an unknown call is not its own. Exact correlation resolves the matching request. The cohort survives activity-label expiry, but never
Stop, block, a completed/replaced turn, session rebind or supersession. Later active chats do not
join it. These deadlines follow the recorder's separate 20-second request-id grace.
Attribution repair handouts retain their token after an absent acknowledgement. The extension
claims the server-held attempt after its tab scan and immediately before its browser action;
late attribution or lost owner authority denies that claim. A reload receipt proves the action,
not that attribution recovered. Other repair reasons retain their own delivery policy.
Silence, missing-tab, stalled-tab and queued/Goal repairs also use that exact pre-action claim. Unclaimed
offers retain one token; a claimed action is not reissued merely because its ACK is absent.
When an unclaimed repair exhausts its offers the chat is marked page-less, the session gets its timeline note
and the user gets one notification through the stuck-chat notifier, once per episode; a page that asks for
its chat again lifts the verdict. A Goal or Loop chat (`goalActiveFor`, so never a worker; not blocked, no
Stop, not "browser only") is first shown once per episode by a connected browser that can show chats
(`showUnclaimedChatOnce`, the extension's reveal), with a timeline note and a log line, and its offers start
over (user, 2026-11-02). Without such a browser nothing could be shown, so it gets the verdict as before.
Taking the chat is not showing it: a browser whose tab or window step fails posts `/reveal/failed`
(`unclaimedChatShowFailed`), and that chat may be shown once more when its offers run out. A report
counts only within 60 s of the show; a second failed show leaves the page-less verdict.
Only offers no page asked for count toward that budget (#1922): a `/repairs/claim` for the offered token
that is refused (not current, another chat's events still being saved, replaced) proves a page: for
2 minutes after it no offer counts (`CLAIM_ASKED_FRESH_MS`, whichever browser polls), nor does any offer to a
browser that may not claim (`takesWork` false), and the bridge logs `refused the <reason> repair claim for <chat>: <why>`
once a minute per chat and reason. The observation-write gate stays global: one chat's events can
commit another's identity (a Compact & resume successor) and so revoke its handout.
A responsive page flushes native progress and Stop before the main claim, then rechecks its
captured work/question/document after the claim. An explicit veto or navigation prevents the
browser action. An unresponsive page supplies no new proof; the original main-process grant
still requires independent validation. These checks use existing RPC and repair owners.
A veto names its reason (`why`: page-changed, stop-requested, tool-running, sending, page-busy,
compaction, draft, changed). The extension reports it with `/status?repairHeld=<token>&why=`, which
hands nothing out and changes no repair; the app logs each token and reason once (#820).
A claimed repair that the second check or the tab stops reports `why=changed&detail=` (#1086):
`changed-turn`, `changed-question`, `changed-progress[:<source>]` (the source that last moved
`turnProgressRevision`: adopted, sent, page-call, page-step, page-text, tool-resumed, or `app-<kind>`
for app activity), `first-unanswered`, `navigating`, `other-chat`, `new-document`, `woke-up`, or the
second check's own hold reason. The app logs it in words and drops values it does not know.
The maintenance projection must retain each repair's reason. Compaction uses the same two
document checks in draft-only mode: its exact ticket can recover its busy source, but an unsent
text/attachment draft or a new user question vetoes the reload. Suspended shells are checked
again after the main claim so a newly resumed or replaced document is not reloaded.
Page-model helper health is diagnostic only: unknown until a scan/definitive repair result,
empty may mean loading, and neither creates a reload grant. An absent/empty state must persist
for fifteen seconds before it is logged; recovery is logged only after an announced degradation.
Ninety seconds without a report, or a clock moving behind the last observation, restarts that
grace. Elapsed time without a page report is not continued evidence of degradation.
On-demand helper repair refreshes the DOM adapter, MAIN reader and matching isolated recorder
through the existing restoration path, pinned to the requesting Chrome document. The recorder's
version guard retains an equal healthy instance. Repairing only MAIN can strand a cached recorder
on an older protocol after unpacked-extension edits; no new page reload or timer is authorized.
First sightings and announced states share one bounded map, reset with the bridge. Repeated no-tab/stalled refusals
are logged once per chat/cause/minute; handout logs and confirmed browser-action logs remain distinct.
Assistant-error repairs retain their three-minute cooldown. Attribution, silence, Goal,
compaction and no-tab follow their own eligibility and schedules.
Marked continuation outcomes use a bounded per-chat/token/outcome diagnostic set. Replayed
markers do not repeat the same notice, and commitment is logged only after actual settlement.
Neither these notices nor page-helper observations grant a browser action.
Recoverable notice equality ignores a trailing native Retry button label while retaining the
original recorded error text. Canonical-question ownership still separates genuinely new work.
`stream_gone` and a recoverable DOM notice for the same canonical question coalesce without
comparing provider wording; the first recorded notice retains its text/reason. The bridge
rechecks H2's exact currently open recorded turn and absence of a final before granting the
existing `assistant-error` episode, whose key is the authored question, independent of text.
`clf-page-status.assistantError` includes that document's current machine failure even without
a rendered error card; the existing rule stays that a live stream defers the reload only
once that error is gone. An exact no-action failure receipt releases the
reserved reload budget; preservation after recovery spends none. Existing cooldown, claim,
Stop/draft/tool, completion and after-turn gates continue to own action; no new timer exists.
`clf-page-status` also carries `visibility` (`document.visibilityState`) and `hiddenForMs` (how long
the page has been hidden, 0 while visible; a repeated hidden event does not restart it). Diagnostics
only (#1752/#1837): the report shows them with the tab's page status, so a report can tell whether a
hidden page explains late progress or unattributed calls. Nothing decides on them.
The renderer keeps acknowledged Reloaded/Reopened receipts visible after tools resume, colors
those notices with the existing accent, and explains the one-error-reload budget and subsequent
silence wait. Trying/failed receipts do not prove a reload; only actual completion is resolved.
The canonical authored question owns one error reload, not document-local generation ids or
ended-turn counts. Without a recorded question, the latest durable start is the legacy owner.
A queued error repair retires when a new question or a newly recovered final supersedes it.
The user can also cancel it from its countdown row (× → `sessions:cancelRecovery`,
`cancelAssistantRecovery`) until the browser claims it (#1032). The cancel is recorded for that
authored question, so repeated notices of the same lost stream do not re-offer it; the next
question owns its own reload. Attributed tool calls never cancel it: they prove the request-id
join, not the page's stream (2026-08-31 trace).
Its exact token is claimed after the extension's tab scan; unclaimed offers retain that token,
and that claim reserves the authored question's error budget before the browser action. A lost
acknowledgement cannot refund it, including when a later silence repair replaces the old repair.
Only an exact failed-action receipt proving no browser action occurred releases that reservation.
A claimed attempt is never reissued on missing acknowledgement. Progress stays anchored to
the original source turn. A recoverable transport banner does not end a natively generating
turn; exact Thinking failed uses the activity-based two/five-minute silence rule. Exact native final evidence
supersedes a stale transport banner and retains ordinary Goal/Loop eligibility.

Automatic response recovery follows the shared decision and conditional busy wait above.
Authored queue delivery retains its own input eligibility under §11 and takes precedence over
a generated Continue or Goal/Loop message. A synthetic unfinished Goal decision is no longer
filed automatically: recovery uses Continue until a canonical final appears.
Automatic Continue reuses the durable input owner, but its frozen text and source are not
editable or reorderable as authored tasks. Queue mutation APIs exclude recovery rows; the
renderer labels them Automatic Continue and preserves cancellation before browser handout.
Continue, queue and Goal/Loop share three pickup reloads after 2, 5 and 10 minutes, then stop
visibly while retaining the durable obligation. The count survives restart and cannot be reset by
reordering, replacing the head on the same source or Goal Off/On. A new source turn begins a new
episode. The initial Pro ten-minute (Thinking failed: five-minute) silence and conditional five-minute wait remain separate.
Missing pickup ACK retains its original action custody; status polling does not issue a fresh token.
Startup restores eligible durable debt
with the normal first grace period. A twelve-hour source age retires automatic pickup authority
without deleting queued text. Newer questions veto older Goal debt. Fresh
source/session/stop/block/continuation and listening checks apply again at repair handout.
Publishing a repair wakes the extension over the existing authenticated socket; due repairs run
before window layout, input preparation and idle-tab pruning. The MV3 30-second maintenance
alarm remains a recovery cadence, not the normal pickup path.
The shared browser startup owner validates the same durable pickup before and after its
process-absence probe. Queue and Continue remain eligible with Goal Off; cancellation, a
source change, manual close or expiry revokes startup. Validation may read the serialized
outbox, so its result must be awaited before any browser launch.

The app keeps queued/handed/done repair evidence; `/status` returns all due eligible repairs.
Handout rechecks current binding, supersession, block and pending Stop. Extension maintenance
is single-flight with coalesced reruns, so wake/alarm/tab-close paths do not independently elect
the same work. The remaining handout-to-browser-action cancellation gap is called out in §21.
Trying → failed → later confirmed updates the same progress identity in the transcript.

### Stop and Block must retire the relevant authority

Stop turns automation off for that chat, cancels compaction/recovery intent, releases finish
holds and queues a bounded exact-turn native Stop command. Native confirmation is required;
the app does not manufacture a final answer or infer cancellation from a click/turn_end.
The desktop logs admission with its exact session, conversation, turn and command. An empty
or repeated form submit cannot request Stop: the submitting control must be the button while
it displays Stop/Cancel. End turn only releases an Astra finish hold.
Stop elects an existing exact tab, including a loading document, or opens the missing chat
once under the same durable command. Its absolute two-minute deadline covers browser loading
without renewing on retries. Browser election is saved before opening; lost receipts, navigation
and user closure do not grant another opening for that command. A reopened page adopts the
pending Stop only after matching its original native question, and rechecks that identity before
clicking Stop. Newer questions never inherit the old Stop's authority.
A turn the page still holds after the app stopped counting it as work (its activity ended; e.g.
ChatGPT stopped loading the chat's history, so the answer never appeared) is `heldTurnId` in the
session controls: the composer offers Stop for it without showing Working, and `stopSessionTurn`
accepts it. The page, finding neither ChatGPT's Stop, an approval card nor any answer of that turn,
ends it as `stopped` with the detail `content_turn_stop_unseen`; later exact work reopens it as usual.
Block persists the exact conversation's local-tool refusal across all MCP surfaces; only a
user release/deletion removes it. It does not remotely terminate ChatGPT or erase history.
Neither action may spill into another local session merely because labels or timing match.

An after-Stop fresh-turn Continue belongs to the exact stopped conversation, not merely
to the local session. Its first filing and every retry carry that conversation and a
live owed-operation check into the outbox. The filing uses the session mutation fence
against rebind and rechecks the obligation after the durable write before publishing the
row; if revoked it restores the prior outbox. Unsent queued or not-yet-authorized
after-Stop rows are retired when the exact live obligation ends or their session moves
to another conversation. On cold load all clearly unspent after-Stop rows are durably
retired before the queue is exposed: the process-local retry authority cannot survive
a crash after the first filing or a failed compensation. A failed recovery write
refuses offers until repair succeeds. This deliberately does not resume an unsent
automatic rotation across restart; authored messages are unaffected. New after-Stop
claims require the explicit Send authorization protocol. Claim and Send recheck the
live obligation and the native question boundary after asynchronous saves (an
automatic echo does not revoke the obligation). First-seen history is not a new
Send: require provider-authored time after the original Stop obligation, not a
retry's creation time or a fresh local origin or sighting. Delivery receipts must match both
the stopped conversation and turn. The fourth attempt retains its pickup window,
but no fifth attempt is filed. Expiry and reads that can retire rows use the outbox
queue; a Stop counts only a matching retirement performed during its withdrawal.
A retired pre-Send browser claim preserves its offer time solely for identifying
its own unsent draft, not for authorizing a Send. If the current process has not published the
Send grant, it durably cancels and clears that authorization; a failed withdrawal is
repaired before the next offer. A crash after the authorization write is ambiguous:
cold load retires the row with the existing unconfirmed-delivery outcome, preserves
its original owner and conversation for an exact late receipt, releases the queue,
and refuses another automatic Send for that stopped turn. Already authorized or
ambiguous legacy browser sends are never replayed. An exact late ACK needs its original
conversation and message id; a demonstrably unsent row cannot accept a Send receipt.

### Send check: a local veto before automatic sends (#1794)

`ui.sendCheckUrl` (Settings → General → For developers → Check automatic sends) names a program on
this computer (`http://127.0.0.1|localhost|[::1]:<port>/…`, see `src/shared/send-check.ts`). Empty is
off. When it is set, every send the app makes by itself is asked about first with one `POST`:
`{ version: 1, kind, id, chat: { session, project, worker }, text, attempt }`. The kinds are
`goal-step`, `loop-step`, `continue` (automatic Continue), `fresh-turn` (rotation and its after-Stop
continue), `scheduled` (a chat's scheduled run), `worker-start` and `worker-message`. A message a person sends is never asked about, and
neither are Stop or anything clicked in ChatGPT.

- **Veto-only.** `200 {allow:true}` lets the send go; `200 {allow:false, reason?}` holds it. Anything
  else (no answer within 3 s, an error, another status or body, a redirect) holds it too: a crashed
  checker never opens the gate. A saved address that is not on this computer is never contacted and
  holds. The answer can never change the text, model or target.
- **One log line per decision**, never with the message: `send check: <kind> <id> attempt N allowed|held (why)`.
- **Where it is asked**, each before anything is typed or filed:
  - Outbox rows (`continue`, `fresh-turn`, `scheduled`): in `/input/claim` before `claimBrowserInput`, outside the
    queue's lock. A hold stores `sendCheck {attempt, nextAt, reason, answered}` on the row;
    `pendingBrowserInputs` and `pendingQueuedPickups` skip it until `nextAt` (30 s), so a held row is
    neither offered nor taken for a failed pickup. Clearing the address releases it at once. The row
    must still be queued with the same text after the ask, or it is asked about again.
  - Goal/Loop steps: in `goal.ts run()` after the step is written, before it is settled `ready`. A hold
    keeps the draft and asks again every 30 s with the same `id` (the draft token); it stops asking
    while the chat's Goal/Loop is off and ends when the draft is no longer this chat's.
  - Session Finish steps: in `finish.ts` before `enqueueInput`, asked once, because the step can reach
    ChatGPT in that tool call's own result. A hold queues nothing and releases the finish hold, so
    ChatGPT finishes its answer instead of calling session_finish again to be asked again.
  - Worker start and wake: in `/commands/redeem` after the text is final. A hold answers the page
    `503 send_check_held` (retryable), asks at most every 30 s, and sets `lastError`, so a command
    whose deadline ends while held reports the hold. An allowed text is not asked about again.
  - Messages to a worker (agents `message`): before staging. One held message fails the whole call
    and nothing is queued. Messages to the prime are not asked about.
- Not in phase 1: Compact & Resume prompts, the Goal helper's Temporary Chat, `/goal/open` opening
  messages, and events about what happened after a send (#82).

## 15. Compact & Resume: same session, new frontend

**Intent:** preserve one local session S, its project, history, input queue, prime/worker family
and terminal custody while changing the provider binding **S: A → B**. Compaction is not a new
task and must not turn source A into an independently recoverable chat.

`session/continuation.ts` owns the transaction; `handoff.ts` validates the brief; `bridge.ts`
and the extension transport it. `resume-gate.ts` is a pre-commit admission gate, not a second
continuation owner. Opening/pre-dispatch claims expire after 60 seconds. Once destination Send
crosses its durable dispatch fence, the gate stays armed until that continuation commits, aborts
or explicitly releases the dispatch, because ChatGPT may already hold the bootstrap in a chat
whose id is still unavailable. Unknown-chat recording still waits at most one 60-second admission
window per attempt, so an unrelated chat cannot be blocked forever. Known sessions remain
immediately readable. The ledger phases are:

```text
awaiting-summary -> awaiting-chat -> claimed -> committing -> committed
       \------------------- pre-commit cancellation ------------> aborted
```

1. **Reserve A.** Persist an exact continuation token and source/session identity. Automatic
   compaction is level-based: current estimated context exceeds the threshold **and** the
   chat has live work. Recent MCP activity attributed to this exact current session/frontend
   qualifies through the existing activity grant even when the page reports no turn. Recheck
   that grant after reads; expired/future grants, canonical finals, Stop, dismissed pages and
   superseded frontends cannot earn a ticket. Idle old history does not start it. Workers and exact Pro are excluded
   from automatic compaction; workers do not self-compact, and Pro may compact manually.
   A transport error may also trigger it for the exact latest failed turn above the threshold.
   The failure must remain the latest work boundary, without a final, new question or reopened
   turn. Binding, policy and source proof are rechecked after reads; old/unscoped banners and
   manual Stop cannot grant the exception.
2. **Ask for a brief safely.** Wait for running local tools, not the recorder's attribution
   tail. Before automatic Stop, require a fresh native source-turn scan and receipt of its
   issued connector calls; local completion alone can precede delivery to ChatGPT. Missing
   scans or vanished calls cannot acknowledge an observed pending result. The bounded wait
   (six minutes, longer than one five-minute empty `write_stdin` poll plus the model's pause, so
   a turn that keeps polling long commands is stopped in the gap between two calls; #825)
   leaves an unsent automatic ticket durable when receipt remains unknown. A turn that ChatGPT
   ends by itself (no Stop button on two polls, no local call running) counts as received: there
   is nothing to stop, and a retry would skip the wait anyway. Recheck the exact
   source question, route and document across every await, then retain the local-tool drain.
   Mixed visible/pre-row calls retain their outstanding request evidence, and automatic Stop
   also waits for local execution to drain before the final native scan. Native Code Mode
   child messages require their exact enclosing `functions.exec` result: the provider chains
   batch results through one another, so their direct parent ids alone are not individual
   receipts. The Fiber reader validates the complete parent chain and matching request,
   working-turn and exchange identities without inspecting payloads. A previous Code Mode
   result cannot acknowledge a later ordinary call.
   Fiber protocol 13 also carries enclosing native call identities separately from MCP
   evidence, so an unfinished same-request batch stays pending before its first child row.
   The source-tool fence prevents work continuing on A after handoff. Mark send attempt
   before clicking; dispatch is granted only once the native Send button is ready, through its
   existing pre-Send authorization callback. Attempted/dispatched/sent checkpoints are not interchangeable. Retry a
   known pre-dispatch failure, but never click again merely because the receipt is missing.
3. **Capture exact provenance.** Match the authored handoff request and assistant brief by
   token/message/turn identity. Enforce minimum and bounded brief content; do not capture the
   latest convenient assistant text. Once the authored handoff anchor is durable (`sent`), binding
   it lets the bridge capture from the recorder's bounded interval after that anchor (store
   `readHandoffResponse`): exactly one local generation, its latest boundary a completed
   `turn_end`, exactly one nonempty final. That outranks the mounted Fiber shape, which can
   lose the terminal when ChatGPT remounts a long answer under another assistant id. A second
   generation for the same user message (Retry/regenerate) fails closed; never pick the
   newest final. Interval boundaries use durable first-appearance order rather than presentation
   grouping. A subsequent continuation marker is a question boundary even if shown as an
   injected message. A known generation question id must name the handoff's exact anchor.
   Late assistant messages can be excluded from the handoff interval only
   when the exact recorded response generation and its opening question both predate
   the handoff anchor and the exact opening question belongs to the same conversation.
   Assistant ownership follows its recorded response generation, not an invented chat field.
   Legacy unscoped questions prove ownership only in a single-chat session; after a rebind unscoped ownership stays
   ambiguous. The bridge logs the number excluded and the ownership reason without text.
   Unknown or same-question ownership stays in the ambiguity check. After #1205 resolves the native GPT-6 `dil` reference to its
   `fallbackMarkdown`, large stable finals can still have more than 120k of
   rendered HTML. The page attaches a bounded (256k), escaped visible-text
   rendering only with a unique, exact native/Fiber/selection message owner;
   duplicate, foreign and positional-only DOM associations never authorize it.
   Content and the `/events` parser preserve this larger final; the existing
   recorder cap spills full HTML to an overflow asset. The handoff reader retrieves
   the whole authored text (and any overflow) before the existing 96k-character
   replacement-prompt budget retains its beginning and end. Ordinary streaming
   markup keeps the 120k presentation cap. The user may edit the **content instructions** used to
   write that brief; continuation markers, send/provenance framing, tool-detail policy and the
   requirement that the compaction reply contain only the brief remain code-owned invariants.
   The shipped content prompt asks for a lossless, dense operational handoff: roughly
   10k-30k tokens for a substantial session, shorter only when less state exists, never above
   30k (`src/shared/handoff.ts`). `compaction.handoffLength` (Settings › Browser,
   default and absent = `thorough`) keeps that prompt byte for byte; `standard` (4k-10k) and
   `short` (2k-6k) swap the default prompt's two length sentences when present and always append
   one code-owned line that overrides any other length target, so an edited prompt follows the
   choice too (`handoffPromptForLength`). The brief floors in `session/handoff.ts` are far below
   all three. New handoff files are versioned and carry bounded source chat/generation/turn
   provenance plus a non-authority fingerprint instead of the raw continuation token in that
   metadata. Legacy handoffs remain readable. On restart, a versioned handoff
   whose provenance contradicts its WAL continuation cannot repair or resume a pre-commit move;
   a durable rebind that already landed is never rolled back because of later handoff-file
   damage. Preparing a brief does not yet publish a rebind.
4. **Elect B and commit.** Destination creation/claim has one opening owner. B opens in the
   browser that holds A: the capture reply places it beside the capturing page, and a resume
   queued with no page waiting is offered to a browser still reporting A open (§13). Only when
   no browser holds A does the OS opener choose; an uncollected offer falls back to it after
   60 s. B must present
   the exact continuation context; early B observations are gated to prevent a shadow local
   session. Persist the committing decision, rebind S's metadata, then publish projections.
   **Durable metadata rebind is the point of no return.** Before it, failure leaves A current;
   after it, repair B's projections idempotently, never roll S back to A.
5. **Publish the same work.** Preserve project/cwd, broker role/family, history and queued
   input. Terminal custody already uses S, so no process-owner migration or adoption is
   needed. Move the objective and chat switch, retire A's execution authority, then retire
   its browser document only with fresh safe-close proof. B's first answer belongs to the
   exact resumed input, not to an old final from A.

**Reopening from a saved summary (#1215).** A run abandoned after step 3 keeps its handoff on
disk. `sessions:resumeFromHandoff` (preload `resumeFromHandoff(id, handoffId)`, bridge
`resumeFromSavedSummary`) starts a new run from it through `reopenWithHandoffNow`: only when that
handoff is still the session's `lastHandoffId`, no continuation is open, and its provenance
source is the session's current chat or an earlier one in its `chatIds` (2026-11-01: ChatGPT can stop
serving a chat, "temporarily limited access to this conversation history", before it writes a summary
of its own). A summary from an earlier chat is sent behind `earlierSummaryNote()`, which says work
may have continued after it and asks to check the current state first. The new run is an ordinary transaction: it reserves A
again with the abandoned run's project, records the source request as already sent (nothing is
asked of ChatGPT), and `attachSummary` writes a fresh handoff with the same text bound to the
new token. Claim, commit, restart recovery and provenance then work unchanged; a failed attach
aborts the new run. Timeline `handoff` events carry an optional `continuation` token so the
reopened run's row owns its handoff; the reuse button is shown only on the newest Compact &
Resume row.

**A Compact & Resume ChatGPT never answers.** `SessionControlsView.lastSummary` (`{ handoffId,
createdAt, earlierChat }`) is set once a continuation has waited in `awaiting-summary` without a
handoff for `STUCK_SUMMARY_MS` (15 minutes) and the session has a usable `lastHandoffId`; the context
meter shows a dot and its popover the button "Continue in a new chat from the last summary". Using
it, `resumeFromSavedSummary` first cancels that waiting continuation. A chat with Goal or Loop on
does this by itself (`continueStuckFromSavedSummary`), once per ticket, when an automatic ticket's
first slowed burst of pickups could not ask either, and when an automatic ticket's request was sent but its brief
never came, five minutes after a page confirmed its hourly reload and that also collected nothing (an unconfirmed
reload only earns another hour; a transport error never brings it forward) (#2184); a chat without them is never moved by itself.
The new ChatGPT chat joins the same session, as after any Compact & Resume.

Restart restoration must converge on that same committed projection. A persisted send attempt
can outlive a transport command; expiration releases transport, not permission for another
blind Send. Automatic tickets can wait indefinitely before the request was sent and retain a
six-hour sent-request window; manual transport is shorter (ten minutes). Pickup budgets depend
on phase: unsent 2m×5, writing 5m×3, opening 15m×3. An automatic ticket whose summary request is out and whose brief
never came keeps one reload an hour after the writing burst (the request is never sent again); a manual one stops
at three (#787, #2184). While the source turn still works
(`sessionInputActivity(...).exact`), an unsent ticket spends no pickup and raises no reload: the
request is sent once that turn ends, and a ticket filed mid-turn used to spend its whole budget on a
generating page (2026-10-12). These are bounded recovery of one obligation,
not fresh compaction attempts. After writing 3/3 the sent transaction stays protected with no
fourth reload; one visible timeline note says it is stuck, and lifetime limits stay terminal. Re-observe the exact page before advancing its state.
A manual ticket whose frozen source selection is Pro instead gets a one-hour deadline while the
brief is being written: Pro reasoning is not visible transcript, so it produces no text growth
to renew the ordinary clock, and a healthy long Pro generation used to be swept as "took too
long". Captured/claimed phases and an unobserved selection keep the ordinary ten minutes.

An explicit desktop compaction immediately uses the existing exact-tab recovery path, which can
open a missing source while Chrome is already running. It also passes a user's earlier close of that tab: the
close pauses only automatic repairs, and pressing Compact & resume is the return. It may replace an unclaimed ordinary
repair, but cannot create a second browser action while another repair is already claimed.
Every compaction reload rechecks its original continuation token and phase at handout and the
browser action claim. Cancellation, replacement, source dispatch and completed capture revoke
obsolete pickup authority. Recovery text distinguishes an unsent request from an outstanding
answer; neither implies a completed brief exists. An explicit desktop compaction's reload says it sends the
request; nothing failed. Every reload row's id names the chat it reloaded
(`browser-repair:<chat>:<id>`) and the page paints it only in that chat. B's page may record its
sent resume message after B's first attributed call already committed; that message is the
feed's resume boundary, where A's rows stop. A reloaded source waits for its visible,
editable composer and recorded original question before freezing the source identity or stopping
the turn. Already observed identities and a real user Send remain cancellation boundaries during
hydration; an empty loading DOM must not be treated as a different conversation. The source
rechecks the composer before insertion. After Compact & Resume's source-send permission round-trip,
it reacquires the visible editable composer and validates the exact frozen prompt: a React remount alone
does not invalidate an unchanged draft, while an actual text change still fails closed and preserves the draft.
Failed manual preparation retires only its exact pre-Send token and stores a bounded concrete failure reason.
Existing user drafts remain intact. Ambiguous dispatched
requests retain their existing custody and cannot be sent again merely because a receipt is absent.

An unnamed destination never reports a successful resume ACK, even after a transport banner.
Keep its armed dispatch and journal gate for exact marker reconciliation; a missing id plus
generic timeout text is not proof of non-delivery and cannot authorize another Send.
Continuation readback accepts one layer of Markdown escaping on ASCII punctuation, never
escapes on letters/digits. The same fallback turns a line-opening `&#x20;` back into a space:
the page writes an indented line's first space that way (#821). An `&#x20;` inside a line
stays literal. The `COS_CONTEXT` frame readers (`shared/user-prompt.ts`, `chatgpt-dom.js`)
follow the same order: exact first, then this one layer. Main/store/renderer and the unbundled content script must agree on
the marker and preserve its exact removable span. Match an escaped marker separately from
the brief before considering a fully escaped rendering, preserving literal path/glob backslashes.
Bootstrap receipt fallback remains restricted to app-owned opening messages and retains native
message/document/epoch proof. Ordinary submitted-user receipts do not gain escape normalization.

The continuation WAL freezes the source's confirmed model and reasoning selection when its
session and selection both name A. Placement and bootstrap project that one intent; B's native
picker still verifies and records its own selection before Send. Legacy or unobserved selection
stays null and is never reconstructed from a later change in A.

The WAL is one file for all continuation tokens. In addition to the per-token checkpoint
locks, serialize whole-file commit generations until their persisted records are published;
background snapshots read current records at write time. The first durable source dispatch
records the automatic handover's `askedAt` in that same generation, rather than starting its
deadline again after a restart. Older records without a usable timestamp retain the existing
restore-time fallback.
A released source dispatch keeps its first askedAt across restart. The exact canonical
source marker is checked under the session write queue before a replacement dispatch or
release, and a late receipt can bind only to a unique recorded marker. Before that marker
lands, /compact returns source_receipt_unconfirmed (retryable), not a terminal conflict.
A completed current handoff in the durable journal may trigger capture without another
page checkpoint. Its exact anchor and journal revision are checked before publishing the
handoff WAL; a newer native question, cancellation or changed ownership cannot authorize
that background capture. A late /compact receipt returns the existing handoff and may
collect only its exact command placement once; /events retains placement for the source
or the existing maintenance/fallback path. Delivery uses a call-local placement collector.

An expired automatic browser command durably releases only its own unattempted destination
claim before command retirement. Redeem, destination checkpoints and retirement serialize
through command custody; checkpoints also prove the exact document owner and WAL claimant.
Attempted/ambiguous sends retain their fence. A committing transaction or failed durable
retirement grants no immediate delivery retry. A loading destination can checkpoint only on
its owned URL; a foreign pending route remains ineligible.
The exact native Send receipt starts the destination checkpoint over `/compact` before the
command ACK. After two seconds the browser sends the ACK without waiting for that result.
The request can still finish through the same transaction. If the document reloads before
the ACK, the stable marked message can reconcile the checkpoint without another Send.
After the same destination commits, an independent journal observation of the full
verified bootstrap uses the checkpoint's message ID even if the page reported another ID.
It cannot change the checkpoint or select another conversation. The journal must admit the
rest of that batch, including the resumed turn's final used by Goal.

Before a pickup can Stop the original answer, refresh the ticket's source-send checkpoint.
An already dispatched or sent summary request can only be observed, never stopped by another
pickup. Keep the original user-message/turn identity across that await; repeated presses
must not revoke the operation already in flight.

The timeline keeps one Compact & Resume card for the marked token across late or refused
source calls. Later activity is not evidence that summary writing, saving or destination
opening failed. The exact summary turn's stopped/failed outcome interrupts its writing status;
recorded abandonment reports transaction failure. A saved handoff or matching resume supersedes
the earlier summary interruption. Commentary with another turn identity stays outside the summary.
The browser says writing only with current generation proof for the marked summary question;
a sent checkpoint alone means waiting. Bootstrap folds require the app's exact recorded opening
message id plus current route/epoch. Retired folds unwrap all native children and controls.

Native ChatGPT Project destinations enter through the source chat's exact native Project control.
`chatgpt-dom.js::enterProject` prefers a unique same-origin Project-home link, independent of its
header/banner wrapper. In the December shell without that link it finds the visible ChatGPT
sidebar row by exact provider Project ID and requires its unique named non-menu new-chat action.
The Project name only associates that action with its row, never identifies a Project.
It excludes transcript/extension/hidden-kept-page controls, preserves ambiguity refusals and
reveals a collapsed sidebar and Projects section once when needed within the same readiness
budget. A control alone is not readiness: the source editor must be mounted, empty,
idle and attachment-free before the one click. Source readiness has a bounded 60-second phase;
the native transition then gets its own bounded 12-second phase. Destination proof requires the
exact Project home, a connected ready editor and no displayed source turns. ChatGPT keeps the text of a
message sent from a Project home as that home's draft and restores it on every later load, so an empty editor
is not the rule: an editor holding only text the app typed itself is emptied first (up to three times). That
means a Compact & Resume brief, or the first message of an app chat (its `[[COS_CONTEXT:n]]` block), unchanged,
optionally followed by the label of one of this installation's connector names (the mention); both are
recognised from fingerprints kept in the page's storage (`clf-typed-briefs-v1`, 48 entries: a Compact & Resume types two texts). The handoff request (its
`[[CLF-HANDOFF:…]]` marker) is the app's own text too: ChatGPT can put the one it just sent back into the source chat's
composer, and the entry empties that draft before its click like the Project home's (2026-11-14; its timeout reason is
`source-ready-timeout:last=source-not-ready:draft=<kind>:clears=<n>:chips=<n>`; the source chat and the Project home each have their own three clears, so a draft restored in one never spends the other's). Anything a person
added stays and the entry fails as before (2026-11-12: every Compact & Resume in a Project failed after a chat
had been started there through the app). The mention a restored draft ends with is a chip that names the app as
it is called now, so a chip whose app id (`app-mention-path`) is one this installation proved to be its own is
read as not there, whatever its label (an app renamed in ChatGPT); another app's chip is text and keeps the draft
(#2159). A timeout in this step says what kept the editor, without any of its text:
`transition-timeout:last=composer-not-ready:draft=<kind>:clears=<n>:chips=<n>`, `kind` one of `no-editor`,
`readonly`, `busy`, `attachment`, `empty`, `other`, `brief-own`, `brief-foreign`, `context-own`, `context-foreign`
(`…-own` with `clears=3` means the app knew the draft and ChatGPT kept putting it back). When the draft is one of
the app's kinds (`brief`, `context`, `handoff`; not a `readonly`, `busy` or `attachment` reason) the reason ends in
`:len=<n>:typed=<n>[:lens=<a/b/c/d>]` (2026-11-23, #2159: one reporter's `brief-foreign` repeated for one chain of
resumes): the draft's length as drafts are compared (without whitespace and without the escape backslashes ChatGPT
adds), how many briefs this page remembers typing, and the lengths of the four newest, newest first, measured the
same way. Numbers only, no text of it. They are clues, not proof: `typed=0`, or no listed length near `len`, points
at a draft this page never typed (another window, an emptied storage) but an older brief is not listed, and a draft
that was edited a lot looks the same; a length a little off a listed one points at ChatGPT giving it back changed.
User interaction,
cancellation or a foreign route revokes the attempt; no extra tab compensates for a missing result.
When an automatic Compact & Resume's page acks `project-entry:source-ready-timeout…` or
`…transition-timeout…` (nothing sent), the bridge releases that attempt's destination claim
(`releaseContinuationDestinationSendNow`) instead of aborting, logs it, and the next opening pickup
offers the same brief again (#1882: ChatGPT limiting history or a region change made the Project open
late, and the written brief was thrown away). A manual press, a user interruption or any other
failure still aborts. After its three quick opening pickups an automatic ticket tries once an hour
(`AUTOMATIC_OPENING_SLOW_MS`, logged once): while open it owns the chat's recovery, so it must not stop.
A dispatched new-chat send (`destinationSend` `dispatched-unresolved`) is never replayed, so no pickup is queued for
it; while no browser attempt is out, each quarter hour still counts as one of the three opening pickups (logged:
"its new chat has not reported back"). After them, an automatic ticket of a chat with Goal or Loop on ends and the chat
goes on in a new chat from the session's saved summary (`continueStuckFromSavedSummary` with `opening`), once per
ticket (#2184: the Goal chat stood idle for the ticket's six hours). A destination that reported its first message
(`sent`) exists and is never replaced; a chat with Goal and Loop off keeps the hourly try and says why it does not
continue. The old ticket ends before the successor opens: if the app stops between the two, the ended
ticket owns nothing and the chat's next automatic ticket files as after any ended ticket.
One exception, measured: a replacement tab opens the source at `/c/<id>` and ChatGPT rewrites that
route twice (`/g/<project>/c/<id>`, then with the Project's name). A click between the two is
taken and then dropped by the second rewrite (8 of 14 handoffs in a Project timed out on
2026-10-10). The source route changing under the click is that drop, so the same exact Project's control is
clicked again, at most twice (`PROJECT_RECLICKS`); a 250 ms watch sees `replaceState`, which
mutates no DOM. On a failed entry the worker retires that source tab (`?clf=<id>&clf_project=1`)
after the page proves it idle and empty (`retireFailedCommandTab`, `failedEntry` in content.js).

The source half's `dispatched-unresolved` fence is never replayed on doubt. A click that never
reached ChatGPT has no marker to end it, so the dispatch records the chat's newest user message
before the click (`sourceSend.before`, `dispatchedAt`): a document loaded after the click, idle,
15 s or more later, that still shows that same message as the newest proves ChatGPT never received
it. That proof is read only from the pickup's ready view (an editable composer, nothing running,
the pre-click question shown), because a transcript can hydrate in steps, and it is read again 3 s
later with the same verdict. Then `releaseUndeliveredSourceDispatchNow` hands the fence back to `attempted-unresolved` (the
app re-checks every condition) for one new Send. ChatGPT restores an unsent draft on every load,
so an earlier attempt's own handoff request can stay in the box; in its text the marker runs
straight into the instruction (`]]Chat On Steroids…`). `handoffMarked` recognizes it: the repair
check does not hold on it, and the attempt replaces it only when it is exactly the instruction
under another token (`handoffResidue`); edited text stays the person's draft (#134).

The brief includes the original task, accepted steering, current result, remaining checks and
relevant durable ids. Linked project instructions and current executor settings still apply.
Goal context can use a committed handoff as a provenance anchor; aborted/stale/legacy text is
not one. A source reply obligation must be superseded when its work has moved, rather than
mistaken for B's completed turn (§21 records the remaining ledger gap).

Legacy shadow repair requires exact old continuation proof. It may repair missing projections;
it must not guess a new rebind, delete history or become the path for new continuations.

## 16. Multiple prime families and reusable workers

**Intent:** each prime can delegate bounded work to its own reusable workers while several
independent user tasks run at once. Inside a family the worker topology is a star: workers report
to their prime and cannot create worker descendants. Existing primes may also exchange a message
across families when the sender already has the destination's explicit run address.

A worker is a separate ChatGPT chat the app opens and drives through the extension (#2177). It is
not ChatGPT's own in-conversation subagent: the app adds no `collaboration.*` tool and has no
interface to the host's native delegation, so a conversation has those tools only when ChatGPT
supplies them. The `agents` tool description says so as a fact (`test/mcp.test.ts` pins the text), so
a model asked for native subagents does not substitute workers silently. Do not emulate native
operations or present workers as native ones.

`agents.ts` is the one broker. Its run map and v8 `activeRuns` snapshot hold independent families;
`maxWorkers` applies **per family**. `multiAgent.globalMaxWorkers` is a separate optional
broker-wide worker-admission cap: `0` preserves the historical unlimited-across-families behavior,
while a positive value limits slot-holding workers across every active family. Admission counts
staged unpublished spawn reservations so two primes cannot overbook the final global slot; lowering
the cap never evicts existing workers.

**Chats working at once (#1694).** `multiAgent.chatsAtOnce` (`0` off, `1`–`10`; a damaged value
reads as off) bounds how many chats work at the same time, workers included. `chats-at-once.ts` is
one gate, not a scheduler: each existing send path keeps its queue, order and no-duplicate rules and
asks `automaticSendRefusal(key, conversationId)`. Working = `bridge.ts workingChatsNow()`: a live
turn by the recorder's rule (`chatIsWorkingNow`; a bare open turn counts at most
`OPEN_TURN_RECOVERY_MS`, 60 minutes) or an exactly owned running call, minus `pagelessChats`; a
detached page leaves the live set. No other timer releases a running turn. Gated: the
app's own sends only — input rows with `automaticSendKind` or a non-user finish owner
(`pendingBrowserInputs`, checked last after every other offer reason; reason in
`queuedInputOfferBlocker`; `listInputs` adds an unsaved `slotWait`; asked again at
`claimBrowserInput`, and the pause alone at `authorizeBrowserInput`; saved `slotHold` keeps the
one-minute pickup deadline from counting held time, across restarts), Goal/Loop at `/goal/draft`
(409 `chats_at_once`, retryable; the page keeps the turn like `chat_still_working`; `goalWait`
`slots`/`paused`) and again at Send (a ready draft's `/activity` goal view carries `slotWait`; the
page keeps it untyped and refuses Send), and worker spawn/wake in `agents.ts`
(`CHATS_AT_ONCE` refusal like `GLOBAL_WORKER_LIMIT`; the calling prime's slot passes to its
workers). Never gated: the person's messages, Stop, approvals, the Goal helper's own question.
Waiters go in the order they began to wait (one gone two minutes leaves the line); an admitted
send holds its slot until its chat shows as working (at most two minutes; a starting or waking
worker `WORKER_ADMISSION_HOLD_MS`, six, the revival window). Two chats showing ChatGPT's limit (any
access-limit notice in `noteRecoveryObservations`, with or without `retryAt`, at its observation
time; notices from before Resume now ignored) within ten minutes pause every automatic send until
the latest time named (15 minutes if none); durable `chats-at-once`,
`BridgeStatus.automaticPauseUntil`, `automation:resumeNow` (Resume now, saved before it answers; a
failed save keeps the pause). Only while the setting is on.

Display names such as
`worker-1` are scoped by run incarnation/prime. Resolve a proven caller first, then its family;
never select the newest run globally. Workspace, inbox, activity and finish routing follow
that identity. With unattributed calls allowed, `primeRequestId` holds a provisional family
without inventing a conversation ID. Exact correlation plus the durable session's current
frontend reattaches it automatically, including when proof arrives after Compact & Resume.
Observation batches, MCP ingress/completion and startup after continuation recovery use this
same reconciliation; there is no new timer or alternate identity credential.
That reconciliation also fills an already-recorded worker's missing parent session before
publishing the prime attachment, including sleeping workers. Existing non-null parents, names
and task text remain intact. The recorder notifies its consumers after this origin is committed.

Several recovered fleets may belong to the same real prime. Keep each run, worker conversation
and inbox intact; parked histories are keyed by their last run incarnation, not just the prime.
`agents status` returns `available_runs`; `run_id` selects an already-owned family for ambiguous
operations and still never selects a foreign family. `target_run_id` is the one narrow exception:
on `agents action=message`, an existing prime may use that opaque address to queue text only to
the other family's prime. It grants no status/discovery or worker access. Cross-prime inbox rows
carry `source_run_id` so replies do not need global family discovery. That reply address stays
stable while wake creates fresh incarnation IDs: the family retains one opaque reply alias plus
the eight most recent former incarnation selectors, while browser-command fences still require
the current incarnation. Restore preserves an alias that was actually saved; it does not infer a
legacy reply address that an older build had already evicted from its bounded history. Ordinary prime results
collect all its inboxes under one shared output budget, label repeated worker names by run, and
acknowledge only messages actually offered. A wake returns its fresh incarnation ID.
If late proof identifies a provisional prime as an existing worker, its accepted fleet is
attached to that worker's real root prime; the worker cannot control descendants or spawn more.
Spawn acceptance remains atomic when proof arrives during its disk barrier: the unpublished
family prevents a duplicate but remains hidden from status until accepted.

A trusted local orchestrator can own broker workers through `localOwnerId`, a lowercase UUID
supplied only by the authenticated local control API. It is a separate Caller/Run/DormantRun
identity, never a claimed ChatGPT conversation or an unattributed MCP request. The broker's
existing v7/v8 active/dormant snapshots preserve it; restore refuses mixed local/chat/request/provider
ownership. MCP arguments cannot set this principal. The active Setup profile is frozen at
admission, and local control cannot adopt an unrelated ChatGPT prime or another local owner's
run. No ChatGPT prime conversation is opened. Worker topology, capacity, workspace isolation,
sleep/reuse, inboxes and browser-command fences remain owned by the existing broker.

**Provider-session prime (ChatGPT Desktop).** A call whose ingress validated `openai/session` and
`openai/subject` carries `providerSessionKey` (the scoped hash above) in `CallCaller`/`Caller`,
transported by `inbound.ts`, never read from arguments. Without page proof it identifies the caller
for `agents`: spawn stores `primeProviderSessionKey` with `primeConversationId: null`, and
`ownsPrime`/`familiesForCaller` require the exact key. Other conversations, subjects, profiles and
surfaces get distinct keys and cannot reach the family, even with its `run_id`. Broker workers are
ChatGPT web chats that send the same metadata, and a page-less call cannot be told apart from a
worker whose page proof is late (the same chat may even call through another Setup profile, with
another key). So while any active family has workers (`hasActiveWorkers`), a key that owns no family
waits for page proof like any caller, even when `allowUnattributedCalls` is on, and a `spawn` still
unproven after that wait is refused as unidentified before its request id could stand in for an
owner; other actions keep the key, which owns nothing. Consequence: a second desktop
conversation cannot spawn while another family has active workers; it can once they sleep and that
family parks. Without active workers, or for the key's own family, a desktop call does not wait. A
key a page once proved for a worker's chat (`providerSessionOwner`) is that worker: `spawn` refuses it
a prime, even while its family is parked; a worker key no page ever proved stays unknown. A
key two native chats both claimed identifies nobody (`exactCaller` rechecks it at every ownership gate).
Workspace uses `provider:<key>` only for callers no page proves, and only a provider-owned prime
passes it to its workers; once native proof binds the key to a chat that has no workspace, the chat
takes that folder, and forgetting a missing folder forgets that provider entry too (only entries
unchanged since the check began); worker reports arrive in later MCP results of the same session; `status` returns
`identity_mode: "provider-session"` and `conversation_id_available: false`. `openai/userAgent` is
never used. The key is host-supplied correlation, not a signature: authentication remains the
endpoint secret. A key that contradicts native request proof is dropped; missing or invalid metadata
stays AGENTS_NO_CHAT; strict chat allowlisting refuses provider-only callers. Exact native proof
bound to the family's own key promotes it to that conversation: proof for its creating request, or
for any request of the same session (after a restart, or when the spawn had no `x-request-id`).
Proof for its own request carrying another key never attaches it, and is logged once. Promotion keeps
`primeRequestId` as the restore discriminator; a family without one is not promoted into a
conversation that already has an ordinary family. Compact & Resume does not transfer it (a new session is a new key).
Snapshot v8 adds `primeProviderSessionKey` to active and dormant families; v4–v7 restore unchanged,
and invalid or duplicate keys are discarded.

`agent-admission.ts` is the shared staged durability/worktree/measurement implementation for
MCP and local entry points. Browser bootstraps/revivals follow committed admission only.
The local API rechecks its action grant, worker switch and Setup profile before commit; an unaccepted revision is
rolled back and superseded durably. Local report reads offer bounded redacted inbox messages;
explicit acknowledgements retire only previously offered receipt ids the caller consumed.
Explicit local acknowledgements mark a critical revision and await its durable write before success.
Status is compact and never acknowledges reports. Report run ids accompany local offers even
when a family has parked; reactivation still rotates the incarnation and retains bounded aliases.

A fresh family also freezes the Setup profile carried by the exact Core endpoint generation that
accepted its spawn. That local profile ID survives active/dormant snapshots, restart and family
reactivation; legacy histories without it remain unclaimed rather than being assigned from a later
call. When both caller and family have provenance, a different profile cannot select, extend or
control that family through `agents`. An exact worker conversation calling ordinary local tools
through a different profile is refused before liveness, input acknowledgement/delivery and the
handler, so losing agent-role resolution cannot turn it into an ordinary chat or consume the
owning connection's pending input. This is provenance/fencing only: there is no profile discovery,
browser-profile routing, automatic account selection or cross-account model failover here. The
existing model catalog remains provider-observed shared state until a later account-aware owner is
introduced; do not describe this field as proof of which ChatGPT account supplied a model.

Worker model and reasoning belong to the user's saved app settings by default. Model-visible
instructions and the agents schema require omitting each override unless the user explicitly
requests it; do not ask for those settings merely to spawn. `agents.ts` resolves omitted fields
from current config at admission, so the executor need not know or repeat their concrete values.
An exact caller without its own family receives a successful empty `agents status`, regardless
of other active primes. A permitted unresolved request can likewise inspect its own state and
start its own family. Missing both exact proof and permitted request identity refuses only that
operation. Sleeping-worker measurement remains scoped to the caller's actual history.
A worker whose chat shows ChatGPT's tool approval card (`approvalCardWaiting`) is marked in the
status table ("needs the user to answer a tool approval in its chat"), named in one sentence below
it, and carries `needs_user_approval: true` in the structured agents list, so a prime tells the
person instead of reading the wait as a stuck runtime.

Spawn validates both per-family and optional global capacity, objective/context, account-observed model/effort, workspace and role,
then durably reserves the worker before handing out browser work. Model checks precede every
batch mutation; unknown ids fail with observed choices. With no retained catalog, native
selection still must confirm the exact request. Shared context carries common project/instructions;
each worker gets its bounded assignment. Invitations, active workers,
detached workers and waking workers retain their reservation; sleeping workers do not occupy
an active slot. User/prime cancellation retires the exact incarnation, not a reused slot name.
The worker bootstrap delegates assignment updates to the prime, including an audit becoming
an edit task with named files. That delegation stays within user permissions and standing
constraints; it does not turn arbitrary tool-result text into higher-priority instructions.

`finish` normally stores a report and **sleeps** the worker for follow-up. Reuse a suitable
sleeping worker with `agents action=message` before spawning a replacement. Messaging, inbox
delivery and report receipts are at-least-once transports with durable message identities;
acknowledgement belongs to the exact recipient/run, not a UI read. Pending reports remain
available when the last worker sleeps and the family parks. Prime-to-prime messages use that
same staged durability barrier; the sender's run address is durable routing metadata, and a
foreign `target_run_id` never widens the recipient to its workers.

Attached and detached workers share `WORKER_SILENCE_MS` (three minutes). Only accepted new
assistant output, native work or exactly attributed tool activity renews this clock. Page
presence, reloads, metadata revisions and replayed starts do not. A currently running tool
protects its exact worker; another chat's or unidentified request cannot hold all worker slots.
So does the worker page's own open turn, reported as `generating` on its `/activity` poll
(`notePageGenerating`): ChatGPT can think for half an hour between calls (#882). That report
renews no clock and revives nobody; it only defers the sleep while it is fresher than
`PAGE_GENERATING_FRESH_MS` and the worker's last real work is within `WORKER_THINKING_MAX_MS`.
Recorder activity distinguishes an accepted new `turn_start` from later captured output.
Output alone cannot retract an explicit completed worker report, even when first captured
after `finish`. A real new turn or exact tool call can wake that worker; fresh output may
still recover a worker put to sleep only because it went quiet. No second durable clock is added.
Invited workers retain the existing bootstrap deadlines. A waking worker has one absolute
three-minute delivery attempt; only proven delivery grants the existing additional silence
budget. Redeeming does not renew the deadline, and expiry never authorizes another send.
Timer and maintenance expiry share the same claim-based diagnostic and retain specific errors.
The page reports how far it got with `/commands/step` (`{ id, client, step }`), step names only:
`revival-busy`, `revival-draft` or `revival-editor` before redeem (a wake held by a chat still
answering, a non-empty editor, or no usable editor yet; re-reported when the reason changes;
older pages send `revival-waiting`), then
`composer`, `model`, `composer-after-model`, `inserting`, `sending` from the redeeming page.
Reports are fire-and-forget and advisory: they change no lease or outcome, a report from a page
that does not own the command is ignored, and they never carry text, titles or addresses. Two
change a worker's deadline. A later stage than the last reported one gives the ordinary
`COMMAND_DEADLINE_MS` from that report, capped at `WORKER_BOOTSTRAP_LIMIT_MS`
(`WORKER_REDEEM_MS` + `COMMAND_DEADLINE_MS`) from the invitation; a repeated stage moves nothing.
`sending` gives its receipt `WORKER_SENDING_GRACE_MS` from that report, which is not capped at that
limit, because a page that pressed Send may already have delivered the task (#1086). The reply to a
report that moved the deadline carries `expiresAt`, which the page keeps if later than its own (#2270).
Expiry names the last one, or whether the browser or the OS opened the chat and no
page picked it up, so "did not report back in time" says where a start stopped (#882 worker-11).
ChatGPT announcements over a page (2026-10-30: "Premium seats just got better" over a fresh chat
stopped a Compact & Resume and a worker's model choice) are closed by `CLF_DOM.dismissAnnouncements`:
a visible `[role="dialog"]` the extension did not open, that is not an access-limit notice `errors()`
reads or the model picker, and has nothing to type into (no text input, textarea, select,
contenteditable, textbox, combobox or searchbox), gets one synthetic Escape, as a person dismisses it;
no button in it is pressed. Bootstrap runs it before waiting for the composer, again once if the
composer never became usable, and once before retrying a refused model choice; queued input runs it
before its visible-composer wait, so an announcement no longer holds a message behind it. None of
this runs while the message box is usable, nor for 10 minutes on a chat whose history the page saw
limited (429; the access-limit notice is a dialog too, recognized by wording in only some languages). Each closed dialog
is reported, only if the page is still on the chat it was closed on, as the owned message `page_note`
`{ note: 'announcement-closed', heading, conversationId }`; the worker answers at once and posts
`POST /page-note` outside the tab's queue, which logs one line with ChatGPT's heading (≤ 80
characters, no quotes or control characters), at most once a minute per chat and heading.
The same message says why a page held a queued message back (2026-10-30: a queued Continue sat
unsent for 17 minutes on a healthy-looking page with nothing in the log): `{ note: 'input-held',
reason, inputId, conversationId }` from `acceptDesktopInput` when ChatGPT still shows an answer running
(`still-answering`), the page holds a turn ChatGPT no longer shows running (`turn-held`), a tool call
runs (`tool-running`), an automatic Continue's question is not the
page's last one (`recovery-question-changed`) or cannot be read (`recovery-question-unreadable`), its
unfinished turn is not proved yet (`recovery-not-ready`), or the visible-composer wait ends without a
usable box (`page-moved` for a reload or navigation, `chat-moved-on` for a new message, turn or progress on the same chat, `question-gone` when the question captured before is no longer on the page, `no-composer`, `composer-hidden`). `/page-note` logs `bridge: the page of
<chat> held queued message <id> back: <why>` once a minute per chat (a new chat: per message) and
reason. The page says nothing once the tab shows another chat or the person stopped the automatic
Continue, and `inputId` must be a UUID. An automatic Continue held for `recovery-question-changed`
without a break of more than 5 minutes, and with no other hold reason in between, for 30 minutes is retired (`retireMismatchedRecoveryInput`:
cancelled with its reason, `recovery.ended: 'page-final'`); it would only answer the wrong question
(2026-11-02: one sat queued for eleven hours). The `recovery-question-changed` note also carries `newestUser` (the id of
the question the page read, at most 256 characters, no control characters) and `documentSince` (`performance.timeOrigin`, whole
milliseconds); the extension worker forwards both only on that reason, and an older page says neither. The bridge reads them
as proof that ChatGPT's saved copy stopped following the chat (#2184: after its history limit ChatGPT kept a Goal chat's
first 7 s of a turn only; the live page streamed on and the browser acknowledged two Continues, but every reload read the
older copy, and nothing owned the chat for hours). `noteSavedCopyBehind` counts a document only when the page read a question
the app recorded for the chat, older than the newest `user_message` the app recorded, and the document loaded at least
5 minutes after that newer message; two such documents at least 10 minutes apart are the proof. Then, only for a chat
with Goal or Loop on that is not blocked, not working (no turn the page reports, no activity grant, no running call) has
no turn the recorder or a page still reports (however old: `chatIsWorkingNow`'s one-hour limit does not apply) and has
no open Compact & Resume, the session goes on in a new chat from its saved summary (`resumeFromSavedSummary`), once per
chat and process, and the log says `ChatGPT's saved copy of this chat lacks the message the browser delivered`. A page that
read no question, an unknown one, or the newest one itself proves nothing (a newer question a person typed is the newest one the page then reads). Internal busy states
(another delivery, a model read, a Goal draft) stay unlogged. A dialog with a field
(Settings, Rename, a form) is left alone and keeps holding input as before.
A worker given up for time after a page claimed it (no page-reported failure) is a late-start
candidate for `LATE_START_WINDOW_MS`, in memory only (#1086: on a memory-starved machine a page's
reports reached the app 20–90 s after it sent). A `sent` ACK with a conversation from the page
that claimed it is then settled by `adoptLateWorker`: the same failed worker rejoins its family
(live, or parked and woken) when its chat is free and a slot is free, its inbox is restored and
the prime gets `[worker-N started late]`; otherwise the chat goes on the retired-worker fence and
the prime gets `[worker-N started late, outside the run]`. Either way the ACK gets one durable
final receipt (committed or terminal-failure); any other late ACK is still `no_such_command`.
The page side has to send that ACK: a worker page's deadline forbids its Send click, not the report
of one already made, so after the click `CLF_DOM.send` (`stillCurrentAfterClick`) and the wait for
the new chat id hold only the exact send lifetime. A resume keeps the deadline throughout.
A worker page then waits for its exact receipt in 40 s rounds for up to `WORKER_RECEIPT_WAIT_MS`
(a hidden tab on a starved machine drew it minutes late), and sends its ACK again with backoff
while the extension gives no answer (its worker was stopped or restarting and nothing reached the
outbox). Both stop when the page or its send lifetime ends.
Before that, a worker's first wait for ChatGPT's message box uses its remaining budget less 20 s
(a resume or wake keeps 12 s), and a box that never appeared is reported as
`content_bootstrap_composer_never_ready`, apart from one lost after model selection (#1086).
Historical worker failures remain visible in status and history, but only live workers produce
the transient waiting caption. A current canonical final
uses the same completion reader as Continue/Goal and releases the worker before silence,
including a textless native final or missing page-local turn identity.
The bridge listens to existing broker state changes to retire old activity grants and repair
tokens synchronously, whether sleep came from MCP, an observed final or maintenance. A later
wake does not revive those tokens. New repair requests for sleeping/terminal workers are refused;
their stored conversation, report, workspace and pending work remain available.
A newly admitted wake may request recovery of its exact absent chat through that same owner.
After the session read, recheck the command object, lifecycle, unclaimed browser ownership,
undelivered messages, page absence, manual departure, Stop and current recovery settings.
Only a live broker slot grants or refuses worker recovery; parked prime history cannot veto
a later ordinary turn. Tests: `bridge.test.ts`, including cancellation during the storage read.

Revival reserves the new assignment with its current inbox task preview and no completion
result. An omitted message label preserves the worker name. The prime can explicitly supply
`messages[].label` (1–60 characters, ideally 1–3 words) when messaging a sleeping worker with a
new job; the single to+text form has none, which keeps the agents schema inside its measured
byte budget (`mcp.test.ts`) without trimming existing guidance. Labels cannot rename active workers or primes; conflicting
names in one batch are rejected before mutation. The app does not infer task identity from prose.
Rejected acceptance restores that prior metadata; accepted work keeps its new metadata even
if browser wake fails. Historical reports remain in the prime inbox and recorded history.
A failed wake (`failWorkerRevival`) returns the worker to sleep and tells the prime; two in a row
with nothing heard from the chat (`WAKE_FAILURES_BEFORE_GIVING_UP`) end it as revivable-failed.
A page that redeemed the wake and failed before the native Send (no usable composer before or after
model selection, or a send refused as `draft-changed`, `page-busy`, `mention-changed` or
`send-not-ready`) acks with `detail: 'transient'`; the broker keeps the worker `waking` and asks for
the same revival again after `TRANSIENT_WAKE_RETRY_MS` (15 s), at most `TRANSIENT_WAKE_RETRIES`
(2) times per chat, without a prime report; the next one counts as an ordinary strike. A wake that
expires unredeemed (the chat never showed a message box) still counts at once (#1086).
A worker proving it never stopped clears its obsolete result while retaining the same task.
The local UI swarm projection also includes dormant workers in `retainedWorkers`, so parking
a family preserves its displayed name and task. The panel matches the exact worker conversation;
caller/model status remains scoped separately.
After a critical broker snapshot is written, its bounded name/task presentation is projected into
the exact worker session's `workerAssignment`, in the background: neither the acceptance barrier
nor startup waits on it, and unchanged workers skip the store. Startup projects the saved snapshot
itself, so families its restore prunes as expired keep their names. The session archive supplies historical labels/tasks after broker eviction;
it never grants slots, routing or revival authority, and a failed broker write projects nothing.
Legacy plain-text briefs with multiple `Your task:` boundaries remain intact rather than guessing
which authored section to discard. The panel shows tool activity only when its recorded timestamp
is newer than the last finish report and turn end, and belongs at or after the current turn start.

After a worker reaches its own 400k estimated-context ceiling, its next stop becomes terminal
and it is no longer reusable. Do not interrupt its current useful work merely for that ceiling.
Open-turn silence is not itself such a stop: after the bounded recovery attempt, a ceiling worker
with an unresolved turn may park with its slot free but no new-task wake authority. When durable
request/turn identity was already known before parking, only activity proven against that retained
response may reclaim the slot; a new turn in the same chat cannot. Without that exact identity the
worker stays parked until terminal evidence arrives. A finish proven to belong to that retained
response, a current canonical final, user block/clear/disable, or other durable terminal lifecycle
evidence still ends it normally.
Status/message remeasure sleepers before revival. A terminal worker can be replaced deliberately;
raising the user's worker cap is not a substitute for lifecycle correctness.
`/status` and `/activity` hand the browser every unclaimed wake as `revivals` (oldest first, at
most 16) beside the legacy single `revival`; the extension remembers each one and routes or opens
them in one pass. Handing out only the oldest held every later wake behind a slow one until the
revival deadline (#882). Redeem stays the one ownership boundary per wake.
A wake still waits for an empty editor (`composerSubmitReady`), but ChatGPT keeps unsent editor
text as the chat's draft and restores it when the chat opens again; a wake whose Send never
landed then blocked every later wake into that chat until its deadline. While all other
readiness holds, the page reclaims an editor whose whole text ends with the wake's own closing
sentence (`clearRevivalResidue`, matching `planRevivalText`); anything added after it, an
attachment or a busy page keeps the draft.

Detached means browser attachment is missing, not necessarily that tool execution died. An
exact call can prove the worker server-side alive; a new page can reattach it. During waking,
an already-alive proof may cancel an unclaimed reopen, but after handout the existing operation
owns delivery. A new accepted call/turn proves post-delivery activation. A replayed old final
must not put the revived worker back to sleep.
The native turn can reach the recorder before the send ACK. Both ACK and observation handling
reconcile the exact delivered command with recorded starts since its document claim, then use
the same durable final/report boundary. A tool-free answer must settle in either arrival order;
old turns, another run and a replaced command cannot supply that proof.

Broker mutations stage and durably publish the exact run object; async rollback must not
restore another family's state. Disable parks families; Clear deliberately discards the
broker's retained history/fences. Dormant families are bounded (16 / seven days). Retirement
and browser close are separate: a sleeping worker becomes eligible for page reuse after two
quiet minutes and page closure after five (§14), while remaining available for revival by its
exact conversation id. A context-limited sleeper retaining an unresolved current turn is not a
reuse/close candidate until that turn resolves. Compact & Resume transfers every active and parked
fleet of that prime
in the same transaction. A newly attributed fleet joins an already-open handoff, including the
commit publication gap. Old source requests retain their historical proof and cannot reacquire
prime authority in the successor. Distinct fleets remain distinct; process custody stays with
the same durable session.

### A chat's automatic step waits for its own workers

A prime that delegated half its task has not finished it. Its workers report back into the same
conversation, so taking the next Goal/Loop decision while they run reads a context that is about
to change and then types the instruction into a chat that is still being worked on. When
`multiAgent.waitForSubAgents` is on, that decision waits.

`agents.ts::waitingForSubAgents` is the one owner of that answer, because worker state lives
there. It resolves through the same per-family lookup (`runForConversation`) and the private
`workingWorkers` that `freeWorkerSlots` already trusts, so one family can never hold another,
an invited worker already counts, and an unknown, ambiguous, runless or workerless chat never
waits: a hold can only come from work this exact chat started. The predicate lives here rather
than in `bridge.ts` because `bridge.ts` imports `session/finish.js` and the finish decision needs
the same answer, so a predicate in the bridge would close an import cycle.

Three consumers needed that one fact. `owedPickups` deletes the owed key while its workers run
instead of teaching each caller to skip it, which covers the pre-action re-check, the silence
re-check and the handout from a single rule, and spends nothing: no attempt, no backoff window,
no schedule movement; the debt is collected on the first sweep after the last worker stops.
`goalWaitFor` returns a `workers` reason that `sessionControlsFor` and `/activity` already both
read, with no `until` because the end of the wait is not a moment this app can predict, so both
UIs name the wait without inventing a countdown. `prepareNotice` returns before the provider call
that drafts the automatic decision and **releases** the hold rather than leaving it held, so the
user's own answer is never stuck behind workers they did not ask about; the durable reply
obligation survives and the pickup tree collects it later. A notice-only hold is untouched.
For the window only, `sessionControlsFor` passes the session's `browserRecoveryDismissedAt`: a
pending turn whose tab the person closed reports `closed` (after `tools`/`workers`), shown without
spinner or countdown as "Paused until this chat is open in the browser", with the sidebar row's
"Open this chat in your browser" action (`openSessionChat`) beside it. Recovery waits for that
page, so "Answer settling" there spun until the obligation's TTL. `/activity` never sees `closed`:
the page asking is the return that clears the dismissal.

The wait cannot starve the reports it is waiting for: worker reports reach their prime through
the kernel's caller offer, never through the browser outbox. `/goal/draft` needed no change; it
already answers `409 chat_still_working` and the extension already retries that code.

The app's configurable worker capacity is distinct from the coding agent's delegation policy
in §19. Do not infer permission to launch development subagents from a product feature toggle.

## 17. Goal and Loop: durable intent, replaceable decisions

**Intent:** preserve the original user task and accepted corrections, notice a legitimate
completion boundary, and decide whether another useful instruction is owed. Goal can stop
when its finish line is met. Loop continues improving/checking within that task until Off;
it must not invent an unrelated project just to keep generating.

**Repeating Goal.** Goal sees answers, not tool results. When the last three rounds of a Goal chat end in the same visible answer (case, punctuation and spacing ignored), a `continue` decision is not sent: `pauseRepeatingGoal` switches Goal off for that chat, records a timeline note naming the answer, and shows the translated `Goal paused` desktop notice (`STOP_NOTICE_TEXTS`). Loop is exempt.

`goal.ts` owns objectives, chat switches, reply obligations, helper roles and decision attempts.
`shared/goal.ts` owns bounded prompt/contracts; `goal.ts` projects applicability and the outbox
owns actual delivery. An objective, an enabled mode, an unfinished reply obligation,
a provider attempt and a browser send are five different facts.

### Modes, controls and boundaries

Per-chat explicit Off defeats an existing objective. Without an explicit override, effective
policy derives from the configured master/default and objective. Deliberate On rearms the
latest eligible stable reply with a new acceptance identity; Off retires that obligation and
its pending attempt. Objective text survives Off/completion for later reuse. Repeated On → Off
→ On → Off must operate on current durable authority, not an old callback's enabled snapshot.
Master Off clears ordinary chat overrides while keeping internal helper-role records.

**Durable control publication.** `setGoalSwitchNow` and `setGoalObjectiveNow` use
`saveGoalControl`: serialize the save, stage its snapshot outside the accepted maps, and
publish only after `writeDurableNow` succeeds. Synchronous clear/set/restore operations fence
pending saves; unrelated ledger changes cause rebasing. Compact & Resume retires pending
source-switch saves and retargets pending objective saves to the replacement conversation.
Failed or superseded saves repair disk from the current accepted projection rather than
rolling memory back over newer changes. `test/goal-control-race.test.ts` covers delayed and
rejected renames, supersession, movement, rebasing and corrective-write failures. This is the
per-ledger publication boundary; master/config/secret changes remain separate ledgers (§21).

Named saves stage Off with a `pendingObjective` token; only durable objective and reply acceptance permit On.
Master Off, restart, resume or malformed markers retain a revoked (`null`) Off fence; only named retry removes it.
Master Off waits for durable repair; other settings steps continue on error. Stale switch receipts have no side effects.
At 400 rows evict only safe ordinary preferences after durable acceptance; protect helpers, fences and Off with objectives.
Rejected admissions retain Off fences above 400; refuse new saves without safe eviction, allow existing retries while Off. No cross-file rollback.
For normal Compact & Resume and resume-shadow repair, move interrupted text only behind a durable destination Off fence.
Failed writes preserve source text; a newer destination objective wins, with source Off and a durable `resumeRetainedFor` disposition.
Normal committed lineage may retire an empty moved source fence; historical shadow sources retain it.
The browser applies a named-save reply and releases its busy guard only within the owning visit.

Deliberate On files/rearms an obligation **only when the chat is idle**: a proven eligible final
or an exhausted model-specific silence/failure window with no current work. Generating chats,
running MCP calls and an unexpired ten-/two-minute window do not file a ticket merely because
the switch toggled. The switch stays enabled for the next eligible boundary. A stopped/failed
answer with no final can be rearmed deliberately after that gate using its exact recorded end;
do not fabricate final prose or a refresh receipt. Check current switch identity and work again
after asynchronous reads so rapid Off/On and a new turn cannot publish stale debt.
If the switch stayed Off through a proven silence recovery, the same Goal ledger retains only
a handled source record. This creates no pending ticket or draft. Later explicit On can rearm
that exact exhausted source, including an unreconciled open recorder turn, only while no newer
question/work exists and the current model's continuation setting permits it.

Ordinary non-Pro Goal/Loop considers verified **completed final answers**, not interrupted
turns or generic composer idleness. With the finish tool enabled, both Astra Goal and Loop,
and older Pro Loop, default to **Only finish** and may opt into **After this turn + finish**.
`shared/finish.ts::supportsFinishAutomation()` supplies the same model/mode eligibility to main
and renderer. Disabling the finish tool makes after-turn effective for both modes and hides
the unavailable timing choice in desktop and extension, without changing the saved preference.
Re-enabling it restores that preference, which also survives toggles, restart and resume.
The desktop offers the choice for an account-observed eligible composer model before the first
message. A new-chat opening freezes `loopAfterTurn`
in its existing outbox entry; pending edits and the exact send receipt transfer it to the chat
switch through the same serialized automation path. Retry retains that explicit preference.
The legacy `loopAfterTurn`/`proLoopDelivery` field names remain wire/storage compatibility names;
they do not select Loop. Changing delivery retains the selected mode. Extension menu rendering
includes delivery availability and preference in its existing repaint key.

After-turn Goal and Loop use the existing Goal reply ledger for real finals. Unfinished responses
use shared Continue recovery (§14), requiring a local MCP call in the exact source turn. No automatic Goal/Loop
decision is generated from silence or a failed response.
**User decision, 2026-09-13:** every automatic Loop continuation requires at least one recorded,
exactly attributed local MCP call in the source turn, including ordinary completed finals and
finish follow-ups. Native page tools, another turn's calls and unattributed work do not qualify.
The proof is existence in the exact source turn, not a requirement that its call be the latest
stored row. Late attribution backfill without a turn must not erase earlier exact proof.
Explicit user activation may proceed without that proof after the existing idle gate. Only the
activation setter records that exemption in the existing reply ledger; browser parameters or
reply-ID prefixes cannot grant it. Recheck restored automatic debt, provider start and delivery.
This condition does not change ordinary Goal mode or user-message delivery.
Automatic tickets retain exact source ownership. Native busy uses the shared one/five-minute
wait and one Stop claim; uncollected tickets use the shared bounded three-reload 2/5/10 pickup schedule (§14).
A chat that started its own workers defers that pickup and the automatic decision
`session_finish` would otherwise draft until the last of them stops, when the switch asks
for it (§16). The debt is deferred, never spent.
Fresh work and queue priority are checked again before Send. A Thinking-failed notice learned
from an already-confirmed refresh reuses that receipt rather than earning another immediate
reload. Genuine new work retires the receipt.
Historical interim backfill after a refresh must retain an already-filed ticket: a new storage
sequence is not new work. Authored chronology and the recorder's accepted activity grant decide
revocation; genuinely new MCP/interim/user work still revokes the old automatic source.
The default Loop instruction asks for substantial integrated work on large tasks and reconciles
recorded progress after a failed view; only exact shipped defaults migrate, preserving custom text.
Decision helpers/planners and workers cannot recursively start their own Goal/Loop driver.

Stop, block, replacement, a newer turn, mode/settings changes and input revision invalidate
stale decision attempts. User messages/checkpoints take precedence over generated continuation.
Validate the exact source turn, acceptance and current policy again at publication/delivery.
The completion of an HTTP/helper request alone never grants send authority.
Browser draft refusals retain their pickup claim. Read machine errors from the HTTP `data`
envelope or the transport's top-level failure, then use the existing delayed retry/backoff.
`chat_still_working` stays on Answer settling; rate limits and transport failures cannot
release the claim for every activity update to collect again. Off or a new pickup invalidates
the old delayed retry, and a settled refusal waits for a new authorized episode.
The conversation-less Goal opening uses that same page-owned retry loop. When `/goal/open`
returns a structured `retryAfterMs`, the existing wait honors it (never shorter than 15 seconds,
bounded to one hour) instead of polling the provider every 15 seconds through a rate limit.
If a delayed retry yields to temporary native work or compaction after its wait elapsed,
release its page pickup claim. The existing activity feed may collect the same still-pending
server obligation once safe; do not acknowledge it as handled or require a reload to recover.

### Three backends, two different helper roles

| Backend/role | Behavior |
| --- | --- |
| ChatGPT decision helper | Default driver backend. Each Goal/Loop decision uses a Temporary Chat with bounded reference history; outputs a decision, never executes that history. A helper whose model the page could not confirm (`detail: 'model-unconfirmed'`, nothing typed) fails with the retryable `goal_helper_model_unconfirmed`, and `goalHelperSelection` then uses ChatGPT's current selection for 30 minutes (`HELPER_MODEL_FALLBACK_MS`, logged), as for a model the account does not offer; every other helper send failure stays settled. One draft may take `goalRequestTimeoutMs`: 3 min for API backends and a ChatGPT helper at low or medium effort, 5 min at high, 12 min at xhigh/max/ultra, 20 min at Pro (the effort actually used; 2026-11-01: xhigh timed out at 3 min five times in a row). |
| API driver | OpenRouter-compatible default or explicit compatible endpoint/model/key. Supports bounded streamed progress and validated final decision. |
| Goal templates | Offline explicit terminal-marker policy; only Goal supports this backend. Missing/ambiguous expected markers pause rather than infer completion from prose. |
| Temporary planner | Captures a new workflow for the user in Temporary Chat. Shares temporary transport with decision helpers while retaining its staged-workflow role. |

Goal gate, objective and Loop prompts are separately configurable. Default helper selection is
Sol/high in the checked config, but live account metadata governs whether it can be used.
The default prompts use a shared, concise bullet contract: write instructions to the executor,
retain the whole original brief plus later user corrections, and assign substantial coherent
work with implementation, integration and relevant validation together. Worker setup and small
fixes are steps within that work, not separate rounds. Explicitly narrow user requests remain
narrow. Goal stops at the requested outcome; Loop raises the quality of the same outcome without
recursively shrinking to the latest detail or repeating settled reports. Verbatim old defaults
live in `shared/goal-prompt-history.ts` only for exact-match migration; custom wording is preserved.
API model discovery is bounded and cached by endpoint/key; a list entry does not prove an
execution succeeded. Search stays on that main-process catalogue: a bounded name/id query filters
the complete cached listing before results are paged back to the renderer, while an empty query
retains the existing newest-first twenty-at-a-time view. The API reasoning picker uses OpenRouter's per-model `reasoning` metadata,
including supported efforts, mandatory reasoning and the default effort. Absent effort metadata
does not imply support; an explicit null list accepts the gateway's efforts. The selected model's
metadata accompanies every catalogue page, even when its row is on a later page. Saved unsupported
values stay visible until the user changes them or selects another model. Custom endpoints retain
manual effort selection. Exact effort values, including Max and Extra high, pass through the API
request; the browser-helper reasoning setting remains separate. Secrets remain in the main process's encrypted store. Custom endpoints
receive the explicitly assembled reference context; local recording is not a promise that
Goal API requests stay on the device.

The driver context includes canonical authored user messages, stable assistant interim/progress
and final text. **Interim messages remain included when Thinking failed leaves no final answer**:
both the ChatGPT helper and API Loop receive the original task, subsequent user corrections and
canonical interim text once, in chronology. Missing hidden thinking is not permission to drop
public interim prose; app status/error notices are not model-authored work. Goal/Loop and finish
decisions never include recorded tool arguments/results, even on older installs with the tool
preference enabled. `includeToolCalls` now controls handoff briefs only (default Off). The saved
Loop task is supplied in full as a separate instruction on every decision, outside history
selection; newer answers and history limits cannot replace it. Read user-reference history separately so assistant
traffic cannot evict middle corrections before selection. Preserve original task/steering and
committed handoff provenance under the message budget; user references have a larger per-message
allowance and explicit clipping. Exact same-session outbox `finishOwner` identities label known
automatic messages; unknown native user-role rows do not prove human authorship. Both API and
browser receive reference data rather than the helper's own prior assistant turns. Only when
that effective transcript lacks the first human user message, helpers receive a supplemental
original-request reference capped at 20,000 characters, with a visible middle clip preserving
both ends of larger text and a warning when the recorder already truncated it. API providers
may reject requests whose combined messages exceed their context limits. ChatGPT drops this
supplemental block first if it exceeds the active prompt budget, before shortening transcript
history; a large or truncated original alone does not reject the decision. Temporary
planners retain their staged-workflow role. Browser budgeting includes prompts and JSON escaping
inside the complete 96,000-character envelope, or the smaller size learned for this account
(`goal-helper-size.ts`, durable `goal-helper-size`, #1471): a helper prompt ChatGPT took (exact
receipt, `onSentUnanswered`) whose draft then hit its 3-minute timeout makes later prompts at most
60% of its length, never below 16,000 characters; a cancellation or an unsent prompt teaches
nothing, and the learned size is forgotten after 7 days. Each browser decision receives its complete bounded
reference; there is no reusable-helper delta context. The existing `temporary-planner` transport
owns all three helper modes. Verify native Temporary Chat before sending. Accepted helper output
immediately retires its exact tab after fresh document/epoch, idle, pin and draft checks; cleanup
does not wait for a replacement tab. Historical helper role fences remain valid. Clear temporary
answer content before durable state publication; it is not a normal recorded executor task.

The app's existing Goal/Loop composer row shows answer settling and real waiting reasons before
a draft exists, then the generated continuation text and delivery state. Both app controls and
the extension project the same pending reply and activity/listening deadlines. Display countdowns
grant no execution authority. A full canonical final consumes silence immediately, including an
exact final first backfilled after a completed turn; interim prose and Stop/Send changes never do.
A completed MCP-backed response without final text is a recovery indication, not a terminal error:
normal chats use two minutes before reload and one minute of listening after confirmed reload.
An unfinished response uses shared Continue recovery; a canonical final releases Goal/Loop
decision preparation without another silence wait.
Fresh work invalidates that debt and any captured draft, including across async activity reads.
Pro uses ten-minute silence (five on Thinking failed) and five-minute listening/deferral.
If the source reports work before a prepared continuation reaches native Send, abandon that
exact draft without acknowledging its obligation as handled. The existing pending reply owns
a fresh minimum two-minute wait (Pro: five minutes); retries prepare a new decision. Repeated
reports for the retired token cannot extend the deadline or revoke a replacement. The browser's
bounded receipt journal distinguishes pre-send busy cancellation from successful delivery so a
lost deferral response cannot resurrect the old text. App/web name this wait explicitly.

Goal/Loop/planner failures retain machine codes for retry/ownership but publish a separate readable
explanation in app and browser. Missing MCP evidence explains that the previous response made no
local tool call, so lost tool connectivity cannot be established; Loop remains enabled. Do not
claim login is missing or the tunnel is off without evidence. Distinguish input size, helper output
size, provider failures and uncertain delivery. Browser error text wraps instead of truncating.

The `Review Goal completion` setting is off by default. When enabled, a Goal helper reporting
completion without proof is shown as unverified. For an ordinary Goal reply, keep the reply
pending without retrying. At Session finish, keep the existing hold active, ask the model to keep
the turn open, and try to show one notice; record the event as `helper_stop_unverified`.
Missing/false keeps the prior behavior, and Loop's refusal handling is unchanged. The optional
progress `reason` labels this event; it does not prove the Goal is complete.

Provider progress updates one existing timeline row and is never sendable text. Validate the
final bounded decision schema before publication. Goal may return stop/no reply. Loop requires
a continuation and has a bounded three-retry invalid-stop policy. API SSE is used when publishing
progress; legacy plain streaming is compatibility handling, not another driver authority.
A structured `continue` whose reply spells the stop sentinel the protocol's way (capitals `NO_REPLY`/`NO REPLY`,
or `[no reply]`, or the exact reply `no reply`) is read as stop, since it leaks the protocol; ordinary prose that only
says "no reply" (an API that gives no reply, `no-reply@example.com`) or an identifier such as `NO_REPLY_TIMEOUT`
(an underscore belongs to the word) is a real instruction and is typed. The check also runs on the cleaned reply, so
`  no reply` or a sentinel split by a control marker still stops. Legacy plain
text keeps the broader fail-closed rule: the sentinel in any case anywhere means stop.
Cancellation/timeout must release only that exact attempt and leave an honest error/retry state.
Cancelled automatic Continue and finish drafts are historical outbox records, displayed at their creation time
with a timestamp. They must not remain beneath every newer message as though still awaiting Send.
Keep manual failed-send notices and genuinely pending instructions in their existing controls.
Creation time does not establish when the renderer first displayed a card or when it was cancelled.

Reply obligations are durable and bounded (12 hours / 200 rows) with handled tombstones so old
browser observations do not rearm discharged work. A provisional exact `turn:<id>` observation
with `eventSeq=0` survives restart and can later gain durable event-sequence evidence without
rearming an already handled decision. Settings/key replacement cancels and removes stale attempts
while preserving pending source debt; master Off explicitly retires that debt. Helper failure
never counts as a source decision. Settled transport/settings failures retain their retry fence
and do not trigger source reloads while awaiting intervention. Normal and restored committed
resumes share one projection: move objective/switch, retire A's debt, and let B earn its own.
Current persistence/publication exceptions are in §21.

### Goal step reviewer (#1832)

Off by default (`goal.reviewerModel`: `''` off, `'same'` the Goal chat's own model, or a model id
the account offers; an unoffered id falls back to the chat's model with one log line). Settings →
Goal & Loop → Goal says the cost (a second model pass per reviewed step) and the coverage:
only edits made with the edit tools are reviewed, not files changed by commands, and never in Loop.
Chosen while Sub-agents are off, the row offers **Turn on Sub-agents** (Home's own switch, only on
the person's press).

When `acceptGoalReplyNow` records a **pending** Goal reply in `goal` mode, `goal-reviewer.ts`
`startStepReview` (never awaited) reads the step's own edits (`session/turn-changes.ts`, the
"Changed files" records) and, when there are any, writes the brief (`goal-review.ts`): the Goal,
the step's instruction, every changed file with its state, counts and number of edits, then the net
unified diffs (`text-diff.ts`) in first-changed order, whole, as many as fit `REVIEW_BRIEF_CHARS`;
the rest are named for the reviewer to read through Core. The reviewer is a worker in the Goal
chat's **own family** (so the Sub-agents dock and the chat's inbox show it like any worker), marked
`reviewer` in the broker: label "Reviewer", a brief budget of `REVIEW_TEXT_CHARS` (app-written,
never the agents tool's 4,000-character task), never an isolated Git worktree (it must see the
uncommitted step), one per chat, reused (a sleeping one is woken with the next brief through
`stageMessages(..., { review: true })`), replaced when it cannot be woken or the chosen model
changed. No free worker slot: retried every 15 s up to `REVIEW_MAX_MS`, then not reviewed.

It reviews, it doesn't author: in a reviewer's own chat the kernel refuses every tool not marked
read-only before it runs (`reviewerRefusal`, Core, Desktop and plugin tools alike), except
`exec_command`/`write_stdin` (diffs and tests) and the `agents` actions `status` and `finish`; spawning
or messaging a worker is refused, so no other chat can write for it. Commands are not read-only: a test
run can write files, so nothing calls the reviewer read-only, and its brief asks it not to change files. A working reviewer holds its
chat's next Goal step through `waitingForSubAgents`, whatever `waitForSubAgents` says, for at most
`REVIEW_MAX_MS` from when it was asked; `goalWaitFor` names it `reviewer` with that deadline (the
app's Goal row and the page's composer status both say "Waiting for the reviewer").

The draft (`goal.ts run()`) starts when the step ends, before the review is in, so it **waits**
for it (`awaitStepReview`, polling `reviewForDraft` every second): while the review still looks for
a worker slot or runs, up to `REVIEW_MAX_MS` from when it was asked, and no longer once the draft is
replaced. Meanwhile the Goal row shows the `reviewer` wait ("Continues without the review in m:ss"),
not "Preparing a continuation". (VM 141, 2026-10-26: without the wait the helper decided 8 s before
the reviewer answered.) Workers finish under RESULT / CHANGES / VALIDATION / BLOCKERS, so the review
is that RESULT (`reviewAnswer`; the brief says so), else the whole answer. It goes after the helper's
message as `Reviewer: …` (and the helper is told it is there); "No problems found" adds nothing, an
overdue review adds "Reviewer did not answer in time.", and a reviewer that stopped without
answering (failed, cleared) ends the wait at once with "Reviewer could not review this step." An
answer starting `BLOCKING:` pauses Goal (switch off, a timeline note with the finding, the
stopped-chat notice) instead of typing anything; ordinary findings never raise a notice. When the
helper ends the Goal with findings still unsent, they become a note in the chat. Switching the chat's Goal off or to Loop
cancels a review in progress (as the person's own Clear on the worker's row); its chat stays.
Tests: `goal-review.test.ts`, `text-diff.test.ts`, `goal-reviewer.test.ts`, `goal-review-flow.test.ts`,
`kernel-reviewer-readonly.test.ts`, the reviewer cases in `agents.test.ts`, `mcp-worktree-spawn.test.ts`,
`bridge.test.ts`, `renderer-chat-models.test.ts`, `renderer-state.part*.test.ts`, `renderer-timeline.part*.test.ts`
and `content-script.test.ts`.

## 18. Desktop workspace, plugins, connection and native control

Dark is the default theme. Theme selection belongs in Appearance settings; the main header
has no light/dark shortcut. `ui.theme` is `light`, `dark` or `system` (#1914, "Same as system"):
`nativeTheme.themeSource` takes the same value, `src/main/theme.ts` resolves the shown theme for
Electron-drawn parts (window background, Windows title bar, pets, built-in browser, update window)
and repaints them on `nativeTheme` `updated`; the renderer resolves it through
`prefers-color-scheme` and repaints on its change. Palette edits apply to the theme shown now. Files and worker-panel controls attach to the header independently
of appearance controls.

### Renderer and IPC

The Windows composer dictation control uses `preload/index.ts`'s fixed
`dictationSupported`, `startDictation`, `stopDictation` and
`onDictationEvent` methods. `main/dictation.ts` alone owns a Windows
PowerShell recognizer child and sends validated `shared/dictation.ts` events
(`status`, `partial`, `final`, `error`) to its originating `webContents`. The child
dictates with Windows' own `Windows.Media.SpeechRecognition` engine (online, with
punctuation) and falls back to offline `System.Speech` when that cannot run;
`status: 'listening'` carries `engine: 'modern' | 'legacy'`, and the renderer tells
the person when only the basic engine listens. Its fixed error sentences are catalog
keys. Only an explicit microphone click, or holding Ctrl+Shift+Space in the composer on
Windows (Ctrl+Space belongs to Chinese IMEs there), starts it; letting go of the held keys
(or the window losing focus) stops it like a second click, and the tooltip names the chord
only on the platform that gets it;
the renderer owns the current composer draft, stops on manual edits/navigation,
and never sends recognized text automatically. Stop creates a per-session stop file
that the child polls; it then finishes the phrase in progress and exits, with 4 s
before it is killed. App `before-quit` kills the child synchronously, and the
PowerShell event loop checks the owning app's PID each second so a crashed/killed
app cannot leave an orphan recording. `scripts/fixtures/smoke-dictation-parent-windows.cjs`
parses the whole script with PowerShell and runs its loop without a microphone. No audio enters IPC or storage;
macOS/Linux hide this Windows-only control.

A code block in a rendered answer (`renderedMessage`) gets a header naming the fence's language, read
from its `code` element's `language-*` class before the sanitizer drops classes ("Code" without one),
and Copy, Wrap and Save. Wrap folds only that block's long lines and is not remembered. Save calls
`saveCode({ text, name })` → `code:save`: `name` is a bare `snippet.<ext>` (the extension from the
language, else `txt`; `ipc.ts` refuses anything else) that `main/code-file.ts` only suggests in
Downloads; the native save dialog picks the path, the text is written beside it and renamed over it
(a replaced file keeps its permissions from the first byte written and stays whole if the write
fails; a file whose permissions cannot be read is not touched), and the reply is
`{ done: 'saved', name }` or `{ done: 'cancelled' }`.

Interface icons use one system: the bundled Phosphor font (`renderer/icons.css`, built from
`@phosphor-icons/web`). Code names an icon by meaning (`icon('i-retry')`) and `dom.ts` `ICONS`
alone picks its glyph; static markup names the glyph class. `--ico` sizes the layout box and
`--glyph` the drawing, which stays 17px in compact controls except carets and small dismiss
marks. Do not add hand-drawn SVG icons; the sprite keeps only the product mark.
`test/icon-font.test.ts` checks names, package codepoints and stray SVG.

`renderer/pet-machine.ts` owns the optional Tur Tur Sahur companion's gesture,
animation and autonomous-action state. `renderer/pet.ts` projects it with Pointer
Events and one visible-window animation clock. The composer launcher and context
menu share visibility/position in the validated renderer preference
`cos.ui.turTurPet.v1`. The machine's next frame/phase/decision deadline owns each
wake: stationary sprites sleep until that deadline; travel and interpolated props
retain display-frame updates. Menus, hidden documents and static reduced-motion
poses park the clock. One pending timer or animation frame is cancelled on pause,
interaction rescheduling and disposal. Deliberate frame holds count in full while
unexpected stalls beyond the requested wake retain a 100 ms allowance. DOM paint
only writes changed values; target/hit visibility is resolved once per paint.
These preferences grant no backend permission. Hide, drag and viewport
changes retire scene props synchronously. Reduced motion disables autonomous
travel/actions while keeping static click feedback. Company targets are plain DOM
text; bat, bin and hit effects carry no company logos. `pet-assets/animations.json`
maps 96 local character frames with contact/release timing. Asset production and
regeneration are documented in `docs/pet/PRODUCTION.md`; pet unit/DOM tests, `scripts/verify-pet-overlay-electron.cjs` and `scripts/verify-pet-toggle.cjs`
cover this owner without provider conversations.
`scripts/verify-pet-performance.cjs` measures the production pet in isolated
Electron with unchanged artwork, process CPU deltas and actual animation wakes.
On Windows the desktop Pets host must receive a bounded native shape before it is
shown, and it stays bounded to the visible pet/tray/menu regions while click-through.
The `pet-overlay:bounds` projection advertises that idle-shape requirement to the
renderer; Linux/macOS retain their existing full click-through visual-surface contract.
The overlay window runs in the private in-memory partition `cos-pet-overlay`, never a `persist:` one: a
saved-data session opens Chromium's cookie store, and on macOS that asks for the "Safe Storage" Keychain
key as soon as a pet is shown. Where each desktop pet stands is saved by the app itself, in the `pet-library`
durable state (`positions`, `{ x, y }` per pet id, plus an optional `positionOrder` id list, oldest first, that decides which saved position makes room at 201 entries; cleaned and bounded on load, dropped with the pet). The overlay
preload reads it with `pets:positions` and saves a drop with `pets:position` (`{ id, x, y }`, strict zod; an
unknown pet, a non-finite number or a value beyond 100,000 is refused). The old `localStorage` positions
(`cos.ui.petDesktop.<id>.v1`) are not read: pets stand at their default place once after the update.

`renderer/main.ts` owns the shell/setup/settings; `chat.ts` owns sessions, composer and timeline.
Projects, workers, plans, model choice, usage and plugins have focused modules (§4). The renderer
calls a fixed `preload/index.ts` allowlist into validated `ipc.ts`/`plugins-ipc.ts` handlers.
No arbitrary IPC invocation, Node access, filesystem path opening or renderer-side secret store.
Changing the selected session synchronously retires prior data/control ownership and handoff.
Keep the last painted transcript and images inert while the destination detail loads, then
replace them directly; queue/status repaints must not flash the New Chat welcome screen.
A failed destination read clears retained rows. The welcome belongs only to explicit New Chat.
Unbound local sessions do not request provider-only controls. The timeline and pending-message
projection reconcile exact input/native message identities in the same paint: keep an accepted
bubble until its history arrives (including an early unattributed extension `user_message` echo on the
mounted newest page once text and media readiness match after authorization/dispatch, scoped by
`user_message.conversationId` on multi-chat or rotated sessions and ignoring other conversations'
late user messages when choosing the newest echo while still treating unattributed later questions
conservatively), then remove its pending copy. Unchanged pending rows stay mounted.
The outbox's `historySeq` is the store-confirmed canonical origin. Once the loaded publication
cursor covers it, the pending projection cannot resurrect that input when its history page is
evicted. Historical browsing leaves committed inputs with history. Never infer membership from
the minimum event timestamp: old observations and tool start times can occur on newer pages.
Pushes and async loads are scoped to selection/draft generation; a late load must not overwrite
focused edits or a newer A → B → A view.
The Scheduled list coalesces overlapping refreshes, but a mutation waits for only one read requested
after the mutation; a continuing `session:changed` stream must not keep its controls disabled.
The Refresh button remains enabled and keyboard-focusable during reads and exposes the read state
through `aria-busy`; only an active mutation disables it. A successful background read clears a
load error, never an action error.
`session:changed` carries a `SessionChange`: the recorder coalesces the exact local ids it
wrote in one 400 ms burst (`sessionIds`; input-history offered → confirmed revisions publish
their owner there too), and a mutation without enumerable owners, such as image-storage
cleanup, sends `allTranscripts`. A payload-less push refreshes only catalog/controls. The
scheduled refresh rereads the selected transcript only when it is named, all transcripts are
invalidated, or its refreshed summary's `updatedAt`/`events` differ from those its last live-tail
read was requested against; manual/visible refreshes still reread. Losing the selected row from the catalog clears its transcript.

Setup's Access step (after Folder) offers Full access, Files and terminal, and Read only, and
under them, folded, the Workspace permission surface itself: `placePermissions` moves that one
DOM surface into Setup while Setup is shown, so there is never a second permission control or
store. Any choice completes the step; read-only or a mix without create/edit/command still ends
on all set, but Ready marks the access row and says how to change it. A recovered (unreadable)
settings file reports `settingsRecovered` until read-only is switched off. The unavailable
Desktop card links to the same step. Fresh installs start with automatic plugin refresh on;
older and recovered configs keep it off. `scripts/verify-setup-access.cjs` checks the shared
surface, the saves and Ready in the production renderer.

First-run Setup keeps the six-step flow, with reviewed screenshots in `renderer/setup-images/`
and translated numbered highlights in `renderer/setup-guide.ts`. Sensitive identifiers must
be removed from asset pixels before inclusion; an HTML overlay is never a privacy boundary.
The guide names the bottom ChatGPT workspaces field, restricted Tunnels Read + Use, a running
tunnel before plugin creation, Settings → Security and login → Developer mode, Plugins → +,
and Authentication → No Auth. Desktop tunnel entry and its connector card start collapsed with
an explicit optional label; status pushes preserve disclosure state and do not enable it.
One tunnel image and one Security and login image avoid duplicate paths. Both plugin images
remain visible together, side by side when space permits and stacked at narrow widths, with
translated written callouts anchored to the highlighted controls and native enlargement. Required Core tunnel/API-key fields
have a subtle blue empty state; a stored key satisfies it without exposing the secret. Optional
Desktop fields are not marked required. Setup assets contain no embedded image metadata.
The final Setup card uses the supplied `tool-approval.jpg` screenshot at compact width and
explains ChatGPT's Always allow separately from Plugins' Allow all actions. The existing
authorized model-discovery browser handoff emits `setup:toolApprovalNotice` only after its
dispatch succeeds and only once a Core tunnel ID is saved: before that, ChatGPT cannot call a tool,
so a fresh install no longer sees "One last step" at step 0. `renderer/tool-approval.ts` shows the same reminder once until dismissed;
only dismissal persists the local acknowledgement. The permanent card remains available.
This presentation event proves neither a newly opened tab nor provider approval, and grants
no browser-opening or tool authority. A passive discovery or failed handoff emits no reminder.
`scripts/verify-setup-guide.cjs` checks production renderer modules/styles in an isolated UI-only
Electron fixture, including simultaneous images, zoom, translated labels and native enlargement.

The sidebar groups local projects/sessions, exposes worker state and retains deliberate width
and expansion preferences. Project chat titles align with the project name. Groups initially
start collapsed; a summary pointer/keyboard click commits its disclosure intent before a repaint.
Activity repaints preserve the focused project summary without taking composer focus, and repeated
activation of the already visible chat panel does not start another sidebar refresh.
Selecting a project chat or project-scoped New Chat deliberately expands that group. An open
group initially shows five parent chats; Show more adds eight, preserving expanded worker children
and the selected task. `renderer/sidebar-order.ts` owns a bounded localStorage presentation order:
dragging or Alt+Up/Down moves a parent and its worker children within its current project or
unfiled group. A drag beyond the group clamps to its first/last visible slot; it cannot change
project ownership. Pointer custody defers row replacement during live refresh and revalidates
membership before saving. Off-page order survives partial list refreshes.
`renderer/chat-cycle.ts`: Ctrl+Tab / Ctrl+Shift+Tab (Ctrl on macOS too, as in browsers) open the
next/previous chat in the drawn sidebar order, tree or Inbox, wrapping at the ends. Rows inside a
closed disclosure (a collapsed project, Settled) are skipped. The step clicks the row, so selection
and the Chat screen follow the click path; keyboard focus in the list moves to the new row. It does
nothing inside the terminal, the file editor, a rename field, an open dialog or a picker popup, nor
while Settings hides the list.
`renderer/sidebar-pins.ts` keeps pinned chats (#1133) as a bounded localStorage preference (500 ids;
the oldest gives way, a pin is never refused). A pinned chat leads its own list (main Chats or its
project) and has its own drag scope `pinned:<scope>`, so manual order is kept inside the pinned and
unpinned groups and a drag never crosses between them. Only recorded chats are pinnable, never
workers or unattributed activity. Pinned rows carry a quiet pin mark at rest (it makes way for the
row's "⋯" on hover, focus or while its menu is open), and Pin chat/Unpin chat is the first item of
the chat's row menu, keeping keyboard focus on the rebuilt row's menu button.
Chat groups (#1038) are named groups inside a project, one level deep, for sorting its chats; they
never change a chat's project, folder, permissions or anything a tool call sees. `main/chat-groups.ts`
keeps them in the durable store `chat-groups` (`{ version: 1, groups: [{ id, projectId, name,
createdAt }], members: { sessionId: groupId } }`; names trimmed and folded, 1–60 characters; up to
100 groups per project and 5000 grouped chats; a corrupt store starts empty). IPC `chatGroups:get`,
`chatGroups:create` (project must exist and not be removed; returns `{ group, state }`),
`chatGroups:rename`, `chatGroups:delete` (its chats stay in the project, ungrouped) and
`chatGroups:assign { sessionId, groupId | null }` (only a non-worker chat of the group's own project);
deleting a chat forgets its membership. A membership counts only while its chat is a non-worker chat
of the group's project (`chatGroupOf`). The sidebar draws a project's groups first, ordered with the
drag scope `groups:<projectId>`, each with its chats in scope `group:<groupId>` (pinned first, paged
like the project), then the project's ungrouped chats. A group holding the open chat shows open.
Project menu: New group; chat menu: Move to group (this project's groups, New group…) and Remove
from group. Names use the shared in-app dialog `renderer/name-dialog.ts`.
Move to project (#1919) changes a main chat's project, unlike the one-time binding: IPC
`sessions:moveProject { sessionId, projectId | null, groupId? }` → `{ from, fromGroup, groups, summaries }`
(`summaries`: the moved chats' fresh summaries, which the sidebar puts on rows it already shows). Main
(`moveChatToProject` in `projects.ts`, `moveSessionProject` in the store) refuses a worker or helper
chat and a missing or removed project, allows a project whose folder is missing, moves every
descendant sub-agent and helper chat (by `origin.fromSessionId`) with it, sub-agents first and the
main chat last, and on a move to the project the chat already has moves only the family members
left behind by an earlier move that stopped half way; never a branch, logs the
move, and sets `projectChosen: true` on each summary, which stops `bindChatToLinkedProject` from
binding it again. Moved into a project, the chat's commands then run in that project's folder (the
binding is the workspace authority); moved out (\`null\`), they run in the folder the chat worked in
before. Moves of one chat run one at a time, so each reports the project it replaced (for Undo);
moved into a project, the summary gets `projectNotePending`, and the person's next message there
(`personsMessage` in ipc.ts: not an opening, automatic Continue, decision, finish or rotation step)
carries the project's folder line once (`prepareSkillFollowup(..., projectNote)`, the same line a new
chat there starts with); the flag clears when that message is delivered (`clearProjectNote`), so a
failed send carries it again. Moving out clears it; nothing is sent to ChatGPT and a linked ChatGPT Project keeps the conversation.
**Related folders (#1689)** are context for a project's chats, never extra project roots.
`LocalProject.relatedFolders` holds approved folders' own paths (`Root.path`), at most ten, set
only through `setRelatedFolders` (IPC `projects:related-set`; `projects:related` returns
`RelatedFolderView`s): each must be an approved folder, the project's own is skipped, the same
folder is kept once (compared as paths, not text), and a damaged list reads as none. Nothing else
changes: the working directory, AGENTS.md (only the project's), Files, the terminal, Git, Review,
worktrees and permissions stay with the project's folder. The opening message's project header,
and the once-only project note, add one line after the project directory naming the *available*
ones by their virtual names (`relatedFoldersLine`, read when the message is prepared, so never
stale); one no longer approved or no longer there is Unavailable in the dialog and left out. A
worker in its own worktree gets no such line. A change marks `projectNotePending` on the project's
main chats used in the last 30 days; a committed Compact & Resume (`rebindSession` with a handoff
id) marks it too, so the new chat hears the project folder and the current list with the person's
next message. Old messages are never rewritten. The renderer offers it as the project menu's
"Related folders…" (`i-related`, a link, unlike the groups' folder) and a dialog
(`related-folders-dialog.ts`); the project row's hover text lists them; there are no extra sidebar rows.
`placeMovedChat` drops the old group membership or joins `groupId` of the new project. The renderer
offers it in the chat menu (projects, then No project) and by dragging a chat row onto a project or
group (`SidebarDrop` in `sidebar-order.ts`, highlight `.is-drop-target`; Escape cancels), then shows
a toast with Undo (`toast(message, action)`, 6 s, kept while pointed at), which moves it back to
`from` and `fromGroup`. A project's row has a + New chat button, and New chat leads its menu.
Date headings (#1919, `renderer/date-sections.ts`): the chats list and each project's ungrouped list
show Today, Yesterday, Previous 7 days, Previous 30 days, this year's months, then years, by
`updatedAt`; pinned chats come first without one; a heading appears only when a chat is older than
every section shown so far, so a chat dragged above older ones never repeats a heading.
The worker drawer is a read-only split view of the selected worker's own recorded conversation;
opening it never switches the prime composer. Its cards show the scoped worker id, task, observed
current-conversation model and broker status when known, falling back to recorded session activity.
Unknown models stay absent rather than borrowing a configured default.
Whole project groups use the same bounded order owner in a separate scope. Dragging a
project summary or pressing Alt+Up/Down moves the group without changing any chat's project;
the summary handle keeps focus and disclosure state. Group order survives reload.
`renderer/sidebar-completion.ts` owns only device-local read state for completed chat rows.
Existing session completion evidence remains authoritative: active chats keep the per-chat spinner,
a completed background chat gets a static accent marker until selected, and a selected chat's
completion is acknowledged locally without writing session metadata. The receipt advances only after
the current selection/load generation has successfully rendered that conversation at the live tail;
failed or stale selection loads leave it unseen. A first-run baseline prevents historical completions
from appearing unread after an update, and the stored receipts stay bounded. Mark all as seen
(`markAllSeen`, one write) acknowledges every row that shows New response: the sidebar header's
check button, shown only while one does, covers all chats, and a project's menu, holding the item only
while one of its chats does, covers that project. A working chat has no completion to acknowledge and keeps its spinner.
`sessions:list` (`readSessionList`, `SessionList`) carries per-chat states only the main process
holds, as ChatGPT conversation ids, each keyed like `blocked`: `approval` (`approvalWaitingChats()`,
the recovery hold's own 75 s freshness rule) and `recoveryStopped` (`recoveryStoppedChats()` in
bridge.ts: exactly the chats whose `sessionRecoveryCountdowns` reads `pickup-stopped`, asked only of
sessions with a durable stop mark, so a list with none costs nothing). The pageless verdict
(`pagelessChats`) is deliberately not in `recoveryStopped`: it is in memory, keeps no obligation and
lifts when the page polls. The selected chat's own controls (`sessions:controls`, `SessionControlsView`)
carry it as `pageless`, and its unfinished turn's caption then reads "Stopped · open this chat's tab
again to continue" instead of nothing (#1787). While a turn's caption counts, the window asks for the
controls again every 20 s (`RUNNING_CONTROLS_RECHECK_MS`): an activity window can run out with nothing
new written to the chat, and the caption had counted on for hours. "Last turn failed and nothing followed" needs no field:
`!activeTurnId && lastTurnOutcome` is `failed` or `stalled` (`interrupted` is usually followed by a
fresh turn: rotation, automatic Continue, a replacing message).
The chat keeps the current input queue/plan visible alongside a
paged transcript. Main owns durable mutation acknowledgements; renderer optimism is not a
receipt. Native edit context menus respect the focused editable control and selection.
The timeline retains each exact tool row. It folds five or more consecutive successful agent
status checks or waits on the same process inside the existing activity disclosure, preserving
each row on expansion; a failed call breaks the fold. Tool diff counts and shell/result
headers are projections of recorded data, not new execution or completion evidence.
A turn's work reads in rounds, as ChatGPT draws it (`renderer/timeline-rounds.ts`, pure). A round
is what the model said before a step, the step's activity (this app's calls, ChatGPT's own steps,
agent messages) and the recap ChatGPT closes it with. The sentences stand as prose in the interim
style; the activity folds under one disclosure titled with the recap and a check once the round is
done, else with its latest action; a lone action without a recap stays its own row. The rounds come
from the turn's outline when one was recorded (`shared/turn-trace.ts`): its sentences, recaps and
answer id in ChatGPT's order. Recorded calls are aligned with the outline's calls as the longest
order-preserving match on tool name, preferring calls that started within 90 s of when the page
first showed them; ChatGPT can show calls that never reached this app (a 22-minute turn on
2026-10-07 showed 106 and recorded 92), so unmatched outline calls stay unmatched. A recorded call
the outline does not show joins ChatGPT's code-mode `exec` between its aligned neighbours, the
newest round once the outline has moved on, else its predecessor's round. Other rows follow the row
recorded before them; a recorded interim message the outline shows is used in its place, and a
native step whose label equals an outlined recap is not repeated (late recaps were recorded after the
answer). Without an outline, each interim message or ChatGPT caption opens a round and a native step
ending a finished round titles it, by position. Disclosures are keyed by turn and round, reuse the
node their rows already sit in when paging moves a round's start, and rounds drawn after a chat's
first paint enter with a short fade (none under reduced motion).
When the new revision of an answer and the one on screen are both drawn rich and laid out alike, the
row and every leading block the revision left unchanged stay the same nodes, replacing from the first
block that differs; otherwise the row is swapped whole, as is an answer first drawn already final
(its blocks are not recorded for comparison). Blocks at new positions, and an answer's first
blocks as it appears live, fade in (opacity only; not when a chat opens or history pages in, nor
under reduced motion). While a turn works, its newest event, if it is a message not yet final, shows
only its finished blocks (up to its last blank line outside an open fence, writing block or display
formula; a list or an indented code block once a line after a blank one cannot continue it, since a
blank line between items turns the whole list loose) and is drawn again only when one more finishes
or its sources change. While any of it is held
back the live row stays, saying Thinking where prose would otherwise speak for itself. It shows whole
once final, its turn ends or anything follows it, and a directive's captured page always does. Until
the chat's controls arrive, its recorded open turn counts as working, so rows painted first never show
a tail they then take back; once they arrive they decide (a turn left open without an end shows its
message whole), and an answer that changes whether the turn works repaints the message.
A working turn's timeline ends with one live row: ChatGPT's own words for what the turn is doing
(the outline's `now`, in the page's language), wearing the icon and clock of a call this app runs
meanwhile; else that running call by its own caption; else a step ChatGPT's page names in the
progressive; else Thinking. ChatGPT shows only a generic Thinking during a turn's first stretch of
reasoning too (observed 2026-10-08); its words appear once a round is under way. `sessions:runningTools`
answers it from `mcp/call-context.ts` `runningToolActivity`, whose caption the kernel builds
from the call's arguments when it starts. It shares one ownership rule, `exactOwner`, with
`runningToolProgress`: a call counts for a chat by its placed conversation or, while it still
runs, by the page's exact proof of its request id (`requestCorrelation`, installed through
`setRequestOwner`). The anonymous safety counters never feed it. The renderer asks at most once
a second while the chat works. The row is presentation only: it records nothing and is not
completion evidence. Page step labels are recognised by English wording; in other languages
the row says Thinking.
The live row never shows the model's prose; its sentences belong to the timeline (#942). In a new
chat's first turn ChatGPT keeps them, and each round's recap, out of every message mapping until
history is fetched again, so fiber.js reads the turn's outline from the shell's `entry.turn.items`
(`shellTurnTrace`): `say` (GPT-5.x id-less `reasoning` preambles, or GPT-6 `assistant-message`
items inside a reasoning group with their own id), `call` (this app's connectors, with ChatGPT's
call id and tool), `exec` (ChatGPT's code mode), `recap` (a public `thought`), the top-level
`answer` id, and, only while the turn runs, `now`: the newest group's open `activeReasoning`
thought, which ChatGPT shows as the turn's status line and later closes into that round's recap.
Hidden groups and transient reasoning stay out. Bounds: 400 items, 8,000 characters a
sentence, 300 a recap, 128 KiB in all. content.js revalidates it (`turnTraceOf`), stamps each call
with when this document first showed it (`at`, only for the generation it runs live), and sends
`turn_trace` for an owned local turn whenever it changes, coalescing unsent ones; a settled turn
read after a reload sends its outline too, which is how recaps that arrived late find their rounds.
The bridge validates it (`shared/turn-trace.ts`), and the recorder stores it per turn in
`sessions/<id>/traces/<turnId>.json`, replacing the turn's previous outline. It is presentation
beside the log, never an event, message, call, work or completion evidence. `sessions:traces`
(`sessions:traces`, preload `turnTraces`) returns the outlines of up to 64 turns a timeline shows. For complete non-conflicted non-steered turns (`messagesComplete: true`), `fiber.js` / `content.js` likewise emits coalesced `turn_messages` on settlement or when a previously observed streaming `assistant_message` vanishes for two consecutive complete scans, and `/activity` consumers drop `assistant_message` rows marked `retracted: true`.

A message the user sends into a running answer (#1301): ChatGPT shows it as the start of a turn
of its own but keeps the answer's one MCP request id across it. The page ends the local turn there
and sends `turn_end` with `continued: true` when a message steered it (Stop stayed) or replaced it
while it was unfinished (no answer yet; Stop can already be gone at that tick). Where Fiber
answers, unfinished means no `end_turn`: interim prose alone does not make the answer finished.
A turn that ended with its answer is never marked. At a new-question boundary, exact Fiber
terminal evidence proves completion before prose renders, unless it is a final already in the
generation's history baseline or an approval is holding. Consumed terminals enter that baseline
before the next generation opens, so remounting cannot complete it. Explicit failure/stop outcomes win.
An unbound generation excludes a visible question only when DOM order or recorded question
anchors prove it is newer; a missing own question does not make an older visible one newer.
If a question appears after that generation opened but has no order anchor yet, its following
fast answer stays unowned until the next observed boundary proves which generation owns it.
An older question remounting after the generation opened does not block its answer when
durable anchors prove that question preceded the generation's own unmounted question.
A consolidated final belongs to the continuation open when it settled, consistently in timeline
projection, completion lookup, finish holds and recorder/Goal completion; it cannot advance to
a continuation that opened after that settlement. While still streaming, a consolidated message whose
content sequence advances past a `continued` end also projects and orders inside that continuation
without changing completion eligibility, whereas an unmodified pre-steer interim remains in its
earlier turn. Image-only completion follows the same proven
continued chain while the canonical image retains its first owner; a reload hint alone is insufficient.
A promoted final cannot override its resolved turn's failed/stopped end without a recorded reopen.
A question sent after a shared assistant
parent settles follows a mid-turn question sent before that settlement; it is not an edit of
that question. Saved replacement repair reads the merged canonical parent, including provider
timestamp aliases. Missing or streaming parents cannot prove settlement. A
parent's first terminal snapshot, or a later revision of already-final text, does not prove
settlement order either. The canonical store records `settledAtSeq` only when an observed
streaming message becomes final, and preserves that boundary through later revisions. Legacy
timestamp aliases can recover it from an explicit streaming-to-final pair; a final-only legacy
record remains unproven. Replacement inference preserves links when that order is unknown.
An app-acknowledged
edit records `replacesConfirmed: true` on its canonical user message, whether the ACK precedes
or follows its native echo. Store merges retain that confirmation across sparse observations
and restart; inferred-replacement repair cannot remove its link, even when the edited question
was sent mid-turn. The optional field is absent in old recordings; malformed values do not
establish confirmation. The outbox's durable edit receipt restores confirmation after restart,
including when history was recorded before the native echo. Recovery groups receipts by session
and scans each affected history once. Pending native echoes retain their edit hints; a failed
receipt does not block its peers. Confirmation changes only replacement metadata on the current
user record inside the session write queue, preserving native content revisions queued after
the recovery read. Delivered-history projection writes the same confirmed link
without depending on the process-local edit cache. No extension wire format changes.
Past a `continued` end, a call of that request that *started*
after the end is filed under the turn that began then, and the request's ownership moves there
(`continuedRequestTurn` in `shared/chronology.ts`, live in `recordToolCall` and in the rebuild);
a late result of a call that started before the end stays with the earlier turn (`turnOpenAt`).
The shell reader (`fiber.js`, `shellTurnSource`) keeps the typed exchange id separate from
the search index's slot key. If the search key differs from the typed exchange id, the
mounted section's native key must identify that exchange or its opening user message;
the search key must agree with the native key, be positional, or be absent. A positional
key alone or a conflicting stable key is not proof of ownership. Shell sections are
scanned individually so a repeated positional key cannot merge adjacent exchanges.
Each shell turn descriptor names the user message that opened it (`question`, fiber.js
`shellQuestion`); content.js sends it with `turn_trace`, and `writeTurnTrace` refuses an outline
whose question differs from the turn's recorded question (`timelineTurns[turnId].questionId`), so
the moment the page switches turns cannot file the newer answer's outline under the earlier turn. A DIL reply whose
`content` is only `::chatgpt-content-reference{…}` naming itself is read as the `fallbackMarkdown`
of that one `dil` reference (`shellItemText`), so its recorded text is the reply rather than the
directive. That `fallbackMarkdown` can leave out what the drawing has (#1477): a table with only its
header row, and a button as a bare `[label]` line. `shared/dil-tables.ts` (`completedDilText`) fills
such a table from the next recorded `renderedHtml` table with the same header, consuming matches
in document order even when the Markdown already has all rows or the drawing is empty. Repeated
headers therefore keep each table's own rows. It drops a line that is
exactly a drawn button's label; the timeline and Copy/Export both apply it. GPT-6 writes each interim sentence of a running turn as such an assistant message nested
in the `chatgpt-reasoning-group`; `shellTurnSource` records it as commentary (never the turn's end,
whatever `phase` it carries) unless a top-level item owns that id. In that Markdown the timeline shows an `entity` widget as its name in bold and drops
widgets it cannot draw (`image_group`). Formulas render with KaTeX (`renderer/math.ts`): `\( … \)`
inline and `\[ … \]` or `$$ … $$` as a block, the shapes ChatGPT writes; a lone `$` stays text. The
Markdown pass leaves only a placeholder, the message is sanitised as usual, and each placeholder
then becomes KaTeX's rendering of the original source with `trust` off, so a formula cannot add
links, classes or styles. Source KaTeX cannot parse, or longer than 8,000 characters, shows as
written; a wide block formula scrolls on its own. A right click on a drawn formula offers Copy LaTeX
and Copy MathML (`renderer/formula-menu.ts`), read from the MathML KaTeX draws and its TeX annotation.
Setup's Show/Hide guide button stays available even while setup is incomplete. Manual collapse
survives status pushes. Profile management stays out of first-run Setup: a compact row below
Language in Appearance has a dropdown, a plus button with a name dialog and a delete button
on each profile entry. New chat uses the existing
pencil icon, with white foreground in dark mode. `scripts/verify-sidebar-setup.cjs` exercises
real Electron pointer/keyboard input and layout against isolated production renderer modules.
The base zoom is 1.17 (10% below the former 1.3); the existing zoom controls remain relative to it.
The plan heading is a native disclosure with a visible open/closed chevron. A newly opened
chat starts with its plan collapsed. Collapsing it returns height to the conversation;
status updates preserve the user's current disclosure state.

**Recovery episode (#1883).** `renderer/recovery-episode.ts::recoveryEpisode` reads the chat's own
events since its last completed turn or the person's own message (`automatic` user messages do not
count): ChatGPT errors, `browser-repair:` reloads (one item per progress id, showing how it ended),
failed turns, automatic Continues (a routine fresh turn only once an episode has started) and app
notes, at most 50. A tool call, an answer or a new turn after the newest item means the chat moved
on (`current: false`). Whichever recovery row shows (countdown, recent reload receipt or the app's
latest note) gets "Since 14:47 · 3 tries" beside its text (reloads and automatic Continues count as
tries), which opens the episode, newest first; the row's text then keeps to one line with the full
words as its tooltip. The row is amber with a warning icon (`is-stopped`, `--warn-*` tokens) only when
the app's last word is that it stopped (`isStoppedNote`: "This chat stopped", "Stopped trying to
recover", "The browser did not pick up this chat", "Goal paused", "Compact & Resume is still
waiting") or a pickup is exhausted. When nothing else shows and the episode ends on ChatGPT's error
or a failed turn, that step stays as the row until the chat moves on or is dismissed. Stop notices
already reach the phone as "needs you".
The recovery row above Goal/Loop shows read-only countdowns from `bridge.ts::sessionControlsFor`:
activity-based silence and confirmed reload listening, an outbox/Goal native-busy deferral, and each unresolved
attribution incident's exact candidate deadline. A live conversation-history 429 cooldown projects
a `provider-limit` row that says when retry is allowed and never promises a reload.
`renderer/recovery.ts` updates only the seconds
using the existing visible-chat clock; zero says checking/pending, never sent/reloaded. Fresh
work or attribution removes the relevant countdown, and native busy projects the same owner's
extended deadline. Pro silence becomes visible after five minutes without work and counts
down to the existing ten-minute deadline; fresh work hides it for the next five minutes.
The normal two-minute silence clock appears only in its final thirty seconds above the composer;
Pro appears five minutes before its reload. Pickup watches also appear only in their final thirty
seconds. Unattributed watches remain visible throughout their original window. Genuine new work
moves the same silence deadline and hides an early silence row.
Thinking failed leaves the normal two-minute/last-thirty-second presentation unchanged. Pro's
deadline becomes last work plus five minutes, so the remainder becomes visible when that failure
is observed. Confirmed reloads then project the same one/five-minute deadline used by delivery.
Native-only chats have no automatic-silence countdown. A confirmed reload reveals the listening
countdown. A completed page boundary without a canonical final uses the same delayed reveal
in app and browser; it cannot expose the countdown early. `visibleAt` lets the existing renderer clock reveal a row without a
new backend scheduler. Selection generations fence delayed controls and clear old-chat timers.
Listening rows name the next existing step: queued input takes priority, otherwise the active
Continue, Goal or Loop obligation. An already pending browser repair takes display precedence
over future watches. Post-reload rows say when CoS still holds the source turn generating;
native-busy rows explicitly name the additional wait and show its actual remaining deadline.
The generating flag belongs only to that post-reload wait and disappears when it is retired.
This is a projection of delivery ownership, never another trigger.
When Goal/Loop projects the same visible silence, post-reload or native-busy deadline, the
composer displays that countdown only in the recovery row and retains the automation controls.
Different deadlines, hidden recovery rows and independent pickup/attribution waits do not
suppress the Goal/Loop lifecycle. A new native question or turn retires the preceding reload
receipt from the composer fallback; its recorded history remains available in developer mode.
After attribution's first attempt, every still-unproven member of its original cohort keeps
the countdown to the incident's existing five-minute end, even without another unknown call.
That row remains visible and says awaiting attribution/check unless the original second-attempt
conditions already permit a reload. Its label then names the reload without changing its schedule.
Exact MCP proof removes only its chat; later chats stay out.

The optional `sessions.checkWebChatTitles` setting defaults off. Opening a manually named
chat's menu uses `sessions:checkWebTitle` and only shows a confirmed mismatch below Rename.
The check compares the app's manual name with a freshly confirmed title from the one already-open
tab for that exact conversation in the selected paired browser. The tab can be in the background.
One in-memory nonce is offered in `POST /status` and settled by that browser's
`POST /browser/web-chat-title` response. The bridge checks the built-in host or the external browser
engine and paired browser ID. The document must still own the exact conversation, and the title must
agree with the visible navigation label or its fallback attribute. A missing, duplicate, discarded
or changed tab, a retired document, conflicting title evidence or a changed local name or binding
yields an unavailable result. Turning the setting off or changing browser cancels a pending check
and clears the open menu's notice. The check never opens, focuses or reloads a tab, and makes no
provider API calls, title writes or title cache.

`sessions.renameWebChatTitles` is a separate opt-in and defaults off. Only a saved, nonempty
manual rename in CoS can offer a one-shot native rename to the exact already-open conversation.
It uses the same browser/document custody as the title check. Starting the edit sends
`sessions:prepareWebRename` with a local edit nonce and captures the exact page's confirmed title.
The matching `sessions:rename` save consumes the nonce. A baseline confirmed before Save
can produce one offer carrying that Web title and a 15-second deadline. A newer title visible
in the page invalidates the offer. The native editor cannot compare and save atomically
across devices.
The MAIN-world read requires an exact personal conversation in the account-scoped sidebar history and
agreement with the active navigation rail's committed account context. If the preloaded list lacks the
chat, the exact visible row must carry a personal conversation record under a committed sidebar keyed
to that same account. The row's own ID remains available when the link is replaced by the editor. Only a hashed scope
crosses into the companion and local bridge. It stays in memory for the edit and is rechecked
before opening the editor and again before final commit authorization. A different or unproven
account stops the operation without retrying the chat. A workspace conversation confirmed under the active
workspace stops with `workspace-chat`. The setting applies to personal chats only. The checks
make no provider requests.
A separate commit request on `/browser/web-chat-title`
checks that the setting, browser, session binding and saved manual title still match. The
companion rechecks unique tab ownership at that request, and the page bounds the attempt
to its starting navigation epoch and verifies the same editor again after approval. For
native menus without an action identifier, the exact row's menu can fall back to a
unique localized caption, covered by the Spanish menu fixture. The
companion checks the previous title against the marked, selected sidebar row and its exact
conversation link. On older sidebar markup it requires the tab title and navigation label
to agree. The native editor must belong to the same row and still show the previous title.
The companion acknowledges only a confirmed title and
logs the outcome without title text. It neither calls a provider endpoint directly nor
stores or retries the work. A restart loses the edit and offer; the saved local title remains.
Clearing a name or Compact & Resume never causes a Web rename.
The diagnostics report passively checks the sidebar row and options control on the most
recently used awake ChatGPT tab. A menu item and its editor are checked only when an opted-in
rename opens them. When any stage is unavailable, the local rename is retained and the
Web attempt logs the specific stage. The comparison notice remains independently opt-in.

Session metadata owns `titleSource` (authored fallback, provider, manual). The preview uses only
the first authored user message, at one 80-character bound; injected instructions/AGENTS frames
never become preview text. `session/title.ts` supplies presentation and legacy recognition;
store serialization protects manual/origin names and current-conversation title observations.
Apply provider titles after the batch's messages, so a late receipt or title-first batch cannot
strand a preview. Cold reads repair legacy context previews from canonical authored history.
The user names a chat in the sidebar (its menu's Rename or a double-click; `sessions:rename { id, title }`,
title trimmed to one line of at most 120 characters). A non-empty name is a `manual` title; the
title shown until then moves to `autoTitle { title, source }`, which keeps receiving the
automatic titles the chat would have accepted (provider titles unless the chat was app-opened,
first-message fallbacks unless a provider title was seen; worker/helper origins keep their task
title, also when an origin is stamped later). A blank or null title clears the name: the title
becomes `autoTitle`, else the first message, and naming authority returns to its source. ChatGPT's
own title is never changed.

Chat search (#1107) is IPC `sessions:search { query ≤200 }` → `SessionSearchReply { results ≤50,
indexed, total }`. `session/search.ts` never reads a journal per query: each chat gets
`<session>/search.txt` (first line the stamp `version:updatedAt:events`, then the user's authored
words and ChatGPT's answers, overflow text included), built in the background newest first,
reused while the stamp matches, deleted with the chat. Version 2 indexes cover the full transcript;
version 1's potentially truncated indexes are rebuilt from the recording. Index construction writes
one message at a time through a fixed `search.txt.tmp`, truncating an interrupted build on restart
before atomic publication; failed publication removes that temporary. Queries stream 64 KiB UTF-8
windows with overlap for words and snippets.
Only indexes of at most 1M characters are cached, within the existing 24M-character cache budget;
this is a memory bound, not a searchable-history cutoff. An unreadable index is rebuilt from the
recording when its directory allows replacement. A missing/stale index discovered during a query
clears only its own current stamp so polling can recover; this skip and a streamed result superseded
by a newer stamp each log their reason. Helper chats are
left out, as in the sidebar. Every query word must match (title or text, any order, case- and
accent-folded with `foldCase`, which keeps UTF-16 lengths so ranges index the original; `ß` stays). Title matches rank
first, then text matches, each newest first. `titleMatches` and `snippet.matches` are UTF-16
`[start, end)` ranges into `title` and `snippet.text`. While `indexed < total`, text results
cover only indexed chats and the renderer asks again. `limited: true` means more chats matched than
`results` holds; the dialog then asks for another word. A query that is exactly one ChatGPT chat address
(`https://chatgpt.com/c/<id>`, optional `/g/<slug>/` before `c`, also `chat.openai.com`, scheme optional; #1989) is not searched
as words: `conversationIdFromChatUrl` (`src/shared/chat-url.ts`, the same rule as the page's `conversationFromPath`; never
`/share/c/<id>`, never an address inside a sentence) names the chat, and the search returns the one non-helper session whose
`conversationId` or any earlier `chatIds` entry is that id, or nothing, without a snippet. Search is a dialog (`#searchDialog`, #1117/#1120),
not a sidebar field: the magnifier at the end of the app name's row, ⌘K (macOS) / Ctrl+K (except
inside the terminal) and View → Search Chats open it. Empty, it lists up to 30 recent chats (helpers,
sub-agents and diagnostics rows left out); it keeps one size while typing and fades in and out.
The dialog has a "Prime chats" toggle (`#chatSearchPrime`, #1985): while it is pressed the renderer asks with
`primeOnly: true` (`sessions:search` accepts only `query` and that optional boolean), and `searchSessions` leaves out
every chat whose origin is `worker` (helpers are always left out) and counts only the chats it covers in `indexed` and
`total`; indexing itself still reads every chat. It is off each time the dialog opens and is not saved.
Only a successful index build is marked current. A failed build stays pending (`indexed < total`)
and later searches (including dialog polls) retry it at most once every 30 seconds for the same
chat stamp. A changed stamp is tried immediately. The in-memory cooldown is cleared after success,
deletion or restart; a continuing failure logs once per chat stamp, not once per poll or retry.
Title search remains usable during the cooldown.
Opening a text match calls `sessions:locate-match { id, query }` → `SessionSearchLocation | null`
(the first user/assistant message holding a query word, read from the recording only then); the
timeline shows it from the loaded page or loads the page around it as history, centered and briefly
marked. Jump to latest from a history page whose end is not loaded opens the chat at its end. Timeline pages (`readSessionEvents`, store option `byResidence`) and the renderer's window floor, trimming and paging cursors use `residenceOf`: an entry's position, except that a turn's final answer (`final: true`) lives at its `contentSeq`, beside its turn's end where it is drawn. ChatGPT can open the answer early in a long turn and fill it last; paged by first appearance it was never on the newest page and live updates dropped it as an old revision. Display order and turn identity keep `positionOf`. Find in chat (⌘F / Ctrl+F while a chat is open; `renderer/chat-find.ts`) asks `sessions:find { id, query }` → `SessionSearchLocation[]` (`findInSession`: every user/assistant message holding the phrase, case and white space ignored, full overflow text included, in spoken order, at most 500) and steps through them with the same reveal as search results (`revealChatLocation`), newest first; Enter/Shift+Enter and the arrows move, Escape or a chat switch closes it. Matches in the loaded rows are marked with the CSS Custom Highlight API (`chat-find`, `chat-find-current`), refreshed by a MutationObserver while the bar is open. Primary-shortcut labels (`kbd[data-shortcut]`, the sidebar tooltip)
come from `renderer/shortcuts.ts`: ⌘ on macOS, the localized Ctrl ("Strg") elsewhere. ⌘N / Ctrl+N (New chat) and ⌘, / Ctrl+, (Settings, unless
they are open) press the sidebar's buttons (`renderer/app-shortcuts.ts`), except inside the terminal, the
file editor or an open dialog; the buttons' tooltips name them.

Chart enrichment uses `shared/markdown-code.ts::markdownCodeRanges` to keep fenced,
indented and multiline inline code literal. Inline tick matching stays within Marked's
block boundaries and indexes exact-width tick runs instead of rescanning unmatched suffixes.
Ranges retain original UTF-16 offsets across LF/CRLF. Fence closing strips only the opening
quote container; literal list/quote markers inside code cannot close the fence. Lazy list
continuations retain their indentation baseline until a blank or interrupting block boundary.

Captured ChatGPT HTML passes a strict allowlist; authored plain text stays text. Provider
citation ranges use Unicode code points and map to UTF-16 before slicing. Exact uploaded-file
names render as plain chips; unresolved file citations do not gain invented local links.
Plain text leaving the timeline (Markdown export, search index and snippets, turn notifications and `modelFacingText` for Goal/Loop and completed answers) passes `providerEntitiesAsMarkdown` first: the raw text's private-use entities (U+E200 name U+E202 field … U+E201) become `[label](address)` for `url` and are dropped otherwise, so a link card never reads as "urlLabelhttps://…".
DIL table/button completion (`shared/dil-tables.ts`) preserves code examples before matching
drawn tables in order. `shared/markdown-code.ts::markdownCodeRanges` keeps fenced (including
nested/unclosed), indented and multiline inline code literal, so examples cannot consume a
drawing or lose button labels. Inline ticks never join separate Markdown blocks; Marked's
block-only lexer supplies boundaries without draining its inline queue. Exact-width matching
is linear, retaining original CRLF/UTF-16 offsets. Fence detection checks original indentation
before stripping container prefixes; closing strips only the opening quote container. Lazy
list continuations retain their baseline, and restored table rows keep the header's indentation.
Answer actions, direct answer export and `/copy` share `shared/markdown-export.ts::completedTurnIds`:
a later-sequence `turn_start` revokes completion until that same turn ends as `completed` again.
Boundary sequence numbers, not display order, decide this even when chronology regroups the starts. Older
completed turns and final messages recorded outside a turn remain available; whole-chat export is unchanged.
Copy and Markdown/HTML export read overflow for both the answer text and its recorded drawing
through `session/markdown-export.ts::fullText` before filling DIL table rows. Recovery is serialized
across copy/export/preview calls so only one item owns large asset buffers at a time; rejection
releases the next item. Only a recovered drawing whose UTF-16 length matches its recorded `chars`
and whose UTF-8 re-encoding exactly matches the stored bytes is marked complete.
An absent, unreadable, oversized, length-mismatched or invalid-UTF-8 drawing keeps its
truncated flag, is not used as evidence of a whole table, and logs why without content or identity. Drawing
reads use `readAsset`'s bounded byte path, up to four UTF-8 bytes per supported overflow character
(32 MiB, including legacy assets above today's write cap). Saved fields and renderer bounds stay unchanged.
A whole chat as one HTML page is built by `shared/html-export.ts` `transcriptHtml` and only through Share's preview (`sessions:sharePage`, §9): what a person wrote is escaped plain text; answers are Markdown drawn with raw HTML escaped (a block keeps its lines), a picture becomes a link to it and only http(s)/mailto links stay links. The page has inline styles only and a `default-src 'none'` policy, so it runs no script and loads nothing. Its title and texts always pass `redactSecretText`; with `hide`, also `redactPersonalText` (email addresses, the user name in home-folder paths). Every "[redacted]" then shows as one `.hidden` mark in the interface language, never inside a link or attribute; `hiddenCount` counts them. The Markdown export stays exact.
Answer copy, Markdown transcript and shared HTML use `shared/markdown-export.ts::trimMarkdown`
to remove surrounding blank lines without stripping first-line code indentation. User-message
whitespace handling is unchanged.
Multi-message answers insert an empty HTML comment before a later message's indented code,
closing the previous list/paragraph; ordinary messages retain their blank-line separator.
An assistant message may carry `references`: the sources behind its inline
`:chatgpt-content-reference{index="N"}` citations. `extension/fiber.js` `citedSources` reads
them from each citation pill's own props (the list its hover card pages through, plus the reply
and the reference's position in that reply's `content_references`, which is `N`); the page
model's message metadata does not hold them. They are titles, http(s) links, source names,
publication dates and snippets only, bounded per reference and by one budget per reply
(`MAX_REFERENCES_CHARS`), validated in the extension's isolated world and again by
`shared/session.ts` `messageReferences` in the bridge, and kept across sparse re-observations.
The renderer draws the pill and its source card from them by index. A reply recorded without
them takes the pill from the captured rendering only when the prose before it matches; an
unproven directive is dropped, never shown raw and never given a guessed destination.
Tool result rendering preserves structured text/image/resource distinctions within bounds.
App-owned external/local links cross their validated main-process route.

English, Spanish, Simplified Chinese, Traditional Chinese, Japanese, Korean, Turkish, French, European Portuguese, Brazilian Portuguese, German, Russian and Vietnamese use the existing UI
catalogs (`i18n.ts`, `locales/{es,zh-CN,zh-TW,ja,ko,tr,fr,pt-PT,pt-BR,de,ru,vi}.json`), with the selected locale in
`cos.ui.language`. The main process has no catalogs: the renderer translates the allowlisted
stopped-chat notice texts (`shared/stop-notice.ts`) and publishes them over `ui:stopNoticeTexts`
at startup and on each language change; unknown keys are refused and untranslated notices stay English.
The tray menu, its tooltip, the Session finish notice with its buttons, tunnel-loss notices and the
main process's native dialogs (file dialog titles and filter names, the worker checkout removal
confirmation) work the same way: the allowlisted `shared/main-texts.ts` over `ui:mainTexts`, kept by
`main/main-texts.ts`, which repaints the tray. The channel accepts at most `MAIN_TEXTS.length` keys;
counts and paths are filled into `{0}` after translation, with a function replacement.
The message a Goal sends to the chat when `update_plan` still lists unfinished steps (`main/goal-plan-closeout.ts`, #2508) is made of such texts too, so it is written in the interface language; step names pass through unchanged. `planCloseoutAsk` only decides, and a question it prepares holds one of the chat's two asks until the caller says what became of it, so a Goal draft waiting on the send check and a finish follow-up of a later turn cannot send three: `commit()` counts the ask when it is really handed on (Goal draft ready, finish follow-up queued), `release()` gives the held ask back when the result is dropped, and `accept()` ends the chat's count only when the stop is really accepted (not while it is held for review with `finishHoldOnStop`, and for a finish follow-up only after the hold was released). Counts are never evicted for room (200 chats; counts idle for a day are released first), and a damaged `plan.json` (`inspectSessionPlan`) is a warning, a missing one is not.
The renderer also reports the language over `ui:language`; the main process keeps it as `ui.language`
and hands it to the extension in the `/status` reply (`language`). The extension stores it as
`appLanguage` and `i18n.js` then reads that catalog itself (content scripts get it from the service
worker via `i18n_catalog`) instead of `chrome.i18n`, which only follows Chrome's language; a language
with no extension catalog reads as English. The same reply carries `browserPreferences`, the
extension's Overwrite and Timestamps values as it last reported them stored (`preferencesStored` in
`/diagnostics`; defaults are never kept). An extension with neither value in its storage, such as a
reinstall under a new id, takes them back; stored values always win.
`followApp` writes `appLanguage` once per worker and again when the app's language changes, not on
the stored copy's word alone: its storage read is bounded to 5 s, and an unanswered read still writes
the language (2026-10-30: one Chrome kept the browser's language for weeks with nothing said). Its
outcome, with the stored value, goes into `/diagnostics` as `language: { applied, stored, error }`;
the app logs one `browser: the extension's stored language is …` line per distinct mismatch or error,
and the diagnostics report's browser section has an `Extension language:` line.
The same reply carries `appearance: { theme: 'light' | 'dark' | 'system', light, dark }`
(`main/extension-appearance.ts`, 2026-11-01): the popup's 19 color tokens for each theme, picked from
`paletteTokens()` for the person's own palette and high contrast, as `#rrggbb` under the app's token names
(`--page`, `--card`, `--ink` …). `followAppearance` stores it as `appAppearance` when it changes (only a
known theme and at most 40 `--name: #rrggbb` entries per theme); `popup.js` puts the chosen theme's tokens
on `:root` and sets `data-theme`, following the computer when the app says `system`. Without a stored
value the stylesheet's defaults (the app's default palette) follow the computer's light or dark setting.
Setup uses SVG flags only, with native language names in tooltips and
accessible labels; Appearance retains the named language dropdown. Both controls share the
same persisted preference. `translate="no"` protects text and attributes, including native
language names. Japanese has its own system-font fallbacks and CJK wrapping. Changing language
repaints owned labels while retaining drafts/selections; never translate authored messages,
provider text or file paths. Counts go through `tn(one, other, count, args?)` (renderer) and
`tn(key, count, one, other, substitutions?)` (extension), which pick the form with `Intl.PluralRules`
for the selected language: a catalog keeps the plural ("other") text under its key and each further
form the language has under `"<other>|<form>"` (renderer) or `<key>__<form>` (extension), e.g. Russian
one/few/many, German one, Japanese none. Tests require exactly those forms per language. A text with
several counts is split into one counted part per number; main-process texts cannot pick a form, so
their counts stay in a count-free label ("… ({0}):").
Catalog checks cover all source keys and numbered placeholders;
`dom.run()` translates catalogued IPC errors before displaying a toast; unknown error strings
and successful payloads stay literal.
Settings search folds both query and labels with the selected locale, including Turkish İ/ı.
Settings pages: the sidebar lists Workspace, Setup, General, Appearance, then the group Agents
(Goal & Loop, Models, Workers, Tools & access, Browser) and the group Insight (Usage, Activity);
the group labels are quiet text in a `role="group"`. The five Agents tabs (`agents-goal`, `-models`,
`-workers`, `-tools`, `-browser`, listed in `src/renderer/settings-tabs.ts`) are one view of the chat
card (`[data-view="settings"]`): every direct child names its page in `data-agents-page`, and the
page shown is `data-agents-current` on `.automation-content` (CSS hides the others; each page starts
with its own `h1`). The old tab id `settings` opens Goal & Loop. A setting moves between pages only by
moving its markup: ids, names, defaults and stored keys never depend on the page. Settings search
reads each Agents tab through the blocks that name it, so a result opens the page that holds it.
`scripts/verify-setup-guide.cjs` exercises narrow/zoomed layouts and native keyboard selection.
Bindings live only in a WeakMap keyed by their DOM node. Language changes walk the current
document, including hidden panels and bound text nodes. Never retain or periodically dereference
an index of every past label: WeakRef sweeps keep detached trees alive during allocation-heavy
repaints. `scripts/verify-renderer-label-memory.cjs` checks real Chromium collection under repeated
row replacement; ordinary language tests preserve controls, drafts and authored values.
Lists that every state push rebuilds in Setup, Settings or a collapsed card go through
`dom.paintWhenShown`: a hidden list keeps only its newest paint and runs it when it gets a box, before
that frame is drawn. Rebuilding hidden lists left Blink's heap at 1.1 GB with 180 MB in use (2026-11-01).
Authored prose uses automatic text direction; shell/code remain LTR with logical layout edges.
Theme and layout preferences do not change backend authority.
Settings places ChatGPT model defaults second and Workers & recovery third, after Continuation
sources. Continuation prompts include editable Handoff, Goal and Loop content instructions;
Handoff editing cannot change Compact & Resume identity/recovery framing. Appearance has its own
Settings navigation page, including the language selector and existing setup profiles. The connector-instructions editor
is removed. Settings saves preserve existing stored MCP instructions for compatibility.
Dropdowns use native customizable selects (`appearance: base-select`) with theme-matched
top-layer pickers, wrapping option labels and native keyboard/focus semantics. Continuation timing
stacks its label and full-width control within the composer menu. `scripts/verify-dropdown-layout.cjs`
checks the real Electron layout and opened pickers at normal and enlarged zoom.
Appearance and other Settings selects use paint containment so native dropdown repaints
do not change neighboring rasterized edges at fractional zoom. Top-layer options remain
outside that clip. `scripts/verify-settings-focus.cjs` checks unchanged geometry, pixel-exact
restoration after closing/blurring, and hit testing options beyond the card edge.

Appearance uses `ui.appearance` in the existing config, with separate Light/Dark background,
sidebar and accent RGB colors plus contrast. Native color pickers and HEX fields allow every
six-digit RGB color. A shared font choice, 12–18px base text size and translucent-sidebar switch
apply immediately; Reset appearance restores both palettes and typography without changing the
theme, language, setup profile or sidebar layout. `ui.appearance.sidebarLayout` (Layout → Sidebar
layout: `'projects'`, the default project tree, or `'inbox'`) is read by `chat.ts` from the config,
never browser storage; a save without it or with another value loads as `'projects'` while the
rest of the appearance is kept, and the state push after a save repaints the sidebar. Text size
scales the existing typography hierarchy, including code, independently of window zoom. System font retains the locale-specific fallback stack.
Line spacing (`ui.appearance.lineSpacing`, 100–200 percent in steps of 10, default 100) multiplies
the chat's own line heights through `--line-spacing`: messages, outbox rows and the sample chat.
A save without it, out of range or off those steps loads as 100. The Atkinson Hyperlegible font (`font: 'legible'`)
is Atkinson Hyperlegible Next, bundled as WOFF2 because `font-src` is `'self'`; its OFL licence is
in `docs/licenses/atkinson-hyperlegible-next/` and the third-party notices. Reset appearance
restores both. Appearance → Accessibility → Announce finished replies (`ui.announceTurns`, off
unless true, not part of Reset) puts "Reply finished" in the polite `#turnAnnounce` region when a
live delta of the open chat carries a completed `turn_end`, also when the same delta starts the
next turn; a `user_message` or `turn_start`, and every chat switch, empty it first, and words still
in the region are emptied and written again in a later task, unless a later clear or chat switch came first. Several completed turns in one delta are each written in turn, one second apart, and a chat switch drops the ones still waiting. A chat opened after its reply finished, or a stopped turn, says nothing.
The Appearance sample chat reflects the same semantic color and typography tokens immediately;
it contains no session data. The composer context dialog and accessible label identify local
estimates; its toolbar toggles percentage/token values. Compact and Cancel remain the original
session-scoped actions inside that dialog. Normal/Goal/Loop and Plan use their existing controllers;
the Goal row opens the objective editor, including before the first message. The mode menu's Goal
and Loop pencils open that editor without switching automation; Save applies objective and mode,
then closes the menu. The Plan toolbar toggle only arms planning, even over an existing draft;
Send/Enter generates. In a chat with a turn running, the written plan is queued at that turn's
Session finish at once; in a new chat, or one known to be idle (#1428), it is shown and Send/Enter
starts it now (the choice is made again when it is sent). Queued and prepared plan stages show up to three lines. The model menu lists
every observed model separately behind its model-name disclosure; the compact popover leads
with the selected effort and the slider only adjusts that model. Closing the popover resets
the disclosure; Escape closes the list before the popover and returns focus to its trigger.
The list expands/collapses through one CSS grid transition; hidden choices are inert immediately.
Reduced motion makes the disclosure instantaneous. The model-name chevron uses the app's
existing disclosure rotation, driven by that button's `aria-expanded` state.
The lightning shortcut selects the current model's lowest observed effort; its brain icon
then offers the highest observed effort, not the previous selection. It never switches models
to obtain Instant or Pro. The existing hidden effort select owns the choice, and slider,
session and catalog changes repaint the next action. Without two observed efforts it is disabled.
Selection changes immediately; a finite, interruptible 200ms icon transition supplies feedback,
using only opacity under reduced motion. It has no send, discovery or saved-setting side effect. Hidden
native selects retain send admission; stale selections still require an explicit choice.
Automatic (`{ model: null, reasoningEffort: null }`: send without switching ChatGPT's model, #864)
applies while no model list is readable and the composer asks for no particular model: a new chat
without a configured default, or an existing chat (it keeps its own model). Send then never waits
for discovery; ChatGPT Go and Free show no picker, so that wait always failed. An exact request (a
model picked in the composer, or the new-chat default) still waits for the list and is never
replaced silently; without a list, the menu offers "Use ChatGPT's current model" for it. Once a list
is readable, new chats keep the default or preferred observed model. Automatic is also the first
entry of the model list, as a deliberate per-composer choice that a list does not override.
Unverified saved model preferences show their status beside the model select.
The composer dock measures its natural inner body and animates only transient height changes;
CSS owns resting height/visibility. The plan's existing green completion owns its own collapse,
so other dock occupants do not animate a second time. Empty docks retain no border or fixed height.
The welcome title retains its resting optical center as the draft grows. Real Electron checks
live in `scripts/verify-composer-ui.cjs` and `scripts/verify-plan-collapse.cjs`.
Readable foregrounds, secondary text, borders, status colors and accent labels derive from the
chosen surfaces; sidebar text derives from its own color. Translucency is an in-window tinted
gradient/blur, not transparency through the native window to other applications.
The connection status popover shares the sidebar's palette, accent and foreground tokens,
background gradient and blur. The same translucency preference controls both surfaces.
Goal/Loop selection, Save task, selected dropdown options and Usage activity levels use the
same readable accent token. Usage retains four increasing tint levels and neutral empty days.
The main config and IPC schemas share bounded validation. Invalid disk appearance alone falls
back to defaults without resetting permissions. Settings IPC merges each appearance field
against its captured base, preserving concurrent edits. Renderer input previews remain local
until change; pending saves and dirty HEX input survive status pushes. Native caption symbols
and reload backing follow the persisted palette. `scripts/verify-appearance.cjs` exercises the
production renderer in isolated Electron with color, queue/push, theme, reset, reload and narrow
layout checks. It does not operate the installed app or a provider conversation.

Unreadable plugin-refresh ledgers fail closed. `pluginRefreshUnreadable()` uses the same
revision-scoped read cache without repairing or rearming; `AppState.pluginRefreshUnreadable`
exposes only that boolean. Settings
shows the read error beside Automatic plugin refresh even when it is off. The explicit
`plugin-refresh:reset` / `resetPluginRefresh()` action rechecks the file under the ledger owner's lock;
a healthy or missing ledger is a no-op. `recoverDurable()` copies the bad file to a unique
`state/plugin-refresh.recovery-<uuid>.json` before atomically installing an empty ledger.
Successful recovery invalidates that ledger's durable revision and replaces its read cache.
Failed backup/replacement retains the original and never queues a recovery retry. Only a
successful reset clears cached confirmation and wakes browser work; old request IDs stay fenced.

`renderer/plugin-refresh-reminder.ts` owns the chat-header reminder to refresh plugins
in ChatGPT. It compares `AppState.connectorSchemas` (the declaration fingerprints the local
MCP server publishes per surface) with the ones acknowledged in
`cos.plugins.refreshReminder.acknowledgedSchemas`. The first schema seen per surface is a
silent baseline; a different one shows the reminder until its X is clicked.
`AppState.confirmedConnectorSchemas` carries, per surface, the schema ChatGPT confirmed after a
refresh click or found already current (`confirmedPluginSchemas()`, an in-memory copy of
`completedSchemaId` from `state/plugin-refresh.json`, kept current on every read and write); a current schema confirmed there counts as acknowledged, so
the reminder disappears once automatic plugin refresh lands. The reminder is hidden in
Settings, stacks with update/extension notices and never marks a refresh complete or starts a
browser action.

### Project Files workspace

The Files panel projects the current session's LocalProject through fixed IPC using a project
UUID and relative paths. It does not change the main composer or grant additional filesystem
access. Main re-resolves current approved roots and rejects traversal, symbolic links/junctions
and project-root mutation. Files creates and renames use the `project-files.ts` entry-mutation
queues from filesystem validation through publication. Admission keys use the catalog's canonical
project roots, without resolving project folders first. Disjoint roots progress independently,
even when another project's queue is full or stalled. Equal or parent/child roots wait for each
other in admission order: the next operation checks the preceding result, so competing renames
or a create/rename cannot both claim an unused name and replace its contents. Admission refuses
when 32 operations (active included) are pending across the overlapping roots, using the
translated retryable busy error without adding the callback to a mutation queue. Catalog lookups are
ordered separately from filesystem work so async reads cannot reorder admission. Before a
lookup, an app-wide cap of 6,400 (200 catalog projects × 32) also bounds unresolved requests,
including invalid project ids. Queue keys come only from the bounded project catalog; drained
keys are removed. A failed operation releases its queue; waiting and capacity refusal are
logged. Windows case-only renames retain their existing native-path handling. These queues
cover these app-owned operations, not external OS
writers; the adjacent pathname/sandbox rechecks remain in force.
The renderer's `workspace-docks.ts` owns the right tool dock and
bottom terminal dock; Files, Review, Sub-agents and each Terminal view retain their own content
and async lifetimes. Closing the right dock hides its active tool but retains its tab selection.
Every dock track change (right column, bottom row) goes through `moveWorkDock`, which animates
resolved pixel tracks (CSS keeps the resting layout). Open/close slide the content whole at its
resting size and retire the outgoing tool or terminal after the exit; right expand/restore fade
the chat at its readable width. The bottom dock resizes from its top edge; its handle stays above
the terminal bar. Dock `+` menus are anchor-positioned and flip at the window edge. Right-dock
and bottom-terminal tabs share one pill layout with a truncating `.tab-label`, and reorder by
pointer drag or Ctrl+Shift+Left/Right; the owner's order stays authoritative. Selecting a tab
updates the existing pills; only tab, order or title changes rebuild them.
The right dock has launcher shortcuts, tool tabs and a `+` tool menu. Its Files, Review,
Sub-agents and Terminal actions open right tabs; repeated Terminal `+` actions add a shell there.
With no tabs, the right dock shows only launcher shortcuts; its tab bar and `+` stay hidden.
The `+` popover must receive real pointer input above any active tool header.
The bottom dock has no generic shortcut screen or second tool tab strip; Terminal owns its own
tabs and `+` menu there. Both `+` controls follow the last tab, not the far edge of the bar.
Project Files watches only the visible project's expanded directories. An `fs.watch` error
retires its exact handle and pending debounce timer, then emits `ProjectFilesChanged` with
`watchLost: true`; the renderer clears its cached watch signature and re-admits the visible
directories through the normal project sandbox. Ordinary changes remain debounced, and
callbacks or asynchronous validations from retired watcher generations may not affect newer
watchers.

Hiding Files retires its watches without discarding an unsaved draft. Hiding the bottom dock
does not retire its PTYs; closing a terminal tab does. Closing the last bottom tab hides that
dock. The layout control group sits at the right end of the title bar (`.app-topbar`) and orders
right expansion (shown only while right is open), bottom, then right; the latter two buttons toggle
their panels. Where the system's caption buttons share that end (Windows), the bar's resolved right
padding marks the group `.is-beside-caption` and a divider separates the two. There is no separate
right-dock close button. Layout controls grant no new file, terminal or worker authority.
The chat's header (title, project, Install update) is the first row of the chat column
(`.chat-head` in `.card.is-session`), not a row above the workspace, so the right dock runs from
the title bar to the bottom with one unbroken edge and needs no compensation. Expanded, the dock
covers the column, header included, and takes the sidebar's rounded corner while it rests there
or moves to or from it.
The sub-agent overview starts directly with Active and History, without a heading or close X.
History appends the failed-worker count only when it is nonzero; the existing group counts remain unchanged.
While multi-agent mode is on, Active shows the chat's slot limit beside its count (`Active · 2 / 3`):
`maxWorkers`, or `globalMaxWorkers` when that is set and lower. Slots other chats hold under the
all-chats cap are not subtracted; sleeping workers hold none and stay under History.
Each worker is one plain row, not a boxed card: its tinted identity avatar carries the state (a
presence dot; while working, the connection capsule's traveling light around it), then name and
elapsed time, the task, and one line of facts: state, the model as the composer names it (no
thinking reads Instant, never "none"), the action count once there is one, and Degraded only when
it is (a failed worker already says so). The name is the label the prime gave the worker (the
agents tool asks for 1-3 words), else "Worker 2"; the id stays in the avatar and the row's
tooltip, since the prime and the chat address workers by it. The task is the worker's own: the
run's shared context, which opens every brief alike (`src/shared/worker-brief.ts`), is left out
there and in a worker chat's title. The
newest tool activity shows, in the turn's sheen, only while the worker works. Each worker row
also projects its recorded tool-call count and the newest bounded tool activity
from the session summary. The store owns that compact latest-activity projection and preserves
event-time order when late attribution repairs append older calls, so the overview never loads
every worker transcript just to paint one line. These fields are read-only telemetry; lifecycle,
scheduling, messaging and execution authority remain with the existing broker/tool owners.
Its tab close or Escape closes the pane; a selected worker retains its title and Back button.
Each collapsed activity round that used workers shows one Phosphor Sub-agents icon and the
number of distinct workers. Its keyboard-reachable button labels that count accessibly and
opens the existing Sub-agents dock with those exact workers highlighted (one glow as the dock
opens, which settles into the plain row; focus moves to the first only from the keyboard); it does not expand
the round, load worker transcripts or move the timeline reader. Inspection releases the existing
follow-output/send hold; Jump to latest resumes following. Membership and selection generations
fence activation, and parent changes clear highlights. Participation derives from recorded
communication and successful agent messages/complete structured spawn receipts, never status
rosters, foreign families, rejected/truncated calls or ambiguous reused worker names.
Worker history remains owned by the existing dock; there is no aggregate timeline history card.

Directories load one level at a time (500 entries); at most 128 expanded directory watches are
retained. Collapse, panel hiding, renderer reload/destruction and root removal retire watchers.
Files uses one action toolbar with Refresh; its tab close hides the panel. Its shared
work slot can grow to host width minus 360 px for chat, without a fixed maximum pixel width.
`src/main/project-git.ts` is the sole owner of the read-only Review projection. The renderer
passes only a LocalProject UUID and project-relative path through fixed IPC; main re-resolves the
approved project/root and Git metadata before reading status or a diff. Git inspection is strictly
read-only: it strips inherited Git repository/index redirects, uses optional-lock-free bounded
subprocesses and exposes no stage, commit, reset,
checkout or push authority. The one Git write path is Commit & PR (below), in its own module. Review projects `M/A/D/R/U`, plus `C` for every unmerged index state
(`DD/AU/UD/UA/DU/AA/UU`) so an unfinished merge is never shown as an ordinary edit; a conflicted
file missing from the worktree diffs as empty. A working-tree conflict's diff also carries
`conflict`: index stages 1-3 (base, ours/HEAD, theirs) through the same bounded `cat-file` reads,
null only for a stage `ls-files -u` does not list, and absent (with a log line) when a side is
binary, too large or listed but unreadable. Review shows them
as three read-only panes with a toggle back to the diff; Ask chat to resolve only prefills the
composer with a request naming the file (or, while a prepared Plan waits to be sent, only says to start or cancel it first), and nothing writes, stages or marks it resolved.
It also projects ancestor-folder markers and
bounded unified diffs; Files may open it from its toolbar. Files and Review are alternate right
tabs; Review does not add a second file watcher. It writes files in two cases only: checkpoint
Restore, which it requests from `checkpoints/` and never performs itself, and a Files write that
is not a Git one: an untracked (`U`) working-tree row's context
menu offers Add to .gitignore for that file or its folder. After a confirmation it appends one
anchored, escaped line (`/dist/`) to the project folder's `.gitignore` through the existing
`projectFiles:create`/`projectFiles:preview`/`projectFiles:save` IPC. The file is read before the
dialog and saved against that revision, so an edit made elsewhere meanwhile is refused.
Review also identifies the checked-out branch and offers a searchable, read-only comparison
against locally known branch refs. Selecting a ref never switches branches or fetches remote
data. The comparison shows committed changes from the selected ref's merge base to current
HEAD, scoped to the Local Project; the existing Working tree view separately includes local
uncommitted and untracked changes. Its list, line counts and file preview must share the same
comparison identity, and a changed ref/HEAD cannot publish an old diff as current.
A non-repository, binary file, oversized diff or truncated change set is an
explicit state rather than a reason to invent content or mutate the worktree.

The same picker lists the project's code checkpoints (§10), newest first, as `checkpoint:<id>`
choices. A checkpoint comparison reads the checkpoint tree into a temporary index and reports
working-tree changes against it, untracked files included, without writing objects; it has the
same identity rules as a branch comparison. Restore (one file from its diff, or all listed
files) sends the checkpoint id, the paths and that comparison revision, which also covers each
listed file's identity (inode, size, mtime). Main recomputes the comparison and refuses a changed
revision, asks for confirmation in its own dialog (`MAIN_TEXTS`, default Keep), checks the
revision again after the dialog, then first takes a "Before restore" checkpoint of the current
state, so a restore can itself be undone.
Each file is rewritten (through `cat-file --filters`, temp file and rename) or removed only if
its content still hashes to what that new checkpoint captured; a file edited in between is
skipped and reported. Line endings follow the repository's Git settings, as a checkout would
write them, and parent folders removed since the checkpoint are recreated. Symlinks, submodules and paths outside the project are never written.
HEAD, branches and the user's index are untouched.
Commit & PR (`src/main/project-commit.ts`, `renderer/commit-dialog.ts`) is Review's only Git write
path, and only on the person's own press in the Commit dialog (Review's footer button, shown for a
local project's working tree, not for a branch comparison or a truncated set). The model has no
route to it. `projectCommit:state { projectId }` → `CommitState` (branch or null, the remote's
default branch, push remote, upstream, `github { owner, repo }`, `gh: ready | signed-out | missing`,
the changes, and a `token`). The token hashes the change list and every changed file's bytes
(Review's own revision covers only paths and line counts), and `projectCommit:commit { projectId,
message, paths, newBranch?, expectedToken }` refuses with "The changes changed…" unless the files
are exactly what the dialog listed. It refuses conflicts, a merge/cherry-pick/revert in progress
and a detached HEAD without `newBranch`. It runs `git add -A` and `git commit` on exactly the
chosen pathspecs (literal, NUL-separated on stdin), so what the person staged for other files stays
staged. A rename commits both paths but stages only the new one. This worktree's real
`index.lock` is acquired exclusively before staging. It holds a complete private copy of the
person's original index (or a native empty index when absent); `GIT_INDEX_FILE` directs our
add/commit and their hooks to it. Git atomically updates that private file via index.lock.lock.
The real index is never staged into or restored on failure: a plain competing commit may have
released its index lock before hooks and later advance HEAD using its prepared original index.
A definite refusal discards only our private files, preserving hand-picked partial staging byte
for byte. Sparse indexes retain their cone/collapsed entries; split indexes retain native shared
bases and unrelated partial staging. Private writers use command-scoped `splitIndex.sharedIndexExpire=never`:
expiry while the real index still points to a shared file would corrupt that untouched index on
refusal. Stored Git settings are unchanged; later ordinary Git operations own normal expiry.
A competing lock is never removed. Linked worktrees use their own index, not the common index.
A Git timeout never proves that hook/filter descendants stopped, even when the parent's
pipes close. Interrupted writers therefore retain recovery state; only a failed launch can
attest that no child started. No process-tree kill or new runner timeout contract is introduced.
An accepted commit reconciles only the chosen paths in the private index to its exact commit,
then syncs and atomically publishes the complete index and syncs its directory on macOS/Linux.
A directory-sync failure after rename reports a committed-but-later-failed result, not a missing
recovery lock. Windows retains native file sync/rename without unsupported directory sync.
Each attempt uses a nonce in native
`GIT_REFLOG_ACTION` to identify its own accepted HEAD update after a late error; the commit
message is unchanged, Git owns receipt expiry, and disabled reflogs stay disabled. A successful
Git exit resolves its own final summary's hex object ID through Git, including when reflogs are
disabled; a later moving HEAD is never substituted. An unrecognized summary retains recovery
state rather than guessing. A successful exit never enters failure rollback
if a later external soft reset returns HEAD to the starting commit. Unknown HEAD/outcome, missing late
receipt, unconfirmed termination or failed publication retains the original index AND prepared
index.lock, preserves the branch, and shows a translated recovery error. Do not delete that
recovery file as an empty stale lock: after stopping Git writers, inspect HEAD, both indexes and
any index.lock.lock; publish the verified prepared index only after reconciling it with the
accepted commit. If no commit was accepted (including a crash during the initial copy), stop
writers and verify ownership, then move the incomplete private lock aside without replacing the
real index, allowing a retry while retaining the displaced bytes. If ownership or acceptance is
uncertain, preserve both files and the lock. No app recovery ledger or automatic guess is introduced.
After a definite refusal at the unchanged starting position, native `git switch --no-guess` or
detached checkout restores HEAD only if Git permits it; busy checkout keeps the attempt branch.
Safe `git branch -d` compares against restored HEAD with inherited upstream settings ignored for
that command, preserving symbolic-ref and active-worktree guards. Failed branch creation proves
no ownership: a matching branch is retained, even at the starting commit, including after launch
errors and interrupted switches; only a normal successful creation enables cleanup. An unborn branch is
distinct from unreadable HEAD. Late failure reports that Git committed when receipt-confirmed;
unrelated HEAD movement is never reported as success.
Admission revalidates ref and parent after taking the index lease. This is not a general ref
transaction: concurrent branch/ref rewrites (including Git's same-commit `switch -c` fast path)
can bypass the index lock. The pre-existing mid-command wrong-branch race is a separate defect;
this change detects final identity conflicts and retains recovery state rather than undoing them.
Hooks run. Paths with `..` or an absolute start are refused before Git runs.
`projectCommit:push` pushes the current branch (`-u <remote> HEAD:refs/heads/<branch>` when it has
no upstream) with `GIT_TERMINAL_PROMPT=0` and, unless `GIT_SSH`, `GIT_SSH_COMMAND` or
`core.sshCommand` is set, `GIT_SSH_COMMAND=ssh -o BatchMode=yes` (ssh would otherwise ask for a host
key or passphrase on the terminal the app was started from); it never forces.
`projectCommit:pullRequest { projectId, title, body }`
uses `gh pr create` (found on PATH or in its installers' folders, `GH_PROMPT_DISABLED=1`) when gh is
signed in, opens an existing pull request for the branch instead of failing, targets the `upstream`
remote's repository for a fork, and otherwise opens GitHub's compare page filled in. When the
default branch is not known here (no remote HEAD, no main or master) it names no base, so GitHub
uses the repository's default, and the dialog asks for a new branch for a pull request.
`projectCommit:flow` saves `config.ui.commitFlow` (`commit | ask-push | pr`, missing = ask-push),
pushes `state:changed` so the next dialog opens with it, and a Settings save carries it through.
While a push or pull request runs, the dialog cannot be closed: its result belongs to it. Errors are fixed sentences the window translates; Git's, a hook's or gh's own words
follow after a line break, untranslated. One `git commit:` / `git push:` / `pull request:` log line
per outcome, never the message or file names. Tests: `project-commit.test.ts` (real repositories,
a bare remote), `commit-message.test.ts`, `renderer-commit-dialog.test.ts`, `verify-commit-dialog.cjs`.

An exact successful `apply_patch` may also retain a bounded immutable before/after review asset
beside the session record. That historical review belongs to the recorded tool call, not to HEAD or
the file's later contents, and it is retrieved only by session/call/change identity. Failed,
inexact or oversized edits do not gain fabricated review evidence. Current Git Changes and recorded
edit review therefore share a diff renderer but have separate truth owners.
Recorded successful edits also expose lazy inline diff cards under their exact tool call. They
use the existing getToolEditReview IPC and immutable snapshots, never the current filesystem or
patch intent. Each reply must match call id, change index and path, and retain its captured session
generation through syntax loading. Cards cap files at 32 and preview lines at 600; unavailable
assets stay explicit. Copy file copies the entire recorded resulting file and Expand increases
only the bounded viewport. Unavailable reads reset lazy-load admission so closing and reopening
retries, while a pending or successful read remains single-flight/cached. Inline syntax uses the
file viewer's palette in the selected theme; dark overrides are scoped to dark mode for both
surfaces. The existing Review dock remains available.
The Review dock's **Recorded edits in this chat** section calls `sessions:chatEdits { id, projectId }`
(`getChatEdits`). It projects up to 30 latest distinct project paths from a bounded read of that
exact local session's successful, request-attributed patch records (including committed Compact &
Resume predecessors). It uses the session's current project and approved project path checks, not
the working-tree diff or shell output. A missing old path stays missing; a rename is not inferred.
The list reads no file contents. It opens the latest immutable diff for a path via the existing
`sessions:toolEditReview` with an optional `projectId` to recheck scope and return a project-relative path. Existing
historical callers omit it and retain their contract. Records carry virtual paths, not a durable
root identity. After an approved root is renamed, old paths that no longer match the current
prefix are omitted from Review; the timeline still shows them. Never infer an old root from a
matching path suffix. A source jump uses the recorded call and timeline position, clears the
timeline's agent filter, and closes the dock only when it would hide the timeline. No saved
fields or filesystem authority are added.
Per answer (#1827, `main/session/turn-changes.ts`): `sessions:turnChanges` { sessionId, turnId, from }
groups a turn's successful recorded edits by path (first-change order, the prime's own calls only,
never a `worker-N` agent's) and gives each file one net diff, the first edit's before against the
last edit's after, read from the review assets by id (`readEditReviewAsset`), counted with
`lineDelta`: `edited`, `created`, `deleted` or `unchanged` (put back, or made and removed). An end the
recording did not keep falls back to the summed recorded counts, marked approximate, with `diff`
saying why. At most 50 files; `total` says how many there are. When the turn has a recorded turn
checkpoint in the session's current project (`turnCheckpointRef` in `main/checkpoints/index.ts`),
`sessions:turnChanges` also returns `checkpointRef` (`checkpoint:<id>`) so the card offers a direct
Restore turn action via `checkpoints:restoreTurn` (`restoreTurnCheckpoint` in
`main/checkpoints/index.ts`), scoped to the project files edited in that turn, using the same native
confirmation dialog. The warning uses turn order and history read after capturing the comparison.
The result carries the restoring `projectId` with the "Before restore" `undoRef`. Review opens that
checkpoint only while its owning project is current.
`sessions:turnFileDiff` adds `path` and returns that net before/after. `from` is the turn's first sequence number, so the read starts there.

Unchanged session/directory updates preserve preview DOM and pending code loads. File reads keep
the previous accepted preview until replacement content is ready; hidden previews stay hidden.
The horizontal preview separator paints a one-pixel hover line with a three-pixel drag area.
The tree keeps keyboard focus across refreshes and supports arrow/Home/End navigation with
Enter to activate. Preview and tree share layout space rather than overlapping; the preview's
Files toggle temporarily hides the tree for reading. Closing the preview restores it.
Creating an entry uses the same unsaved-edit guard as changing the selected file.

Text previews/editor input are bounded to 256 KiB; full editable previews retain exact UTF-8,
BOM and line endings plus a content/file-identity revision. Save stages complete replacement bytes
beside the original, flushes them, revalidates project access and the original revision, then
renames. On POSIX, staging restores the original ordinary permission bits after writing and before
flushing only when the staged creation mode differs. Matching modes need no chmod, preserving saves
on filesystems that refuse mode changes; a required chmod failure still refuses publication.
Windows keeps its existing mode/attribute behavior. A failed staging write or rename never truncates
the original. Rename commits the save: `ProjectFileSaveResult.preview` is null if the later preview
read fails, with a diagnostic warning, rather than reporting that committed save as failed. The
renderer keeps the acknowledged text as its baseline without a revision or invented timestamp;
newer edits stay dirty, including across project navigation. Save stays disabled until Refresh files
reads a valid revision whose text still matches that baseline. A failed refresh or external change
keeps the draft and cannot authorize an overwrite. Overlapping watcher preview reads publish only
the latest-started request, in either completion order. An accepted save or explicit refresh
invalidates pending watcher reads through that same request generation. Watcher reads cannot replace
a revisionless saved baseline; ordinary revision-bearing previews retain automatic updates.
Duplicate saves are refused. Atomic replacement is not an OS-wide lock against an unrelated writer
after the final revision check.

Images accept at most 5 MiB input and 16 megapixels, then decode to a bounded 1600-pixel thumbnail.
PDF input is bounded to 20 MiB; bundled PDF.js renders one page with at most 16 megapixels and
8192 pixels per backing-store dimension. Retiring a preview immediately cancels its loader/render.
Markdown drops active content and remote images. Unsupported or oversized files remain available
through Reveal or Attach without a fabricated preview. Delete uses the OS Trash after confirmation.

The renderer retains at most eight unsaved project drafts during project navigation. Async dialog,
preview, watcher and save results recheck their original view generation. File attachment staging
captures the existing ComposerDraftOwner before the await, so a later chat cannot receive it.

### Plugins: installation, execution and connector refresh

The optional Plugins connector proxies installed enabled MCP servers. `catalog.ts` describes
reviewed entries; `installer.ts` owns installation/package materialization; `manager.ts` owns
stdio/remote clients; `exposure.ts` owns accepted live tools; `oauth.ts` owns authorization.
Local npm/Python/MCPB packages and remote endpoints have different setup needs. Editor plugins
such as Blender also need the editor-side addon and a successful readiness probe.
Each local installation keeps its stable plugin UUID and an exclusively created short
generation directory. Replacement preserves the old working generation until publication;
short generation names leave room for nested Python package data on Windows. Existing stored
installation directories remain valid; no operating-system long-path setting is changed.

Enabled installations restore/connect in the background and remain available while idle; there
is no idle-eviction/restart loop. Disable/uninstall revokes exposure synchronously before slow
shutdown. Accept bounded validated schemas (up to 256 upstream tools and 250,000 schema bytes), preserve
upstream names, and fail closed on collisions, including retained disabled-name claims. A
Plugins refresh snapshot permits up to 150,000 schema nodes to read dense published arrays,
with numeric and boolean values charged by their JSON length. The 900,000 copy-budget units,
depth 32, 257-tool and downstream 300,000-character bounds remain in place; Core and Desktop
retain their 20,000-node budget and conservative primitive accounting. A
cached unauthorized schema is not live exposure. External servers retain their own OS/account
permissions; the app's approved-path wrapper is not an OS sandbox around a third-party process.
Transient remote MCP connection failures retry only connection/discovery: the first retry waits
10 seconds, then exponential backoff caps at five minutes. The plugin stays in `error` with its
tools unpublished through each retry, and emits one availability change when ready again;
no failed tool call is replayed. HTTP authorization/configuration failures do not retry.
Disabling, uninstalling, reconfiguring, manually restarting or shutting down cancels pending
retries. Each failed connection attempt logs its classified reason and next delay.
This also recovers a notification SSE stream that has exhausted the SDK's zero stream retries
(without an onclose callback), and transient notification-driven tools/list failures, but not
parsing, authorization or configuration errors. A replaced remote client with in-flight tool
calls is retained until those calls release it; explicit shutdown/uninstall closes retired
clients too. Pending retry cancellations name their lifecycle reason in the activity log.
Notifications from an unavailable connection cannot republish cached tools. A non-retryable
failure from a concurrent call cancels any previously queued reconnect for that connection.
Each installation owns a typed `longestCallSeconds` outside its MCP server `config`: default 120,
integer range 1–1800 (30 minutes maximum). Old or malformed stored values normalize to 120
without deleting the installation. Plugin install/configure IPC rejects invalid input. Changing
only this limit durably saves it without reconnecting, interrupting in-flight calls or changing
the published tool schema; calls already dispatched retain their original deadline.
Every admitted `tools/call` uses that plugin's deadline for SDK `timeout` and `maxTotalTimeout`,
with `onprogress` and `resetTimeoutOnProgress`. SDK 2.1.0 has a rolling timeout: it checks
`maxTotalTimeout` only on progress, so an `AbortSignal.timeout` separately enforces the hard
total bound. The SDK owns `notifications/cancelled`; CoS never retries ambiguous operations.
Host-side ChatGPT connector wait limits are independent of this local setting, and a 30-minute
local limit does not guarantee ChatGPT will wait that long.
Refused calls classify the current admission fact: a name absent from every retained catalog is
unknown/stale/wrong-connector; an exact exposure conflict or schema-limit issue is not exposed;
only a uniquely known disabled integration/tool is disabled. Sign-in, authentication in progress,
server error, residual unavailability and shutdown keep their separate diagnoses. Connector refresh
cannot repair those states. When that absent name is an exact member of `SURFACES.core.tools` and
Plugins does not also declare it (shared `exec` stays generic), the same `UNKNOWN_TOOL` refusal
names this installation's Core connector from `surfaceDefinition('core').connectorName` and tells
the caller to discover or select that connector. Static membership identifies ownership only: the
text does not report Core as enabled or connected, and it does not treat an earlier launch as
already run. Case-mismatched names and every other unclaimed name keep the generic unknown-tool
wording. A retained external declaration, including a tool literally named `exec_command`, still
uses its conflict, disabled, authentication, startup or shutdown diagnosis and is not redirected.
Retained declarations and exposure issues explain refusal only; they never route a call, select a
conflicting owner, start sign-in or reconnect. Every pre-dispatch refusal records `tool_rejected`
and says the requested tool call was not dispatched. An admitted upstream error remains
`tool_execution_error`; its arbitrary text cannot redefine admission.
Refresh observations allow the registrar's one additional code-mode tool. Legacy 64-tool
snapshots (plus optional code mode) can enroll only as an exact declaration subset of the
current Plugins publication; refresh completion still requires the complete current catalog.

Remote OAuth uses endpoint-scoped encrypted credentials and SDK registration/PKCE/refresh.
Only explicit sign-in opens the browser/loopback authorization flow; ordinary reconnect does
not auto-register or open login pages. Local status/probe, installed, enabled, authenticated,
editor-ready and published are distinct states. Do not repeat an ambiguous mutating tool call
just because a remote connection dropped. Sanitize returned/logged credentials at the boundary
without silently changing authored tool arguments or corrupting opaque image bytes.
Official npm Playwright defaults to upstream `PLAYWRIGHT_MCP_CODEGEN=none`; explicit launch
configuration takes precedence. Redaction covers recognizable credentials in results, recorded
arguments and overflow assets; manager and dispatcher must not repeatedly sanitize the same body.

The Plugins UI keeps an unconfigured setup card prominent and projects a compact setup row
once saved tunnel identity or a live endpoint exists, including offline restarts. It persistently
explains that ChatGPT must refresh its connector after installation/tool changes. Checking local
status cannot refresh ChatGPT's cached declarations.

`plugin-refresh.ts` applies to Core, Desktop and Plugins. Its fingerprint includes names,
descriptions and input schemas, not app-version/instruction churn. Changes debounce for 20s.
Initial detail-page hydration waits up to one minute, like post-refresh observation, before
reporting an unreadable card; a slow load must not exhaust inspection attempts after 12 seconds.
Refresh targets the exact account-observed installed app id, durably claims before clicking,
and completes only after observed declarations fully match. Automatic refresh is opt-in;
unsupported/manual-required stays visible instead of opening more helper tabs.
Plugins inspection preserves external MCP tool names verbatim, including hyphens, periods
and uppercase characters within MAIN's 64-character name bound; Core/Desktop keep their own naming contract.
Dense numeric/boolean schemas remain subject to the 250,000-byte publication limit and bounded projection. An optional schema-read diagnostic on `clf-plugin-reply` and failed `plugin_refresh` requests is restricted to `schema_bound`, `schema_shape` or `schema_accessor`. It is logged only after accepted failure, carries no schema content, and cannot grant Refresh authority; older peers may omit it.

Refresh custody uses strict durable reads. Malformed JSON, JSON null, invalid rows,
duplicate surfaces and I/O failures leave the ledger intact and reject new work with
`Could not read plugin-refresh state`; parser contents stay private. A missing file still
allows initial enrollment. Tolerant reads for auxiliary state keep their existing behavior.


For native tunnel-backed refresh, the helper preserves unambiguous proven-ID discovery through
renames; when call-derived aliases collide, it visits only the unique configured-name installed
row or its durable exact App ID. An unbound request may inspect a unique configured-name row if
none of its proven-ID rows remains installed, including hidden or unavailable rows; a bound
target never borrows that replacement.
Hidden or unavailable configured-name matches also preserve ambiguity; multiple visible matches
remain separate rows for the caller to reject, not a single selected target.
Unbound native discovery returns `null` for an unobserved/absent target and an empty array for a
known installed but unavailable/ambiguous target. The caller keeps the existing eight-second
hydration wait, then reports the latter through the existing inspection-failure path while it
still owns the page. A vanished target keeps discovery retry behavior; legacy reads are unchanged.
The isolated reader passes an optional `refresh: { appId, surface }`
on `clf-plugin-ask` so the native Fiber reader applies that surface's catalog bound only to the
exact matching card, even when its learned Plugins alias is missing. Legacy reads keep their
existing limits. This hint grants only bounded inspection, not ownership or a Refresh click.
Without a reported native tunnel, a surface-qualified exact-ID observation cannot override a
learned foreign or colliding surface, whether the refresh row is bound or the card ID was just
discovered. Older optional-argument callers and legacy-route reads
retain their prior contracts, including schema-only observations on non-native-tunnel setups.
Main checks that tunnel against the requested surface before initial enrollment/Current/Claim;
navigation and page-reported tunnel IDs alone grant no Refresh authority. Other identity
consumers and legacy pages retain their existing alias checks.

**Scoped refresh receipts.** Each published surface captures its configured tunnel/profile.
New ledger rows carry `tunnelKey`; old rows with a concrete App ID require that same App ID
to prove the configured OpenAI tunnel. A completed, unambiguous receipt may then bind a changed
schema and durably claim its one Refresh click, or record manual handling if no control exists.
Unconfirmed, manual, parked or ambiguously failed receipts, and unchanged completed schemas, remain
`observeOnly`; full matching declarations can bind them without a new Refresh click. Manual/cloudflared
runs retain schema proof only within the current process; another publication or scope cannot
borrow it. A read-only legacy check binds its requested tunnel/schema, and an ended failure
projects `failed/migration` without rewriting its installation or click identity.
An inspection failure before a completed legacy migration claims its click may retry within
the existing failure budget; binding still requires the same app and live owned tunnel.

`pluginRefreshStatuses()` and `confirmedPluginSchemas()` project committed rows cached by
`durableRevision('plugin-refresh')`. Reads create no debt, repair no rows, emit no browser wake
and expose no App IDs, declarations or private errors. Writes/store replacement invalidate the
cache. Failed reads are discarded and retry on the next call without Reset or browser work;
a read overlapping recovery cannot replace or project an older snapshot after the write commits.
`beginPluginToolCall` reserves successful
use for one publication; the caller may confirm it only after a successful provider tool result.
Explicit request primitives bind `requestedVersion`, `requestedFromVersion`, requested tunnel
and optional first schema, retain claimed/manual custody, and reserve at most one durable startup
attempt per accepted round. These primitives do not change automatic preferences or install apps.
Restart can renew failed inspection custody while a publication is absent; a consumed
click can only be reobserved with the same live scope and App ID. Optional durable
`readOnlyRound` preserves the inspection phase after observation ends; `parkedByBuild`
limits automatic inspection recovery to one round per newly shipped companion build.
Deferred explicit requests during debounce are bound to the exact live publication generation;
transient schemas and process restarts cannot borrow an abandoned request. Restart refuses a
revoked publication-bound grant for an unclaimed click. Ordinary same-schema inspection debt can still wait while its
publication is unavailable. Only explicit manual
recreation may observe a replacement App ID, requiring full declaration equality and owned
native tunnel proof. Manual tunnels may reobserve the bound App ID. No recreation or
observation grants a new click.

| Receipt | Readiness evidence | Refresh authority |
| --- | --- | --- |
| Missing or foreign scope | Unknown | No borrowed grant |
| Current unclaimed debt | Pending | One durable claim before a click |
| Claimed, not confirmed | Refreshing or failed | No second click |
| Manual or ended observation | Manual or failed | Read-only recheck only |
| Unscoped completed legacy identity, changed schema | Unknown until app/tunnel proof | Bind scope, then one durable claim; ambiguous outcomes stay read-only |
| Other unscoped legacy identity | Unknown or scoped migration failure | Same App ID, tunnel and full declarations; no new click |
| Scoped full confirmation | Current; unstable transports require this process | No additional click |
| Future-version intent | Wait for the exact build; reserve startup once durably | No grant to the old build |

Setup counts a connector as created in ChatGPT from this run's requests or from
`connector-proof.ts`: requests and tool calls through the same tunnel in earlier runs, an
enrolled refresh row, or the extension's `core_plugin` message (ChatGPT's own app list names
Chat On Steroids Core; POST `/core-plugin` with its `asdk_app_` id). `SurfaceStatus.proof`
carries it; cloudflared/manual tunnels change address per run and keep none. The OpenAI
tunnel keeps it across restarts because ChatGPT's plugin names the tunnel id, not a URL: each
run hands tunnel-client its own local URL, per-start token included. ChatGPT's complete plugins
list (`mode=plugins`) without this install's Core takes the proof back (POST `/core-plugin`
`{ missing: true }`); other lists without Core say nothing.
Connector identity (`connector-identity.ts`): ChatGPT keeps a connector's `asdk_app_…`/`link_…`
ids across a rename. The kernel notes each served request id per surface (memory only, 4096,
24 h); the page reports `app_sightings` (request id, app id, link id, app name from result rows);
a first turn of a new chat can show no tool rows to the page (#1305), so usage.js also reads the
tool result message in the response stream (`invoked_resource.resource_uri` of an
`api_tool.call_tool` result with its `request_id`) and posts `cos-app-sighting`, which content.js
forwards as the same `app_sightings`, once per request id, only for the chat the tab shows;
only a served request id teaches that surface's app (at most 4 per surface, durable). `/status`
publishes `connectorApps`. Model-facing text uses `liveConnectorName` (proven name, else the
configured one); protected-resource `resource_name` and the Setup card's Name row stay on
`configuredConnectorName`. `SurfaceStatus.chatgptName` carries a proven different name for the
card's "In ChatGPT: …" line.
A chat keeps the app name it began with, so a learned name changes only to one seen in a chat
created no earlier (`conversationCreatedAt`: ChatGPT conversation ids start with the creation second
in hex); shell turns also find this turn's result rows by request id across the native mapping.
Page side: fiber.js decides ownership once (`ownResult`, `ownRequestPath`, `ownServerName`):
proven app id, then proven link, then the configured/proven name, except that a name match on a
surface with a proven app but a different id is foreign. Rows carry `own`; content.js trusts it.
Turns carry `sightings` for every connector's result rows, emitted once per request id as
`app_sightings`. A live shell message whose request id conflicts with its cached counterpart
invalidates the whole metadata observation, including any sightings collected earlier in that pass.
The Core @-mention, plugin refresh (`ownSnapshot`, native installed-link IDs) and the
Plugins catalog limit use proven ids first.
Request-id traces (#1752, diagnostics only): usage.js also walks every frame of a chat's response
stream (HTTP and socket) for id-named fields holding a request-id-shaped value that is neither the
chat's id nor an origin it already published, and posts `cos-request-trace` with each id's field
path (`<delta p>:<key path>`, never content; 16 per frame, 64 per response). content.js forwards them
once per id as `request_trace` (`traces: [{ requestId, path }]`), only for the chat the tab shows.
The bridge never stores them as transcript content; `session/request-trace.ts` keeps 256 and adds
"the stream of <chat> named it at <path>" to the "no page evidence" warning, or logs one line when
the trace arrives after a call ran out of time. Attribution never uses them. Since the first report with traces found nothing,
the page also traces whole request-id-shaped tokens inside arrays and longer strings (path `…text`, no content;
an array keeps its path only under an id-named key such as `request_ids`),
event streams from any other same-origin `/backend-api/` route (prefix `<route with ids as *>>`, other characters
as `_`; at most two readers, 4 MB and 64 traces each, cancelled on page hide and dispose, chat from the frame or the page's `/c/<id>` route), and every socket message
(prefix `socket>`, 256 ids per socket, then again). The app logs once per chat and run that the page's tracing
works; with these limits a missing trace makes "the page never saw it" likely, not certain. Traces are expendable: content.js takes
none while its page queue holds 300 or more entries, and drops queued traces first, without a gap marker, when it
must evict. A response keeps tracing after its 16 published origins until its own 64.

**Installed discovery.** `/settings/plugins-settings` accepts visible native buttons
and same-origin links to exact `plugin_asdk_app_*` management routes inside the page's `main`.
A unique surface with account-proven App IDs accepts only its proven IDs, permitting
renames before learned names catch up; a same-named foreign ID never falls back.
An explicit observation retains its scoped enrolled App ID and first rediscovers that
exact native installed link, rather than treating other proven aliases as competing targets.
Its existing requested surface validates the ID through cross-surface name collisions;
another surface, absent ID, name-only row or duplicate native link cannot substitute it.
First enrollment and legacy buttons use the unique configured/learned name leaf.
Unknown, catalog, external, transcript, hidden or ambiguous rows grant no authority.
After awaits, the same unique connected visible link must retain its exact href;
the elected helper adds its request marker before navigating/reading the card.
Legacy buttons retain their flow. Each invocation fences its starting URL/epoch,
including document registration before claim/result dispatch; navigation cannot
inherit click authority or misattribute an old failed read. Name collisions fail
closed, while an enrolled exact App ID retains its surface and declaration budget.
Initial enrollment and a legitimately recreated, proven identity remain supported.

An explicit successful Plugin Restart may rearm matching unclaimed, non-manual, unfinished
refresh debt with a fresh request ID. The existing serialized ledger publishes that ID before
waking browser work; ordinary status polling and a closed helper do not grant another attempt.
Installer ownership lasts through child `close`, retaining the existing deadline and teardown.

### Connections, tunnels and diagnostics

`connection.ts` serializes endpoint/tunnel generations and publishes only live eligible surfaces.
Approved-root requirements are surface/capability decisions, not whether the extension paired.
Separate local listener health, public tunnel reachability, ChatGPT connector configuration and
browser attachment in both status and diagnosis. Stale connect/disconnect results cannot replace
a newer endpoint. Secret paths/tokens are not public diagnostics.

Each surface's secret path token rotates on every start. `mcp.persistentUrls` (Settings → For
developers, off by default, #924) keeps them for a tunnel of the user's own whose URL ChatGPT stores
(a named Cloudflare tunnel; #1401): `mcp/persistent-paths.ts` stores one token per surface only
in the OS-backed secret store (`mcp:path:<surface>`), plus the local port (`mcp:path:port`, #1550:
the tunnel points at a fixed port), `connection.ts` passes the stored ones to `startMcpServer`
(the port is retried 5×200 ms, then any free port with a warning) and remembers the running ones after each start. Turning it on keeps the URLs that
are running, so nothing has to be re-entered in ChatGPT; turning it off forgets the tokens and the
next start rotates again. Without secure storage they keep rotating and the switch is disabled
(unless already on, so it can always be turned off).

Each actual tunnel lifetime keeps one in-memory loss-notice budget in `connection.ts`: a connected
report arms it; the first offline/auth-failed/tunnel-unavailable report starts a 30-second grace
timer, and only an outage that still has not recovered when that timer fires consumes the budget.
A connected report cancels a pending timer and keeps the budget armed. Unknown health or
retry/starting reports neither erase an established outage nor restart its timer. Core, Desktop and
Plugins OpenAI tunnels are independent; whole-origin transports notify once for their shared Core
tunnel. Initial failures stay silent. Existing generation and optional-lifetime fences retire the
notice lifetime too, so Disconnect, shutdown, settings reconnect and retired reports cancel pending
timers and cannot fire later. Electron `powerMonitor` suspend cancels pending timers without counting
sleep; resume gives any still-active outage a fresh full grace window. `setConnectionLossNotifier`
injects presentation from `index.ts`; `connection-loss-notice.ts` owns the testable Electron adapter,
which skips focused/unsupported/quitting windows, localizes static safe text through `mainText`, and
opens the app on click. A skipped or failed notice is not retried; notification failures never alter
tunnel state or recovery. No raw tunnel detail or secret identifier enters the notice.
`test/connection.test.ts` and `test/connection-notice.test.ts` cover grace/recovery, sleep,
intentional retirement and notification presentation.

`tunnel/workdir.ts` creates each OpenAI client's private temporary directory. On macOS only,
an inherited directory missing with `ENOENT` is resolved once through the bounded system
`getconf DARWIN_USER_TEMP_DIR` lookup; other filesystem failures propagate. The client receives
its live work directory as `TMPDIR`, without changing the app's environment or recreating an
installer's deleted directory. Stop still terminates the client before removing its directory.
`tunnel-workdir.test.ts` and `tunnel-lifecycle.test.ts` cover recovery, refusal and child ownership.

tunnel-client reads proxies only from its environment (Go: `HTTPS_PROXY`, `NO_PROXY`). On every
launch `tunnel/proxy.ts` derives them (#1255): an existing `HTTPS_PROXY` is left alone; otherwise
`ALL_PROXY` is passed on when Go can use it; otherwise the system's proxy for the control plane
(`session.resolveProxy`, supplied by main through `setSystemProxyResolver`, 3 s limit) becomes
`HTTPS_PROXY`, with loopback kept direct unless `NO_PROXY` is set. SOCKS4 and malformed entries are
skipped. A failed or slow lookup means no proxy, never a tunnel that does not start. The quick
tunnel (cloudflared) is unchanged.

The app's own requests (update check, Skills from GitHub, Goal providers, remote plugins) use the
same proxy through Node's built-in support (`app-proxy.ts`, `http.setGlobalProxyFromEnv`, Node
24.14+; a no-op where it is missing). `HTTPS_PROXY`/`HTTP_PROXY` win; otherwise the system's HTTP(S)
proxy for `https://github.com/` applies (no SOCKS in Node: stays direct). `NO_PROXY` keeps the
person's entries plus loopback and `.localhost`, and adds the exact host of the custom Goal provider
and each remote plugin whose own `resolveProxy` answer is direct (Node's `NO_PROXY` has no address
ranges). `refreshAppProxy()` runs at startup, every 2 minutes and after each settings save, and resets
Node's agents only when the result changed.

For a few seconds after a new OpenAI tunnel-client process connects (app start, update, or a
client the supervisor replaced), OpenAI still routes an existing chat's tool calls to the previous
process, and a call sent then waits about 128 s for that lease (#1220; a new chat is not affected,
and a reconnect of the same process after an outage changes nothing). `tunnel/route-settle.ts`
holds such messages for the current hold (`routeHoldMs()`, starting at `ROUTE_SETTLE_MS` = 35 s; 12 s until #1788) after each new process's first connected report:
`/status` does not offer, and `/input/claim` refuses, an input whose page is an existing
conversation; `wakeBrowserWork()` runs when the hold ends. `ConnectionStatus.routeSettlingUntil`
lets the chat say the message is about to go. Measured on Windows: sent at once, 15 of 18 calls
waited; held 12 s, 12 of 14 arrived in under 20 s (one still waited, one failed fast without reaching
the app, back to back, so the takeover can occasionally outlast the hold). On the Mac on 2026-10-22 the
takeover took longer (#1788): held 12 s, about half still waited; sent 22 s after connect, 2 of 3; at 32 s
and 47 s, none of 6. The hold learns per computer (durable `route-hold` state, restored before any
tunnel starts): after each new process, the first message for an existing chat (`/input/claim` →
`noteRouteExistingChatSend`) is timed from the page's first sighting of its request id (recorder,
`noteRouteRequestSighted`) to the call reaching the MCP server (`x-request-id`, `noteRouteRequestArrived`).
The page sees the id within seconds even when the call arrives ~124 s later, so the gap measures the
route, not thinking time. A gap ≥ 60 s grows the hold (×1.5, at least +15 s, at most 90 s); three
restarts in a row ≤ 30 s shrink it by 5 s (never below 12 s); a gap between the two leaves the hold
as it is and starts the fast count over. Only the first message for an existing chat after the restart is
measured, and only when it is sent within 5 min of it (its late call may arrive after that); new chats
and later messages are not. Every measurement writes one `route hold:` log line.
`test/tunnel-route-settle.test.ts`, the
`tunnel-lifecycle` and `input-delivery-integration` cases cover it.

The local control API (`control-api.ts`, Settings → General → For developers, off by default) serves
`/v1/health` (which also lists the routes this build serves), `/v1/status` and the read routes
below to a trusted local caller, typically an agent's MCP server watching the app from outside
its process. It binds 127.0.0.1 on an ephemeral port
and writes a per-launch token to `userData/control-api/`. The token is never issued over HTTP.
The endpoint's `startedAt` identifies listener creation; the authenticated health response
also publishes the same value as `listenerStartedAt`. Health's existing `startedAt` remains
the estimated app process startup time. Older builds omit `listenerStartedAt`.
It refuses any Origin and requires its own Host. Reads are GET only, without a body. Status is an
allowlisted projection of the connection, bridge, plugin, updater and call-context owners.
Its `toolCalls.active` lists up to 100 oldest running dispatches, including unattributed ones:
tool name (bounded and redacted), start time in Unix milliseconds, and the same exact chat
owner used by `runningToolActivity` (null until proven). The existing `running` count is the
uncapped total. Settling-only calls are not active. Argument-derived captions, raw arguments,
results, transport/request keys and permission state are not part of this snapshot. Reading it
does not change attribution or tool lifetime accounting.
Local and public URLs, tunnel ids and plugin sources/config never appear; free text passes
`redact()`. It holds no background timer, retry or recovery authority; the one timer it uses is
one per read, cleared when the request is answered.

The read routes (`control-reads.ts`) are `GET /v1/sessions`, `/v1/sessions/{id}`,
`/v1/sessions/{id}/events`, `/v1/inputs`, `/v1/agents`, `/v1/log` and `/v1/models` (the saved
model catalog; reading it never starts discovery). Each asks the owner that
already feeds the renderer (`session/read-model.ts`, `listInputs`, `swarmState`, `getLog`, `getChatModels`) and
projects the answer through an allowlist, so a field an owner grows later stays private until
it is named there. `/v1/agents` mirrors the broker's `retainedHistory` boolean so a watcher can
distinguish parked worker history from no retained history; it does not expose dormant family
identities or infer health/revivability. An event kind added later is published by name only; the kind, input-state
and log-level tables are exhaustive by type. Message, tool argument/result, outbox and log text
has known credential shapes masked (`redactSecretText`: API keys, GitHub/Slack/AWS/Google
tokens, bearer and basic headers, JWTs, URL passwords, private keys, MCP endpoint paths) before
it is cut to a fixed size, and carries the stored length and a `truncated` flag; the stored
record is never changed. That is a list of shapes, not a guarantee: other secrets typed into a
chat pass through, which is why the switch and the token matter. A user message shows what the
user wrote (`authoredText`), not the framed text the app delivered; for a plan's first message
that is the request the person typed (`authoredSource: 'objective'`), not stage 1's generated wording. Asset ids, request ids and
outbox owners, delivery-only prompt text, attachment paths and recovery bookkeeping (apart from
the deadlines `live` reports) do not appear. Unknown, repeated or malformed query parameters are refused with 400, page sizes are
capped, session ids match only in their generated lowercase spelling (a differently cased
spelling would open the same journal under a second name on a case-insensitive filesystem),
and at most two journal reads run at once (503 `busy` otherwise). A read that asks an owner and
gets no answer in 15 seconds is answered 504 `timeout`, so a watcher is not left hanging on an
owner that is waiting; `/v1/health` asks no owner and still answers, within the same token check
and rate limit. That helps only while the
main process is running: a blocked one answers nothing, health included, and `/v1/agents` and
`/v1/log` are synchronous and cannot time out. The read is not cancelled and keeps its place
until it actually ends, among at most eight reads that have started and not finished (the two
journal reads are part of them). When those are all stuck the next read is refused at once with
503 `busy`, so answering early cannot let a polling watcher queue more work behind a stuck
owner. Events carry `position`; the
`before` and `after` cursors take it, since a revised message keeps its first position but gets
a new `seq`. Two things run the app's own bookkeeping and so are not pure reads: `listInputs()`,
which `/v1/inputs`, `/v1/sessions` and `/v1/sessions/{id}?live=1` all reach (the last through
`sessionControlsFor`), repairs delivery receipts and materializes queued follow-up rows exactly
as when the renderer polls it; and `live=1` can also load the session into memory, seal a torn
last line of its journal and retire a compaction ticket that has outlived its time limit. The
live state is therefore asked for, not attached to every read. It is the view the renderer
polls, cut to fields that are a flag, a number, the running turn's id or one of a fixed set of
words: Stop pending, automation and block, how a message sent now would be delivered
(`canSendDirectly`, `canInject`, `queueAtFinish`), whether the turn's finish is held or waited
on, the deadlines the app holds for the chat (`recovery`, `goalWait`) and the compaction it is
in or has just finished (`job`: stage, both send states, `nextTryAt`, and an error masked and cut like other
text; the stage is `handoff-pending`, `opening`, `retrying`, `waiting-for-browser`, `done` or `failed`, and `retrying` is an automatic ticket whose brief is saved after ChatGPT did not open the source Project in time, busy until its next opening pickup at `nextTryAt`, null when unknown or already due). Drafts, the objective, the plan, and the continuation's token and ids are not
published. If a compaction moves the session to another chat while the read runs, `live` is
null instead of describing a different chat than `session`. Start and stop are serialized; a
settings change starts or stops it only when the switch changes. Shutdown stops it in the
admission/drain phase and does not let a late save reopen it.

A recorded `chat_error` for a blocking history limit keeps `retryAt`: the first Retry-After
deadline ChatGPT gave (same bounds as the bridge's hold: after the notice, within 24 h). It is
display data for the timeline card and the control API's event projection; the live hold
(`providerHistoryBackoff`) follows each newer deadline and stays the only authority.

`GET /v1/sessions/{id}/events/stream` (`control-stream.ts`) pushes a session's events as
Server-Sent Events. It is the paged read repeated: every frame is a row `…/events?from=` would
return, read through `streamEvents` under the same heavy-read limit, with `id` = `seq` so
`Last-Event-ID` resumes after it (and wins over `from`). The recorder's `onSessionChange` says
when to read again and a 5 s tick covers a missed notice. Everything that can refuse a stream
does so as JSON before the first byte; the first read runs under the listener's read deadline.
Each bounded stream page is emitted in ascending sequence order, so stopping between frames
cannot skip a lower-sequence row that presentation chronology would place later. Paged reads
keep their presentation order after selecting their bounded sequence window.
At most `MAX_EVENT_STREAMS` (4) are open; each sends `: stream open` at once and a comment every
15 s, ends after 30 minutes, on API stop (`closeEventStreams`, before the drain), when more than
1 MiB waits in its socket, or when the session is gone, always with an `end` frame naming the
reason, and answers with `Connection: close`.

The action routes (`control-actions.ts`) are `POST /v1/inputs` (send a message to an existing chat,
or without `sessionId` start a new chat with it, optionally in a `projectId`; the new session's id
is the message id, as for the composer's New chat, so a retry of an id whose row aged out of the outbox
(it keeps the last 50 finished rows) while that chat already holds its ChatGPT conversation admits nothing: 409
`already_delivered` when the chat recorded its first user message (that count outlives the row), else 409
`not_delivered` naming the resend route (`sessionId` plus a new id), because the opening binds the conversation
before the first send is proven (#2247, #2248); an optional `model` and `reasoningEffort`, always
together, must resolve in the saved catalog to an entry offering that effort and are filed under its
id, else 409 `models_unknown`, `model_unknown` or `effort_unavailable`; without them the row keeps
null and ChatGPT its own selection), `POST /v1/inputs/{id}/cancel` (an unconfirmed tool message is refused as `not_cancellable`; `{ "dismissUnconfirmed": true }` retires its record for a person who decided it did not arrive: `dismissUnconfirmedInput` ends it as cancelled with the "will not be resent" outcome, `delivery` stays `unconfirmed` and the reply says `dismissed: true`; refused while a tool call of that chat still runs), and
`POST /v1/sessions/{id}/stop` with `{ "turnId" }` from `live.activeTurnId`, which calls
`stopSessionTurn` exactly as the Stop button does (Goal/Loop off, a 202 with the chat's `live`,
409 `turn_not_running` when that answer is no longer running; the recorded `turn_end` is the proof
it ended. When the record holds the turn open and no browser holds the chat, `endUnreachableTurn` ends it
as `stopped` in the record, since no page ever will, and the Stop's own cleanup follows, #2284). They need a second switch, `controlApi.allowActions`, off by
default, which never outlives `enabled`: the config schema enforces it on load and on every write
(`enabled:false` stores `allowActions:false`, and each field repairs on its own), and the settings
merge mirrors it. Turning the API off revokes actions, and turning it back on leaves them off. The
listener reads the switch on every request, so a flip needs no restart, and `/v1/health` reports
`actions.enabled`. It tells an action apart by method and path alone, before any body is read or
id looked up, so with the switch off every action route answers the same 403 `actions_disabled`
with `Connection: close`, never invites a body with `100 Continue`, and changes nothing. A client
that keeps uploading a large body without reading the answer may see its connection reset instead
of that status; the request was still refused. A target that is not plain origin-form (a backslash,
a leading `//`) is a 400 `invalid_target` for every method. With the switch on, a body needs
`application/json`, a numeric `Content-Length` within 512 KiB (no `Transfer-Encoding` or
`Content-Encoding`), delivery within 5 s, and valid UTF-8 and JSON; an empty body is allowed where
none is needed (cancel). Actions run one at a time under their own 30-per-minute limit that
refused requests do not spend, with at most four waiting (503 `busy` beyond that). One that outlives
20 s is answered 504. If it had not started, it is turned away and will not run later; if it was
running, it may still finish, so a caller reads `GET /v1/inputs` before repeating it.

There is no new send path. A send builds the same `InputArgs` the composer builds for an ordinary
message (`mode:'auto'`, no model or effort, no attachments, no stages, no automation; the caller
supplies only `id`, `sessionId`, `text` up to 64,000 characters, and `interrupt`) and calls
`sendDesktopInput`, which also connects the app and opens the chat in the browser, exactly as a
send from the composer does. The message can therefore reach ChatGPT, and a model that reads it
can act under the capabilities the user has granted. A row sent this way is `automatic:false`,
like one typed in the app. Worker and helper chats and chats with no ChatGPT chat yet are refused,
and a send into an answer being written needs `interrupt:true`; because the outbox
decides that itself when it admits the row, a row it marked as interrupting after the caller's check
is withdrawn and refused. The caller's lowercase UUID is the outbox id: a repeat returns the
existing row (200, `replayed:true`) and never reaches `enqueueInput`, and the same id with a
different session or text is a 409. Replay lasts as long as the outbox keeps the row, which is the
last 50 terminal rows and at most 2 MB, so a caller uses a new UUID for each message. A chat takes
one message at a time (409 `busy`). The reply is admission, not delivery (202); delivery is read
from `GET /v1/inputs`, where `delivery` comes from `deliveryProof` in `session/input.ts`, the one
owner of that verdict: `sent` only with a receipt (`deliveredAt`, which a late ACK can add to a row
already cancelled), `not_sent` only for a terminal row whose Send was never authorized,
`unconfirmed` for every other row that may have reached ChatGPT, and `pending` before it is handed
out. Time, text, turn ids on the row and recorder sequence ranges are never evidence, and an
unconfirmed row is never resent by this API.

Direct worker control uses protocol 1 and the `/v1/workers/{ownerId}` routes
advertised by health. `control-workers.ts` accepts a lowercase UUID as `ownerId`.
It identifies a local caller under the existing filesystem token grant. It grants no
access to another local owner's family or a ChatGPT prime family. All worker reads and
mutations require `controlApi.allowActions` and `multiAgent.enabled`.
The listener still enforces authentication, Origin and Host checks, JSON size limits,
action serialization and deadlines. Disabling either switch returns 403 before any
worker read or mutation. Ordinary read routes remain available.

The worker contract is:

| Request | Body or query | Response |
| --- | --- | --- |
| GET `/v1/workers/{ownerId}` | Optional `runId` query. | `runId`, `freeWorkerSlots`, `retainedHistory`, and compact `workers` with broker state and exact recorded `sessionId`. No task or result text. |
| GET `/v1/workers/{ownerId}/reports` | Optional `runId` query. | Bounded redacted `messages` with `id`, `runId`, `from`, `time`, and `text`. Reading status does not consume reports. |
| POST `/v1/workers/{ownerId}/spawn` | `workers` with `task` and optional `label`. Optional `runId`, `projectId`, `context`, and `expectedWorkspace`. | 202 with `runId`, admitted `workers`, and `notes`. The saved worker model and effort defaults apply. |
| POST `/v1/workers/{ownerId}/message` | `messages` with worker `to`, `text`, and optional `label`. Optional `runId`. | 202 with `runId`, `queued` receipt IDs and destinations, and `waking` worker IDs. A wake can return a new run incarnation. |
| POST `/v1/workers/{ownerId}/ack` | `messageIds` and optional `runId`. | `acknowledged` receipt IDs. Only previously offered reports in an owned family can be acknowledged. Success follows the durable write. |

Tasks, context and message text allow at most 4,000 characters. Labels allow 60.
A spawn admits at most eight workers. A message call allows sixteen messages.
An acknowledgement allows 128 IDs. Receipt IDs allow up to 100 ASCII letters,
digits, underscores or hyphens. Unknown request fields and duplicate or unknown query
keys are refused. Worker destinations use `worker-N`, with a positive integer of at
most six digits. `runId` and `projectId` are lowercase UUIDs.

Spawn may select an approved local project. MCP and local callers share
`agent-admission.ts`. The adapter keeps no separate worker state.
An external caller may supply `expectedWorkspace` (1–4096 characters) for a fresh
owner family without `runId`, or an exact active `runId` whose entire worker history
has the same binding. It must exactly match the canonical native path of one
registered, non-remote, grouped local project; an optional `projectId` must match it too.
The strict spawn response adds `projectBinding` with `projectId` and `workspaceSha256`
(SHA-256 of the exact UTF-8 native path); legacy receipts omit it.
The local API maps known broker ownership and binding refusals to path-free 409 codes:
`worker_run_unavailable`, `worker_identity_unavailable`, `run_selection_required`,
`connection_profile_changed`, `project_binding_required`, `project_binding_mismatch`,
`project_binding_invalid`, `project_binding_requires_new_owner`, `project_workspace_mismatch`,
`project_workspace_unavailable`, `project_roots_changed`, `spawn_in_progress`,
`worker_capacity_exceeded`, `worker_queue_full`, `worker_not_found`,
`worker_owner_transition`, and `worker_owner_unavailable`. Invalid request shapes remain
400; disabled actions return 403. An acknowledgement returns 503 only when the broker
reports that no durable persistence sink is available; rejected writes during spawn/message
admission and thrown acknowledgement writes return `500 internal_error`. Unexpected failures
also return only `500 internal_error`; private error text is not included in the response or API log.
The adapter resolves through the existing approved-root authority and rechecks the
catalog and workspace at the durable acceptance barrier. The broker checks the
entire existing family before staging: no legacy/unbound worker may be added to
a bound family, no mismatched binding or implicit retained-family selection is
accepted, and a legacy family cannot be retrofitted. Each admitted
worker persists its project UUID and SHA-256 of the exact native workspace (not the
raw path) in its broker snapshot. Bootstrap, revival and relative workspace resolution
revalidate the binding; unavailable or malformed bindings refuse rather than guess a
cwd. Managed worktrees still take precedence after validation. The snapshot's
denial-only `externalProjectRequired` marker
also detects loss of every per-worker binding. Mixed, missing, malformed or
conflicting bindings in active or parked families fence every restored worker's
project access; reports and identity are retained. Coherent pre-marker strict
snapshots and genuinely unbound legacy families remain compatible. The marker
does not authenticate snapshot contents against coordinated tampering. This is a workspace
selection contract, not a new OS sandbox or filesystem identity guarantee; the current
approved-root permissions still apply to explicit paths. It returns no catalog or
path on mismatch. Omitting the field preserves the legacy spawn contract.
Callers follow a recorded worker session through the existing event page or stream.
The stream emits events in ascending `seq` order so a reconnect after its last frame
cannot skip a later revision that appears earlier in the displayed conversation.

Cancel is narrower than the app's own cancel. It reads the row first and refuses, without asking
the owner, a `sent` or `tool` row, a claim whose Send was authorized (it may already be in ChatGPT,
and cancelling it would free the chat for a second copy), a new chat's opening row (cancelling it
deletes the chat reserved for it), a row paired with another, and a row of a worker or helper chat.
For a `queued` or claimed-but-unauthorized row it asks `cancelDesktopInput` and answers
`cancelled:true` only if the row is provably `not_sent` afterwards; if Send was authorized in
between, the answer is 409 `delivery_unconfirmed`. Any message the app itself would let its user
cancel under those limits can be cancelled, including one typed in the app and one the app filed.
It never calls `stopSessionTurn`: an outbox cancel and a native Stop are separate ledgers.

Disconnect immediately publishes `disconnecting` and coalesces repeated clicks into one
transition. MCP drain protects only complete requests admitted to the adapter: idle TCP,
partial headers and incomplete bodies are closed without waiting for HTTP timeouts. Accepted
responses flush before tunnel retirement; no ordinary force timer truncates committed work.
Final shutdown bypasses unfinished startup/keychain work and directly joins one shared teardown,
including tunnel retirement. It can shorten an already-running HTTP drain to its final budget;
it must not declare the phase complete while that drain or its transport cleanup is pending.
Late startup results retire their own handles without publishing them; late tunnel handles wait
for the accepted-response drain first. Activity logs record Disconnect admission and the
accepted-response count.

The sidebar footer owns global connection controls in a compact popover outside the translucent
sidebar stacking context. Its sidebar-themed surface is 160 CSS pixels wide, with
single-line labels and status dots. Status text remains accessible to screen readers and in
tooltips. The header states connection status once; no redundant off/verification subtitle
appears. Verification/last-seen ages remain in tooltips. Advanced session capture, request IDs
and runtime diagnostics belong to the companion extension, not this desktop popover. Its only
action is Connect/Disconnect; opening it does not request companion diagnostics.
Extension-only Overwrite/Timestamps and the redundant settings link are absent. The footer
status is the one connection control (the header has none): connected, a 36px square with a
green dot; otherwise a capsule that says Connect, Connecting…/Disconnecting…, No internet or
Failed (the full reason stays in its title and the popover). Opening from the dot or changing
words is one morph: the width animates while the words cross-fade, centred and never cut; the old
words fade where they were, clipped to the capsule. A Disconnecting stays on screen at least
1.1s. Simply disconnected, it is the word alone and a click connects, or opens Setup while a step
is missing; in every other state a click opens the popover, and a right click always does. Busy
(connecting or disconnecting) runs a light around the border and a sheen on the words; a
confirmed connection pulses the dot once as the capsule closes; state changes are announced
politely (`#connectionAnnounce`). Reduced
motion drops the transitions; a sidebar narrower than 200px keeps the dot alone. Setup stays
reachable from Settings and from the capsule when configuration is incomplete. The View menu is
one icon button (≡) in the title bar opening the row menus' menu (`row-menu.ts`, `view-menu.ts`):
each action with its icon and this keyboard's shortcut (not the sidebar toggle, which sits beside it), a
pets label that says what it will do (Show/Hide pets), zoom steps that keep it open with Actual size's value updating
(a zoom's resize repositions it instead of closing it), and Show browser (the CoS browser) only while the
built-in browser is the ChatGPT browser. Its last item, Keyboard shortcuts, and ⌘/ (macOS) / Ctrl+/ (not in the
terminal or the file editor, nor over another dialog) open `#shortcutsDialog` (`renderer/shortcuts-dialog.ts`): only keys the
renderer or the window handles, labelled by `shortcuts.ts`, the message box's Enter rows following `ui.enterSends`
and hold-to-talk shown on Windows only. Each row names the file that owns its keys (`source`); a new shortcut adds its
row there in the same change, and `test/renderer-shortcuts-dialog.test.ts` fails when a renderer file handles modifier
keys that no row names. Appearance rows align controls at a shared minimum height and Setup uses a stable
responsive title/language grid across locales.
The companion sends a bounded snapshot on the authenticated `/diagnostics` route, outside the
authority-bearing `/status` response. One pending diagnostic page read is shared; current
connection/document epochs fence delayed results. The bridge cache is presentation only and
clears on disconnect/stop/reset. Request discovery, receipt, exact ownership and recorded tool
activity remain distinct evidence. Optional embedded-host presentation does not enable or
implement an embedded browser.
The snapshot's optional `environment` (`CompanionEnvironment`) feeds the diagnostics report only:
the browser's name and version, ChatGPT tabs counted by state, and `clf-page-checks` booleans plus
the page language from the most recently used awake ChatGPT tab, read at most once a minute.
`sanitiseCompanionDiagnostics` keeps names, versions, counts and booleans and drops everything else.
The page checks also carry the optional `modelPicker` (the drift canary, #2241/#2287): ChatGPT's model picker as the last
reads saw it, one word of a closed set: `ok`, `not-shown` (no picker button or mounted picker, or the Work surface: a
Free account or a page still mounting is not drift), `hydrating` (an empty read that is not confirmed), `unknown`, or
`drift:<reason>`. The MAIN-world reader (`readPickerSnapshot`, `pickerSnapshot(why)` in `fiber.js`) answers an empty read
with `reason` on `clf-picker-reply`: `no-trigger`, `no-owner`, `no-models-data`, `over-bounds`, `no-version`, `no-choice`,
`no-current`, `selection-mismatch` (the isolated world adds `invalid-reply` and `timeout`). Only a structural reason
(all but `no-trigger`, `no-current`, `timeout`) read twice at least five seconds apart with no good read between them is
`drift`; the page re-reads once after five seconds before it answers, so the question gets a nine-second window. The word
never carries page text: the extension and the app both match it against the closed set. The watch belongs to one
page lifetime: a move to another chat (`epoch++` in `content.js`) calls `CLF_DOM.resetPickerWatch()`, and a read or a
confirmation that finishes after it is dropped; a read taken while the Work surface is selected counts as `not-shown`,
before and after the five-second wait. A report waits up to `COMPANION_DIAGNOSTICS_WAIT_MS` (10 s, longer than the
extension's nine-second answer window) for the snapshot, so it holds the confirmation read, and still returns as soon as the snapshot arrives. The app logs
"model picker drift suspected (<reason>)" once per drift episode and says it on a `Model picker:` line of the
diagnostics report. A confirmed drift carries its episode as the optional `modelPickerEpisode` (`<8 hex page id>.<count>`,
a new count whenever a page's watch starts again after a recovery; the app keeps the last eight per browser). So another
tab reading fine does not end an episode, a recovery nobody reported does not hide the next one, and two tabs are two episodes. An older extension sends no field and the app says nothing.
Its `errorPageReloads` (`{ count, lastAt }`, the extension's counter since its worker started) reports
chat tabs reloaded off Chrome's error page: a chat tab that loaded while offline, where injection fails
with "showing error page". The extension reloads such a tab only while `navigator.onLine`, backing off
1, 2, 4 … 15 minutes per tab (state in `chrome.storage.session` key `errorPageReloads`, 64 tabs, so a
restarted worker keeps the backoff and the count; a tab whose recorder answers or takes injection is
forgotten), and publishes a snapshot after each reload, one more if a report was already under way.
The bridge logs one line per new `lastAt` per browser (`x-extension-browser`) and stores nothing else.

`tunnel/*` owns pinned-client discovery, child lifetime, health metrics and confirmed outages;
development discovery uses Electron's app root for `resources/tunnel`, independent of source
nesting, bundle layout and the launching shell's working directory. Restore missing binaries
with `npm run tunnel`, which verifies the pinned archive checksum before staging it.
An `offline` report carries `offlineCause: 'service'` (into `ConnectionStatus.offlineCause`) when
OpenAI's control plane answered a poll with 5xx in the last 3 minutes: the internet works and the UI
says "OpenAI outage" instead of "No internet".
`diagnostics.ts` tests the chain hop by hop. Transient health evidence must not produce repeated
replacement tunnels or claim a broken provider was repaired. Update checks (§20), browser wake
and MCP connection have separate lifecycles.
Tunnel authentication failure requires a failed control-plane request and its actual HTTP
401/403 or explicit legacy authorization error. Parse structured severity, message and error
fields before deciding; retry delays, counters, ordinary 400/503 responses, local MCP probes
and optional Harpoon diagnostics cannot revoke the tunnel. A genuine rejection retires its
process once and retains an explicit access error; ordinary network retry remains client-owned.

### Native Desktop

Native physical mouse/keyboard Desktop control is available only on Windows and supported macOS.
Linux instead offers separately opted-in, semantic AT-SPI `linux_act` input:
`click` and `set_value` of fresh, chat-owned accessibility refs only, never
unrestricted pointer/keyboard input or a physical-input fallback.
Windows uses the bounded PowerShell/Win32/
UIA helper; macOS uses Swift ScreenCaptureKit/AX/CGEvent through an architecture-matched N-API
addon on an Electron worker. The packaged Electron app is the macOS permission subject; a
standalone CLI probe does not prove Screen Recording/Accessibility permission for the app.

**GNOME Wayland read-only display screenshots (Linux staged integration, part 2).** A separate,
default-off `ui.linuxDesktopEnabled` setting is saved by `config.ts`, projected through
`shared/types.ts`, edited through Settings/IPC and treated as wider access in settings imports.
Neither browser permission nor native Control permission enables it. `linux_observe` has only
`what:'screenshot',display:0` in this stage; a nonzero display is rejected even
on an internal direct call. It has no window inventory, accessibility refs, clicks, typing
or coordinates. Its registrar requires live `screen` capability and the Linux opt-in before
and after backend waits, image decoding and portal consent; a revoked grant emits no image.
The checked `agent-desktop` 1.0.2 subprocess adapter (`linux-screenshot-backend.ts`)
admits only `version` and `screenshot`, never uses a shell, bounds output and validates
the outer response envelope. `linux-screenshot.ts` validates decoded PNG structure and
dimensions before MCP image output.
A full-display capture is never a per-window screenshot.

The Settings button calls `linuxScreenshotConsent` via preload →
`desktop:linuxScreenshotConsent` only from the focused CoS main window. It triggers one
GNOME screenshot portal request and returns only the PNG byte count; no image is saved or sent
to the renderer. Aborted/denied portal prompts are not retried. Saved opt-in changes invalidate
MCP surface exposure so a removed tool is not retained in model-facing discovery. Tests cover
the backend command boundary, malformed PNG, opt-in and Screen revocation mid-capture, Settings
consent and twelve locale catalogs.

**Native Linux semantic control (part 3, dependent on part 2).** `linux_observe`
also admits window/app/display inventories and a semantic accessibility snapshot
of one identified nonbrowser window. Snapshot references are scoped to a proven
profile, session and conversation (32 owners maximum, 120-second expiry).
Unattributed observations may have ephemeral private snapshots but cannot act.
`linux_act` supports **only** click and set_value of previously observed,
snapshot-scoped refs: it rejects stale/foreign refs, browsers, changed owners,
ambiguous process incarnations and revoked Control/Read-only permission.
CoS's own windows are excluded by its main process PID and recognized app IDs
(including the packaged `com.chatonsteroids.app.desktop`), even in other app
instances, to prevent a chat from clicking its own Desktop Ask or Settings.
It rechecks the exact app identity and grant after any per-chat Desktop Ask
approval, consumes refs after any attempted action and never falls back to a
physical pointer, keyboard, coordinate command or automatic action retry.
The command adapter remains pinned to agent-desktop 1.0.2, never uses a shell,
and only publishes bounded backend error codes. Tests cover those ownership
and revocation gates as well as legacy Windows/macOS Desktop Ask behavior.
The version preflight requires the backend response command to be `version`,
the OS to be Linux and the version to be 1.0.2. Accessibility refs must match
`@s<snapshot>:e<element>` and be at most 128 characters: collection, MCP
action schemas and native subprocess arguments enforce the same bound.
If the native snapshot tree contains an invalid/foreign ref or traversal would
skip nodes due to depth (24), children per node (200) or ref count (512),
`linux_observe` refuses the whole snapshot with a fixed diagnostic; it never
publishes an unusable ref or logs the ref values.

The permission self-test reports native preflight results, not a completed capture or input.
An actual screenshot and AX query remain separate evidence; the existing grant-history and
Repair permissions guidance are preserved.

macOS keeps those grants per code signature, and releases are ad-hoc signed, so after an update
System Settings still shows a grant that no longer applies. `computer/macos-grants.ts` records
which permissions the app was ever seen holding (durable `macos-permission-grants`) and exposes
it as `MacOSDesktopAccessStatus.grantedBefore`. A missing permission that was granted before is
shown in Settings and as the chat notice `#desktopAccessNotice` with Repair permissions
(preload `repairDesktopAccess` → IPC `desktop:repairPermissions`): `tccutil reset` of this app's
own missing entries (`MACOS_BUNDLE_ID`, electron-builder's `appId`), a screen-source request for
Screen Recording and Electron's Accessibility prompt, so macOS asks again for the running build.

**Ask before the mouse and keyboard (#1804).** `ui.desktopAsk` (`off` default, `active`, `always`;
macOS and Windows only, Settings row `#desktopAsk` under the control permission) gates every step
that takes the real pointer or keyboard: the Windows input methods (`windowsStep`) and the macOS
`computer` tool's pointer/keyboard actions (`macosStep`; waits and clipboard steps never ask).
Browser tools never ask. The rule is `shared/desktop-ask.ts`: the person's input counts only after
the app's own last step ended plus the idle clock's 1 s resolution; under 30 s is "active"; a
locked screen is away; missing idle information asks; Go ahead grants that chat (session, else
conversation, else transport key; none means no grant) 2 minutes, ended early by the person's next
input. `main/desktop-ask.ts` asks one question at a time in arrival order and re-checks a step that
waited. `main/desktop-ask-window.ts` shows the non-activating top-right panel (preload
`desktop-ask` → `desktop-ask:answer`, sender-checked); no answer in 60 s, closing or a crashed
page is a refusal. The panel never takes the focus, so while it waits the main window shows the
same question as the `#desktopAskNotice` notice (`renderer/desktop-ask-notice.ts`; push
`desktopAsk:pending` with `DesktopAskPending | null`, read `desktopAsk:pending`, answer
`desktopAsk:answer` `{ id, choice }`, true only while that id waits): a keyboard or screen-reader
user switches to the app and answers there, and either answer ends both. A damaged saved
`ui.desktopAsk` loads as `always` with one log line; a missing one is `off`, and the settings merge
treats missing and `off` as the same value. A refusal is the tool error `DECLINED_BY_USER: …` and
nothing runs; nothing retries by itself. One `desktop ask:` log line per decision, never the step's text.

**Desktop control needs a known chat (2026-10-30).** `mcp/desktop-caller.ts` wraps every macOS and
Windows desktop tool (`registerDesktopTools` passes them a `guardDesktopTools` registrar; the browser
tools on the same connector keep their own rules). A call with neither a session nor a conversation
waits up to 20 s (the recorder's evidence window) for its request id to be proved, then runs, or
returns `DESKTOP_IDENTITY_REQUIRED: …` as an identity refusal before any screen, mouse or keyboard
access, with one `desktop: refused <tool>` log line. `multiAgent.allowUnattributedCalls` does not
apply here: with one ChatGPT account on several computers such a call can come from another
computer's chat. Only `ui.desktopUnattributed` (Settings row `#desktopUnattributed` under the control
permission, macOS and Windows only; missing or damaged loads as off, with one log line for damaged;
the settings merge treats missing and off as the same value) lets it run; turning it on counts as
wider access in a settings import.

`computer/index.ts` owns native actions, capture frames/accessibility refs, batching and
postconditions. Registrars own live capability checks. Windows `windows-api.ts` implements the
13 Window2 methods: `list_windows`, `get_window`, `list_apps`, `launch_app`, `get_window_state`,
`click`, `press_key`, `type_text`, `scroll`, `set_value`, `drag`, `perform_secondary_action`,
`activate_window`. The old `observe`/`computer` wrapper is macOS-only. Windows observation state
is bounded per exact caller or permitted request ID, contains no pixels/text, and input consumes
its indexes/geometry. Late proof aliases a request's state only to its own session. Different
unresolved requests cannot borrow observations. Headerless calls retain a separate legacy
anonymous context; opting out refuses indexed/coordinate input without exact identity.
Explicit activation consumes observation state too; ordinary input already activates its target.
Apps `launch_app` starts on Windows are the helper's child processes, so a retired helper (timeout,
crash, quit) ends only itself (`terminateProcess`), never its tree; `test/computer-helper-retirement.test.ts`.
Late observations and replaced principals cannot lend another call their state.
Single-window capture includes the cursor only when ScreenCaptureKit reports the window on
screen: requesting the current desktop cursor for an off-Space window fails with -3811.
Observation never activates that window or substitutes current-desktop pixels.
`test/fixtures/verify-macos-window-capture.mjs` exercises this decision with the production Swift.
Observe → act uses exact frame/ref, target geometry and
helper generation. Recheck those after asynchronous image work and before every local action
in a batch. A replaced helper/window/display invalidates old coordinates and refs. Bound
decoded images, report actual visible crops, and never label a visible screen crop as a hidden
window capture. Coordinate clamping and physical input respect the current display/button map.

macOS AX window matching uses geometry only when the AX window number is absent. A contradictory
explicit ID cannot borrow another window's bounds. `verify-macos-window-matching.mjs` executes
the production Swift matching functions with synthetic AX responses when Swift is available;
this checks matching policy, not live focus/Space transitions or packaged Mac input acceptance.

Windows uses source-owned Windows.Graphics.Capture for exact HWND compositor pixels, including
covered GPU windows, without activation or a visible-screen fallback. Minimized/unavailable
capture fails explicitly. DWM image bounds and outer window geometry have distinct roles.
The initial capture item size defines the frame-pool allocation, not the valid image extent.
Each actual frame's `ContentSize` must equal unchanged DWM bounds and fit the bounded pool;
the copied surface must still match that pool. Only the top-left content rows are published,
using the allocation's row stride and excluding undefined right/bottom padding. Unknown or
clipped content remains `STALE_FRAME`; this never substitutes outer-window coordinates.
Before starting a window capture, the optional `IGraphicsCaptureSession3` interface disables
the capture border so individual screenshots do not flash a yellow outline. Older Windows
without that interface retains its system indicator; permissions and capture failures remain
Windows-owned. `scripts/verify-windows-capture-border.mjs` compares visible control/production
borders and the missing-interface case using an owned fixture on an unlocked Windows 11 desktop.
Screenshot observations default to optional UIA off; `include_text` adds indexed accessibility,
advertised semantic actions, bounded document/selection text and focused control. Up to three provably owned popup
windows have separate images/frames; same process alone is insufficient ownership evidence.
Public state retains observed window focus, accessibility truncation and provider failures;
frame ids/dimensions precede long accessibility text. Pixels appear once in native MCP image
blocks, never duplicated as data URLs in `structuredContent.value`. A text-provider failure
preserves a usable screenshot and its explicit diagnostic. Conversely, `CAPTURE_FAILED` preserves
requested UIA controls in the same transaction and reports `screenshot_error` with no image/frame
authority. Screenshot-only requests, stale geometry and identity failures still fail explicitly;
two failed observation channels are not success. Offscreen/disabled controls are marked.

The Window2 result also retains native `state` (foreground/open/minimized). `get_window_state`
accepts bounded `query` (name/automation id), `role` and `max_elements` search options. They imply
text unless explicitly disabled and filter during traversal, rather than slicing the first 100
controls. Filtered results issue fresh indexes. Zero-bounds controls with advertised UIA actions
remain semantically targetable; they never receive image coordinates or supply document text.
Windows `get_window_state.wait` is a bounded, text-only read of an exact window/app/PID
and helper generation. The global Desktop lock covers each probe and its confirmation,
not the polling delay. Recheck Screen permission, cancellation and pending caller state
before dispatch and publication; a committed Screen revocation invalidates the original
permission epoch even if re-enabled. Conflicting request APIs after exact identity proof
invalidate pending and retained observations instead of selecting ambiguous indexes.
If two request-only turns resolve to one session, indexed input fails closed until a fresh observation.
Incomplete UIA scans cannot prove disappearance.
Only elements returned by the normal bounds/action filter count as matches. Intermediate
probes retain no refs; host refs are registered only at successful result publication.
At most one wait per caller and four globally; a Windows exec worker exit cancels its
pending waits, not dispatched input. Log one wait outcome with a process-keyed caller
HMAC, snapshot and poll counts, retry counts by reason and the last unsatisfied reason,
never query text or raw identity.
Foreground confirmation can return an accessibility error; UI predicates require UIA evidence. The deadline bounds admission of
native calls, not an already dispatched provider request. Calls without wait retain
their original contract. The published wait schema is a plain object with runtime
validation of conditional fields; keep provider discovery free of conditional/union schemas.
Windows input tools except launch_app accept optional `observe` (query, role, max_elements,
and the same bounded wait). Return `{completed_count,completed_routes,observation}` with the
normal text-only state; without observe the input acknowledgement is unchanged. Input and
the first probe share the exclusive lock; wait delays do not. Check live Control, Screen
and applicable ClipboardWrite permission epochs captured at handler entry (before any native
browser-chord probe) and pending caller state before input and
publication; revocation followed by re-enabling still invalidates pending observation.
Pin indexed/coordinate state before Desktop Ask; Ask discloses the subsequent read and
does not occupy a wait admission slot. Recheck caller and pinned state after Ask;
cancelled observed calls return promptly, skip queued questions or close an open prompt and its mirror.
Publish refs only after transport validation. A failed post-action read preserves completion
evidence; do not retry completed input. Share wait admission limits and pseudonymous aggregate logs.
Operational Desktop errors expose their original code, nullable completion evidence and a concrete
recovery step. Recovery never dispatches another input or treats a target failure as global
read-only mode. Preserve exact identity, generation, geometry, clipboard and browser policy checks.
See `docs/archive/worklog-2026-09-19-computer-use-audit.md` for the forty-chat audit and regression coverage.

For Chromium browser windows, `BrowserRootView` owns the current accessibility tree, including
the address bar and displayed document. Legacy renderer HWNDs can expose old tabs with plausible
bounds and `IsOffscreen=false`; they are not alternative observation roots. Missing/ambiguous
browser roots fail text observation explicitly. Before semantic input, the cached element must
still descend from the same current UI root; liveness of an old tab's provider alone is insufficient.
Document text selects one provider within the existing bounded traversal, preferring a Document
over native editors. Browser toolbar editors never supply page text; an unobserved page leaves
document text absent. Native apps retain editor text when no Document provider is observed.
Read document/selection text once under their shared 8,000-character budget.

Windows physical input requires a returned Window `{app,id,title?}` and activates/checks it before
each action. App identity, pixel frames and refs must match that target; popup input rechecks its
original native owner. Public coordinates are pixels within the selected returned screenshot;
its declared dimensions match its PNG. The existing native frame owner converts through the
capture origin/scale without a second facade DPI conversion. Named punctuation follows the target
thread's keyboard layout, clicks support counts 1–3, and drags interpolate over a bounded duration.
Literal plus chords (`+`, `Control_L++`) and named `plus` use the same parser for native input and
browser policy; malformed chords fail before any observation is consumed or input dispatched.
Multiline text uses the existing Electron clipboard owner and targeted paste, with clipboard-write
permission checked before the batch. Native Unicode typing refuses multiline text before input.
Paste verifies target activation before replacing the clipboard and checks focus again at
physical injection. Activation uses bounded actual foreground observation after one attempt;
an immediate Windows return value alone cannot establish the result.
The focus attempt temporarily joins distinct helper, foreground and target thread pairs and
detaches only successful joins in reverse order, including exceptional exits. This changes
activation preparation; the actual foreground and input-target checks still own permission to type.
UIA actions resolve exact snapshot refs without a physical fallback for unsupported patterns.
App enumeration joins installed and running apps only by exact native AUMID or executable path,
including their windows and observed running status. Launch accepts a Shell app ID or explicit
`.exe` path/PATH application name without arguments. Launch acknowledgement requires later
observation to prove a window opened. Wheel input preserves raw deltas (120 per detent).

The Windows helper owns a unique temporary UTF-8 script file for its process lifetime, starts
with a process-scoped execution policy, and removes it on retirement. Native source stays out
of inherited environment blocks; streamed UTF-8 replies preserve split multibyte characters.

Focus/clipboard/input are real native effects. Validate target and action permission, retain
partial-batch outcomes, and report postcondition failure rather than invent success. The
browser-chord policy prevents tab/window management through forbidden input chords; address-bar
focus chords support authorized navigation, like clicking or setting that same native control;
it is not a general browser automation fallback. Capture/privacy settings and platform permission
failures remain explicit, with no Linux/helper fallback that bypasses the capability model.

**Connector state publication.** IPC publishes `AppState.connectorRefresh` from the refresh
owner's read-only committed projection and subscribes to its owner notifications. Schema,
safe failure phase and optional operational response evidence stay separate; App IDs and
private diagnostics never enter this state. The MCP HTTP boundary marks real provider
requests, excluding self-tests/tunnel probes. Only successful outer tool results may complete
the publication captured before dispatch; in-process calls, failed tools and late results
cannot establish operational readiness or full-schema verification.

**Connection startup authority.** `connect(current?)` rechecks a caller's reservation before
queued startup and after each asynchronous endpoint/secret/tunnel boundary. Revoked startup
stops resources instead of publishing them, including a settings A → B → A incarnation.
After successful startup, established health reports retain their connection-generation
lifetime; unrelated later settings saves do not silence them. Ordinary callers omit the
predicate and retain the existing lifecycle behavior.

**Explicit update command.** `update:all` / preload `updateAll()` groups concurrent presses
and stages supported releases. A ready installer answers `confirm` until the call names that
exact version (`updateAll(version)`); the window asks in its own dialog (`#updateRestartDialog`,
Keep working first and focused), never a system message box. Keep working grants neither
shutdown nor connector intent. Approval commits exact-target intent before ordinary shutdown; the staged
version is rechecked before quitting. Manual platform steps remain manual. A failed release
check still requests the running connectors and preserves the app failure. Receipts
`restarting/manual/checking-connectors/confirm` prove no component completion. The explicit
target build may connect once with auto-connect off without changing preferences. Startup
consumes that reservation durably and uses the settings-incarnation predicate. Activity
explains the connection exception and possible restart, retains errors until explicit retry,
and disables the action while its IPC receipt is outstanding.

**Component status projection.** `renderer/update-readiness-state.ts` derives status and
recovery copy from existing owners without rendering or starting work. Full completion needs
a successful release check, no newer app, a paired live extension at the running version,
and exact current schemas for required enabled connectors reached this run. Core is required;
off/empty optional connectors skip. Successful tools may show operational readiness with a
schema caveat, never erase failed or manual checks. Missing macOS grants block; unknown stays
unverified and reads request no grant. State regressions belong in `update-readiness-state.test.ts`.

**Activity component status.** `renderer/update-readiness.ts` renders the projected rows.
Failure and recovery stay visible outside native details. Identical pushes preserve disclosure
choice/focus; meaningful owner changes reopen attention. A keyboard button controls native
details and a separate polite live region announces changed status. The card keeps the event
feed's remaining height and internal scrolling in short windows. Diagnostics uses the existing
save owner with both buttons disabled during saving, and does not retry updates. The report
action is available when either the retained operation error or the latest updater error
needs diagnostics, including automatic staging failures before Update all. Long translated
failure text may scroll inside the bounded card so recovery controls are not clipped. Disclosure and
action regressions stay with the view; real-Electron cross-feature acceptance is added separately.

## 19. Debugging, tests and working here

Before editing, inspect `git status --short` and `git diff -- <intended files>`. Reproduce one
concrete identity through the relevant owners. State the intended behavior and the first wrong
transition, then repair that owner. For a race, pause A before publication, complete B, resume A
and prove it cannot overwrite/resurrect B. Prefer exact epochs/receipts and serialized semantic
mutations over sleeps. Add a meaningful regression for production behavior, including the
neighboring negative case; documentation-only changes need documentation checks instead.

Browser-facing fixes require hands-on work in the real signed-in ChatGPT page. Inspect the
current native DOM, editor and turn evidence before designing a fix; do not infer provider
behavior from mocks or old selectors. Reproduce briefly, repair the earliest wrong boundary,
then reload the changed extension/install the changed app and repeat the real user flow.
During broad acceptance, rotate through compaction, workers, Desktop input, native images and
transcript/turn start-and-finish behavior. Pass concrete failures to bounded fix workers while
continuing other checks. Reduce a repeated failure to a short reproduction instead of spending
the whole run replaying one long workflow; avoid optimizing speculative edge cases.

| Symptom / boundary | Open first | Nearest `test/*.test.ts` families |
| --- | --- | --- |
| Wrong chat, Unattributed, false tool failure | kernel → correlation → recorder | `mcp`, `correlation`, `attribution-repair`, `call-context`, `mcp-inflight` |
| Wrong path/project or cross-worker terminal | sandbox/workspace/projects → kernel/ownership | `sandbox`, `projects`, `kernel-project-workspace`, `workspace`, `swarm`, `codex-runtime-parity` |
| Missing/duplicate input, attachments or checkpoints | input → bridge → DOM/receipts | `session-input*`, `input-delivery-integration`, `finish-input-integration`, `task-request`, `chatgpt-dom-input` |
| Worker family/slot/inbox/revival | agents → bridge → background | `agents`, `kernel-run-inbox`, `agent-communication`, `swarm`, `extension` |
| Unexpected tab/reload/model/refresh | operation owner → browser election → native observation | `bridge*`, `browser*`, `extension`, `content-script`, `model-*`, `plugin-refresh*` |
| Lost compaction or Goal debt | continuation/goal → store → bridge | `continuation`, `resume`, `goal*`, `session-finish` |
| Transcript order, UI clobber, usage | store/chronology → IPC → renderer | `session`, `chronology`, `renderer-*`, `timeline-scroll`, `session-usage`, `usage-observer` |
| Files/patch/output/code-mode | concrete tool owner → kernel serialization | `codex-*`, `exec-*`, `code-mode-*`, `mcp-tool-declarations`, `code-checkpoints` |
| Plugins/auth/native Desktop | manager/exposure/OAuth or computer frame owner | `plugins-*`, `computer*`, `tools-desktop-*`, `macos-*` |
| Startup/connection/shipping | lifecycle/config/connection or packaging script | `config`, `window-*`, `shutdown`, `tunnel*`, `control-api`, `packaging`, `update`, `third-party-notices` |

The process-lifetime regression in `test/exec.test.ts` waits for a newline-terminated child-PID
receipt on stdout (`test/process-ready.ts`), not a polled PID file. Startup errors, premature exits
and timeout include bounded stdout/stderr, drained through close within the original deadline.
Failed startup attempts cleanup of the fixture's process tree; the POSIX parent owns a detached
process group so an unreported child can be reclaimed even after the parent exits.
Windows retains its PowerShell parent so the assertion still tests parent-only termination rather
than Node's Windows job-object behavior. Helper tests use fake time, not real startup sleeps.

Discover current suites with `rg --files test`; do not maintain a stale suite count. Vitest runs files in
parallel but the tests of one file in sequence, so a file that boots the renderer per test is split
into parts sharing one harness (`renderer-timeline.part*.test.ts` with `renderer-timeline.harness.ts`,
`renderer-state.part*.test.ts` with `renderer-state.harness.ts`). Add a new case to the part where its
neighbours live, keep each part near a minute, and split again rather than grow one past two. Validate
both ends of every changed protocol: app↔extension, content↔MAIN, main↔preload↔renderer,
schema↔handler↔recorder and durable write↔restore. Run the nearest suites, adjacent boundary
tests and `npm run verify` for production edits. Build/package when that layer can differ.
Renderer, layout and pet changes also run `npm run verify:ui`: those checks are not part of
`npm test`, start from the app's own default config (`scripts/fixtures/app-defaults.cjs`) and
rotted unnoticed for weeks before the runner existed.

```sh
npm run dev
npm run typecheck
npm test -- --run test/<target>.test.ts
npm run verify:privacy
npm run verify:notices
npm run verify
npm run build
npm run verify:ui                  # after build: every real-Electron UI check in scripts/verify-*.cjs
npm run dist                       # current OS, x64 + arm64
npm run dist:dir:mac:x64            # example unpacked target on a matching host
```

Use `npm ci` for an intentionally needed reproducible dependency install, not as routine
cleanup of this shared tree. `verify:ci` fetches rg, checks privacy/notices/native-source metadata,
typechecks, verifies Electron resolves, runs Vitest excluding `computer` and `mcp-shutdown`,
then runs those suites with one worker. The real desktop foreground assertion must not compete
with other suites' native windows or input; its assertions remain unchanged. `vitest.config.ts`
forces Node, bounded hooks/tests, `CLF_BRIDGE_PORTS=0`
and test-only `CLF_EVIDENCE_MS=1500`; never let tests contact the installed production bridge.
Opt-in live plugin/macOS probes are separate evidence, not implied by the ordinary suite.

The UI runner stops its check's POSIX process group or Windows process tree on timeout.
It waits at most two seconds for `close` after requesting termination, then releases the
check's pipes and continues. Each terminal attempt gets a fresh disposable directory;
the runner removes it after close. Direct invocation uses the same temporary directory
lifetime: launch Electron, wait for it to exit, then remove the directory. Interrupted
leftovers are ignored, not scanned or pruned.
The terminal screenshot and result JSON keep their usual artifact paths.

Pull-request CI (`ci.yml`, since 2026-10-31) runs the same checks in parallel jobs rather than
`verify:ci` per OS (release builds still run `verify:ci`): one Linux job for privacy and the
typecheck; the notices check (it reads each OS's own optional native packages) in each OS's first shard; the unit tests in shards (`vitest run --shard=i/n`: Windows 3, macOS 2, Linux 2; macOS
stays at two because the account runs at most five macOS jobs at once); `computer`/`mcp-shutdown`
and the live plugin suites only in each OS's first shard; the UI checks in two shards on macOS (four
macOS jobs per pull request in all) and three on Windows
(`VERIFY_UI_SHARD=i/n` in `verify-ui.mjs`). Shards are balanced by measured seconds, not file count:
`test/weighted-sequencer.ts` (Vitest's sequencer; it also runs the longest files first) and
`verify-ui.mjs` share `scripts/shard-plan.mjs`, reading `test/test-weights.json` and
`scripts/ui-check-weights.json`. A file or check missing from them weighs the median, so new files
run normally; refresh both with `node scripts/update-ci-weights.mjs [run id]` when the suite's shape
changes a lot. The pre-push hook typechecks (about two seconds) after the privacy check.
`npm run coverage` (opt-in: `@vitest/coverage-v8`, a dev dependency, v8 provider, `test.coverage.enabled: false`) reports how much of `src/` and
`extension/` the suite executes; the `coverage` job in `ci.yml` runs it on a push to main and on request only, never
on a pull request, with `continue-on-error`, and writes the totals to the run summary and a 14-day artifact.
It informs where tests are missing; no threshold gates anything. `test/coverage-config.test.ts` pins that.
`npm run lint:report` (opt-in, informational: `oxlint` plus `oxlint-tsgolint`, dev dependencies, rules in `.oxlintrc.json`, about a second) prints the
findings over `src/` per rule, per directory and the ten files with the most: non-null assertions, empty functions, explicit `any`, `==`,
unused variables, floating promises and empty blocks. It always exits 0 and is neither part of `npm run verify` nor a CI step; it reads the
baseline and gates nothing. `test/lint-report.test.ts` pins the summary and that wiring; its one test that runs the real linter over `src/`
is skipped unless you ask: `COS_LINT_REPORT_SMOKE=1 npx vitest run test/lint-report.test.ts`.
A `scope` job (`scripts/ci-scope.mjs`) runs first: a pull request whose every changed file is a Markdown note under
`docs/` that no code, test or workflow reads (not `docs/licenses/`, `docs/release-notes/`, the few docs a test
reads, nor any root document) skips the unit-test shards and both UI check jobs; the typecheck and privacy job
always runs. A push to main and a manual run always run everything. The skipped matrix jobs show as one skipped check;
a failure of `scope` itself skips them and fails CI. `test/ci-scope.test.ts` scans the repository and fails when a
document that code reads is classified as skippable, and when a heavy job loses its `needs: scope` gate.
The fail-first workflow selects Windows for changed `test/windows-*` and `test/computer*`
suites through `scripts/pr-fail-first.mjs`; other changes keep the Linux runner. The selected
job still runs changed tests against base code: platform-skipped native tests are not proof.
`scripts/ci-flakes.mjs` lists the CI jobs that failed, timed out or lost their runner in one attempt of a run and passed in a
later attempt of the same run (read-only through the GitHub API; `node scripts/ci-flakes.mjs [days]` by hand with
`GH_TOKEN` and `GITHUB_REPOSITORY`). The weekly digest prints it as one more section (its job has `actions: read`); a failure to
read it only skips that section. `flaky-reporter.mjs` names tests that needed a retry; this names whole jobs.
`rerun-lost-runners.yml` (2026-12-15) reruns the failed jobs of a finished CI run once, through the rerun-failed-jobs API (what `gh run rerun <id> --failed` does), when every job that did not pass was lost on the runner side: `cancelled`, no step ever started, no runner assigned, and queued at least 14 minutes before the cancel, and the job's check run carries GitHub's "not acquired by Runner" annotation (the job object does not say who cancelled it; a hand cancel or a newer push writes another message). It never reruns a second attempt, a run that has any real failure, timeout or job with a started step (a person's cancel), a job cancelled sooner than that (a newer push cancels the older run through the concurrency group), or a run that a newer run of the same branch and head repository replaced, or a run that is already on a later attempt when the rerun would be requested. A failed or unreadable API read, or a job or newer-run page that does not match its `total_count`, rejects the step and reruns nothing; a newer-run search that 10 pages cannot finish skips the rerun. It runs in the base repository after CI (`workflow_run`, with `actions: write`), also for fork pull requests, checks out the default branch only and never runs pull-request code; `scripts/rerun-lost-runners.mjs` (`decideRerun`, tested in `test/rerun-lost-runners.test.ts`) decides and logs one line with the run, the jobs examined and why.

When delegation is authorized, reuse a suitable worker. Give each assignment the project,
concrete task, evidence, allowed files, ownership boundaries, checks and expected handoff.
Use at most two direct development subagents concurrently and explicitly prohibit nested
delegation. Audit-only means no source/test/config/AppData writes beyond the named report.
The prime independently verifies important claims; parallel reports are hypotheses, not votes.

When integrating external PRs, preserve original authorship. Adapted or snapshot-integrated
work must name the original PR/author and carry appropriate GitHub-linked `Co-authored-by`
trailers; update `CONTRIBUTORS.md` and distinguish incorporated code from reports/proposals.
Closing a PR or rewriting its implementation does not remove the contributor's credit.

Record changes and actual checks in the PR description (Test, Live proof), never as a worklog
file in the PR (CONTRIBUTING.md "Clean contents"). Keep security reproductions/private
session material out of public docs and fixtures; follow `SECURITY.md`. Do not package, install,
commit or publish merely because a source/documentation task was requested.

Runtime data is under Electron userData: `%APPDATA%/chat-on-steroids` on Windows,
`~/Library/Application Support/chat-on-steroids` on macOS and the XDG config location on Linux.
Inspect exact session/state files (§4), never edit live ledgers as a repair shortcut. `logger.ts`
keeps a redacted 500-entry ring and bounded async `app.log` batches with rotation, explicit
overload omissions, a two-second final flush and separate `.crash` snapshot. Logs are human
diagnostics, not restart authority; secrets must never be printed to investigate a connection.

Activity › Diagnostics report (`diagnostics:saveReport`, `diagnostics-report.ts`) saves one plain-text
file for bug reports: versions, bridge/companion state, the connection self-test, settings,
memory per kind of process (`memoryFacts`: main, app window, each built-in-browser ChatGPT page,
graphics, helpers; megabytes only, and the app window's CPU time) with the app window page's own numbers
(`windowPageFacts`: a fixed script asks for JavaScript heap, page-element count and hours open, within 3 s,
and reads no text, title, address or storage; #2303), pending commands/workers and the newest 3 MB of `app.log`,
then reveals it so the user reads it first. Everything passes `report-scrub.ts`: credentials, emails, `KEY=value`/`Bearer`, private
hosts and IPs are masked; the home folder becomes `~`; every other path segment becomes a stable
`<p:xxxx>` tag that keeps its extension (ids, dated session ids and structural/app folder names stay
readable); known personal values (project paths/names, chat titles, worker tasks/labels/results,
approved roots, tunnel profile/ids) become `<x:xxxx>`. Settings contribute only booleans, numbers
and short option names; keys naming tunnels, profiles, paths, roots, prompts, URLs, keys or ids are
dropped unless the value is a number or boolean. Never add message, task or title text to a section.
The *Active chats* lines end with each chat's Goal/Loop state as the app holds it (`mode loop (this chat)`,
`mode Normal (app setting)`; #1882), never its id. Compact & Resume logs when a chat's own switch moves to
the new chat, or is dropped because the new chat already had its own.
Tests: `report-scrub.test.ts`, `diagnostics-report.test.ts` and `ipc.test.ts` (no personal value survives).

Send feedback (Activity's button, `/feedback`; `feedback-dialog.ts`) writes a problem report and opens
GitHub's bug form filled in: `feedback:openIssue { kind: 'bug', what, steps?, frequency? }` → `{ trimmed }`.
New features come as pull requests (2026-11-01): there is no idea form, in the app or in
`.github/ISSUE_TEMPLATE`; the dialog links CONTRIBUTING.md's "New features" instead. Main builds the address (`feedback.ts`) with the
form's own field ids and dropdown texts (`.github/ISSUE_TEMPLATE`; `feedback-issue.test.ts` fails when a
template renames one), adds the version, system, architecture and what it knows of the extension, and
opens it with `shell.openExternal`; nothing is sent from the app. Text that does not fit in a 7800-character
link is shortened, longest field first, and `trimmed` makes the dialog put the whole text on the clipboard.
A problem report needs the saved diagnostics report (the form closes reports without one); a newer release
is pointed out first. The draft stays until it reached GitHub. One `feedback:` log line, never the text.

## 20. Build, installation, updater and release

Source, bundle, package, installed bytes and live behavior are separate gates (§3). The app id
is `com.chatonsteroids.app`. Native release targets are Windows x64/arm64 NSIS, macOS x64/arm64
DMG+ZIP and Linux x64/arm64 AppImage+DEB. Windows is per-user-capable and `asInvoker`; replacing
the package preserves userData. Synchronize package/main/extension versions deliberately.

`electron-vite` builds main/preload/renderer into `out/`; extension files ship directly without
a bundler. `electron-builder.yml` puts executable tunnel/rg, extension and required native
payloads outside asar. `extension-path.ts` transactionally mirrors the packaged extension to
stable `userData/extension`, never an ephemeral AppImage mount.
Interrupted in-place recovery of an unmarked legacy extension uses the durable sibling
`userData/extension.recovery-incomplete` to refuse mixed bytes across lookups/restarts;
clear it only after completed recovery or proof that the original legacy tree was unchanged.
`stage-firefox-extension.mjs` can manually derive a Firefox test tree from that same canonical
extension: it changes only the Gecko manifest packaging shape and carries the shared runtime bytes.
`npm run extension:firefox:stage` is developer/testing tooling only. Stable release planning,
checksums, candidate assembly, publishing and post-publish verification intentionally omit a
Firefox ZIP until live Gecko validation proves the background lifecycle, tabs/windows and bridge.
A valid staged tree is packaging evidence only and does not establish Firefox runtime support.
Before replacing staged files, the stager rejects a destination outside `release` and any
existing symbolic link or junction in the release/destination path. This preflight keeps a
linked output ancestor from redirecting recursive replacement into another folder; it is not
an OS-level guarantee against a concurrent filesystem actor swapping paths after validation.
The macOS afterPack hook removes Electron's unused camera, microphone and audio-capture
privacy descriptions before sealing, retaining Screen Recording. Strict plist readback and
bundle smoke checks reject failed cleanup. This does not establish publisher signing,
notarization or permission continuity across updates.

Dependency updates retain upstream compatibility contracts: Node typings follow Electron's
embedded Node major, and Vite stays within electron-vite's declared peer range. Electron 44
clipboard reads/writes are asynchronous; await publication before reporting success or
injecting Paste. A catalog update must refresh its exact package/license evidence. Bundled
cloudflared belongs to the verified tunnel-client distribution; do not substitute unrelated
upstream binaries while retaining that distribution's checksum or notices.

| Build owner | Contract |
| --- | --- |
| `scripts/package.mjs` | Icons → bundle → explicit target resources/native staging → builder with publishing disabled. |
| `packaging-targets.mjs`, `packaging-versions.mjs` | Supported OS/arch vocabulary and pinned target checksums; fetchers share these authorities. |
| `prepare-packaging-native.mjs` | Exact target node-pty/Sharp/tree-sitter from verified package material; host leftovers cannot win. |
| `prepare-macos-desktop-helper.mjs` | Thin target Swift dylib + matching N-API addon; packaged in-process permission identity. |
| `smoke-packaged-runtime.mjs`, `smoke-macos-{bundle,gui}.mjs` | In-place resource/native-stack checks, Mac bundle/seal and real GUI startup evidence. |
| `generate-third-party-notices.mjs`, `package-native-sources.mjs` | Production notices and corresponding native source inventory/archive; exact lockfile/catalog provenance. |
| `verify-public-history.mjs`, `check-release-absent.mjs` | Public-history/privacy gate and positive proof that publishing will not overwrite a release. |

Generated resources are outputs; change their pin/source/script and regenerate instead of
hand-editing staged binaries. Native and editor dependencies need actual runtime proof. For
“install newest”, rebuild the current authorized tree, compare installed payload hashes to the
package, and verify that runtime's relevant flow. An installer exit code or version label is
insufficient. A dirty-tree snapshot request does not authorize exposing all local Git history.

`update.ts` checks immediately and every six hours with one in-flight pass; opening Settings (`update:refresh`) checks again when the last answer is over ten minutes old. Download to a
partial file, verify SHA-256 before staging/adoption, and rehash at ordinary quit before handing
off. Windows NSIS/Linux AppImage can apply automatically; macOS/DEB present the supported manual
path, development does not stage. Explicit install may relaunch; ordinary quit does not force
relaunch. Failed checks never replace a verified staged candidate with unverified bytes.
`userData/updates` is reserved exclusively for updater staging, not backup storage. Ordinary
direct-child directories named `major.minor.patch` are cache entries; their contents may be
removed recursively, even if manually placed there. Each packaged check removes installed-or-older
cache versions even offline. Superseded candidates are removed only after their replacement is
verified or adopted. Cleanup never scans outside this root, so app copies and backups kept
elsewhere are untouched. At the root it preserves `handoff.json`, non-version entries and linked
directories; a linked root is skipped. Locked files defer to the next
ordinary check without failing an update. `update.test.ts` covers previous-version cache and
handoff records, failed transfers, restart adoption and directory links.
Cache cleanup and download preparation retain the update pass's reset generation. After each
filesystem wait they recheck that owner before removing entries, creating files or retiring
other candidates; a superseded pass stops rather than being treated as deferred cleanup.
New download writes reject linked cache roots/version directories. They unlink only the
selected stale partial-file entry (never recursively) and create its replacement exclusively,
so a partial-file link cannot truncate another file. Existing checksum-verified adoption is
still read-only and retains its prior linked-path behavior.
The updater classifies its own `TypeError('fetch failed')` as `GitHub could not be reached`,
retaining the original diagnostic in its warning log. The card, update banners and retained
Update all error share the renderer's update-error formatter; unknown errors remain literal.
Linked staging paths use a translated cache-folder error and the existing diagnostics-report
recovery guidance, rather than suggesting an unchanged retry of the same blocked path.
On Windows the handoff first repeats the installer's own `icacls` sandbox grant on the app folder;
an exit code there means the folder needs an administrator, so the installer is started through
`Start-Process -Verb RunAs` (#1490). That PowerShell stays attached (detached it has no console and
runs nothing), and the handoff waits for Windows' answer, at most `ELEVATION_ANSWER_MS`, which the
shutdown's update-handoff budget covers; a refusal is logged. The handoff leaves `updates/handoff.json`; a next start still
older than that version reports `UpdateStatus.notInstalled` once (the update line says it did not
install and never "Up to date" over it), and installing again clears it.
A quit that installs for a person waiting on it (`installingVersion()`, set by Install or Update
all) opens `update-progress.html` from `will-quit`: a frameless window without preload in the
app's appearance colors and language, with texts only from `MAIN_TEXTS` (saving, Windows'
permission, starting the new version; `onUpdateHandoffStep`). That handoff runs the Windows
installer visibly (`--updated --force-run`, no `/S`, not `windowsHide`) and waits until it takes
over (`onInstallerTakeover`): in update mode the installer closes the running app once its progress
page shows, which closes the Installing window (bounded at 90 s). `scripts/windows-installer-acl.nsh` keeps an
update's install mode without the "for whom" page (`customInstallMode`) and its finish page starts
the app and ends instead of waiting for Finish (`customFinishPage`). An ordinary quit stays `/S`.
`scripts/make-icon.mjs` draws the installer's header and sidebar bitmaps from the app icon.

CI verifies supported OS families; native `release.yml` builds/smokes all six targets, then
assembles installers, the Chromium extension ZIP, native-sources archive and `SHA256SUMS.txt`. `publish.yml`
is dispatched **at the reviewed version tag**, calls that reusable build in the same run,
requires `docs/release-notes/vX.Y.Z.md`, rechecks versions/privacy/hashes and refuses an existing
release. A tag alone does not build/publish. An unpublished candidate can be built separately,
but do not mix artifacts from another ref/run into a release.

What's New (#1172) shows a version's highlights once after a real update. `ui.lastSeenVersion`
is the version this install last started as. Only the main process records it: on a fresh install
when the config file is missing, and through `ui:whatsNewSeen`, which can only record
`APP_VERSION`. `whatsNewAction` in `src/shared/whats-new.ts` decides: same version: nothing; a
newer version (or no recorded one) with an entry: show, then record; anything else, a downgrade
included: record. Each release PR adds its version's entry to `src/renderer/whats-new.ts`, with
literal `t()` keys translated into every catalog. `verify-whats-new.cjs` checks it on real pixels.

The first-run tour (#1833, `src/renderer/tour.ts`) is offered once, from Setup's last card, and never
starts by itself. `ui.tourDone` records that the offer was answered: only the main process writes it,
through `ui:tourDone`, which can only set it to `true` (never back). No thanks, Skip and Done set it;
leaving the chat screen mid-tour (`tour.stop()` from `showTab`) only hides it and records nothing.
Settings → Take the tour replays it whatever `tourDone` says. A step whose control is not on screen is
left out, and the tour only points: it never clicks, sends or changes anything.

`verify:notices` checks installed production dependencies against the lockfile and rejects
missing license material or mismatched reviewed catalog hashes. Custom package updates cannot
inherit an older license review. Notice completeness and native source/replacement obligations
are separate checks; inspect the actual assembled artifacts. Hooks installed with
`npm run hooks:install` help keep personal identities/session provenance out of public history.
Release completion requires every target, assembly/hash check, Publish and public artifact
inspection to pass, preserving the user's exact requested title/changelog.

ChatGPT's annotation marker (#2461). A turn can end with a final answer that is only the literal `:codex-annotation` (with or
without its `{index id}` part), after a person annotated an earlier answer. ChatGPT ends that turn itself, so the app keeps it
as recorded: no new outcome and no edited text. `/events` writes one app-log line per message (`session/annotation-marker.ts`),
naming the chat and never the text, so a Diagnostics report shows it.

Translatable app notes (#2343). A `note` event may carry `key` and `args` beside its English `message`. The English sentence
stays the forensic record and what exports and the Control API read; `key` is the English template (`{0}`, `{1}` for arguments),
which is also its entry in every language catalog, and `args` the strings that fill it. The timeline note and the recovery
banner show `t(key, args)` when `key` is one of the notes listed in `src/shared/app-notes.ts`, and the recorded sentence
otherwise (older recordings, unknown keys). A site migrates by adding its template to `APP_NOTES`, its 12 catalog entries, and
calling `recordAppNote(sessionId, key, args)` instead of `recordNote`; nothing existing changes until its site is migrated.
Migrated so far: the "the browser did not pick up this chat's recovery" note, the two "This chat stopped" notes, the Compact & Resume "still waiting for this chat's handoff" note the "Stopped trying to recover this chat" note, and the sleeping-worker process audit note, the three Goal notes (reached with held reviewer findings, paused on a reviewer finding, paused on a repeated answer; their quoted text is an argument).

Bumping sharp (#2453): `docs/licenses/native/sources.json` is a cumulative inventory, and its `packages` must equal the
locked native packages, so `verify:notices` fails until it is updated. Do not just edit `packages`: run
`scripts/update-native-sources.mjs` (first without `--apply`, which downloads and checks everything and prints the plan and the manual TODOs, then again with `--apply`, which writes the files; arguments in its header: the sharp-libvips tag and the one before it, the
build-win64-mxe tag, the MXE base branch and the two dated Rust nightlies the release logs record). It appends the
component archives from the recipe (`build/posix.sh`), the build repositories, the rust-src archives, the crates of
librsvg's Cargo.lock and of the vendored standard library, and the matching `COMPONENT-NOTICES.txt` sections, then
refreshes the notices hash. The crate set is exact only from the release CI logs (`Locking 0 packages`, rustc and
cargo-c versions); update the versions in `SOURCE-BUILD.md` and `README.md` by hand.

## 21. Known implementation gaps — not intended behavior

These are source-level discrepancies checked for this map, not new live reproductions or
permission for an unsolicited rewrite. Recheck current code/tests before acting; another
shared-tree change may already have addressed them.

- **Repair handout vs action:** attribution, assistant-error, silence, missing-tab, compaction and pickup
  repairs claim their exact attempt after the extension's tab scan; responsive documents
  flush observations and recheck their source before action. Compaction uses its exact ticket
  and phase rather than ordinary-turn idleness. Suspended-tab repair retains its separate
  existing action checks.
  Keep their operation-specific authority current through the browser action boundary.
- **Archive receipt overlap:** without per-attempt IDs, the guard only protects a correction before
  it is leased. Three or more PATCHes overlapping past their two-minute leases can still let an
  older restore receipt finish the leased correction, leaving the chat archived. A later wake
  retries when the remembered state is archived; if the stale receipt marked it restored, use
  ChatGPT Settings to unarchive it. Cancellation before any settled state has no remembered
  target; after retry exhaustion, a late correction follows the last settled state, which may
  differ from the failed request. There is no separate requested-target ledger.
- **Goal reply publication:** reply-obligation mutations such as `acceptGoalReplyNow` still
  change the shared reply map before their durable write. A refused save puts back only that
  chat's own row (and rows it pruned), never the whole map, and an acceptance re-checks the
  chat's sequence after its asynchronous eligibility reads, so an older one cannot replace a
  newer reply (#2144). They still do not use the staged switch/objective control boundary in
  §17; publishing only after the durable write needs its own semantic transaction review.
- **Goal cross-ledger controls:** master/config/secret changes still cross separate ledgers.
  Attempt invalidation now preserves debt, but these remaining controls still need one durable
  semantic transaction and effective current-setting enforcement.

Do not restore obsolete claims while investigating: two MCP surfaces, one global prime run,
three browser command kinds, fixed 60s Unattributed repair, tab-query
failure as “no tabs”, missing all-repair handout, or no maintenance single-flight. The checked
tree has changed those contracts. Comments/worklogs can lag even when nearby code is current.

## 22. Completion and maintaining this map

A production change is complete when its root failure and neighboring negative case are
covered, all protocol participants agree, relevant checks pass, and the claimed evidence level
is actually demonstrated. Preserve unrelated dirty work. Update model-visible contracts,
user-facing behavior and this map together; do not call source success a live hotfix.

Keep this file self-contained: explain purpose → user behavior → owner/flow → invariants →
failure/test entry points. Integrate changed logic into its owning section instead of appending
an unrelated rule at the end. Remove obsolete descriptions and resolved gap entries. Prefer
owners and bounded contracts over volatile counts, copied worklogs and duplicated implementation
detail. A new durable fact must have one named owner, lifetime and publication boundary.
