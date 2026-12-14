# RFC: External CLI Reviewer / Advisor Backend (#2 of Group 2)

> **Draft PR for behavior agreement (`CONTRIBUTING.md § New features`).** Opening early before extending `GoalSettings`, subprocess adapters, Settings UI, `AGENTS.md`, and 12 locale catalogs.

## Problem
`src/main/goal-reviewer.ts` currently runs Goal step reviews through a worker chat in ChatGPT (`isReviewerConversation`), which shares ChatGPT rate/usage limits with the main coding session, depends on browser-tab readiness and worker slot availability, and only operates during `goalDrivingMode`.

## Proposed Architecture in CoS
1. **Build Cleanly on `StepReviewDeps` (`src/main/goal-reviewer.ts`, `src/shared/types.ts`)**
   - `goal-reviewer.ts` already isolates all side effects behind `StepReviewDeps` (`settings`, `mode`, `objective`, `facts`, `offered`, `reviewer`, `spawn`, `wake`, `cancel`, `now`, `wait`) and extracts exact net turn diffs via `netTurnChanges` / `reviewBrief` (`goal-review.ts`, capped at `NOTE_CHARS = 4_000`).
   - Add an opt-in reviewer backend config under `GoalSettings` (default `'chatgpt-worker'` unchanged — zero behavior or cost change unless explicitly selected):
     - `'chatgpt-worker'` (existing default),
     - `'api'` (reusing `GoalProviderSettings` — OpenRouter or `custom` OpenAI-compatible `/chat/completions` already wired in `src/main/goal.ts`),
     - `'cli'` (local non-interactive CLI adapter for installed `codex` / `gemini` / `claude`).
2. **Safe Process & Lifecycle Guarantees**
   - Local CLI adapters spawn via shell-free `execFile` (`windowsHide: true`, stdin prompt delivery — never interpolating untrusted diffs/paths into shell args or temporary `/tmp` files).
   - Bind timeouts (`REVIEW_MAX_MS`) and `cancel(info)` directly to `AbortController.abort()` so superseded or stopped Goal turns terminate child reviewers promptly with zero zombie processes.
   - Support `continueSeverity?: 'blocking' | 'warning'` aligned with existing `goal-reviewer.ts` (`BLOCKING:` vs `No problems found.`), logging every decision/timeout via `logInfo` / `logWarn` (`CONTRIBUTING.md` Rule 7).
3. **Optional Pre-Finish Advisor Invocation & Cross-Platform Behavior**
   - Optionally expose a clean-context single-turn review trigger before `session_finish` / commit outside `goalDrivingMode` without changing existing `GoalMode` semantics.
   - Windows & macOS: `execFile` resolves configured binary/PATH cleanly with `windowsHide: true` and handles missing executables as structured `unavailable` without crashing startup.

## Concrete Decisions Needed from Maintainer
1. Would you prefer shipping the `'api'` reviewer backend first (reusing the OpenRouter / `custom` `/chat/completions` client already in `src/main/goal.ts`), or local CLI adapters (`codex`/`gemini`/`claude` via `execFile`) alongside it?
2. When an external reviewer times out or returns a transport error, should Goal preserve current `unavailable` behavior (`Reviewer could not review this step.` and continue) or pause for user confirmation?
