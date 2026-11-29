# Telegram Chat Management Implementation Plan

**Goal:** Let a paired Telegram user explicitly target an existing local chat without waiting for a notification.

**Architecture:** Reuse the bot's existing notice-to-local-session map and composer steering path. A /chats page provides individually replyable chat messages. Avoid a mutable default target; replies retain their exact session identity, including across Compact & Resume.

**Constraints:** Respect the existing chat-name disclosure and remote steering switches; exclude workers/helpers from control targets; never grant approval remotely. Keep Telegram polling and storage unchanged, add no dependencies, and bound pages and text. Do not log prompt or chat content.

## Phase 1
- [ ] Add deterministic tests for listing own chats, privacy disabled, wrong account, empty lists, pagination and correct reply routing.
- [ ] Add /chats [page] to telegram.ts, wiring existing chat summaries in telegram-app.ts. Reuse existing notice mapping; no second routing authority.
- [ ] Update main-texts and user-facing help; follow existing translation conventions.
- [ ] Run focused Telegram tests, typecheck and npm run verify. Record exact results.

## Phase 2
- [ ] Evaluate opt-in last-answer/history retrieval against the existing session history owner and content privacy boundaries.
- [ ] Add explicit per-chat commands only where the existing owners support them. Preserve Goal, Loop, queue and compaction semantics.
- [ ] Build and smoke-test the Windows package without replacing an active installation.
- [ ] Prepare a narrow upstream draft PR and agree on behavior before expanding scope, per CONTRIBUTING.md.
