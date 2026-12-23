# TaskOps integration profile

This fork is based on upstream Chat On Steroids and retains the upstream MIT license and copyright notices. Upstream remains an independent remote and is never rewritten.

## Initial worker policy

The TaskOps integration branch sets `multiAgent.globalMaxWorkers` to **4** for new/default configurations. The upstream per-family `maxWorkers` remains **2**. The global setting caps active workers across independent prime families; it does not raise per-family admission, provider quotas, model availability, or ChatGPT usage limits. Do not raise it to evade a provider throttle. Increase only after measured load tests and account-policy review.

The setting is in `src/main/config.ts` as a default. Existing user configuration is preserved by CoS schema/migration behavior: this code change does not rewrite a user's existing `config.json`. Apply the setting through the supported Settings UI or a separately reviewed migration only after inspecting the installed build and backup.

## Terminal limits are separate

The current upstream `WorkspaceTerminals.create` implementation has a hardcoded maximum of **8 simultaneous workspace terminals**. That is not the global worker cap and not the Chat On Steroids connector's retained-terminal/session limit. Raising the worker cap will not fix a retained-session error. Do not raise the terminal maximum or close shells automatically until process ownership, exit state, and MT5/other active workloads can be verified. Prefer PTY reuse, accurate exit cleanup, and explicit idle-terminal review.

## TaskOps integration boundary

TaskOps remains a separate repository and owns planning, priorities, project memory, approval policy, evidence, and cross-project verification. CoS owns local execution, agents, PTYs, browser/desktop permissions, and MCP lifecycle.

The first integration stage is read-only through CoS's optional Local Control API. Keep the API bound to loopback; retrieve its random bearer token from CoS's protected user-data folder; never commit the token or endpoint file. The API is disabled by default. Expose only GET routes to TaskOps initially: `/v1/health`, `/v1/status`, `/v1/sessions`, `/v1/sessions/{id}`, `/v1/agents`, and `/v1/log`. Do not enable send/action routes or expose the API through a public tunnel.

TaskOps should poll with bounded timeouts and response sizes, cache a timestamped snapshot, and display UNKNOWN when the endpoint is unavailable. It must not infer a stopped worker from a missing response. Mutating controls, terminal creation/closure, worker spawn/stop, and recovery remain out of scope until a separately reviewed authenticated action contract exists.

## Verification required before installation

1. Compare the installed CoS version and source commit with this branch.
2. Back up the existing user config and confirm schema support before changing it.
3. Run upstream CI/typecheck/tests and Windows packaging.
4. Confirm new installs default to global cap 4, per-family cap stays 2, and existing configs retain their explicit values.
5. Confirm workspace terminal cap remains unchanged and active PTYs survive application reload/upgrade.
6. Validate the loopback API token, unauthorized 401, authorized read-only GETs, and refusal of non-GET methods.
7. Integrate the TaskOps read-only adapter only after the PC terminal pool is healthy.

No usage quota bypass, account switching, provider-rate-limit evasion, or upstream repository mutation is intended.