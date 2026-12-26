# Managed settings and permission profiles
<!-- page: type=reference status=ready applies-to=cli,chat -->

Enterprise administrators can enforce organization-wide security boundaries across `omega chat`, `omega login`, hooks, tools, MCP servers, models, and sandboxes using a read-only managed settings file. Managed settings always take precedence over user config, project config, and CLI flags.

<!-- glance -->
- **Commands:** `omega chat --permission-profile <name>`, `/permission-profile list|show|use <name>`, `omega chat --sandbox-network <mode>`
- **Evidence:** unit and integration tests verify every managed key, lock, and profile transition
- **Run it:** `pnpm --filter @omega/cli exec vitest run src/chat/managed-settings-and-profiles.test.ts`
<!-- /glance -->

## When to use

- Lock down `full-access` (bypass) or `auto-edit` modes across engineering workstations.
- Restrict which model providers, login methods, organizations, models, MCP servers, or lifecycle hooks developers can use.
- Enforce Linux Landlock or macOS Seatbelt shell confinement and chat network policies (`off`/`none`, `allowlist`/`egress`, `full`).
- Publish reusable named permission profiles selectable at launch or inside a chat session.

## Managed settings file locations

Omega always loads the OS system managed settings file first; user environment variables cannot disable or weaken it. If a present system managed settings file is unreadable or malformed, Omega fails closed and refuses launch.

| Platform / overlay | Path |
| --- | --- |
| Linux (system) | `/etc/omega/managed-settings.json` |
| macOS (system) | `/Library/Application Support/Omega/managed-settings.json` |
| Windows (system) | `%ProgramData%\Omega\managed-settings.json` |
| Additive root-owned admin overlay (POSIX `uid=0`, non-group/world-writable only) | `$OMEGA_MANAGED_SETTINGS_PATH` |

User config (`~/.omega/config.json`), project config (`.omega/chat.config.json`), user environment variables, and CLI flags cannot weaken or override any restriction defined in the system `managed-settings.json`.

The rules about models and sign-ins (`models` and `auth`) also hold for a chat that is running. When they are changed and no longer allow its model, the next message is not sent, and the chat names the rule. Choose a permitted model with `/model` and send the message again. While the file cannot be read, a running chat keeps the rules it read last and says so; a new chat does not start.

## Managed settings reference

Every supported top-level key in `managed-settings.json`:

| Key | Type | Effect |
| --- | --- | --- |
| `disableHooks` | `boolean` | When `true`, disables all lifecycle hooks (workspace and managed). |
| `allowManagedHooksOnly` | `boolean` | When `true`, ignores `.omega/hooks.json` in repositories and runs only hooks defined under managed `hooks`. |
| `hooks` | `object` | Declarative lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `FileChanged`, `Stop`, `Notification`, `WorktreeCreate`) that run in every folder, also in one that is not trusted, ahead of the hooks of a project. When a project's hook changes a step before a tool runs, these look at it once more, as it will run. Write absolute paths: in a trusted folder a relative one means a file of the project; in one that is not trusted they start in the folder of `managed-settings.json`, and without the folders of `PATH` that lie in the project. An event or a field that Omega does not know is left out and named in a warning; the rest runs. A hook that cannot be started, or takes too long, lets the step go on, and a warning says so. |
| `tools.deny` | `string[]` | Glob patterns (`toolName` or `toolName:commandPrefix`) unconditionally denied before any mode or approval rule, including `full-access`. A pattern for `shell` or `terminal_exec` holds for both, in `tools.ask` too. It is compared with the whole command line and with every command in it: `shell:npm publish*` covers `npm publish` behind `&&`, `;` or `|`, in `$( )` and in a script given to `bash -c`. A variable that the line does not set counts with the value the command gets, and as empty. The command of a [`/schedule when`](background-tasks.md#schedule-a-prompt) is compared too, when the schedule is made and before each run. To cover every line that has these words in it as written, whichever tool or program gets them, write `*npm publish*`. With a blank before the star, `shell:rm *` covers `rm` but not `rmdir`. A line that Omega cannot read to its end is refused where a pattern names a command, and asked about under `tools.ask`. |
| `tools.ask` | `string[]` | Glob patterns that always require interactive approval (never auto-approved by `full-access`, `auto-edit`, or saved rules). |
| `tools.allow` | `string[]` | Accepted, but approves nothing, here or in a permission profile: a call that matches is still [decided like any other](approvals-and-safety.md#what-asks-and-in-what-order). Of the three lists, only `tools.deny` and `tools.ask` change what happens to a call. |
| `mcp.allowlist` | `string[]` | Glob patterns of permitted MCP server names. When set, any non-matching server is blocked before spawning or connecting. |
| `mcp.denylist` | `string[]` | Glob patterns of forbidden MCP server names (takes precedence over `mcp.allowlist`). |
| `mcp.allowedTransports` | `("stdio" \| "http" \| "sse")[]` | Restricts permitted MCP transport types (for example, `["http"]` blocks local `stdio` MCP servers). |
| `mcp.allowManagedOnly` | `boolean` | When `true`, ignores user and project MCP servers and allows only `mcp.servers`. |
| `mcp.servers` | `object[]` | Managed MCP server definitions enforced by the organization. |
| `mcp.pinSurface` | `boolean` | When `true`, a tool or prompt that any MCP server changes is held back until the user accepts it, also for servers and plugins set up before this version, and no tool is offered while the record of accepted tools cannot be verified. |
| `auth.forceLoginMethod` | `"api-key" \| "oauth-browser" \| "oauth-device" \| "gateway" \| "custom"` | Requires a single login method across `omega login`, `/login`, chat startup, changes of model in a chat, and commands such as `omega run`. |
| `auth.allowedLoginMethods` (alias `auth.allowedMethods`) | `string[]` | Allowlist of permitted login methods, enforced in the same places. It goes by the credential Omega uses: `api-key` is a key, saved or in the environment (also for Bedrock, Vertex AI and Cohere), `oauth-browser` and `oauth-device` a saved sign-in, `gateway` a gateway login, the gateway's key, or any server given by its address (`OMEGA_MODEL_BASE_URL`, `--base-url`), even when that is the address of a provider, and `custom` a local server or a provider you defined. When the list permits `api-key` but not the saved ChatGPT sign-in, and an API key is set in the environment, Omega uses the key and says so. |
| `auth.forceOrgId` | `string` | Requires a specific organization ID (`--org` or `OMEGA_ORG_ID`). |
| `auth.allowedOrgIds` (alias `auth.allowedOrgs`) | `string[]` | Allowlist of permitted organization IDs. |
| `auth.allowedProviders` | `string[]` | Allowlist of permitted provider/backend IDs (for example `["future-agi", "anthropic"]`), enforced in the same places. `future-agi` is the Future AGI gateway; `gateway` is that and any other server given by its address. When only `AGENTCC_API_KEY` answers for a provider, because it has no key of its own, the list has to name one of these two, not that provider. It holds for Future AGI also when no `--backend` names it: for the saved login, for its address in `OMEGA_MODEL_BASE_URL`, and for `AGENTCC_API_KEY`. It does not hold for another server that only `OMEGA_MODEL_BASE_URL` names, without `--backend`; to forbid that one, use `auth.allowedLoginMethods`. When the sign-in rules do not permit that login, `omega chat` uses what it would use without it, such as another saved provider, and a line says which one and that its vendor bills you. With nothing else that is permitted, it does not start. `omega doctor --online` and `omega provider check --live` still list a provider's models. This list is for the commands with which a person asks a model, such as `omega chat`, `omega run` and `omega agents`. The servers `omega serve`, `omega dev` and `omega studio` do not go by it: there you limit the providers by the keys you give the server. They use the keys in the server's environment, those that the project's manifest sets or reads from a `.env` file, a key that somebody types into Studio's page until it stops, and the machine's AWS profile for Amazon Bedrock. They use no sign-in or key that a person saved with `omega login`. They print one line on stderr when they start and it does not name a provider of the project. |
| `models.allowlist` | `string[]` | Glob patterns of allowed model IDs, enforced by chat (startup, `/model`, `/getstarted use`), by the local-server choice in `omega setup`, and by the commands that call a model themselves, such as `omega run`, `omega society run`, `omega mcp serve`, `omega web`, `omega eval`, `omega code-worker` and `omega acp`. A refused command exits with code 2 and sends nothing; `omega acp` answers the prompt with the refusal. A pattern matches the ID alone (`claude-*`) or with its provider: `google/*` and `google:*` cover every Google model. An allowlist names a provider by its own ID, the one `omega provider list` shows. One of Omega's own short names (`sonnet`) may stand on the list for the ID it means, but not a name that is a model of its own (`gpt-5`, for which Omega sends `gpt-5.5`); a short name that a project or a person defines does not count. Claude Code can read a short name as another model than Omega, so where a rule is about particular Claude models Omega starts it on the full ID that Omega's own short name stands for (`claude-sonnet-5-5` for `sonnet`), or on the model that `ANTHROPIC_DEFAULT_SONNET_MODEL` sets for it, if the rules permit that one. An ID on this list does not permit `sonnet` there; `sonnet` itself and `claude-code:*` do. In an allowlist, a slash and a colon differ. With a slash, a pattern is about the model ID, wherever the model runs: `openai/*` also permits `openai/gpt-5` on OpenRouter. With a colon, it permits only at the provider it names: `openai:*` permits OpenAI's own service, and `openrouter:*` permits every model on OpenRouter. |
| `models.denylist` | `string[]` | Glob patterns of blocked model IDs, written the same way (takes precedence over `models.allowlist`). A denylist pattern can also use another of the provider's names: `gemini:*` blocks what `google:*` blocks. A pattern for a provider also holds for requests that reach its address under another name, such as `gateway` with `OMEGA_MODEL_BASE_URL`. `models.allowlist` names models: a pattern such as `openai/*` also permits them at Future AGI's address, so forbid that with `auth.allowedProviders`. A pattern counts for the name typed and for the ID it means. With Claude Code a pattern with a short name written out (`sonnet`, `sonnet*`, `anthropic/sonnet`) blocks every Claude model of that family, such as `claude-sonnet-4-6`; a broader one (`s*`) blocks the short name alone. For `best`, `default` and `opusplan` Claude Code picks the model itself, so a pattern about Anthropic's models also blocks these three names there. A start for which nobody typed a model goes on with a permitted one, and a line names it. A pattern for a Claude model counts there for its Bedrock and Vertex AI IDs too (`us.anthropic.claude-opus-5-6-v1:0`). `openai:*` covers OpenAI's models on OpenAI, on OpenRouter, through a gateway and on any other provider that can pass a request on to OpenAI; the refusal names the rule. It does not cover a model that the provider runs itself, such as `openai/gpt-oss-120b` on Groq: `groq:*`, `*gpt-oss*` or `openai/*` does. |
| `models.defaultModel` | `string` | Default model policy hint for managed sessions. |
| `modes.disableBypassMode` (alias `modes.disableFullAccessMode`) | `boolean` | Blocks `full-access` mode at launch (`--full-access`, `--yolo`, `--dangerously-allow-all-tools`), via `/permission-profile`, and in the approval gate. |
| `modes.disableAutoMode` (alias `modes.disableAutoEditMode`) | `boolean` | Blocks `auto-edit` mode at launch, via `/permission-profile`, and in the approval gate. |
| `modes.allowedModes` | `("default" \| "auto-edit" \| "plan" \| "full-access")[]` | Explicit allowlist of permitted chat permission modes. |
| `modes.defaultMode` | `string` | Default permission mode when no override is requested. |
| `modes.defaultProfile` / `defaultPermissionProfile` | `string` | Default named permission profile applied at chat startup. |
| `sandbox.confineShell` | `"auto" \| "required" \| "off"` | Enforces shell write confinement mode (`required` refuses unconfined commands). |
| `sandbox.network` | `"full" \| "egress" \| "none"` | Enforces chat shell network policy (`off`/`none`, `allowlist`/`egress`, or `full`). |
| `sandbox.egressAllowlist` | `string[]` | Allowed hostnames, wildcards, or CIDRs when `sandbox.network` is `egress`. |
| `permissionProfiles` | `Record<string, object>` | Named reusable permission profiles (`mode`, `description`, `sandboxNetwork`, `egressAllowlist`, `tools`) that override user/project profiles of the same name. |
| `telemetry.enabled` | `boolean` | When `false`, disables CLI/TUI product analytics and crash reporting across the host, even for users who ran `omega telemetry on`. `true` changes nothing: telemetry is on by default, and a user's own off control still wins. |
| `telemetry.posthogHost` | `string` | Self-hosted PostHog ingestion host override. |

A rule about the text of a command holds for the lines Omega runs, as they are before they run. It does not hold for what a line gets only while it runs, from a pipe, a file or the output of a command, or cuts out of a variable, nor for what a script, a Makefile or another program starts in its turn. To keep something from happening at all, take its credential away from the commands of a chat (leave it out of `OMEGA_CHAT_SECRET_ENV`), or limit what every command can do with the sandbox: `sandbox.network` with `none`, or with `egress` and `sandbox.egressAllowlist`, and `sandbox.confineShell` with `required`.

## Example `managed-settings.json`

<!-- include: examples/docs/chat/ch2/config/managed-settings.json -->
```json
{
  "allowManagedHooksOnly": true,
  "tools": {
    "deny": ["shell:*curl*", "shell:*wget*", "terminal_exec:*curl*", "terminal_exec:*wget*"],
    "ask": ["web_fetch"]
  },
  "mcp": {
    "allowlist": ["corp-*"],
    "allowedTransports": ["http"]
  },
  "auth": {
    "allowedLoginMethods": ["gateway", "oauth-browser"],
    "allowedProviders": ["future-agi", "anthropic"],
    "allowedOrgIds": ["org-acme"]
  },
  "models": {
    "allowlist": ["anthropic:claude-sonnet-4-6"],
    "denylist": ["openai:gpt-6-luna"]
  },
  "modes": {
    "disableBypassMode": true,
    "allowedModes": ["default", "plan", "auto-edit"]
  },
  "sandbox": {
    "confineShell": "required",
    "network": "egress",
    "egressAllowlist": ["api.anthropic.com", "github.com"]
  },
  "permissionProfiles": {
    "corp-review": {
      "description": "Read-only code review with network disabled",
      "mode": "plan",
      "sandboxNetwork": "none",
      "tools": { "deny": ["shell", "terminal_exec"] }
    }
  },
  "telemetry": {
    "enabled": false
  }
}
```

## Reusable named permission profiles

Permission profiles bundle a permission mode (`default`, `auto-edit`, `plan`, or `full-access`), optional tool rules, and optional sandbox network settings under a reusable name.

Resolution precedence (highest first):

1. Managed profiles in `managed-settings.json` (`permissionProfiles`)
2. Project profiles in `<workspace>/.omega/permission-profiles.json`
3. User profiles in `~/.omega/permission-profiles.json`
4. Built-in profiles: `readonly`, `safe-dev`, `auto-edit`, `ci-strict`, `full-access`

Select a profile at launch or switch mid-session:

<!-- verified-by: packages/cli/src/chat/managed-settings-and-profiles.test.ts -->
```bash
omega chat --permission-profile corp-review
omega chat --sandbox-network allowlist --sandbox-egress-allowlist api.github.com,registry.npmjs.org
```

The network rule of a managed profile, of a project profile, and of a profile that managed settings choose while you name none holds whatever these two options ask for. The options can only make it stricter: of the hosts you type, those count that the profile's list admits, by the same name or by one of its `*.` wildcards. Where the list admits none of them, the whole list is used. A profile with hosts in `egressAllowlist` counts as an allowlist rule, also where its `sandboxNetwork` is missing or `full`. One line on stderr names the rule that is used and where it comes from.

Inside chat:

- `/permission-profile list` — list available profiles and whether managed locks permit each mode.
- `/permission-profile show <name>` — inspect mode, tool rules, and sandbox network policy.
- `/permission-profile use <name>` — switch active profile immediately (refused if blocked by managed mode locks).

## Related pages

- [Sandbox and safety](sandbox-and-safety.md)
- [Approvals and safety](approvals-and-safety.md)
- [Telemetry and crash reporting](telemetry.md)
