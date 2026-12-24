# RFC: Best-of-N Worktree Candidate Mode (#3 of Group 2)

> **Draft PR for behavior agreement (`CONTRIBUTING.md § New features`).** Opening early before wiring candidate orchestration, UI diff comparison, `AGENTS.md`, and 12 locale catalogs.

## Problem
On subtle or ambiguous tasks, a single fast attempt (especially with GPT Instant) often commits to the wrong hypothesis and burns turns unwinding partial edits. CoS already owns mature isolated Git worktree primitives in `src/main/worktrees/index.ts`, currently used automatically for multi-agent separation rather than intentional multi-candidate comparison.

## Proposed Architecture in CoS
1. **Reuse Existing Worktree Primitives (`src/main/worktrees/index.ts`, `src/main/agent-admission.ts`)**
   - Build directly on `allocWorkerWorkspace`, `inspectWorkerWorkspace`, `diffWorkerWorkspace`, `finalizeWorkerWorkspace`, `listOfferedWorkerWorktrees`, `disposeOfferedWorkerWorktree`, and `restoreManagedWorktrees` — zero duplicate Git worktree plumbing.
2. **Candidate Spawn Semantics (`src/main/agents.ts`, `src/main/chats-at-once.ts`)**
   - `matchExistingRequest` in `agents.ts` deduplicates identical worker briefs by `shape(...)`. Add explicit `candidates?: boolean` (or per-candidate slot labels e.g. `Candidate 1..N`) so intentional Best-of-N spawns create `N` isolated worker leases rather than collapsing onto one worker.
   - Enforce existing capacity caps strictly (`workerSlotsRefusal` in `chats-at-once.ts` and `multiAgent.maxWorkers`), bounding `N` in UI (e.g. `2..3` candidates).
   - Keep `workerPreset` compatibility (`general` by default for candidates) and forbid `explorer`/`reviewer` presets from requesting isolated candidate worktrees (`agent-admission.ts`).
3. **Structured Candidate Outcome & Verification**
   - Each candidate runs the identical prompt + optional verification command inside its isolated `AllocatedWorkerWorktree`, finishing with its `finish` report, `diffWorkerWorkspace` summary, and check exit status.
   - Log admission, slot refusals, winner promotion, and cleanup decisions via `logInfo` (`CONTRIBUTING.md` Rule 7).
4. **Compare, Promote & Cleanup UX (`src/renderer/`, 12 locales)**
   - Surface candidate summaries side-by-side in Settings → Worktrees / worker review view.
   - Promoting one candidate invokes `finalizeWorkerWorkspace`; non-winning candidate worktrees are disposed cleanly without leaking stale branches or dirty temp folders, surviving restarts via `restoreManagedWorktrees`.

## Concrete Decisions Needed from Maintainer
1. Should Best-of-N candidates strictly consume slots from existing `multiAgent.maxWorkers` and `chatsAtOnce` limits (e.g., capping `N <= 3`), rather than adding a separate concurrency budget?
2. After promoting a winning candidate via `finalizeWorkerWorkspace`, should losing candidate worktrees be disposed immediately or remain queued under `listOfferedWorkerWorktrees` for manual cleanup?
