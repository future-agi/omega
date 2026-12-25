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

Omega always loads the OS system managed settings file first; user environment variables cannot disable or weaken it. If a present system managed settings file is unreadable or malformed, Omega fails closed and refuses launch. On Linux and macOS the same holds when a folder, a pipe or anything else that is no file and that root owns stands in its place. The message names the path. An administrator then puts the settings file there, or removes what stands there if no managed settings are wanted. To take the file away in a container, mount `/dev/null` over it: Omega then applies no managed settings, and telemetry stays off. Container tools often make an empty folder when the file to mount is missing: check the mount first. A folder or a pipe that another user owns locks nothing; telemetry stays off while it is there.

| Platform / overlay | Path |
| --- | --- |
| Linux (system) | `/etc/omega/managed-settings.json` |
| macOS (system) | `/Library/Application Support/Omega/managed-settings.json` |
| Windows (system) | `%ProgramData%\Omega\managed-settings.json` |
| Additive root-owned admin overlay (POSIX `uid=0`, non-group/world-writable only) | `$OMEGA_MANAGED_SETTINGS_PATH` |

User config (`~/.omega/config.json`), project config (`.omega/chat.config.json`), user environment variables, and CLI flags cannot weaken or override any restriction defined in the system `managed-settings.json`.

## Managed settings reference

Every supported top-level key in `managed-settings.json`. A key that is not in this table, or that has a value of another type, is not in force. A chat then starts with the other settings and says so in one line for each such key, and `omega doctor` lists them with the file they are in. A list with items Omega does not know gets a line too, and its other items stay in force.

| Key | Type | Effect |
| --- | --- | --- |
| `disableHooks` | `boolean` | When `true`, disables all lifecycle hooks (workspace and managed). |
| `allowManagedHooksOnly` | `boolean` | When `true`, ignores `.omega/hooks.json` in repositories and runs only hooks defined under managed `hooks`. |
| `hooks` | `object` | Declarative lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `FileChanged`, `Stop`, `Notification`) merged ahead of workspace hooks with highest precedence. |
| `tools.deny` | `string[]` | Glob patterns (`toolName` or `toolName:commandPrefix`) unconditionally denied before any mode or approval rule, including `full-access`. |
| `tools.ask` | `string[]` | Glob patterns that always require interactive approval (never auto-approved by `full-access`, `auto-edit`, or saved rules). |
| `tools.allow` | `string[]` | Glob patterns (`toolName` or `toolName:command`) that skip the approval card for ordinary calls in a trusted directory. See [What `tools.allow` covers](#what-toolsallow-covers). It never bypasses `tools.deny`, `tools.ask`, plan mode or the sandbox denylist, and an overlay cannot add one to a system file. |
| `mcp.allowlist` | `string[]` | Glob patterns of permitted MCP server names. When set, any non-matching server is blocked before spawning or connecting. |
| `mcp.denylist` | `string[]` | Glob patterns of forbidden MCP server names (takes precedence over `mcp.allowlist`). |
| `mcp.allowedTransports` | `("stdio" \| "http" \| "sse")[]` | Restricts permitted MCP transport types (for example, `["http"]` blocks local `stdio` MCP servers). |
| `mcp.allowManagedOnly` | `boolean` | When `true`, ignores user and project MCP servers and allows only `mcp.servers`. |
| `mcp.servers` | `object[]` | Managed MCP server definitions enforced by the organization. |
| `mcp.pinSurface` | `boolean` | When `true`, a tool or prompt that any MCP server changes is held back until the user accepts it, also for servers and plugins set up before this version, and no tool is offered while the record of accepted tools cannot be verified. |
| `auth.forceLoginMethod` | `"api-key" \| "oauth-browser" \| "oauth-device" \| "gateway" \| "custom"` | Requires a single login method across `omega login`, `/login`, chat startup and every command that takes a provider, such as `omega run`. |
| `auth.allowedLoginMethods` (alias `auth.allowedMethods`) | `string[]` | Allowlist of permitted login methods, enforced in the same places. It goes by the credential Omega uses: `api-key` is a key, saved or in the environment (also for Bedrock, Vertex AI and Cohere), `oauth-browser` and `oauth-device` a saved sign-in, `gateway` a gateway login, the gateway's key, or any server given by its address (`OMEGA_MODEL_BASE_URL`, `--base-url`), even when that is the address of a provider, and `custom` a local server or a provider you defined. When the list permits `api-key` but not the saved ChatGPT sign-in, and an API key is set in the environment, Omega uses the key and says so. |
| `auth.forceOrgId` | `string` | Requires a specific organization ID (`--org` or `OMEGA_ORG_ID`). |
| `auth.allowedOrgIds` (alias `auth.allowedOrgs`) | `string[]` | Allowlist of permitted organization IDs. |
| `auth.allowedProviders` | `string[]` | Allowlist of permitted provider/backend IDs (for example `["future-agi", "anthropic"]`), enforced in the same places. `future-agi` is the Future AGI gateway; `gateway` is that and any other server given by its address. Both also cover `AGENTCC_API_KEY`, which answers for a provider that has no key of its own. A gateway login that you did not name with `--backend` is not held against it. `omega doctor --online` still lists a provider's models, and `omega provider check --live` goes by this list but not by the login method or the organization. |
| `models.allowlist` | `string[]` | Glob patterns of allowed model IDs, enforced by chat (startup, `/model`, `/getstarted use`), by the local-server choice in `omega setup`, by the commands that call a model themselves, such as `omega run`, `omega society run`, `omega mcp serve`, `omega web`, `omega eval` and `omega code-worker`, and by the servers `omega serve`, `omega dev`, `omega studio` and `omega acp`. A refused command exits with code 2 and sends nothing. A server reads the file again for each run: a refused run fails with the same message and sends nothing, also when the server started before the rule was written. `omega serve`, `omega dev` and `omega studio` also print a line for each refused model the project registers, when they start and after each reload, and keep running; they show at most five and then the number of the others. The servers check the models of the app an entry exports, as they are registered when a run starts: the ones a project's JSON agents name, the ones its own `createOmega` app lists and the one a run selects. A provider whose ID names a vendor (`acme:fast`) is checked by that ID and by the model it says it requests, so an allowlist has to permit both; an ID without a vendor (`house`) is checked by the model requested, or by the ID when the provider does not say. A router, a fallback list or a failover is checked by its own ID and by every model in it, so an allowlist has to permit the ID of a router too; one refused model refuses the whole router or list, and one whose models cannot be read is refused. The servers do not check a model that the project's code reaches another way: one it calls itself, such as inside a LangGraph graph, one it gives to a middleware, one that a provider of its own calls without saying so, one behind a wrapper of an `@omega/core` in the project that is older than the CLI and does not say what it wraps, one it adds during a run, or one of an app it creates inside a tool, a `society` entry or a `tree` entry. An Omega Agents entry is checked by the ID of its provider only, not by the models in a router. A pattern matches the ID alone (`claude-*`) or with its provider: `google/*` and `google:*` cover Google's models on the Gemini API; `vertex:*` covers every model that runs on the `vertex` provider, in every region. An allowlist names a provider by its own ID, the one `omega provider list` shows, and a provider that a person added by its own ID only, also when that ID is another name of a vendor: `claude/*` permits a provider added as `claude`, and `anthropic/*` does not; in the denylist both block it. A star reads as in every pattern, so `claude-*` also permits a provider added as `claude-box`, and a pattern for a model ID permits that ID on an added provider too: `openai/*` permits a model there whose ID is `openai/m1`. An allowlist pattern permits a vendor's other endpoint by that endpoint's ID: `moonshot:*` does not permit `moonshotai-cn`, and `zai:*` does not permit `zhipuai` or a coding-plan endpoint. One of Omega's own short names (`sonnet`) may stand on the list in place of the ID it means; a short name that a project or a person defines does not count. Claude Code can read a short name as another model than Omega, so where a rule is about particular Claude models Omega starts it on the full ID that Omega's own short name stands for (`claude-sonnet-5-6` for `sonnet`), or on the model that `ANTHROPIC_DEFAULT_SONNET_MODEL` sets for it, if the rules permit that one. An ID on this list does not permit the short name there: list `sonnet` too. `claude-code:*` and `claude-code/*` permit every Claude model with Claude Code, by its short name or its ID. In an allowlist, a slash and a colon differ. With a slash, a pattern is about the model ID, wherever the model runs: `openai/*` also permits `openai/gpt-5` on OpenRouter. With a colon, it permits only at the provider it names: `openai:*` permits OpenAI's own service, and `openrouter:*` every model on OpenRouter. With `openai/*` after that colon in place of `*`, a pattern permits only OpenAI's models on OpenRouter. |
| `models.denylist` | `string[]` | Glob patterns of blocked model IDs, written the same way (takes precedence over `models.allowlist`). A denylist pattern can also use another of the provider's names: `gemini:*` blocks what `google:*` blocks. A pattern for a vendor blocks its other endpoints too: `moonshot:*` blocks `moonshotai-cn`, and `zai:*` blocks `zhipuai` and the coding-plan endpoints. `google:*` blocks Google's models on Vertex AI too. A pattern counts for the name typed and for the ID it means. With Claude Code a pattern with a short name written out (`sonnet`, `sonnet*`, `anthropic/sonnet`) blocks every Claude model of that family, such as `claude-sonnet-4-6`; a broader one (`s*`) blocks the short name alone. For `best`, `default` and `opusplan` Claude Code picks the model itself, so a pattern about Anthropic's models also blocks these three names there. A start for which nobody typed a model goes on with a permitted one, and a line names it. A pattern for a Claude model counts there for its Bedrock and Vertex AI IDs too (`us.anthropic.claude-opus-5-6-v1:0`). `openai:*` covers OpenAI's models on OpenAI, on OpenRouter, through a gateway and on any other provider that can pass a request on to OpenAI; the refusal names the rule. It does not cover a model that the provider runs itself, such as `openai/gpt-oss-120b` on Groq: `groq:*`, `*gpt-oss*` or `openai/*` does. |
| `models.defaultModel` | `string` | Default model policy hint for managed sessions. |
| `modes.disableBypassMode` (alias `modes.disableFullAccessMode`) | `boolean` | Blocks `full-access` mode at launch (`--full-access`, `--yolo`, `--dangerously-allow-all-tools`), via `/mode` in the full-screen chat, via `/permission-profile`, and in the approval gate. |
| `modes.disableAutoMode` (alias `modes.disableAutoEditMode`) | `boolean` | Blocks `auto-edit` mode at launch, via `/mode` and Shift+Tab in the full-screen chat, via `/permission-profile`, and in the approval gate. |
| `modes.allowedModes` | `("default" \| "auto-edit" \| "plan" \| "full-access")[]` | Explicit allowlist of permitted chat permission modes. |
| `modes.defaultMode` | `string` | Default permission mode when no override is requested. |
| `modes.defaultProfile` / `defaultPermissionProfile` | `string` | Default named permission profile applied at chat startup. |
| `sandbox.confineShell` | `"auto" \| "required" \| "off"` | Enforces shell write confinement mode (`required` refuses unconfined commands). |
| `sandbox.network` | `"full" \| "egress" \| "none"` | Enforces chat shell network policy (`off`/`none`, `allowlist`/`egress`, or `full`). |
| `sandbox.egressAllowlist` | `string[]` | Allowed hostnames, wildcards, or CIDRs when `sandbox.network` is `egress`. |
| `sandbox.disableAllowRead` | `boolean` | Ignores `sandbox.allowRead`, the user setting that lets the agent [read a protected file](sandbox-and-safety.md#let-the-agent-read-a-protected-file), and keeps `.env.<name>` files closed to scripts with full access. A command that only has a program load one, such as `node --env-file=.env.local app.js`, still runs there, and as your own `!` line in a chat. |
| `permissionProfiles` | `Record<string, object>` | Named reusable permission profiles (`mode`, `description`, `sandboxNetwork`, `egressAllowlist`, `tools`) that override user/project profiles of the same name. |
| `telemetry.enabled` | `boolean` | When `false`, disables product analytics and crash reporting of every Omega surface on the host, even for users who ran `omega telemetry on`. `true` changes nothing: telemetry is on by default, and a user's own off control still wins. |
| `telemetry.posthogHost` | `string` | Self-hosted PostHog ingestion host override. A full `http://` or `https://` address without a user name or password. With any other value nothing is sent, and `omega telemetry status` says so. |

## What `tools.allow` covers

In a trusted directory, a matching `tools.allow` rule runs a call without a card in two cases. Every other call asks as it would without the rule.

- **A command of moderate risk**, such as a package install. Every command in the line must be covered: with `"shell:npm install*"`, `npm install lodash` runs, and `npm install lodash && npm publish` asks. A rule that names only the tool (`"shell"`) covers every command on the [list below](#commands-a-rule-can-cover). `shell` and `terminal_exec` are separate tools, so name the one your sessions use, and the command is matched with its case.
- **A read-only tool defined in code** whose only reason to ask is its declared `high` risk. The rule must name the tool, not its arguments. A tool whose own policy is to ask on every call still asks, and so does an operation imported from OpenAPI, because it reaches the network.

A command still asks when it is rated high or critical risk, is given standard input by the call or by `<`, runs inline code, or writes a file through a redirect or a program such as `cp` or `tee`. A download is different: a rule that covers `curl` or `wget` also covers the file it saves in the workspace.

A line also asks when:

- A command, an option or an address in it is not on the [list below](#commands-a-rule-can-cover).
- A word in it leads outside the workspace, or could: `..`, a home folder, an absolute path or a link to another folder, on its own or inside a word such as `file:../lib`. This includes the program itself, so write `npm`, not `/usr/bin/npm`.
- A word in it names a [protected path](sandbox-and-safety.md) (`.git`, `.env`, `.ssh`, `secrets` or `.omega`, in any folder), also inside a longer word, through a link, or in the address of a download.
- A word in it names the settings of a download program (`.curlrc`, `.wgetrc` or `.netrc`, in any folder), because a later download would follow them.
- It defines a function, starts a coprocess, or uses a descriptor above 2 (`>&3`).
- It changes the folder without naming one: `cd` alone, `cd -` or `popd`. `cd packages/web && npm install` is followed, when a rule covers `cd` too.
- A `tools.ask` or `tools.deny` rule matches a command anywhere in the line, including one that another program starts, as in `./run.sh docker push`. A rule for a whole line, such as `npm ci && npm publish*`, matches when each of its commands is in the line. Rules compare text, so a rule for `npm install` does not match `npm i`.
- The line uses variables, substitutions, escapes, assignments or a word that reads like one (`'pkg[extra]'`, `foo==1.0`, `'https://host/?a=1&b=2'`), a `%` outside an `https://` address, unquoted `*`, `?`, `( )`, `[ ]` or `{ }`, or a quoted word with a space in it, or is longer than 2,000 characters.
- It holds a `git` command that uses the network, such as `git clone`.
- The shell is not confined, because the host cannot do it or `sandbox.confineShell` is `off`.
- The workspace is Omega's own folder (`$OMEGA_HOME`), or the turn has read both untrusted text and sensitive data.

`*` in a rule stands for any text, spaces included. `shell:npm install lodash*` also covers a second package after the first, and `shell:curl https://ok.example/*` also covers a second address and any listed option.

### Commands a rule can cover

The line shows everything these commands and options use. Anything else asks: a different option, one before the word `install`, a shortened one (`--sil` for `--silent`), and `curl` or `npm` started by another program (`timeout 5 curl`, `xargs`).

| Command | Options that do not ask |
| --- | --- |
| `curl` | `-s -S -f -L -i -I -O -R -N -q -v -# -0 -4 -6`, `-o -m -r -A` with a value, and their long names; `--compressed`, `--create-dirs`, `--output-dir`, `--connect-timeout`, `--limit-rate`, `--max-filesize`, `--max-redirs`, `--http1.1`, `--http2`, `--tlsv1.2`, `--tlsv1.3`, `--fail-early`, `--fail-with-body`, `--no-progress-meter`, `--remote-name-all`, and the `--retry` options |
| `wget` | `-q -v -nv -nd -nH -c -x -N -S -4 -6`, `-O -P -T -t -U` with a value, and their long names; `--https-only`, `--max-redirect`, `--progress`, `--show-progress`, `--spider`, `--wait`, `--waitretry`, `--retry-connrefused`, `--connect-timeout`, `--read-timeout` |
| `npm`, `pnpm`, `yarn` with `install`, `add` or `i` | `-B -D -E -O -P -S -W -d -q -s -y`, `-C -F -w` with a value; `--save`, `--save-dev`, `--save-exact`, `--save-optional`, `--save-peer`, `--save-prod`, `--no-save`, `--dev`, `--exact`, `--optional`, `--peer`, `--no-optional`, `--prod`, `--production`, `--omit`, `--include`, `--legacy-peer-deps`, `--strict-peer-deps`, `--prefer-dedupe`, `--frozen-lockfile`, `--immutable`, `--no-lockfile`, `--no-package-lock`, `--package-lock-only`, `--ignore-scripts`, `--offline`, `--prefer-offline`, `--dry-run`, `--workspace`, `--workspaces`, `--workspace-root`, `--ignore-workspace-root-check`, `--filter`, `--prefix`, `--dir`, `--cwd`, `--audit`, `--no-audit`, `--fund`, `--no-fund`, `--progress`, `--no-progress`, `--json`, `--loglevel`, `--reporter`, `--quiet`, `--silent`, `--verbose`. Not `-g`, `--registry` or `--script-shell` |
| `pip`, `pip3`, `python -m pip` with `install` | `-U -q -v`, `-r -c -e -t` with a value, and their long names; `--no-cache-dir`, `--no-compile`, `--no-deps`, `--no-input`, `--pre`, `--prefer-binary`, `--only-binary`, `--no-binary`, `--force-reinstall`, `--require-hashes`, `--upgrade-strategy`, `--dry-run`, `--disable-pip-version-check`, `--progress-bar`, `--retries`, `--timeout`. Not `--index-url` or `--user` |
| `apt`, `apt-get`, `apk`, `brew`, `yum` with `install` or `add` | `-y`, `-q`, `--yes`, `--assume-yes`, `--assumeyes`, `--quiet`, `--no-install-recommends`, `--no-cache` |

- For `wget`, write `--no-clobber`: the short `-nc` asks.
- An address for `curl` or `wget` starts with `http://` or `https://` and has no user name in it.
- In the same line, `cd` or `pushd` to one named folder can run, and so can `cat`, `cut`, `grep`, `head`, `jq`, `nl`, `sort`, `tail`, `tr` and `wc`. Only these ten can stand after a pipe, so `curl URL | jq .` runs and `curl URL | tsx` asks.
- So can `./build.sh`, or another program in the workspace written with its folder, and `cargo`, `echo`, `git`, `go`, `ls`, `make`, `mkdir`, `node`, `npm`, `pip`, `pnpm`, `pwd`, `pytest`, `python`, `true`, `tsc` and `yarn`, when they are of low risk on their own.

### What a covered line can still do

- **Send:** no listed option of `curl` or `wget` sends a file, so a covered download sends its request and no workspace file. An installed package is different: its install script can read and send any file the shell can read, and so can a script of yours in the same line.
- **Read:** the files a command names are not opened to check them. This holds for a requirements file, the project's `package.json`, and a program's own settings such as `.npmrc` or `~/.curlrc`.
- **Write:** a download can replace any workspace file that is not a protected path, such as `package.json` or `AGENTS.md`, and a later command can run what it saved (`curl -o a.js URL && node a.js`). Put what you do not want in `tools.ask` or `tools.deny`.

File writes and deletes, web fetches and MCP tools keep their own cards. Once a run has read a tool result flagged for prompt injection, no `tools.allow` rule applies for the rest of that run.

A permission profile's `tools.allow` never skips a card. Its `tools.ask` and `tools.deny` still apply.

## Example `managed-settings.json`

<!-- include: examples/docs/chat/ch2/config/managed-settings.json -->
```json
{
  "allowManagedHooksOnly": true,
  "tools": {
    "deny": ["terminal_exec:curl*", "terminal_exec:wget*"],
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
      "tools": { "deny": ["terminal_exec"] }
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

Where a typed `--sandbox-network`, the permission profile and `sandbox.network` in managed settings do not name the same network, one line on stderr names the rule that is used and where it comes from. The same goes for a typed host that the list of a managed or project profile does not admit:

- The option wins over a profile of your own: a user or built-in profile that you name with `--permission-profile`. The profile's host list is then left out. Hosts that you type in `--sandbox-egress-allowlist` also take the place of its list, without a line.
- The option does not win over `sandbox.network` in managed settings, nor over a managed profile, a project profile, or a profile that managed settings choose while you name none yourself. It can only make the rule of such a profile stricter, and of the hosts in `--sandbox-egress-allowlist` only those count that the profile's list admits: a name that it lists, or a name under one of its `*.` wildcards. Addresses and blocks are compared as written. Where the list admits none of the typed hosts, the whole list is used. A profile that asks for an allowlist and lists no hosts takes the hosts you type.
- A profile with hosts in `egressAllowlist` counts as an allowlist rule in both cases, also where its `sandboxNetwork` is missing, misspelled or `full`. Give such a profile `"sandboxNetwork": "allowlist"`: without it, the chat does not start from the profile alone.
- `sandbox.network` in managed settings also replaces the network rule of any profile when you type no option.
- `sandbox.egressAllowlist` in managed settings takes the place of the hosts you type and of the profile's `egressAllowlist`, also where it is empty. The line comes where it is empty or has a host that the other list does not admit.
- `full` and `off` take no list of hosts. With hosts in `--sandbox-egress-allowlist`, in `OMEGA_SANDBOX_EGRESS_ALLOWLIST` or in managed settings (`sandbox.egressAllowlist`), the chat does not start, and the line names the list. This also holds where `sandbox.network` in managed settings says `full` or `off`.

Inside chat:

- `/permission-profile list` — list available profiles and whether managed locks permit each mode.
- `/permission-profile show <name>` — inspect mode, tool rules, and sandbox network policy.
- `/permission-profile use <name>` — switch active profile immediately (refused if blocked by managed mode locks).

Every built-in profile lets the agent read and search the workspace. With `sandboxNetwork` set to `none` or `egress`, as in `readonly` and `ci-strict`, a Linux host that cannot enforce it (Ubuntu 24.04 by default) refuses shell commands, while `grep` and `find_files` keep working: a search needs no network, and there it starts only the programs of the system folders (`/usr/bin`, `/usr/local/bin` and the like), never one from another folder of your `PATH`, without your shell's startup files. Ripgrep installed anywhere else, such as in `~/.cargo/bin`, is not used there: `grep` and `find` search instead. Searches are refused too with `sandbox.confineShell` set to `required`, or where no system folder outside the workspace has `bash` (with `/` as the workspace, for example). [Protected paths](sandbox-and-safety.md) stay out of every search: `.env`, its variants such as `.env.local`, and `.ssh` in every folder, and `.git`, `.omega` and `secrets` at the top of the workspace. Two exceptions: files you list in `sandbox.allowRead`, and, for a script with full access where nobody can answer, `.env.<name>` files and a `.env` in a subfolder. See [Known issues](../help/known-issues.md#a-local-sandbox-cannot-hold-every-network-setting-on-every-host).

## Related pages

- [Sandbox and safety](sandbox-and-safety.md)
- [Approvals and safety](approvals-and-safety.md)
- [Telemetry and crash reporting](telemetry.md)
