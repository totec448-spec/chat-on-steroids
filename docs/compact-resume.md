# Compact & Resume: the states, the clocks and what you see

This page maps one thing: the ticket that moves a local session from chat A to a fresh chat B. It is for contributors who fix a stuck compaction and need to know which state a ticket is in, which clock is running and which log line says so. The code is `src/main/session/continuation.ts` (the ticket), `src/main/bridge.ts` (pickups, commands, the job the page sees) and `extension/content.js` (the panel). `AGENTS.md` has the rules; this page has the picture.

Everything here was read from the code of `main` on 2026-12-13, after #2488 (the `retrying` stage) and #2491 (the after-Stop Continue) merged. A line marked **Not tested** names an exit that no test pins by its message or outcome. The last section lists them.

## 1. One ticket, two fences

A ticket belongs to one session. It records two Sends, because a Send can leave the browser without the app learning that it did:

| Fence | Moves through | What it proves |
| --- | --- | --- |
| `sourceSend` (the request for the brief, typed in chat A) | `not-attempted`, `attempted-unresolved`, `dispatched-unresolved`, `sent` | The first two are written before the click, so nothing was sent and the click can be offered again. `dispatched-unresolved` is written before the click and means "may have reached ChatGPT": it is never replayed. `sent` means ChatGPT's own message id was bound. |
| `destinationSend` (the brief, typed in chat B) | the same four, plus the chat id once known | The same rule. After `dispatched-unresolved` the brief is never typed again; only the marked message or a cancel ends it. |

`sendUnattempted()` is the one question "may this text be typed again?".

## 2. Ticket states

| State | Meaning | Leaves by |
| --- | --- | --- |
| `awaiting-summary` | Filed. The brief is not stored yet. This covers "not asked for yet" and "asked, ChatGPT is writing". | the brief is stored (`awaiting-chat`), abort, or expiry |
| `awaiting-chat` | The brief is stored; nobody has claimed it. | a claim (`claimed`), abort, expiry |
| `claimed` | One resume command owns the brief and is opening chat B. | the commit starts (`committing`), release of an unsent claim (`awaiting-chat`), abort, expiry |
| `committing` | The durable intent landed; the session move is in flight. It is never swept and never aborted from outside. | `committed`, or back to `claimed`/`awaiting-chat` when the move fails, or `aborted` when it is refused |
| `committed` | The session is attached to chat B. Kept for twice the ordinary wait so a repeated acknowledgement gets "already done". | forgotten |
| `aborted` | Ended. The session stays in chat A. Kept for the same window. | forgotten |

`isOpen()` is "not committed, not aborted, not expired". Every lookup runs `sweep()` first, so an expired ticket is turned into `aborted` by whoever asks next.

## 3. What the page and the Control API are told: the job stage

`resumeJobFor()` derives the stage; it is not stored. The first matching row wins:

| Stage | Chosen when | Busy |
| --- | --- | --- |
| `done` | ticket `committed` | no |
| `failed` | ticket `aborted` | no |
| `handoff-pending` | ticket `awaiting-summary` | yes |
| `waiting-for-browser` | a resume command exists, its lease has run out and no browser is open | yes |
| `retrying` | no resume command is queued and the ticket's Project entry just failed (an automatic ticket; see section 6). `nextTryAt` is the next opening pickup, or null | yes |
| `opening` | anything else after the brief is stored | yes |

The `retrying` marker lives in memory. After an app restart the same ticket reads `opening` until the next failure.

## 4. The clocks

| Clock | Value | Applies to | Ends in |
| --- | --- | --- | --- |
| Manual wait, brief stored | 10 minutes from the last transition (`CONTINUATION_TTL_MS`) | manual ticket in `awaiting-chat` or `claimed` | abort "it took too long and was given up on" |
| Manual writing wait | 30 minutes (`CONTINUATION_WRITING_TTL_MS`), 60 for a Pro source (`CONTINUATION_PRO_WRITING_TTL_MS`). Growth of the marked answer renews it (at most twice a minute) | manual ticket in `awaiting-summary` | the same abort |
| Automatic handover | 6 hours from the moment the request was dispatched (`AUTOMATIC_HANDOVER_TTL_MS`). No clock before that | automatic ticket | abort "the handover never landed and was given up on" |
| Source click proof | 15 seconds after the armed click (`SOURCE_UNDELIVERED_AFTER_MS`) | `dispatched-unresolved` source Send | the click may be released |
| Resume gate window | 60 seconds after a claim | new chats waiting behind a claimed ticket | the gate opens |
| Terminal retention | twice the ordinary wait | `committed`, `aborted` | forgotten |
| Restart | at most 32 records are restored; a manual waiting ticket older than twice its wait is dropped (a `committing` row is kept while its session is attached to chat B) | all | |

Browser pickups (`COMPACTION_PICKUPS` in `bridge.ts`) are a second set of clocks. They reload the source tab and queue the resume command; they never decide that a Send happened.

| Phase | Chosen when | Cadence | After the last pickup |
| --- | --- | --- | --- |
| `asking` | ticket `awaiting-summary`, source Send not dispatched | every 2 minutes, 5 times | manual: abort `handoff_never_sent` (about 10 minutes). Automatic: back off 10 minutes and repeat, twice, then abort the same way |
| `writing` | source Send dispatched | every 5 minutes, 3 times | manual: stays collectable, the person is told once (app note). Automatic: one reload an hour; if an hourly reload collected nothing, a Goal or Loop chat goes on from its last saved summary in a new chat |
| `opening` | brief stored | every 15 minutes, 3 times | manual: nothing more is queued. Automatic: one try an hour, until the 6 hour limit |

A pickup waits, without counting, while the source turn is still working. A page that reported its stream lost counts as silent.

## 5. Transitions

Log lines are exact prefixes. `<8>` is the first eight characters of the token.

| From | To | Trigger | Log line |
| --- | --- | --- | --- |
| none | `awaiting-summary` | the button, `/compact`, or the automatic threshold (`openContinuationNow`) | `continuation <8> durably opened for session S in chat A` |
| `awaiting-summary` | same, `sourceSend` `attempted-unresolved` | the page asks to type the request (`sourceAttempt`) | none |
| same | same, `dispatched-unresolved` | the page arms the click (`sourceDispatch`). Starts the automatic 6 hour clock | none |
| same | same, back to `attempted-unresolved` | a later document still shows the old newest message, 15 seconds after the click (`sourceUndelivered`) | `bridge: the handoff click for S never reached ChatGPT; it may be sent once more` |
| same | same, `sent` | the marked message is seen and its id bound (`sourceMessageId`); also renews the manual wait on growth | none |
| `awaiting-summary` | `awaiting-chat` | the recorder or the page delivers the answer (`attachSummary`) | `continuation <8> captured handoff <id>`, then `bridge: captured the compaction brief for S; opening the replacement chat` |
| `awaiting-summary` | `aborted` | the page proves nothing was sent (`sourceLost`), or the asking pickups ran out | `continuation <8> durably abandoned before source Send — <reason>`; `bridge: compaction ticket <8> for A was never sent after 5 pickups — giving up` |
| `awaiting-chat` | `claimed` | the resume command is redeemed (`claimContinuationNow`) | none |
| `claimed` | `claimed`, `destinationSend` `attempted-unresolved` then `dispatched-unresolved` | chat B's page asks to type, then arms the click | none |
| `claimed` | `awaiting-chat` | chat B's page proves the brief never left it (`destinationLost`), or its command is retired with the claim unattempted | `bridge: the brief for S was lost before Send — offering it to a fresh chat` |
| `claimed` | `committing` | chat B reported its marked message (`commitContinuationResult`) | none |
| `committing` | `committed` | the session was rebound to chat B and the projections moved | `continuation <8> committed: session S is now chat B` |
| `committing` | stays `committing`, retryable | the session already moved, but a Goal objective whose save was interrupted could not be moved safely; the same commit is answered `retryable` ("the interrupted Goal could not be safely moved") and tried again | none |
| `committing` | `claimed` or `awaiting-chat` | the rebind failed (retryable), or no swarm handover was open, or chat B belongs to another session | `continuation <8> could not rebind session S`, `continuation <8> refused: no usable prime handover from A` |
| `committing` | `aborted` | the session sits in a chat that is neither A nor B | none (a rejection reason) |
| any open state | `aborted` | Cancel, or any caller of `abortContinuationNow` | `continuation <8> durably abandoned — <reason>` (also a timeline note) |
| any open state | `aborted` | the sweep found it expired | `continuation <8> abandoned — <reason>` |

Two refusals matter when you read a log. `abortContinuation` and `abortContinuationNow` do nothing while the ticket is `committing`, and the bridge then answers `resume_commit_not_abortable` (503, retryable). A rejected commit whose ticket is already `committing` or `committed` is never turned into a cancel.

## 6. Failures of the Project entry (the `retrying` stage)

When the resume command reports that ChatGPT did not open the source Project in time (`source-ready-timeout` or `transition-timeout`) and the ticket is automatic with an unattempted destination, the bridge releases the claim instead of aborting:

- the ticket goes back to `awaiting-chat`, the brief stays, nothing was sent;
- the command is recorded as `terminal-failure` (the log says so), but the ticket stays open and its job is not `failed`;
- the next opening pickup queues a new command (fresh id) and the job reads `opening` again;
- logs: `bridge: <command> — ChatGPT did not open the source Project in time (<detail>); the brief is kept and the new chat is opened again at the next pickup`, then `bridge: <command> — the job is reported as retrying until the next opening pickup`.

A manual ticket takes the other branch: the ticket is aborted with "the browser could not start the chat" and the person presses the button again.

## 7. Restart (`restoreContinuations`)

| Record on disk | Session now in | Result | Reason text |
| --- | --- | --- | --- |
| `committing` | chat B (`to`) | `committed`, projections repaired. A committing row already attached to B is never dropped by the retention rule, however long the app was closed. If an interrupted Goal cannot be moved, it stays `committing` ("The interrupted Goal could not be safely moved; retry the continuation.") | log `continuation <8> recovered after durable commit` |
| `committing` | chat A, not expired, handoff readable | back to `claimed` (or `awaiting-chat`), retryable | "Recovered before the durable session move; the continuation can be retried." |
| `committing` | chat A, expired | `aborted` | "Recovery found the continuation had already expired before the durable session move." |
| `committing` | chat A, handoff missing or from another ticket | `aborted` | "The saved handoff could not be recovered." / "The saved handoff belongs to a different continuation." |
| `committing` | any third chat | `aborted` | "Recovery found an unexpected session attachment and refused to guess a chat." |
| `committed` | any other chat | stays `committed` | log `continuation <8> stays committed although its session moved on again` |
| `awaiting-chat`, `claimed` without a readable handoff | | `aborted` | "The saved handoff could not be recovered." |
| any waiting state, expired | | `aborted` | "Recovery found the continuation had already expired." |
| an automatic ticket with the request already dispatched but no `askedAt` | | clock starts now | |

A ticket still `claimed` after restore re-arms the resume gate from now.

## 8. What the person sees

The panel above the composer (`controlState`, `stageView` in `content.js`) reads the job. English text:

| Job | Button | Hint or detail | Steps |
| --- | --- | --- | --- |
| no job | "Compact & resume now" | | |
| `handoff-pending`, request being typed | "Waiting…" or the local phase | "Waiting for the handoff response" | Preparing |
| `handoff-pending`, ChatGPT writing | "Writing…" | "ChatGPT is writing the handoff" | Writing the handoff |
| the answer is finished, not yet stored | "Saving…" | "The brief is finished; waiting for the app to store it." | Saving it |
| `opening` | "Opening…" | "Handoff saved, opening the fresh chat" | Opening the new chat |
| `retrying` | "Waiting…" | "ChatGPT did not open the project in time. The handoff is saved; the app tries again at HH:MM." (or "soon") | Opening the new chat, "Trying again to open the fresh chat" |
| `waiting-for-browser` | "Waiting…" | the job's error, or "The app is trying to open the fresh chat." | "Waiting for Chrome" |
| the page's own checkpoint failed while the ticket lives | "Paused" | the error | Cancel is offered |
| `done` | "Opened" | "The fresh chat is open" | |
| `failed`, cancelled by the person | "Compact" | "Resume cancelled" | |
| `failed`, any other reason | "Failed" | the reason, or "Compaction failed" | |

The app's timeline carries one note per ended ticket: "Compact & Resume abandoned — <reason>", and, once, "Compact & Resume is still waiting for this chat's handoff" after the three writing pickups.

## 9. Exits with no test of their own

Checked by searching `test/` for the function, route, constant or message. "Pinned" means the exit now has a test in `test/continuation-states.test.ts`.

| Exit | Status |
| --- | --- |
| Releasing an armed source click (`releaseUndeliveredSourceDispatchNow`) and `SOURCE_UNDELIVERED_AFTER_MS`: only the HTTP route was exercised | Pinned |
| Restore of `committing` with the session still in chat A, not expired (retryable) | Pinned |
| Restore of `committing`, expired, with a stored handoff. The older test of "an expired pre-commit record" stores no handoff, so it ends in the missing-handoff branch and never reaches the expiry branch | Pinned |
| Restore of `committing` with the session in a third chat | Pinned |
| The questions `anyContinuationOpen`, `pendingContinuations`, `continuationForSourceConversation` (no direct caller in tests) and the "asked or not" difference of `compactingConversation` | Pinned |
| The restore cap of 32 records | Not tested |
| `resume_commit_not_abortable` and `continuation_not_durable` answers of the bridge | Not tested |
| Commit while `committing` for a different chat ("another replacement chat already owns the commit") and "the local session changed ownership while the continuation was committing" | Not tested |
| `waiting-for-browser` stage beyond its presence in the content-script state table; the jump from `retrying` back to `opening` is covered by #2488 | Partly tested |
| `earlierSummaryNote` text and the retry of a claim by the same claimant | Not tested |
