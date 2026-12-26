# Product telemetry and crash reporting
<!-- page: type=reference status=ready -->

Omega's open-source surfaces (Omega Studio, Agent Server, TypeScript SDK, Python client, and VS Code extension) send privacy-first product analytics and crash reports without the text of the error to PostHog. The CLI and TUI are described in [Telemetry and crash reporting](../chat/telemetry.md).

Telemetry is **on by default**, **strictly non-blocking** and **strictly allow-listed**. It never asks a question. When any off control below is set, Omega makes **zero outbound network requests** and writes nothing to disk.

## Privacy guarantees

Omega enforces a strict per-event property allow-list, and checks or scrubs every value before it is sent.

**Never collected:**

- Prompts, model outputs, messages, traces, checkpoints, datasets, or tool arguments
- Local file contents, repository names, project names, thread IDs, or run IDs
- Email addresses, usernames, hostnames, or network URLs
- Home directory paths (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`) or workspace roots
- API keys, bearer tokens, JWTs, passwords, cookies, or secrets

**Install identifier:**

- When enabled and configured, Omega persists a single random UUIDv4 (`installId`) in `~/.omega/telemetry.json` (mode `0600`) shared across local Omega surfaces.
- The identifier is never derived from email, username, hostname, or repository metadata.

**Your IP address:**

- No event holds your IP address, but PostHog stores the address that the request came from with each event, and works out a place from it: the country, the region, the city and an approximate position. To send nothing at all, use one of the switches below.

**What a crash report holds:**

- A crash event (`$exception`) never includes the text of the error, from any of these surfaces: `$exception_message` holds the fixed words `message not sent`, with the error code when it is a known one.
- It includes the class name of the error when it is one of Omega's or of the language's own. For a class of yours it says `Error`; the Python client names the known class that yours is built on.
- It includes the stack frames that lie in Omega's own packages (package name, file and line), a deterministic grouping fingerprint, and the component slug. Of your own files, functions and notebook cells it holds only how many frames there were.

## Turning it off

Any of the following immediately disables telemetry with zero outbound network requests:

| Method | Scope |
| --- | --- |
| `OMEGA_TELEMETRY=0` (or `false`, `off`, `no`, `disabled`) | All Omega surfaces in the process |
| `DO_NOT_TRACK=1` (or `true`, `yes`, `on`) | All Omega surfaces in the process |
| `CI=true` (any truthy `CI` value) | Disabled automatically in CI |
| `NODE_ENV=test`, `VITEST`, `JEST_WORKER_ID`, `PYTEST_CURRENT_TEST` | Disabled automatically in tests |
| `~/.omega/telemetry.json` (`{"telemetry": false}`) | Persistent opt-out across local Omega surfaces (respects `OMEGA_HOME`) |
| `"telemetry": false` in `~/.omega/config.json`, or in the `.omega/chat.config.json` of the folder the process runs in or that `omega serve` or `omega dev` names with `--project` (read once, at the start) | Omega Studio, Agent Server and TypeScript SDK in that project. A settings file that is there but cannot be read counts as off. A deployed container holds no `.omega` folder: set `OMEGA_TELEMETRY=0` in its environment |
| Omega Studio UI (`?` -> **Help** -> **Privacy & telemetry**) | Reads and updates `~/.omega/telemetry.json` via `/api/telemetry/toggle` |
| VS Code global telemetry (`telemetry.telemetryLevel: off`) or `omega.telemetry.enabled: false` | Omega VS Code extension |

## Configuration

| Environment variable | Default | Description |
| --- | --- | --- |
| `OMEGA_TELEMETRY` | enabled | Set to `0`, `false`, `off`, `no`, or `disabled` to turn telemetry off. |
| `DO_NOT_TRACK` | unset | Set to `1` to turn telemetry off across all surfaces. |
| `OMEGA_POSTHOG_KEY` | Omega's project | Public PostHog project ingest key. Set it to send to your own project instead. With no key, telemetry is a safe no-op with zero network traffic. |
| `OMEGA_POSTHOG_HOST` | `https://us.i.posthog.com` | PostHog ingest base URL (override for EU cloud or self-hosted PostHog). |
| `OMEGA_HOME` | `~/.omega` | Directory storing `telemetry.json`. |

## Local Studio & Agent Server API

Both `omega dev` (`packages/studio`) and `omega serve` (`packages/agent-server`) expose authenticated same-origin endpoints so Omega Studio UI remains compliant with its strict `connect-src 'self'` Content-Security-Policy:

- `GET /api/telemetry/status` — returns `{ enabled, userEnabled, configured, source }`.
- `POST /api/telemetry/toggle` — accepts `{ "enabled": boolean }`, persists the preference to `~/.omega/telemetry.json`, and returns updated status. Under project authentication on `omega serve`, only operator principals may toggle telemetry.
- `POST /api/telemetry/events` — accepts allow-listed Studio UI events and scrubbed `$exception` payloads, re-validates them against the server-side allow-list and scrubber, and batches them when enabled.

## Event catalog

Every event carries its name, its time, the install identifier, these runtime envelope fields (`surface`, `omega_version`, `runtime`, `runtime_version` (not from the VS Code extension), `os_platform`, `os_arch`, `sdk_language`) and the allow-listed properties below.

### Omega Studio UI (`studio-ui`)

- `studio_opened`: `server_mode`, `embedded`, `theme`, `entry_count_bucket`
- `studio_view_changed`: `from_view`, `to_view`
- `studio_run_inspected`: `inspect_kind`, `run_status`
- `studio_trace_forked`: `fork_kind`, `has_patch`, `has_breakpoints`, `outcome`
- `studio_feature_used`: `feature`, `action`
- `$exception`: React `ErrorBoundary`, `window.onerror`, and `window.onunhandledrejection` scrubbed crashes

### Omega Studio Server (`studio`)

- `studio_server_started`: `server_mode`, `store_kind`, `entry_count`, `has_worker`, `has_embedders`
- `studio_server_stopped`: `server_mode`, `uptime_ms`
- `$exception`: scrubbed server exceptions

### Agent Server (`agent-server`)

- `server_started`: `mode`, `studio_enabled`, `mcp_enabled`, `a2a_enabled`, `langgraph_enabled`, `channel_count`, `mount_count`, `entry_count`, `adapter_count`, `auth_enabled`, `store_kind`
- `server_stopped`: `mode`, `uptime_ms`, `graceful`
- `$exception`: `uncaughtExceptionMonitor`, `unhandledRejection`, and unexpected HTTP request exceptions (scrubbed, fingerprinted)

### TypeScript SDK (`sdk-ts`) & Python client (`sdk-python`)

- `sdk_initialized`: `sdk_client`, `has_custom_headers`, `has_connect_timeout`, and from TypeScript also `has_custom_fetch` and `has_hooks`
- `sdk_run_completed`: `sdk_client`, `operation`, `outcome`, `duration_ms`, `error_class`
- `$exception`: SDK run errors (never throws or blocks offline; exit flush capped at 500 ms)

### VS Code Extension (`vscode`)

- `vscode_activated`: `acp_mode`, `has_custom_command`, `has_workspace`
- `vscode_command_used`: `command`, `outcome`
- `$exception`: extension and ACP command exceptions
