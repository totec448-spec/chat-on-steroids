# RFC: Per-Session Read-Only Plan Mode (#1 of Group 2)

> **Draft PR for behavior agreement (`CONTRIBUTING.md § New features`).** Opening early before modifying `session/store.ts`, `ipc.ts`, `preload/index.ts`, `AGENTS.md`, and 12 locale catalogs.

## Problem
`update_plan` tracks planned steps passively, but fast / non-thinking models (e.g., GPT Instant) frequently start calling `apply_patch` or mutating `exec_command` calls before finishing exploration and getting user agreement on the plan.
CoS currently has a global `config.readOnly` flag (`src/shared/types.ts`, `src/main/ipc.ts`), not a per-chat planning lock. Turning off write capabilities globally breaks unrelated parallel chats or triggers `tools/list` schema churn inside an active ChatGPT conversation.

## Proposed Architecture in CoS
1. **Per-Session State (`src/shared/session.ts`, `src/main/session/store.ts`)**
   - Add an optional `planMode?: boolean` flag on the session summary/record (`false`/omitted by default — zero impact on existing sessions).
   - Validate with `typeof raw === 'boolean'` on load; corrupted or missing values safely normalize to `false` (`## Saved data` backward compatibility + damaged-value test).
2. **Typed IPC & Contract Docs (`src/main/ipc.ts`, `src/preload/index.ts`, `AGENTS.md`)**
   - Expose per-session get/set IPC handlers alongside existing session toggles and document the new contract in `AGENTS.md`.
3. **Kernel Enforcement (`src/main/mcp/kernel.ts`)**
   - Evaluate `planMode` in `dispatchTracked` alongside `reviewerRefusal`, preserving strict `tools/list` monotonicity inside a live chat.
   - While `planMode === true` for `caller.sessionId` / `caller.conversationId`:
     - **Allow:** tools marked `readOnlyHint: true`, `update_plan`, and coordination read actions (`agents` `status`/`finish`, `user_request_status`).
     - **Refuse before handler execution:** `apply_patch`, `save_image`, `exec_command`, `write_stdin`, mutating browser/desktop actions, and `agents` `spawn`/`message` with `PLAN_MODE_ACTIVE: session is in read-only Plan Mode; inspect and update_plan only, or wait for Approve & Execute.`
   - Log every `PLAN_MODE_ACTIVE` refusal with `logInfo` (`CONTRIBUTING.md` Rule 7).
4. **Approve & Execute Flow (`src/renderer/`, `src/main/session/handoff.ts`, 12 locales)**
   - Add a per-composer Plan Mode toggle and an **Approve & Execute** action bar once `update_plan` has entries (shipped in all 12 locale catalogs, verified with `verify:ui`).
   - Switching to execution clears `planMode` and either resumes in the current chat or hands off via `Compact & Resume` (`handoff.ts` preserving `handoffPlanNotice`) so execution begins with clean context.
5. **Failure, Restart & Cost Invariants**
   - Zero extra API/model turns by default.
   - Restarting the app restores `planMode` cleanly (if persisted) or defaults safely to `false`; pending refusals never corrupt tool ledgers.

## Concrete Decisions Needed from Maintainer
1. Should `planMode` persist in the durable session record across app restarts (with damaged-data fallback tests), or stay composer/in-memory state that clears when starting **Approve & Execute**?
2. When the user clicks **Approve & Execute**, should the primary action unlock writes in the active chat immediately, or trigger `Compact & Resume` (`handoff.ts`) by default (keeping in-chat unlock as secondary)?
