# Setup and reference

[Back to the overview](../README.md)

## Before connecting

Read the [responsible-use notice and provider rules](../README.md#responsible-use-and-provider-rules). CoS is an independent beta, used at your own risk. Its browser extension observes and automates the ChatGPT browser UI and records conversation content locally; this is not a public ChatGPT automation API. MCP/tunnel access does not establish permission for every automated workflow. Your account's terms, usage limits, safety decisions and workspace rules still apply.

## Quick start

1. **Install and open CoS.** Choose the download for your operating system and CPU, then open **Settings → Setup**. The steps below are Setup's own, in its order.
2. **Browser (step 1).** Load the browser extension: open your browser's extensions page (`chrome://extensions`, `edge://extensions` or `brave://extensions`; Setup copies the address for you, because browsers only open these pages from their own address bar). Turn on **Developer mode** (in Edge, at the bottom of the left sidebar), click **Load unpacked** and select the folder that **Open extension folder** shows. Pairing is automatic. Then choose where ChatGPT runs and sign in.
3. **Folder and Access (steps 2–3).** Share a project folder and choose what ChatGPT may do in it. You can fine-tune both later in **Settings → Workspace**.
4. **Tunnel, API key, Connect (steps 4–6).** Create a tunnel and a restricted API key at OpenAI, paste both, and press **Connect**. Details are under [Tunnel setup](#tunnel-setup).
5. **ChatGPT (step 7).** Add the **Core** app in ChatGPT under **Plugins → Add → Add custom MCP server**, with the name and description Setup shows.
6. **Start a task.** Choose a project and model in CoS, write your request and send it.

Want screen and keyboard control? Enable **Desktop** permissions and connect its separate app. On macOS, also grant Screen Recording and Accessibility in System Settings.

**After an update:** the browser extension updates itself once no chat is busy. If CoS asks you to refresh its apps in ChatGPT, do so; **Automatic plugin refresh** (Settings → Browser) can do it for you.

## Tunnel setup

### OpenAI Secure MCP Tunnel

1. Create a tunnel in [Platform → Tunnels](https://platform.openai.com/settings/organization/tunnels), in the same workspace you use in ChatGPT. The built-in browser keeps its own sign-in, separate from Chrome and your system browser, so Platform can ask you to sign in there the first time. Sign in once, or use **Open in another browser** next to the button.
2. Create a **Restricted** [API key](https://platform.openai.com/settings/organization/api-keys) with **Tunnels: Read** and **Tunnels: Use**.
3. Enter the tunnel ID and key in CoS and press **Connect**.
4. In ChatGPT, open [Plugins](https://chatgpt.com/plugins), click **Add** at the top right and choose **Add custom MCP server**. Under **Connection** pick **Tunnel** and select your tunnel (or paste its ID), set **Authentication** to **No authentication**, tick **I understand and want to continue** and click **Create as a plugin**. Where the plugin's page in ChatGPT offers **Permissions** (not on every account type), choose **Allow all tools**; otherwise answer the first tool call's prompt with **Allow → Always allow**. ChatGPT shows these labels in your language.
5. Name each app exactly as CoS shows it (for example `Chat On Steroids Core`). You can rename it later in ChatGPT: after its first call, CoS recognizes the app by ChatGPT's app ID, and Setup shows the new name next to the original.

> **Looking for ChatGPT's Developer mode switch?** It no longer exists. Apps are created from **Plugins → Add → Add custom MCP server**, and file edits and desktop control work without it ([#522](https://github.com/totec448-spec/chat-on-steroids/issues/522)).

Core, Desktop and Plugins are separate plugins in ChatGPT. Configure each surface you enable. Release packages include the pinned, checksum-verified `tunnel-client`.

### Other tunnels

**Cloudflare quick tunnel:** connect in CoS and use the displayed public URL as the MCP server URL in ChatGPT. The random path is a secret and changes on restart.

**Your own HTTPS tunnel** (for example a named Cloudflare tunnel): forward to the loopback URL shown by CoS and preserve its secret path. Treat the resulting URL like a password. By default the secret path changes every time CoS starts, even when your hostname stays the same, so after each restart you would update the URL in each Chat On Steroids app in ChatGPT and refresh it. Turn on **Settings → General → For developers → Keep plugin URLs across restarts** to keep the paths instead (they are stored in your system's secure storage; turning it off forgets them). It keeps the local port as well, so point your tunnel at the loopback address CoS shows after turning it on; if another program takes that port, CoS starts on a new one and says so under that setting, with both port numbers. The OpenAI Secure Tunnel needs neither, because ChatGPT stores its tunnel ID instead of a URL.

### ChatGPT Business, Enterprise and Edu workspaces

In these workspaces, the workspace's admins decide who may add custom apps, and the tunnel has to belong to the workspace's organization on Platform. A member without admin rights can run into two walls ([#1495](https://github.com/totec448-spec/chat-on-steroids/issues/1495)). Setup's **Add it in ChatGPT** step has the same advice under **ChatGPT workspace without admin rights**.

- **Platform shows only your Personal organization.** Being a member of the workspace in ChatGPT doesn't make you a member of its organization on [platform.openai.com](https://platform.openai.com). Ask an admin to invite you to that organization, or to create the tunnel and a **Restricted** API key with **Tunnels: Read** and **Tunnels: Use** for you.
- **Plugins offers no way to add a custom MCP server.** Ask an admin to add the **Core** plugin (and **Desktop** or **Plugins** if you use them) with the exact name and description Setup shows, connected to your tunnel ID.
- **Use an address that doesn't change.** A tunnel ID never changes, so the admin adds the plugin once. With your own HTTPS tunnel, turn on **Keep plugin URLs across restarts** before sending the admin the URL. A Cloudflare quick tunnel gets a new URL on every start, so it doesn't work for a plugin an admin publishes.
- **Keep it to yourself.** Anyone who can use the plugin can use your computer within the permissions you chose in CoS. Where the workspace allows it, ask the admin to make the plugin available only to you.

## Browser bridge port

In **Settings → Browser → Browser bridge port**, choose **Auto** (default) or
**8765**, **8766**, **8767**, **8768**, **8769**. Auto uses the first available port in that
order and, when all five are taken, the fallback ranges **18765–18769** and **38765–38769**
(Windows can reserve whole blocks of ports for Hyper-V, WSL2 or Docker). A fixed choice uses
exactly that port. The browser extension scans every port Auto may choose.

If the selected port is occupied, the save is rejected and the previous choice and working
bridge remain active. If a saved port is occupied when CoS starts, the app stays open with the
bridge stopped and an error in **Setup**. Choose a free port or Auto in Settings to recover.
The saved fixed choice never silently falls back to another port. Pairing survives a successful switch.

An effective `CLF_BRIDGE_PORTS` environment override takes precedence over the saved choice.
The dropdown is disabled and explains the override; unrelated Settings changes remain available.
Remove the override from the launch environment and restart CoS to use this selector. The existing
comma-separated override and port `0` remain available for isolated development/tests.

## Background tabs

With **Background chats** on, the tabs the app opens for workers and recovered chats stay in the
background. **Settings → Browser → Background tabs open in** chooses where: **Their own
minimized window** (default) or **A tab group in your browser window**. The tab group is a collapsed
"Chat On Steroids" group in the window you used last, and it stays there. The app never selects a
tab or changes the window you are using. Chrome saves open tab groups automatically. The app's
group closes with its last chat, so it isn't kept, but if you close that window while app chats are
open, Chrome may keep the group in its saved groups, where you can delete it. Browsers without tab
groups use the window.

## Local control API

**Settings → General → For developers → Local control API** (off by default) lets an agent running on
this computer check on CoS, and read its chats, from outside the app. It is meant for an agent's
MCP server that watches for a hung app. **Turning it on lets any process that can read your user
data folder read your chat history**, including messages, tool arguments and results, and queued
messages. Known credential shapes are masked and long text is cut, but nothing else is filtered.
When it is on, CoS writes two files to `control-api/` in its user data folder:

- `endpoint.json`: port, process id, version and `startedAt` (control API listener creation);
- `token`: a new random bearer token each time the app starts.

It then serves these routes on `127.0.0.1` only:

- `GET /v1/health`: process id, version, uptime, and the routes this build serves. Its `startedAt` estimates app process startup; `listenerStartedAt` exactly matches the current `endpoint.json` timestamp and is absent on older builds. Use the latter for listener pairing, not the process startup estimate;
- `GET /v1/status`: connection, bridge, plugins, updater and in-flight tool calls. `toolCalls.active` lists up to 100 oldest running calls (name, `startedAt` in Unix milliseconds, and `conversationId` when proven, otherwise null). Compare its length with `toolCalls.running` for the total. Calls only waiting for their result to be recorded are not active; arguments and results are available from recorded session events;
- `GET /v1/sessions` (up to 50 per page, `cursor`) and `GET /v1/sessions/{id}` (`live=1` adds what the app is doing or waiting for in that chat: the running turn, the deadlines it is holding and the compaction it is in or has just finished): recorded chats;
- `GET /v1/sessions/{id}/events` (up to 100 per page, `kinds`, `before`/`after` by each event's `position`, or `from` by `seq` to follow a chat live): messages, tool calls and turns, with message text cut at 4,000 characters and tool text at 2,000. A `chat_error` for ChatGPT's history limit carries `retryAt`, the first time ChatGPT said it may be retried;
- `GET /v1/sessions/{id}/events/stream` (`from` by `seq`, `kinds`): the same events pushed as [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html), so a caller does not have to poll. It sends what is recorded from `from` on (the first event when omitted), then each new or revised event as it is written. Each frame has `id` (the event's `seq`), `event` (its kind) and `data` (the same JSON as the paged read); a reconnect with `Last-Event-ID` continues after that event. Idle streams carry a comment line every 15 seconds. At most four streams are open at once (a fifth gets `503 busy`), and each ends after 30 minutes, when the API is switched off, or when its reader falls too far behind, with a last `end` frame whose `data.reason` says which (`max_duration`, `stopped`, `slow_consumer`, `session_gone`, `error`): reconnect to continue;
- On the paged events route, a `turn_start` can include `questionId`, the recorded user message ID for that generation. A native question’s section ID can differ from the response turn ID.
- The paged events route accepts `expandFinal=1` only with `limit=1&kinds=assistant_message`. It returns up to 256,000 UTF-16 units of a recorded final message after masking. Stored truncation remains visible. Other messages and SSE keep their existing limits.
- `GET /v1/inputs` (`state`, `limit`): the message outbox;
- `GET /v1/agents`: the multi-agent run;
- `GET /v1/log` (`limit`, `level`, `since`, inclusive): the in-memory Activity log;
- `GET /v1/models`: the models and thinking levels your ChatGPT account offers, as the app last read them from ChatGPT's model picker. Reading it never opens the picker; refresh the list in the app.

With a second switch, **Allow actions: let local agents send messages, start new chats and cancel messages** (off by default,
off whenever the API is off, and left off when you turn the API back on), it also serves:

- `POST /v1/inputs` with `{ "id": "<new lowercase UUID>", "sessionId": "...", "text": "..." }` (up to 64,000 characters) sends a message to an existing chat through the same outbox as the composer. Without `sessionId` it starts a **new chat** with that message, like the composer's New chat; the new chat's id is the message `id` (also `input.sessionId` in the answer), so it can be followed right away with `GET /v1/sessions/{id}/events`. A new chat may name a `projectId` to start in that project (404 `project_not_found` for an unknown one); a project together with a `sessionId` is refused. Like the composer it connects CoS and opens the chat in your browser. To choose the model, add `"model"` and `"reasoningEffort"` together, an `id` and one of its `efforts` from `GET /v1/models`; a model or level your account does not offer is refused (409 `model_unknown` or `effort_unavailable`, or `models_unknown` before the app has read the list). Without them ChatGPT keeps its current selection. It answers 202 once the message is stored; whether ChatGPT received it is read later from `GET /v1/inputs` (`delivery`: `sent`, `not_sent`, `unconfirmed` or `pending`). Repeating an id returns the same message and does not send it again, but the outbox keeps only the last 50 finished messages (fewer when they are very large), so use a new UUID for each message. After a timeout, read `GET /v1/inputs` before sending again. A chat takes one message at a time, and if ChatGPT is writing an answer that the send would stop, the request is refused unless it also says `"interrupt": true`. Worker and helper chats cannot be sent to;
- `POST /v1/sessions/{id}/stop` with `{ "turnId": "..." }` (the `activeTurnId` from `GET /v1/sessions/{id}?live=1` while a page runs the answer, or from `GET /v1/sessions/{id}` itself, the recorded open answer, when no page holds the chat) stops the answer the chat is writing, exactly like the app's Stop button, which also switches Goal or Loop off for that chat. It answers `202` with the chat's `live` state; the answer has ended once its `turn_end` event is recorded. When the record holds that answer open but no browser page holds the chat (recovery gave up, or the app restarted), the app ends the answer in its record as stopped itself, and the same `202` follows. It answers `409 turn_not_running` when that answer is no longer the open one, so a late request never stops a newer one, and it refuses a worker or helper chat.
- `POST /v1/inputs/{id}/cancel` withdraws a message that has not been handed to ChatGPT. It refuses a message that was delivered, one whose Send was already authorized (it may be in ChatGPT), the first message of a new chat, a message paired with another, and a message of a worker or helper chat. A message handed to ChatGPT as a tool result that never reported back stays listed as unconfirmed, because it may have arrived. If you looked at the chat and it did not, send `{"dismissUnconfirmed": true}` in the body of the same call: the record is retired as cancelled, the reply says `"dismissed": true`, `delivery` stays `unconfirmed`, and the message is never sent again. It is refused while a tool call of that chat is still running.

**Anyone who can read your user data folder and has this switch on can write into your chats, and
a model that reads those messages can act under the permissions you have granted.**
With the switch off, these routes all answer 403 and nothing changes.

### Calling it from PowerShell

There is no helper that handles the token for you: a client reads the two files itself, on every
run, because the token changes each time the app starts. On Windows, with the API switched on:

```powershell
$dir      = Join-Path $env:APPDATA 'chat-on-steroids\control-api'
$endpoint = Get-Content (Join-Path $dir 'endpoint.json') -Raw | ConvertFrom-Json
$headers  = @{ Authorization = 'Bearer ' + (Get-Content (Join-Path $dir 'token') -Raw).Trim() }
$base     = "http://127.0.0.1:$($endpoint.port)"

Invoke-RestMethod "$base/v1/health" -Headers $headers -TimeoutSec 5   # is the app up, which routes it serves
Invoke-RestMethod "$base/v1/status"  -Headers $headers          # connection, bridge, in-flight tool calls
Invoke-RestMethod "$base/v1/sessions" -Headers $headers         # recorded chats
```

With **Allow actions** on, this sends a message and **starts a new chat** (no `sessionId`); add
`sessionId` to send into an existing chat. The `id` is a lowercase UUID, new for each new message. The app treats it as the message's identity: sending the same `id` again returns the existing message instead of sending twice, so keep the `id` and reuse it if a request times out and you retry:

```powershell
$body = @{ id = [guid]::NewGuid().ToString(); text = 'Hello from a script' } | ConvertTo-Json
Invoke-RestMethod "$base/v1/inputs" -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $body
```

The folder is `~/Library/Application Support/chat-on-steroids/control-api` on macOS and
`$XDG_CONFIG_HOME/chat-on-steroids/control-api` on Linux (`~/.config` when that is not set). The app removes `endpoint.json` when it stops, but a
crash can leave both files behind, so a script must still be prepared for the port not answering
(that is also how to tell a hung or dead app from a running one).
The same warning as above applies: whoever can read these files can read and write your chats.

Local agents can control broker workers when Allow actions and workers are both on.
Save a lowercase UUID as `ownerId` and reuse it across calls and app restarts.
`GET /v1/workers/{ownerId}` lists that caller's workers.
`GET /v1/workers/{ownerId}/reports` returns unread reports.
Send POST requests to `/v1/workers/{ownerId}/spawn` to start workers,
`/v1/workers/{ownerId}/message` to send them messages, and
`/v1/workers/{ownerId}/ack` to acknowledge report IDs.
Reports repeat until the caller acknowledges them. All five worker routes return 403
when either switch is off. The other read routes remain available.
The [worker API contract](../AGENTS.md#18-desktop-workspace-plugins-connection-and-native-control)
lists the request fields and limits.
For a CLI and agent skill, see [cos-bridge](https://github.com/abdulsalamgs/cos-bridge).

Requests need `Authorization: Bearer <token>`. Any request with a browser `Origin` is refused.
A read that waits on something the app cannot answer within 15 seconds gets `504 timeout`, and `/v1/health` keeps answering (within the same rate limit), so a caller can tell an app that is waiting from one that is not running. An app frozen outright answers nothing.
Turning the switch off, or quitting, stops the listener and removes both files. A crash can leave
them behind, so a caller should treat a refused connection as "not running".

### Using the API with Hermes Agent

Hermes Agent can call the local Control API as an external tool. CoS is not an OpenAI-compatible
model endpoint: its event stream contains recorded chat events, not token deltas, and the model
list is an account-observed picker snapshot, not a list of API model identifiers.

For a local agent integration:

1. Enable the Control API and, only if you want the agent to send messages, Allow actions.
   Check `/v1/health` before using the action routes. Keep the endpoint and token on this machine.
2. Read `/v1/models` and let the person choose one published model and effort pair. If the
   catalog is not ready, refresh it in CoS. Do not substitute another model or effort when the
   selected pair is refused.
3. Send an ordinary message through `POST /v1/inputs` with a new UUID; follow the returned local
   session, input receipt and turn events. A 202 is admission, not delivery or completion.
4. Treat incomplete, stopped, failed or truncated results as such. A stream disconnect does not
   authorize a second send. Stop a specific running turn by its `turnId`, or withdraw a pending
   input when the API permits it. On a provider restriction, stop the affected workflow.

This uses the same outbox, browser and permission controls as the app. It does not grant extra
model availability, context length or usage allowance. Hermes' own Codex provider stays separate;
CoS does not automatically install a Hermes model-provider plugin. See the
[experimental optional adapter](../integrations/hermes/README.md) for the delegated-text draft.

## Projects on a server (SSH)

A project can be a folder on another computer that you reach with SSH. Click **+** next to
**Projects** in the sidebar, choose **Folder on a server (SSH)…**, then enter:

- **SSH address**: `me@server`, `me@server:2222`, or a `Host` name from your `~/.ssh/config`.
- **Folder on the server**: an absolute path such as `/srv/app`, or one in your home folder such as `~/app`.

**Test and add** connects once and checks that the folder exists. Chat On Steroids uses your own
SSH setup (`~/.ssh/config`, your agent, keys and known hosts) and installs nothing on the server.
The server needs SSH with SFTP and a POSIX shell (Linux, macOS, BSD).

- **Sign-in with a key only.** The app can't answer password prompts. If `ssh <address>` in a
  terminal asks for a password, add your key to the server or your agent first.
- **New servers:** connect once in a terminal and confirm the host key; until then the app says
  "This server is not trusted yet".
- **What works there:** reading and searching files, images, `apply_patch`, commands (each command
  is its own SSH connection) and the workspace terminal. Files in the app lists and previews text.
- **Not yet:** editing files from the app's Files panel, the Git panel, and separate worktrees for
  sub-agents (they work in the server folder itself). ChatGPT can still change files and run Git
  with its tools.

## Permissions and plugins

| Plugin in ChatGPT | What it adds |
| --- | --- |
| **Core** | Local files, patches, terminals, saving ChatGPT-generated images, plans and workers. Available on all supported platforms. |
| **Desktop** | Background browser tabs through the browser extension on every platform; screen inspection, mouse, keyboard and clipboard on Windows and macOS. macOS requires explicit enablement and OS permissions. |
| **Plugins** | External MCP tools such as Blender, Playwright and Memory, plus custom local or remote servers. [Plugin guide](plugins.md). |

You choose the approved folders and capabilities. File tools enforce those roots; shell commands run with your normal user privileges. Desktop access applies to the desktop, and external plugins have their own permissions. **Read-only mode** disables writes, command execution and desktop control.

History is recorded locally and kept until you delete a chat; recording can't be turned off. Credentials use the operating system's secure storage. Review permissions before connecting: fresh installs enable Core capabilities and two workers; Windows also starts with Desktop permissions enabled.

[Security policy](../SECURITY.md) · [Tool reference](tool-surface.md) · [Architecture](../AGENTS.md)

## Notifications, steps and limits

### Phone notifications

**Settings → Phone notifications.** Turn on **Send notifications to your phone**, then pick **ntfy**, **Telegram**, or both. You choose when a message is sent (a chat needs you, something fails, a chat finishes after some minutes of work), set **Quiet hours**, and can limit it to times you are away. **Send test** sends a message that never contains chat text. Chat names and answers are left out unless you turn on **Include chat names and answers**.

- **ntfy:** install the free ntfy app and subscribe to the topic shown in Settings. Anyone who knows the topic can read the messages, so keep it private.
- **Telegram, with a bot of your own:** in Telegram, create a bot with @BotFather and copy its token. In Settings, press **Link…** and paste the token (it is kept in secure storage). Send the shown code to your bot from your own account within 10 minutes. The bot then confirms the link. **Unlink** removes the token.
- **Telegram commands:** `/status` lists what is running or waiting for you. `/stop`, `/pause` and `/resume` act on a chat of yours (reply to its notification to name it; a bare command works when only one chat is meant). Under an approval you can press **Deny**. **Allowing something from the phone does not exist.**
- **Replies as messages** are off by default. If you turn on **Let replies send messages to chats**, a reply to a notification goes to that chat as your message, and ChatGPT may then run tools on this computer. Anyone who can use your Telegram account could do the same.

### Steps for you

When ChatGPT needs something only you can do (a sign-in, a USB key, a command it must not run), it hands you a **step for you**. It appears in the chat and above the message box with the exact command, the folder and the files it expects. Run it yourself in your own terminal, then press **Mark as done** or **Skip**; ChatGPT is told which. Chat On Steroids never runs or checks the command.

### Chats working at once

**Settings → Workers → Chats working at once** limits how many chats (sub-agents included) work at the same time, from 1 to 10, or **Off**. Messages the app sends by itself (Goal, Loop, an automatic Continue) wait for a free slot. A message you send always goes out.

### Related folders

In a project's **⋯** menu, **Related folders…** adds context folders from your approved folders. ChatGPT is told about them in that project's chats. They never become the working folder and never grant access.

### When a chat has trouble

One row above the message box says what is wrong now, since when, how often the app tried, and each step it took. It turns amber once the app has stopped trying (for example when no browser tab is open for the chat); opening that chat's tab again lets recovery resume.

## Sessions, workers and Astra

**Session history** belongs to the local session, not a particular ChatGPT tab. The browser extension records messages and the actual local tool results so the app and the model can read earlier work.

**Compact & Resume** asks for a handoff, starts a fresh provider conversation and rebinds that same session. Task and worker history move with it. In Settings → Goal & Loop → Continuation prompts, **Handoff prompt** controls what the brief emphasizes; the continuation marker and recovery/provenance framing remain fixed. **Handoff length** (Settings → Browser) sets how much it keeps: **Thorough** (the default, about 10k–30k tokens), **Standard** (4k–10k) or **Short** (2k–6k). Automatic compaction uses configured local estimates and eligible live work; Pro models never auto-compact.

**Workers** keep their conversation when they finish. Send a follow-up to reuse one. The default is two simultaneous workers per family, configurable up to eight. Idle owned tabs can be reused or closed after fresh checks; the durable worker history remains. Drafts, active work and pins are protected.

**Goal** can decide the task is complete and send nothing. **Loop** continues within the brief until disabled. Both support ChatGPT helpers or an optional API backend.

**Astra's finish boundary** can receive queued instructions, plan checkpoints and automatic follow-ups through tools within the same working turn when Session finish is enabled. You can end the turn from the composer. This does not remove provider usage or context limits.

These continuity features do not grant additional quota or access. Do not use new chats, workers, Goal/Loop or compaction to evade a provider restriction. Supervise automated work and stop a restricted workflow instead of asking another chat or tool to continue it.

## Troubleshooting

For the cases that need the log (a start that stops at `window loaded`, calls held for 15 to 20 seconds, a refused `update_plan`) and what to send in an issue, see [Troubleshooting](troubleshooting.md).

- **Missing or stale tools:** refresh the relevant CoS app in ChatGPT. Reloading the Chrome extension is a separate action.
- **Provider usage limit or policy warning:** stop the affected workflow and disable its Goal/Loop automation. Follow the provider's stated reset or support/appeal process. Do not switch accounts, chats, models, plugins or tunnels to evade the restriction. A local retry or reconnection is not evidence that a policy restriction has been lifted. Keep account notices and appeal details private; a GitHub issue cannot resolve an account enforcement decision.
- **`UNKNOWN_TOOL` for a tool that exists, about every second call:** two plugins share one Secure Tunnel ID. OpenAI hands calls round-robin to every client on one ID, so each plugin receives the other's calls. Give Core, Desktop and Plugins each their own tunnel. Setup and the Plugins dialog show a warning under the field while two IDs match.
- **Behind a proxy ("Tunnel-client has not been seen"):** the tunnel uses your system's proxy setting by itself (HTTP, HTTPS or SOCKS5 proxies without a login), and `ALL_PROXY` if you set it. To use a different proxy, or one that needs a login, set `HTTPS_PROXY` (for example `http://user:password@host:port`) before starting CoS; that always wins. In Setup, the connection details then show the route as "via …" instead of "direct". A proxy switched on or off applies from the next reconnect.
- **Tunnel rejects the API key or tunnel ID:** check the saved tunnel ID, the selected setup profile, and that its key has Tunnels Read + Use for that tunnel. Extension pairing does not authenticate the tunnel. If Platform offers no matching ChatGPT workspace, retain the exact error for an access investigation; a different tunnel does not establish account eligibility.
- **ChatGPT blocks a tool for safety:** local permission alone does not prove that ChatGPT accepted or dispatched the call. Inspect the local tool history for the exact request. If no result exists, execution is unconfirmed; do not replay a potentially executed operation or route it through another plugin. Keep the task's progress and report the provider's error, selected Chat/Work surface, and app/extension versions without credentials or private content. A plan label alone does not diagnose a provider refusal.
- **CoS returns `TOOL_DISABLED`:** check Read-only and the named local capability. `CALLER_IDENTITY_REQUIRED` or `WORKER_IDENTITY_LOST` instead concerns exact caller ownership; neither proves that command execution is globally disabled.
- **Extension version mismatch:** the browser extension updates itself once no chat is busy. If it stays on the old build, reload it in `chrome://extensions` (Chrome may have loaded it from another folder), then reload the ChatGPT page.
- **Models missing:** use **Reload ChatGPT models**. The picker reflects availability in your signed-in account.
- **`UNIDENTIFIED_CALLER`:** use that conversation in the paired browser so the extension can prove its request identity. CoS does not guess from the active tab.
- **`COMPACTION_IN_PROGRESS`:** let the source chat finish its handoff. Work continues in the replacement conversation.
- **Linux credential storage unavailable:** unlock GNOME Keyring or KWallet, then restart CoS.
- **A chat will not stop:** **Block** revokes local tools for that exact conversation. It does not claim to cancel the provider's generation.

## Build from source and contribute

## Development

```sh
npm ci
npm run dev
npm run verify
```

Read [AGENTS.md](../AGENTS.md) before changing the app and [CONTRIBUTING.md](../CONTRIBUTING.md) before opening a PR.

## Building

```sh
npm run dist:x64          # Windows x64
npm run dist:arm64        # Windows ARM64
npm run dist:mac:x64      # macOS Intel
npm run dist:mac:arm64    # macOS Apple silicon
npm run dist:linux:x64    # Linux x64
npm run dist:linux:arm64  # Linux ARM64
```

Build on the target OS. The release workflow uses native runners for all six targets, checks the packaged runtimes and assembles the complete artifact set with checksums and corresponding native library sources.

---

[MIT licensed](../LICENSE). Not affiliated with or endorsed by OpenAI. ChatGPT and Codex are OpenAI trademarks.
