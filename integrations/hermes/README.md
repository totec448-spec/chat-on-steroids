# Hermes integrations (experimental)

These are independent, opt-in paths. Neither installs automatically.

## Run Hermes from CoS via Plugins

Use this path to delegate to the real Hermes agent loop. The Hermes gateway selects its own
model and controls its tools, MCP connections, skills, memory, subagents, approvals and
background work. Availability depends on the profile, API platform, provider and policies.
This does not give Instant native Hermes function calls. A task can consume multiple model
calls and incur separate charges. Do not route a gateway back through the outbound CoS
provider or expose this bridge to itself. Use a dedicated Hermes profile and connector.

1. Start a local authenticated Hermes Gateway with the API server enabled on IPv4 loopback
   (default port 8642). Require the [Hermes runs API](https://github.com/NousResearch/hermes-agent/blob/main/gateway/platforms/api_server_runs.py)
   with session history, idempotency, status output, steer and stop. Configure the profile's
   permitted tools and review which actions it can perform without an interactive prompt.
2. In a separate Python 3.11+ virtual environment install the tested MCP SDK with
   `python -m pip install mcp==1.29.0`. In [CoS Plugins](../../docs/plugins.md) add a custom
   executable. Use that environment's absolute Python executable and one argument, the
   absolute path to hermes_gateway.py. Set COS_HERMES_KEY to the dedicated gateway's
   API_SERVER_KEY (16–512 printable non-space ASCII characters) in secure environment
   settings. Set COS_HERMES_PORT if needed. Never put the key in arguments or messages.
3. Review tool permissions and refresh the Plugins connector. Only enable this for trusted
   users. Starting a task delegates the profile's authority. CoS permissions on the bridge
   do not mediate each nested Hermes action. Prompts go to Hermes and its configured
   services. Returned text goes to the calling chat. Review sensitive output locally first.

Call hermes_start with a prompt and a new lowercase UUIDv4 request_id. Keep the same ID
only for an identical request if delivery is uncertain, checking Hermes first. Treat the
returned task handle as sensitive. Anyone with it and connector access can inspect or
control that run. Handles survive plugin restart with the same port and key while Hermes
retains the run. Use hermes_status with optional wait_seconds (0–10) and follow next_offset
until null. A pending approval requires human action in Hermes. No approval tool is exposed.
Use hermes_steer during execution or hermes_stop and verify the resulting status.
For a follow-up, pass the completed handle as previous_task to hermes_start with a fresh ID.
Serialize follow-ups to the same session. Hermes loads its own history so supported detached
task wake-ups remain under its control. There is no push into an idle ChatGPT tab, service
autostart, or scheduler here. Disconnecting the connector does not cancel gateway tasks.

Run `python -B -m unittest test_gateway` in this directory. This tests real MCP stdio
against a synthetic HTTP server. For live validation use an isolated test profile, request
a harmless read-only skill, check the same session recalls a unique marker, then verify
steering, cancellation and approval handling in the gateway before enabling broader tools.

## Optional Hermes model provider (outbound)

This optional, text-only integration uses the existing CoS Local control API. It does not
replace native Codex, run browser automation, open a listener or change CoS defaults.

### Try with an isolated Hermes profile

- Use a Hermes version supporting the v1.1 Python provider SDK and a CoS version publishing
  `/v1/models`, `/v1/inputs`, and session events. Hermes and CoS run on the same computer.
- Review the trust boundary in [CoS setup](../../docs/setup.md#local-control-api). Only install
  this adapter in a trusted profile where in-process third-party provider plugins are already
  permitted. It does not work in host-isolated plugin mode. Do not alter managed restrictions.
- In that isolated profile's Hermes home, copy the **cos_provider** directory to
  `plugins/model-providers/cos` (do not overwrite an existing plugin). Set `COS_CONTROL_DIR`
  only if CoS uses a different user-data directory; it must name its local control-api folder.
- Enable Local control API and explicitly enable Allow actions in CoS. Refresh its model picker.
- Run `hermes model` in the same Hermes profile. Select **Chat On Steroids (delegated text)**,
  then an offered `cos/<model>/<effort>` entry. The effort is fixed by that entry; change the
  selected entry to change effort. Select a different provider for auxiliary work and remove
  automatic fallback for this experimental route in the test profile.

The adapter only sends when selected. The token is read from the local CoS descriptor folder
and is never imported into Hermes auth or printed; requests target IPv4 loopback without
proxies or redirects. The app owns permission, selected model, tool execution and delivery.

### Current limits

This is the first interface slice, not a live-validated full Hermes integration. One fresh,
ordinary CoS chat is opened for each delegated text request. Prior text messages are compiled
as role-labelled data (at most 64,000 UTF-16 units; this is an input transport limit, not a
provider context guarantee). No attachments, images, Hermes function-call replay, native
system role transport, persistent remote chat mapping, token deltas or reasoning trace are
claimed. The adapter polls the recorded events with a deadline and returns only a completed
turn attributed to its own confirmed input. CoS projects/redacts event text and caps messages
at 4,000 characters by default. For a clipped final the adapter requests the same revision
with expandFinal=1 (requires the accompanying CoS change, up to 256,000 UTF-16 units).
A changed revision, an older server rejecting expansion or persistent truncation fails the call.
Required Hermes tool calls are refused. Optional tool schemas are not forwarded.

An unconfirmed admission, blocking provider error, foreign turn, unavailable model, changed
listener or expired wait requires a human check. The adapter never repeats a POST or chooses
a fallback model. Cancellation or deadline expiry requests Stop only for an explicitly bound, running turn; it
does not prove the browser stopped, and an opening chat may need to be stopped in CoS.
No provider usage estimates or additional allowances are asserted.

### Synthetic checks

With Python 3.11+ from this directory:

```sh
python -m unittest -v test_client
```

Tests use isolated files, synthetic recorded events and a loopback HTTP fixture. The SDK
registration shape is checked with stubs; live Hermes CLI/Desktop behavior and the installed
CoS browser flow need a separate opted-in smoke test before the draft is ready for review.
