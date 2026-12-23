# Troubleshooting

How to ask for help is in [SUPPORT.md](../SUPPORT.md). The problems people report most often, what each one usually means, what to look at, and what to send if you open an issue. The short list of error codes and fixes is in [Setup and reference](setup.md#troubleshooting); this page goes deeper on the cases that need a look at the log.

Everything here was read from the code on `main` (version 2.1.60 plus later merges) and from the issues named in each section; times are the code's defaults and may change. Where a log line is marked "newer builds", it was added after 2.1.60 and ships with the next release.

## Before you open an issue

1. **Version.** Settings → Activity → Update status → Component details lists **Chat On Steroids** with `Version N`, for example `2.1.60`. The first lines of the Diagnostics report carry it too. "latest" is not enough ([Contributing](../CONTRIBUTING.md#issues)).
2. **Diagnostics report.** In Settings, open Activity and click **Diagnostics report**, or use **Save report…** in **Send feedback**. It is one plain-text file with versions, settings (on/off values and numbers), the connection state, memory use, pending work and the app log. It replaces most absolute paths (one with a space in a folder name, such as a worktree path in a failed worker start, can keep part of the name even when the app knows the full name), email addresses, many key formats, and the names, folders and chat titles the app knows about. It cannot know every word or every key format: a bare file name that the app only quotes (for example an entry name from a plugin bundle, such as `../report.pdf`) can stay in it, and so can a key the log filter does not recognise, such as an AWS access key. Read it for secrets as well as names before you attach it.
3. **The log, when the app does not open.** The file is `app.log` in the app's data folder: `~/Library/Application Support/chat-on-steroids` (macOS), `%APPDATA%\chat-on-steroids` (Windows), `~/.config/chat-on-steroids`, or `$XDG_CONFIG_HOME/chat-on-steroids` when `XDG_CONFIG_HOME` is set (Linux). **The raw `app.log` is not scrubbed like the Diagnostics report:** only some key and token formats are masked, so short tokens, AWS access keys, approved folder names and other names are written as they are. Read it and remove secrets, folder names, paths and other personal details before you attach it, and prefer the Diagnostics report when the app opens. **If the report cannot be saved** (saving it needs the saved keys, so it waits behind an unanswered macOS password dialog, see below), open the issue with the `app.log` lines around the problem instead, after reading them for private names.
4. **Send:** the version, your system, the Diagnostics report, and the log lines around the problem. **Do not send:** chat text, project paths, screenshots that show private content, tunnel IDs or keys. A note about an account limit or policy warning stays private as well ([setup](setup.md#troubleshooting)). A security problem does not go in a public issue: use GitHub's private reporting ([SECURITY.md](../SECURITY.md)).

## The app stops at "window loaded" after an update (macOS)

**What you see:** the window is open but chats do not load and the browser does not connect. In `app.log`, `window loaded` is the last startup line; `renderer state ready` and `startup: usable` do not appear.

**What it usually means:** the first start of a new build asks macOS for your login password so it can open its saved keys ("chat-on-steroids Safe Storage"). Until you answer, the saved keys, the browser pairing and the chat list wait. macOS builds are ad-hoc signed, so the Keychain knows each build only by its code hash ([#2439](https://github.com/totec448-spec/chat-on-steroids/issues/2439); the code is `src/main/keychain-notice.ts`).

**What to check:**

- Look for the macOS password dialog. It can sit behind other windows or on another Space.
- Enter your login password and choose **Always Allow**. The app window shows a notice about this when it can.
- After you answer, a start that waited a second or more can log `Keychain: saved keys unlocked after N s`, and a read that failed `stayed locked`. Both lines are written only when the app armed its notice and the wait lasted at least a second, so a missing line does not show that the read worked.

**If there was no dialog,** or the log stays at `window loaded` after you answered, wait about a minute and open an issue with the Diagnostics report. Its Memory section gives the app window's CPU time and, when the page answers within 3 seconds, its heap size and element count; those numbers can show whether the window page is working hard. Saving the report also reads the saved keys, so while the password dialog is unanswered the report may not save: open the issue with the `app.log` lines around `window loaded` instead (read them first; the raw log is not scrubbed, see "Before you open an issue").

## Calls wait 15 to 20 seconds, with `request attribution` in the log

**What you see:** a tool call (often the first of a turn) takes about 15 or 20 seconds, and the log has a warning that mentions `request attribution` (issue [#2514](https://github.com/totec448-spec/chat-on-steroids/issues/2514)).

**What it usually means:** ChatGPT sent the call without proof of which chat it came from, and the app waits for the chat's page to supply that proof before it runs the call. Waits for the same request ID share one deadline, so they normally do not add up.

**What to check, in newer builds:** each hold writes one line when the call is released:

```
request attribution: held <tool> on <surface> for page evidence (reason=<reason>, limit <ms>ms); ...
```

It ends either with `page proved the request after N ms` or with `no page evidence after N ms, so the call goes on without a proven chat`. The line has no request ID, chat ID or argument. Holds shorter than 5 ms are not logged. The reasons the code can give:

| `reason=` | Why the call waits | Limit |
| --- | --- | --- |
| `chat_blocked`, `compact_open`, `strict_allowlist` (joined with `+` when several apply) | A chat is blocked, a Compact & Resume is open, or **Trust only selected chats** is on. A call that has a request ID but no proof waits for the page to prove its chat, so a block can be applied to it. A call without a request ID is not held, and one still unproven after the hold goes on without a proven chat, which a block cannot match. | 20 s (less for `session_finish` and steps for you: their own cap covers all their waits together) |
| `exec_unattributed_off`, `update_plan_unattributed_off` | The tool needs its exact chat and **Allow unattributed calls** is off. | 15 s (30 s while a worker starts) |
| `swarm_workspace` | A tool that needs the chat's workspace while workers run, with **Allow unattributed calls** off. | 15 s (30 s while a worker starts) |
| `step_for_person` | A step for you needs its exact chat. | 15 s in total from the start of the call, also while a worker starts |
| `desktop_state` | A desktop observation or input needs its exact chat. | 15 s; 250 ms when **Allow unattributed calls** is on |
| `session_finish` | Session finish needs its exact chat. | up to 25 s from the start of the call |
| `retired_worker_leases`, `dormant_worker_leases` | A retired or parked worker chat still holds a lease, so each call waits for its own proof. | `retired_worker_leases`: 15 s. `dormant_worker_leases`: 15 s, 30 s while a worker starts |

The limit shown in the line is the one in force for that call. Keeping the chat open in the app's own browser window, with the extension connected, is what lets the page prove the request. If you see a long hold, send the `request attribution: held` line and the lines around it.

## `update_plan`: "Exact chat identity or an allowed request-scoped caller is required"

**What you see:** a plan update is refused with that text and "No plan was changed" (issue [#2541](https://github.com/totec448-spec/chat-on-steroids/issues/2541)).

**What it means:** the app accepts `update_plan` in exactly two cases: the call carries an exact chat identity, or **Allow unattributed calls** is on and the call carries a request ID. The switch is **Allow unattributed calls**, in Settings → Agents → Tools & access → Chat access. With the switch on but no request ID, the app has nothing to attach the plan to and refuses it. Some other tools do not need an owner for their result (with the switch on, `exec` can run unattributed), so they can work while `update_plan` is refused.

**What to check, in newer builds:** every `update_plan` call (and every `agents` call) writes a line that starts `MCP update_plan identity diagnostic:` or `MCP agents identity diagnostic:` (by tool) and says only whether `request_id`, `openai_session`, `openai_subject` and `provider_key` were present. `request_id=missing` with `openai_session=present` is the "provider session" mode: ChatGPT sent an opaque session value but not the chat or request ID, and the app does not treat that value as a chat. Send the line of the refused call.

No setting is documented that works around a missing request ID. The app does not guess the chat from the active tab, because a plan could land in the wrong one.

## The extension is not connected, or is out of date

Setup shows the state in words:

| Setup says | Meaning and fix |
| --- | --- |
| **Waiting for the browser extension** | The app has not seen a paired extension yet. In Chrome, Edge and Brave, load the extension from the app's folder (**Load unpacked**), then reload ChatGPT. In Firefox there is no folder to load: press **Get the add-on**, which installs the signed add-on, and choose Add when Firefox asks. |
| **Update your extension** | The extension is older than the app. The extension updates itself once no chat is busy. If it stays old, reload it in `chrome://extensions` (Chrome may have loaded it from another folder), then reload the ChatGPT page. In Firefox the app says: Firefox updates the add-on by itself; to do it now, open `about:addons` and choose Check for Updates, then refresh ChatGPT. |
| **Extension version could not be verified** | In Chrome, Edge and Brave, load the extension from the app's folder and reload it in your browser. Setup accepts only three-part versions such as `2.1.60`, and a Firefox add-on can carry a fourth part (`2.1.43.1`), so this text can show for a connected Firefox add-on. Firefox cannot load the app's folder: open `about:addons` and choose Check for Updates. If the text stays, open an issue with the add-on's version from `about:addons` and the Diagnostics report. |
| **The extension may not open ChatGPT** | The browser keeps the extension off chatgpt.com. Allow it there (**Site access** in Chrome, Edge and Brave, **Permissions** in Firefox), then reload ChatGPT. |

"Browser bridge could not start" with a reason means the local bridge port is the problem; see [Browser bridge port](setup.md#browser-bridge-port). Pairing the extension does not authenticate the tunnel; tunnel errors are listed in [setup](setup.md#troubleshooting).

## A message does not go out, or a chat shows a row above the message box

The row above the message box says what is wrong now, since when, how often the app tried and each step it took ([When a chat has trouble](setup.md#when-a-chat-has-trouble)). It turns amber once the app has stopped trying, for example when no browser tab is open for the chat; opening that chat's tab again can let recovery resume. After three quick reloads with no pickup the chat shows **Recovery slowed**: a plain queued message stays queued and the app keeps retrying slowly. Only when its retries are used up (24 attempts, or 12 hours from the pickup's start: for a message queued behind a running turn, that is when the turn completes) does the row say **Recovery stopped**; a plain queued message then stays queued for a manual return (a Goal step that old has expired and is no longer offered). An automatic Continue that no page picks up is different: 10 minutes after it was accepted it is turned into an ordinary message and sent without any action from you, which can happen before **Recovery slowed** appears and also after **Recovery stopped**. The app waits instead while the chat has a newer question, an open turn or a running tool call, while the chat is blocked, or while its tab was closed; the log then says why (`not sent as an ordinary message yet`). Every repair, its clock and its budget are in the [Recovery inventory](recovery-inventory.md).

Send the row's text and the log lines of the same minutes. The Local control API cancel call refuses a message whose Send may already be in ChatGPT ([setup](setup.md#local-control-api)), so look at the ChatGPT tab before you retype such a message.

## A chat is blocked, or Compact & Resume is waiting

- **Block** revokes local tools for that exact conversation. It does not cancel ChatGPT's own generation ([setup](setup.md#troubleshooting)).
- A call the app can attribute to a chat that is being compacted gets `COMPACTION_IN_PROGRESS` until the handoff is done; work continues in the replacement chat. A call it cannot attribute is not matched to that chat.
- The states of a Compact & Resume ticket, their clocks and the log line of each step are in [Compact & Resume](compact-resume.md). A held call during either state can show `chat_blocked` or `compact_open` in the table above.

## The app uses a lot of memory

The Diagnostics report lists memory per kind of process in a fixed order, not by size, so the first line is not the largest: a total, the ChatGPT pages in the built-in browser (their individual sizes are listed largest first), the app window (with its CPU time), the main process, graphics, other pages and helpers. For the app window it also gives the page's JavaScript heap, how many page elements it holds and how long it has been open, unless the page does not answer within 3 seconds. Send the report rather than a Task Manager screenshot ([#2303](https://github.com/totec448-spec/chat-on-steroids/issues/2303) is still being investigated; no cause is documented).

## Limits and policy warnings

If ChatGPT shows a usage limit or a policy warning, stop the affected workflow and read [setup](setup.md#troubleshooting). Do not switch accounts, chats, models or tunnels to get around it, and keep account notices private.
