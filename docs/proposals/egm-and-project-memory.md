# RFC: Phased Goal Orchestration (Clean-Context Resets) & Bounded Project Memory (#4 of Group 2)

> **Draft PR for behavior agreement (`CONTRIBUTING.md § New features`).** Opening early before introducing durable schema changes (`## Saved data` compatibility + damaged-data tests), host phase state transitions, and 12-locale Settings/Goal UI.

## Problem & Prior Art
1. **Prompt-only workflow erosion:** Text-only multi-phase workflows (`Explore -> Plan -> Reset -> Execute -> Audit`) degrade quickly on fast / non-thinking models (e.g. GPT Instant) once exploratory file/command output fills context: models skip planning, start editing mid-exploration, or lose earlier invariants.
2. **Amnesia across fresh chats & handoffs:** Project-specific build/test commands, environment quirks, and rejected approaches disappear whenever the user opens a fresh chat or runs `Compact & Resume` (`handoff.ts`).
3. **Prior art:** The **Elephant–Goldfish pattern** ([`google/elephant-goldfish-model`](https://github.com/google/elephant-goldfish-model)) addresses both issues by separating durable cross-session memory (**"Elephant"**) from clean-context phase resets before execution (**"Goldfish"**). Instead of asking CoS users to copy external prompt skills, this proposal integrates the mechanism directly into CoS's host orchestration (`goal.ts`, `handoff.ts`, `kernel.ts`, `durable.ts`).

## Proposed Architecture in CoS

### Part 1 — Bounded Per-Project Memory ("Elephant")
- **Durable Storage (`src/main/durable.ts`, `src/shared/projects.ts`, `src/main/projects.ts`):**
  - Store concise per-project notes (e.g. build/test commands, known invariants, pitfalls; strictly bounded to `<= 2,000` chars) either in a dedicated `project-memory` durable ledger keyed by `LocalProject.id` or as an optional field inside `projectSchema` using `projects.ts` `#1689` `.catch(undefined)` backward-compatible parsing.
  - Existing projects load cleanly without migration loss; damaged/oversized entries recover safely to empty (`CONTRIBUTING.md ## Saved data` + unit tests for previous-version and corrupted records).
- **Bounded Prompt & Handoff Propagation (`src/main/session/prompt.ts`, `src/main/session/handoff.ts`):**
  - Inject once on turn 1 in `prepareSessionPrompt` / `fitSessionPrompt` (inside `MAX_CHATGPT_MESSAGE_CHARS`, dropped gracefully under extreme prompt budget pressure rather than crowding user instructions).
  - Include automatically across `Compact & Resume` inside `handoff.ts` alongside `handoffPlanNotice`.
  - Provide a simple edit/clear control in Project settings (all 12 locales) without automatic bloating writes on every tool turn.

### Part 2 — Host-Level Phased Goal Orchestration ("Goldfish" Clean-Context Resets)
Orchestrate **Explore → Plan Review → Clean-Context Reset → Execute → Audit** as a deterministic host state machine instead of relying on prompt compliance:

```text
  [explore] --(plan registered + reviewer approves, <= 2 rounds)--> [compact_resume]
      ^                                                                     |
      | (reviewer finds gaps)                                               v
  [plan_review]                                                         [execute]
                                                                            |
  [paused_for_user] <--(max rounds hit / error)-- [final_audit] <-----------+
                                                        |
                                                 (clean pass)
                                                        v
                                                   [completed]
```

1. **Explore & Spec (`explore -> plan_review`):**
   - Host enforces read-only capability gating in `src/main/mcp/kernel.ts` (allowing `readOnlyHint: true`, `update_plan`, and read-only `explorer` workers; mutating calls refused with `PHASE_READONLY` + `logInfo`).
   - Once `update_plan` has concrete steps and exploration finishes, a clean-context reviewer (`goal-reviewer.ts` `StepReviewDeps`) checks plan completeness against the user objective (bounded by `maxPlanReviewRounds = 2`).
2. **Clean-Context Handoff Reset (`compact_resume -> execute`):**
   - Upon plan approval, the host triggers CoS's native `Compact & Resume` (`handoff.ts`) using `handoffMatchesContinuation` / `destinationContinuationMarker` provenance so implementation begins in a **fresh chat** containing only the user objective, approved `AgentPlan`, `Project Memory`, and concise handoff brief — stripping noisy exploration logs.
3. **Execute & Final Audit (`execute -> final_audit -> completed`):**
   - Writes unlock inside the fresh execution chat. When `update_plan` reaches all `completed`, a clean-context reviewer audits net changes (`netTurnChanges` / project diff) against the approved plan (bounded by `maxAuditRounds = 2`).
   - If review caps (`maxPlanReviewRounds` / `maxAuditRounds`) are hit or the reviewer times out, the orchestrator transitions to `paused_for_user` and logs the exact reason via `logInfo` / `logWarn` instead of looping endlessly.
4. **Safety, Restart & Cost Invariants:**
   - Durable phase state (`sessionId`, `phase`, `round`, `continuationId`) allows safe recovery after restart without inventing unverified approvals or re-running compaction blindly.
   - All host-injected transitions use strictly neutral, factual wording compatible with ChatGPT classifier rules (`#1417`/`#1755`).
   - Zero extra cost when phased mode is not selected.

## Concrete Decisions Needed from Maintainer
1. Should `Project Memory` live purely in CoS durable state (`userData/state`, zero Git noise in user repos) with a Settings → Project editor, or also read an opt-in `.cos/MEMORY.md` file inside project roots?
2. Should phased Explore → Clean-Context Reset → Execute → Audit orchestration live as a preset/mode inside `src/main/goal.ts` (reusing Goal lifecycle, reviewer, and stop/pause controls) rather than a separate session orchestration engine?
