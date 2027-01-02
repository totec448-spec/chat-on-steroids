# Draft proposal to the Chat On Steroids maintainer

**Suggested Draft PR title:** Discuss a single consistent snapshot for paged session history

Hi! Thanks for maintaining Chat On Steroids. We worked on a fork starting from upstream v2.1.59, through a local v2.1.65 Windows x64 update. ChatGPT 6.3 Astra assisted with development, troubleshooting, and regression tests.

For this draft I’d like to discuss **one narrow change**: load the summary and its event page from a single consistent read snapshot for closed chats. Reading these separately can give a mixed view if the session changes between reads. On the same machine, the fork’s page load for a chat containing 3,000 messages went from 732 ms to 225 ms. This is a fork-to-fork observation, not an upstream or cross-platform benchmark.

If that direction is useful, I can send it as a focused patch with a regression against your current main. Separate follow-ups, if helpful:

- **Chat identity and reconnect:** preserve confirmed ownership, reject ambiguous joins, reconcile only exact late evidence, and prevent outdated list responses from replacing a newer binding.
- **Worker and MCP reliability:** keep one logical send while recovering acknowledgements; don’t let stale responses reopen finished work. Preserve terminal exit information when ownership resolves late.
- **Durable state:** publish Goal replies only after save, preserve recoverable config/attachments, and retain newly arrived records during repair.
- **Windows desktop:** distinguish observed effects from unknown ones; avoid replay after an uncertain mutation. We observed target-window focus changes despite isolated inputs; background focus is not claimed. A strict native failover test remains open.
- **Project-scoped memory and skills:** retain opt-in, expiry and context barriers; do not expand visibility after corrupt or incomplete records.
- **Renderer:** discard stale search results and avoid repeated sort work while preserving order.

Full fork notes and evidence: [fork release notes and test evidence](https://github.com/umedjonkhudoiberdievvv-art/chat-on-steroids/blob/64b39a63bae4129d4c6656d4bf410eeaf7f5d0f9/docs/release-notes/v2.1.65.md). Focused regressions passed on the newest installer. The live three-worker/one-click Windows tests were on the preceding build, not the newest installer. A real two-chat reconnect on the newest installer is still unverified. These are observations from the fork, not a claim that every bug is present on upstream main.

I’ve kept any security-sensitive details, personal chat data, and private runtime logs out of this public proposal. Would you be open to a small history-snapshot PR first?