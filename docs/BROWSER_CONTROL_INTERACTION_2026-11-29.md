# Browser Control Interaction Recovery — 2026-11-29

## Delivery status

**Status: PARTIALLY DELIVERED — source fixes and focused verification are complete; installation into the user's active app/browser profiles and cross-project regressions remain open.**

This report records the implementation and evidence in the isolated `chat-on-steroids` worktree. It does not claim that the active installed app has been upgraded, that a browser restart/reload was tested, or that MAX's separate Browser Bridge/LocalPilot workflows were accepted.

## Environment and provenance

- Repository: `totec448-spec/chat-on-steroids` (`origin`)
- App/package version: `2.1.56`
- Companion extension: Manifest V3, version `2.1.56`, `minimum_chrome_version: 125`
- Browser versions observed on this machine: Chrome `158.0.8127.88`; Edge `158.0.4370.45`
- Implementation branch: `fix/browser-control-new-window-20261129`
- Base commit after syncing to the current upstream main: `79b4769fba7866923c32d5ea3b2fa0c97dcc0781`
- GitHub review/archive: [PR #2335](https://github.com/totec448-spec/chat-on-steroids/pull/2335), from the `YOYO202412` fork because the upstream repository denied direct pushes.
- Implementation was performed in a dedicated isolated Git worktree; the original working copy was not used as the edit target.
- The original working copy already contained unrelated local modifications; no tracked source files there were used as an edit target. The test runner did create temporary test directories under its existing `.tmp-run` path because the isolated worktree reused the original dependency directory through a junction. Those temporary files were deliberately left in place rather than cleaned up, and the temporary dependency junction has since been removed.

## Root-cause findings

### Permission states are not interchangeable

- `protected` is a per-tab session-ownership decision made by the orchestration/protected-tab callback. It is not a browser-wide lock and must not be removed to make the UI appear permissive.
- `inspectionOnly` means the selected ordinary page is being inspected without acquiring an input/debugger lease. It intentionally returns document/frame identity but no actionable element refs.
- `attach-required` means the selected ordinary page has not yet been attached by this conversation. It is not itself a permission denial.
- `mode:inspect` creates no new action refs. `mode:auto` on an eligible attached ordinary page does. A fresh `mode:auto` snapshot replaces that frame's ref map, so callers must reacquire refs after another auto snapshot, filter/selector change, navigation or stale-ref response.
- `access.input` now separately reports `platform-restricted`, `protected`, `other-owner`, `disabled`, `loading`, `available` or `attach-required`; ChatGPT policy restrictions are not mislabeled as a generic read-only or missing-Attach state.

### Confirmed implementation defect: new-window creation

The new-window path passed `populate` to `chrome.windows.create()`. That option is not accepted by the Chromium `windows.create` API (it belongs to window-reading APIs), so a simulated unit test could pass while the real browser rejected the request. The invalid argument was removed. The implementation now:

1. Creates a normal, unfocused window in the connected browser profile.
2. Resolves the exact initial tab from the returned window or queries that window by its ID.
3. Waits for the requested document and attempts to attach that exact tab.
4. Returns `created` and `attached` independently. If creation succeeded but attachment did not, it preserves the created window/tab receipt and tells the caller not to create a duplicate.
5. Does not auto-attach a ChatGPT destination.

### ChatGPT platform boundary

ChatGPT page contents and model output are not treated as ordinary website DOM data. Desktop browser control now exposes tab metadata only for ChatGPT pages. A metadata-only lease, if already present or needed for transport policy checks, does not inject the page overlay. DOM snapshots, screenshots, console diagnostics, page navigation/evaluation and automated input are refused with `BROWSER_CHATGPT_MANUAL_HANDOFF`; the existing network guard continues to return `BROWSER_NETWORK_PROTECTED`.

The supported no-extra-API-cost fallback is manual: MAX prepares the complete prompt; the person copies it into their existing ChatGPT account; the person copies the resulting answer and pastes it back into the originating MAX conversation. This repository documents and enforces the Desktop page boundary. It does **not** add a dedicated MAX prompt/result workflow UI or claim that the separate MAX multi-round handoff has been end-to-end accepted.

## Implementation changes

- `extension/browser-control.js`
  - Added `browser_tabs` action `new_window` using `chrome.windows.create` without the unsupported `populate` argument.
  - Added safe handling for created-but-unattached windows and no-duplicate guidance.
  - Added explicit ChatGPT page policy checks; ChatGPT attachment leases are metadata-only and do not install the page overlay; page content/input operations are refused.
  - Added a distinct `platformRestricted` tab field and matching `access.snapshot` / `access.input` states.
  - Preserved the existing orchestration ownership checks, debugger custody and network `BROWSER_NETWORK_PROTECTED` behavior.
- `src/shared/browser-control.ts` — classifies `new_window` as a write/control operation so live read-only policy applies.
- `src/main/mcp/tools-browser.ts` — exposes the new action and documents ordinary-page vs ChatGPT capabilities.
- `src/main/mcp/instructions.ts` — documents exact tab/ref lifecycle and the manual ChatGPT handoff boundary.
- `test/browser-control-navigation.test.ts` — covers real API argument shape, exact tab/window receipt, attachment failure, permission revocation and ChatGPT metadata-only handling.
- `test/browser-control-extension.test.ts` — covers ChatGPT page inspection refusal and metadata-only lease behavior.
- `test/tools-browser.test.ts` — covers live permission classification for `new_window`.
- `scripts/verify-browser-control-entry.mjs` and `scripts/verify-browser-control.mjs` — production-worker checks now exercise separate-window creation.
- `AGENTS.md`, `docs/release-notes/v2.1.57.md`, `docs/tool-surface.md` — updated project rules, release notes and user-facing tool descriptions.

No new browser permissions, host permissions, debugging ports or API credentials were added. The current extension path uses the companion extension, the app's authenticated local bridge and Chromium's `chrome.debugger` API; this manifest does not declare `nativeMessaging`. The existing broad HTTP(S) host access was not expanded.

## Verification evidence

| Verification | Result | Evidence / qualification |
|---|---|---|
| Focused browser-control tests | **PASS** | 6 files, 127 tests passed: browser-control, extension custody, navigation/new-window, unloaded-tab recovery, MCP tool policy and network stream guard |
| TypeScript typecheck | **PASS** | `npm run typecheck` |
| Production build | **PASS** | `npm run build`; existing Vite mixed static/dynamic import and third-party annotation warnings remain non-fatal |
| JavaScript syntax and diff hygiene | **PASS** | `node --check` on changed JS/test harness files; `git diff --check` |
| Production extension entry on Edge | **PASS** | `scripts/verify-browser-control-entry.mjs`, Edge `158.0.4370.45`; `ok: true`, `workerErrors: []`; real popup pairing, authenticated bridge, ten tabs across two windows, attach/DOM response, background new tab, independent `new_window`, exact-tab close and unpair all passed |
| Production extension full browser-control fixture on Edge | **PASS** | `scripts/verify-browser-control.mjs`, Edge `158.0.4370.45`; `ok: true`. The complete fixture passed DOM/refs, protected and foreign tabs, form input, keyboard, hover, screenshots and coordinates, console/network, multi-tab custody, separate `new_window`, dialogs, navigation invalidation, worker reconstruction and release/reattach checks. |
| Production extension entry harness on Chrome | **PARTIAL / BLOCKED** | The isolated headless Chrome harness did not start the expected service worker (one run reported `chrome is not defined`; the actual binary path timed out). This is not evidence that the user's Chrome profile is unsupported: live Chrome browser-control and keyboard tests below passed. Chrome's isolated production `new_window` test remains unverified. |
| Live Chrome ordinary-page interaction | **PASS for exercised path** | Real tab discovery, background-tab creation, Attach, DOM/ref reads, text fill, select, submit click and submitted-result verification succeeded on the Selenium WebDriver test page (`Form submitted` / `Received!`). A later fresh-ref `Control+A` + type sequence was accepted and the exact input value was read back. |
| Live Edge ordinary-page interaction | **PASS for exercised form path; later session disconnected** | The real form submit/readback path succeeded (`Form submitted` / `Received!`), and an Edge screenshot succeeded earlier. The production Edge fixture independently passed keyboard and screenshot interactions. A later live keyboard re-check returned `BROWSER_OFFLINE`; final browser discovery listed Chrome instances only, so the live Edge session could not be re-verified in that final pass. |
| Live multi-tab separation | **PASS for exercised tabs** | Chrome and Edge each exposed multiple tabs; operations on the newly created test tab were performed by exact tab ID, without relying on whichever tab was foregrounded. |
| Live navigation, refresh, release and re-attach | **PASS for exercised tabs** | Background navigation/reload and exact-tab release/reattach were exercised in both browsers. |
| Live browser restart / extension reload persistence | **NOT TESTED** | Requires changing/reloading the installed extension or restarting the user's active browser; not performed against the user's original profiles. |
| Browser Bridge / LocalPilot / MAX auto-continuation regression | **NOT TESTED** | These are separate MAX project components and were not modified or run as part of this isolated Chat On Steroids source change. |
| Manual ChatGPT handoff end-to-end | **POLICY PATH IMPLEMENTED; PRODUCT FLOW NOT ACCEPTED** | Desktop page-content access is refused and instructions describe copy/paste. A dedicated MAX prompt/result UI and multi-round persistence test remain a separate MAX integration task. |

### Full-suite result

One full `npm run verify` attempt on the prior `2.1.56` base, before syncing to the current upstream main, ran for 27m 37s and ended non-zero: **12,919 passed, 33 failed, 194 skipped** across 532 files. Nine failures were caused by an intermediate version of the ChatGPT guard interacting with existing network-policy tests; the guard was adjusted to preserve the existing `BROWSER_NETWORK_PROTECTED` contract and the complete focused set was rerun successfully (127/127). The other 24 failures were outside the changed browser-control modules and included PowerShell execution-policy denials, renderer timing/timeouts, native overlay/window assumptions and an approved-root Git metadata check. They are not declared baseline failures because the same suite was not run on the base commit. The full suite has not been rerun against the current `2.1.57` main.

## Remaining work / acceptance gates

1. Review and merge this isolated branch through the repository's normal review process; do not copy files over the dirty original worktree.
2. After the reviewed build is installed, reload the matching companion extension in the user's existing Chrome and Edge profiles and verify that the browser lists report `platform-restricted` for ChatGPT while ordinary pages retain `available` after Attach.
3. Repeat the new-window and recovery tests in the user's normal Chrome profile (the production entry harness has passed on Edge; live Chrome window creation remains unverified).
4. Test a full browser restart and extension reload, confirming that leases are not incorrectly resurrected and that the user can re-attach the same ordinary tabs.
5. In the MAX AI Workstation repository, implement and accept the dedicated manual prompt/result handoff workflow, then run Browser Bridge, LocalPilot and PLAN-020 regression tests. Do not re-enable automated ChatGPT DOM/output extraction as a shortcut.
6. Triage the remaining 24 full-suite failures independently; do not mix unrelated renderer/PowerShell/native-window fixes into this browser-control patch without evidence.

**Do not mark the entire original cross-project专项 complete until these gates are satisfied.**
