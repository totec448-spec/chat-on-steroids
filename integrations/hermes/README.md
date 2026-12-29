# Hermes Agent provider (experimental draft)

This optional, text-only integration uses the existing CoS Local control API. It does not
replace native Codex, run browser automation, open a listener or alter the CoS app.

## Try with an isolated Hermes profile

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

## Current limits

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

## Synthetic checks

With Python 3.11+ from this directory:

```sh
python -m unittest -v test_client
```

Tests use isolated files, synthetic recorded events and a loopback HTTP fixture. The SDK
registration shape is checked with stubs; live Hermes CLI/Desktop behavior and the installed
CoS browser flow need a separate opted-in smoke test before the draft is ready for review.
