# Support

Chat On Steroids is a beta maintained by one person. This page says what you can expect, so you know where a question or a bug report should go. For how to send a change yourself, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Which versions get fixes

Only the **latest stable release**. A fix is merged to `main` and ships with the next release; there are no fixes for older versions. Update first (Settings → Activity) and check that the problem is still there. A report for an older version is asked to retry on the newest one.

Canary builds (the `canary` prerelease) are test builds of `main`. They have no release notes and no support. A problem on a canary is accepted only when it also happens on the latest stable release. See [Canary builds](CONTRIBUTING.md#canary-builds).

Security problems go through GitHub's private reporting instead of a public issue. If you can reproduce the problem safely on the latest stable release, include that result; if retesting is not safe, report it anyway. See [SECURITY.md](SECURITY.md).

## Locally modified builds and forks

You may change the code: the project is [MIT licensed](LICENSE). The maintainer cannot debug a patch, but a question about how the app works around it is welcome.

- **Reproduce on an unmodified official release first.** With a patch in the way, nobody can tell whether a problem comes from the patch or from the app. A report that only happens with your patch is not something the project can fix.
- **If you report from a modified build anyway, say so.** Name the files your patch touches and link the exact diff (a fork, a branch or a commit link). It saves a round of questions.
- **The official updater does not protect a modified install.** It compares version numbers only and does not look at the files you have installed. When a newer release comes, the installer is expected to replace the installed application files, so local edits to an installed build should be expected to be lost. Settings, chats and recordings stay in the user data folder.
- **To keep a patch across releases**, keep it in a fork and start from a release tag. Moving the patch onto each new release is your own work, and the project has no guide for it; [Development](docs/setup.md#development) covers building from source. A small change that helps everyone is better sent as a pull request, so nobody has to carry it.

Security fixes in a fork have to be taken from this repository by the fork itself.

## How to file a useful bug

Use the bug form (Issues, New issue). It asks for:

1. **The exact app version**, for example `2.1.32`. It is shown in Settings → Activity and in the browser extension popup. "latest" is not enough. A report without a version is closed until one is added.
2. **Operating system, version and architecture** (x64 or ARM64), and whether the Chrome extension was connected and whether its version matches the app.
3. **What happened, what you expected, and the steps** to make it happen again. How often it happens and a screenshot are optional but often save a question.
4. **The diagnostics report.** In the app, open Activity and click Diagnostics report, then attach the saved file. Names, folders, chat titles, tasks, email addresses and keys are replaced in it; read it before you attach it. If the app does not open at all, attach `app.log` from the app's data folder instead. Unlike the report, `app.log` is not scrubbed: only some key and token formats are masked, so short tokens, AWS access keys, folder names you approved and other names are written as they are. Read it and remove secrets, folder names, paths and other personal details before you attach it.
   - macOS: `~/Library/Application Support/chat-on-steroids`
   - Windows: `%APPDATA%\chat-on-steroids`
   - Linux: `~/.config/chat-on-steroids`, or `$XDG_CONFIG_HOME/chat-on-steroids` when `XDG_CONFIG_HOME` is set

A report without the version, the check on the latest release or the diagnostics report is closed with a note saying what is missing, and reopens by itself once you edit it in. Do not post live keys, tunnel tokens, connector links, chat text or account details anywhere in an issue.

### Reading the log

Whenever the app decides something on its own (waits, refuses, skips or retries), it writes one log line saying which and why. The diagnostics report ends with the newest part of `app.log`, so a report can answer "why didn't it..." without guessing. In the app, the row above the message box gives the same story for a stuck chat: what is wrong, since when, how often the app tried and each step it took. It turns amber once the app has stopped trying, for example when no browser tab is open for that chat; opening the tab again lets recovery resume. [Recovery inventory](docs/recovery-inventory.md) lists each repair, when it starts and its clock. Common error names (`TOOL_DISABLED`, `UNKNOWN_TOOL`, `UNIDENTIFIED_CALLER`) are explained under [Troubleshooting](docs/setup.md#troubleshooting).

## What to expect

- One person reads the issues, so there is no guaranteed response time and no service level. There is no bug bounty.
- A report that waits for details gets one reminder after 7 days of silence and is closed 3 days after that. Reply or reopen with the details at any time.
- Issues are closed when the fix is merged to `main`; the fix then ships with the next release.
- New features come as pull requests, not issues ([CONTRIBUTING.md](CONTRIBUTING.md#new-features)).
- The app cannot resolve a provider's account decisions (usage limits, policy warnings, restrictions). A GitHub issue cannot either; use the provider's own support or appeal process.
