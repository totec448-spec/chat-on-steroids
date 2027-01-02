# TaskOps integration profile

This branch is based on upstream Chat On Steroids main commit f613c75326609b5a125849d43784aead5259a548. It retains the upstream MIT license and copyright notices. Upstream main is not modified.

## Initial worker policy

Fresh installations default to a global worker admission cap of **4** across independent prime families. The per-family maxWorkers default remains **2**. The legacy migration default remains **0**, so an existing config that predates the global cap is not silently widened. The user can explicitly opt into the global cap through Settings.

This is an admission ceiling, not additional model quota, provider capacity, or permission to evade rate limits. If ChatGPT or another provider throttles requests, reduce concurrency and respect the provider's limits.

## Terminal limits are separate

The upstream WorkspaceTerminals.create implementation currently rejects a ninth simultaneous workspace PTY (hardcoded maximum 8). This is separate from global worker concurrency, per-family concurrency, and the connector's retained-terminal/session ceiling. Raising globalMaxWorkers will not fix a retained-session error. Do not increase the PTY maximum or terminate processes automatically until terminal ownership, exit state and active workloads have been verified on the actual PC.

## TaskOps integration boundary

TaskOps remains a separate repository and owns planning, priorities, project memory, approvals, evidence and reporting. CoS owns local execution, agents, PTYs, browser/desktop permissions and MCP lifecycle.

The first integration stage is read-only through CoS's optional Local Control API. It binds to 127.0.0.1, uses a random per-launch bearer token stored in the CoS user-data folder, and is disabled by default. TaskOps should initially call only GET /v1/health, GET /v1/status and GET /v1/agents. Keep Allow actions disabled. Never commit the token or endpoint file, expose the API through a public tunnel, or send POST actions from TaskOps.

## Verification required before installation

1. Verify the installed CoS executable, version, source commit, process path and current configuration.
2. Back up the user's config before applying any setting.
3. Run upstream typecheck, unit tests and Windows packaging on this branch.
4. Verify fresh config defaults globalMaxWorkers to 4, maxWorkers stays 2, and legacy configs missing the field retain 0.
5. Verify workspace terminal maximum remains unchanged and active PTYs survive upgrade/restart.
6. Verify loopback binding, bearer authentication, unauthorized 401, the three allowed GET routes and refusal of action routes.
7. Install side-by-side first and demonstrate rollback before replacing the installed application.

No account switching, quota bypass, provider-rate-limit evasion, or upstream repository mutation is intended.
