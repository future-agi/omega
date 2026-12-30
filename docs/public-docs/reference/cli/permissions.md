# omega permissions
<!-- page: type=reference status=ready applies-to=cli -->

`omega permissions` reads and decides the tool permission requests that a permission-aware agent run queued in a file store, and the grants an approval created. The full option list is in [Full CLI help](../cli.md#omega-permissions). The tool-call side is in [Keep approvals across restarts](../../how-to/tools/keep-approvals-across-restarts.md).

Tool permissions are separate from workflow approvals. A permission request guards one tool call at the runtime boundary and is decided with `omega permissions`; a workflow approval step is decided with [`omega workflow approve`](workflow.md).

## Synopsis

<!-- verified-by: examples/docs/reference/cli/permissions/check.test.ts -->
```text
omega permissions list [--permission-store <file>] [--status pending|approved|rejected|expired] [--request-ttl-ms <ms|never>] [--json]
omega permissions grants [--permission-store <file>] [--json]
omega permissions approve <permissionId> [--permission-store <file>] [--reviewer <id>] [--reason "why"] [--expires-at <iso>] [--arguments <json>] [--any-arguments] [--match-keys <k1,k2>] [--request-ttl-ms <ms|never>] [--json]
omega permissions reject <permissionId> [--permission-store <file>] [--reviewer <id>] [--reason "why"] [--request-ttl-ms <ms|never>] [--json]
omega permissions revoke <grantId> [--permission-store <file>] [--reason "why"] [--json]
omega permissions watch [--server <url>] [--state <file>] [--interactive] [--notify] [--notify-resolved] [--once] [--json]
omega permissions trust-directory <trusted|reduced> [--json]
omega permissions trust-directory status [<dir>] [--json]
```

`--permission-store` defaults to `.omega/tool-permissions.json` in the working directory. It is the file the run wrote: the one its `FilePermissionStore` (or your approval handler's store) was given. The store is encrypted at rest, so every process that opens it needs the same key: export one `OMEGA_STORE_KEY` before both the run and the CLI, or leave it unset and keep one `HOME` ([One key for every reader](../../deploy/encrypted-stores.md#one-key-for-every-reader)). A different key exits 1 with a message that names `OMEGA_STORE_KEY` and how to fix it, and the store is left as it was. `omega run --review` uses an approval only in the folder it was given in, so a moved project asks again; one from another computer needs a trusted folder or `--permission-store` ([which grants `omega run` uses](#which-grants-omega-run-uses)).

<details><summary>Source</summary>

Dispatch and the default store path: `packages/cli/src/permissions-command.ts:33-65`. The store key rules: `packages/core/src/store-encryption.ts:25-28`, `packages/core/src/store-encryption.ts:256-266`.

</details>

## Commands

### list

Prints the queue, oldest request first, with its status, tool, run and session, the reason the tool asked, and the permissions it needs. A request that more than one call asked for lists each extra call on an `also for` line; approving the request grants each of them.

`--status` keeps one status. Any other value exits 1 with `Unknown permission request status: <value>`.

`--request-ttl-ms <ms|never>` sets how old a `pending` request may be before it reads as `expired`; the default is seven days. `list` only reads: it shows the request as `expired` in its own output and writes nothing, so the next `list` without the flag still shows `pending`. A positive whole number of milliseconds or `never` is accepted; anything else exits 1 with `--request-ttl-ms must be a positive number of milliseconds or "never"`.

### grants

Prints the grants that are `active`. A revoked or expired grant is not listed.

For a grant that `omega run` does not use, or not everywhere, a line on stderr says so and why ([which grants `omega run` uses](#which-grants-omega-run-uses)); with `--json` nothing is added.

### approve and reject

`approve` records the decision, with the reviewer, the reason and an optional `--expires-at` (an ISO 8601 timestamp; the grant stops covering calls after it), and creates the grant. `reject` records the decision and creates none. Without `--reason`, the recorded reason is `Approved from omega permissions approve.` or `Rejected from omega permissions reject.`.

What an approval's grant covers:

- **Default.** Calls with the request's own arguments.
- `--any-arguments`: calls with any arguments.
- `--match-keys <k1,k2>`: calls whose values for those argument names equal the request's. It cannot be combined with `--arguments` or `--any-arguments`.
- `--arguments <json>`: approves with this JSON object in place of the request's arguments.

These three apply to `approve` only. On `reject`, or with a value that is not valid, the command exits 1 with `Nothing was decided.`, and the request stays pending.

A request that is not pending cannot be decided again: a second `approve` or `reject` exits 1 with `Permission request is already resolved: <id>`. A request older than the request window (seven days, or `--request-ttl-ms`) is marked `expired` by the decision attempt and refused with the same line plus the reason. An id that is not in the store exits 1 with `Permission request not found: <id>`.

`approve` covers a request that `omega run` or a form question in chat queued only as it was queued. When the store holds another tool, other arguments, permissions or callers under that id by then, `approve` creates no grant, marks the request `rejected` and exits 1 with `Permission request <id> was not approved: the store no longer holds it as your Omega noted it when it was queued`. Run the task again and approve the new request. The same holds when the request was decided or had expired and the store calls it waiting again.

`approve` compares the request with a digest that Omega saved in the Omega home when it queued the request. It keeps the digest while the request waits and for at least 30 days after the decision. A request without one is approved as it stands in the file: one that your own code queued with a `FilePermissionStore`, one decided so long ago that the digest is gone, and one queued while the Omega home could not be written.

### Which grants omega run uses

`omega run --review` queues each tool call that needs approval in this store, and runs a call that a grant covers. A project can ship its own `.omega/tool-permissions.json`, so it matters who gave the grant:

| The grant was given | `omega run` uses it |
| --- | --- |
| with `omega permissions approve` and this Omega home, for this folder | yes; a grant for more than one call only in a folder you trust |
| with this Omega home, for another folder, or for this one before it was moved | only when you name the file with `--permission-store` |
| by your own code, with another Omega home (another computer, another `OMEGA_HOME`) or with Omega 1.11 or older, so this home did not sign it | in a folder you trust, or when you name the file with `--permission-store` |
| with another copy of this Omega home, or after the backup was made that you restored this home from | no, in no folder: approve the call with the `OMEGA_HOME` that runs the task |

A grant given with this Omega home counts until you use or revoke it. `approve` keeps a digest of each one in `~/.omega/directory-trust/tool-permission-grants.json`, outside the project, and using or revoking the grant removes the digest. An older copy of the store therefore does not bring it back, also with `--permission-store`. That holds for all profiles (`OMEGA_PROFILE`) of the home. To withdraw a grant, revoke it: when you only delete the project's store, the grant counts again as soon as an older copy of the file comes back. All this holds for a grant with a digest. One that you gave with Omega 1.12 or older, or that this home did not sign, has none and keeps the rules of the release that made it: `omega permissions grants` lists the active ones, and `omega permissions revoke <grantId>` ends one. Approve the next request, and that grant has a digest.

A copy of an Omega home has the same key, `approval-rules.key`, but not the digests of the grants you give after you copied it. `omega run` cannot tell such a grant from one that was used or revoked, so it does not count. The same is true after `tool-permission-grants.json` was deleted or damaged. When a server, a container or a CI job works with a copy of your Omega home, approve there, with the `OMEGA_HOME` that runs the task. When each step starts with a fresh copy, no copy has the record: give all steps one `OMEGA_HOME`, or leave `approval-rules.key` out of the copies. Then the third row applies. Do that only for copies that run tasks, not for chat: approval rules saved in chat with `always` do not apply in such a copy, and a new one saved there moves the rules file of the project aside. A copy also does not learn that a grant from before it was made was used or revoked with the other one: there, an older copy of the store does bring that grant back.

When a grant is there and does not count, the call is queued again, and the line with its request id says why. Approve the new request with the command that the line names, in the same folder and with the same `OMEGA_HOME`. A script needs no terminal for it: with `omega run --json` the line on stderr is one JSON object with the `requestId`.

A request that waits in the store and that this computer did not queue is not reused: the run queues its own, so your approval covers what the run asked for and no more.

If the Omega home cannot be written, `approve` still records the decision, exits 0 and says on stderr where `omega run` uses the grant then: in a folder you trust, or with `--permission-store`. If it cannot be written while `omega run` uses a grant for one call, the grant cannot be marked as used, so the call does not run: the line on stderr says so, and the grant counts again once the run can write the Omega home.

A `FilePermissionStore` in your own code reads every grant in its file. It looks at neither signatures nor digests, so give it a file that only you can write. The same is true of `omega run` in 1.11 and older, and 1.12 looks at signatures only: use one release for a folder.

### revoke

Marks a grant `revoked`, so it stops covering tool calls, and records `--reason`. Revoking a grant that is already revoked prints the same lines and exits 0. An unknown id exits 1 with `Permission grant not found: <id>`.

It also removes the digest of the grant from the Omega home, so an older copy of the store does not bring the grant back. That is so in every folder: when you revoke a grant in a copy of the project, it does not count in the folder where you approved it either. When the digest cannot be removed, for example because the Omega home is read-only, the grant is `revoked` in the store, but the command says so on stderr and exits 1: make the Omega home writable and run it again. When this Omega home has no record of the grant, a line on stderr says so and the exit code stays 0: an earlier release such as 1.9.0 or your own code made it, or you approved it with another `OMEGA_HOME`. The grant is `revoked` in this store, and active again if an older copy of the store comes back: revoke it again then, and with the other `OMEGA_HOME`, too. A line also comes for a grant that this home had signed: it was used or revoked already, which an older copy of the store does not show, or you gave it with another copy of this home. It does not count here again, but revoke it with the other copy, too. An unknown id exits 1 with `Permission grant not found: <id>`. The command prints the same when you approved the grant in this folder but its store has been moved away or replaced since; the digest is removed all the same, also when the store cannot be read and the command exits 1 with that reason. When the digest cannot be removed either, a line on stderr says that, too.

### watch

Follows the permission prompt stream of a running Omega server or personal process, and with `--interactive` lets you approve or reject each prompt from the terminal; `--notify` sends a desktop notification. It reads no store file. It needs `--server` (or a `--state` file that `omega personal start` wrote, which this repository does not ship). Without either it prints `Set --server http://127.0.0.1:8787 or start omega personal first.` and exits 0. It is the one subcommand that needs a running server.

### trust-directory

Records the directory-trust decision for the current directory, replacing one already recorded: `trusted` or `reduced`. Trusting asks you to confirm at a terminal, and an Omega tool call cannot run it. [Directory trust](../../chat/sandbox-and-safety-trust.md#directory-trust) says what the decision changes.

Before it asks, the question lists what the folder brings, grouped and counted: its instruction files, skills, MCP servers, hooks, approval settings and tools, by name, wrapped at the terminal width. When the folder has a `.omega/models.json`, it lists that first: each provider with the address it connects to and the names of the variables it sends. It shows no file contents and no env values. When the folder sets a `permissionMode` in `.omega/chat.config.json` or has a `.omega/permission-profiles.json`, the approval settings come before the instruction files and name them: chat uses both only once you trust the folder, except that a `permissionMode` of `default` or `plan` applies before that, too. The group also names the profile that the folder chooses and every other setting of `.omega/chat.config.json` that counts only once you trust the folder, by its name: `setup.sandboxRoots`, `setup.shellEnvironment`, `setup.commands`, `setup.verification`, `webFetch.allowCidrs` and `worktree`; and what `.omega/worktree.json` does in each worktree that Omega makes there, with its `setup` command. It shows a value that is plainly no key: a path of ordinary words, an address range, true or false, the name of a profile that you have, and of a command a well-known program with a well-known word after it, such as `npm ci`. In the place of all else it says `[set, not shown]`: read the file for that. A file or folder that Omega cannot read, for example a link to itself or a file of another user, is named with the reason: it may set more. If one of them changes while the question is open, nothing is recorded and the command exits 1: run it again to see them.

In a directory already trusted, `trusted` asks again only when a provider in that file is new, connects or signs in differently, or could not be used when you trusted it. Until you confirm it, it is not used ([what a project may set](../configuration.md#what-a-project-may-set)).

### trust-directory status

Prints what is decided for a directory and what the folder brings. It records nothing, needs no terminal, and runs under an Omega tool call too.

- **Run:** `omega permissions trust-directory status` in the folder, or `omega permissions trust-directory status <dir>`; add `--json` for one JSON object.
- **What you see:** a `directory` line; a `decision` line that reads `trusted` or `reduced` with the time it was recorded, `undecided (no decision is recorded for this directory)`, or `unknown: the trust log fails verification, so every directory runs reduced`; an `applies` line that says whether saved approvals and the folder's instruction files apply; a `recorded` line with the trust log's path and whether it verifies; the trust `scope`; then `Loads from this folder (N items):` and one line per group, such as `skills (1): deploy-check` and `hooks (0): none · Omega reads no hooks from a folder`. MCP servers the folder's chat config declares never start, so they are not counted there: they follow under `Declared here, not loaded:`, such as `MCP servers (1): demo · Omega starts MCP servers from your user config only`. The `--json` `total` still counts every item. With `--json`: `directory`, `state` (`trusted`, `reduced`, `undecided` or `unverified`), `decision`, `decidedAt`, `relaxations` (`apply` or `withheld`), `log` (`path`, `verifies`), `gitRoot`, `scope` and `inventory` (`total`, and `groups` with `kind`, `label`, `count`, `items` and `note`). `decision`, `decidedAt` and `gitRoot` are `null` when there is none.
- **If it fails:** it exits 2 with `usage: omega permissions trust-directory status [<dir>] [--json]` on an unknown option, on more than one directory, or on a path that is not a directory (the line before the usage names it).
- **Source:** `trustDirectoryStatusCommand` and `readDirectoryTrustStatus` in `packages/cli/src/chat/directory-trust-status.ts`; the list, `buildDirectoryTrustInventory` in `packages/cli/src/chat/directory-trust-inventory.ts`; the dispatch, `permissionsCliCommand` in `packages/cli/src/permissions-command.ts`.

The list is read by the discovery code each loader runs, so a file or folder a loader refuses (an instruction file linked outside the folder, a dot-folder or a linked skill folder) is not in it:

| Group | What it lists | Read by |
| --- | --- | --- |
| instruction files | `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules` and the rest, by path, and `setup.projectInstructions` in `.omega/chat.config.json` | `collectProjectInstructions`, the chat's prompt builder; `pickChatConfig` |
| skills | each `.omega/skills/<name>/SKILL.md` and `.claude/skills/<name>/SKILL.md`, by folder name; no SKILL.md is opened | `listWithheldProjectSkillFiles`, over the roots `discoverSkillFiles` reads |
| MCP servers | each server in `.omega/chat.config.json`, by name. Omega starts MCP servers from your user config only, and the line says so | `pickChatConfig`, the config loader's parser |
| hooks | none: Omega reads no hook settings from a folder | |
| approval settings | `.omega/approval-rules.json` with its rule count and whether it verifies on this machine, the `.omega/chat.config.json` keys that ask to loosen a user setting (`preactionDeny: false`, `browser.allowedOrigins`), which your user config floors, its `permissionMode` and its other settings that count only in a trusted folder, the profile it chooses, `.omega/permission-profiles.json` with its profile count, and what `.omega/worktree.json` does | `loadApprovalRules`, `pickChatConfig`, `projectPermissionSettings` |
| agents, commands and tools | workspace agents under `.omega/agents`, slash commands under `.omega/slash-commands`, saved workflows under `.omega/workflows`, forged tools in `.omega/forged-tools.json` and the scheduled-task store `.omega/scheduled-tasks.json`. In a folder that runs reduced the agent and workflow loaders read nothing, so the line says so instead of naming them | `loadWorkspaceSubagents`, `discoverExtensionCommands`, `loadSavedWorkflows`, `readChatForgedToolNames`, `resolveScheduledTaskStorePath` |

<details><summary>Source</summary>

`list` and its expiry view: `packages/cli/src/permissions-command.ts:67-82` (the window is applied to the printed copy only), the window option: `packages/cli/src/permissions-command.ts:410-421`, the status filter: `packages/cli/src/permissions-command.ts:423-432`. `grants` lists active grants only: `packages/cli/src/permissions-command.ts:84-93`. The decision, its default reasons and the argument options: `packages/cli/src/permissions-command.ts:194-230`, `packages/cli/src/permissions-command.ts:341-406`. Which grants `omega run` uses: `packages/cli/src/own-permission-grants.ts`, read by `createRunMcpApprovalHandler` in `packages/cli/src/run-mcp.ts`. The refusal of a decided request: `packages/core/src/permissions.ts:679-685`. The stale-request sweep a decision runs first: `packages/core/src/permissions.ts:723-734`. `revoke`: `packages/cli/src/permissions-command.ts:232-247`. `watch`: `packages/cli/src/permissions-command.ts:95-192`, and `trust-directory`: `packages/cli/src/permissions-command.ts:54-55`.

</details>

## What the commands print

The agent run in this example queues a `deploy` request in a file store, in its own process. Each command then runs as the built CLI, with the request and grant ids replaced by labels:

<!-- verified-by: examples/docs/reference/cli/permissions/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/reference/cli/permissions/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/reference/cli/permissions/check.ts -->
```text
$ omega permissions list --permission-store .omega/approve.json
Tool permission queue: .omega/approve.json
Requests: 1
- <request-id> status=pending tool=deploy run=<run-id> session=<session-id>
  Deploys change what customers run.
  permissions=deploy.prod
exit 0

$ omega permissions list --permission-store .omega/approve.json --status expired --request-ttl-ms 1
Tool permission queue: .omega/approve.json
Requests: 1
- <request-id> status=expired tool=deploy run=<run-id> session=<session-id>
  Deploys change what customers run.
  permissions=deploy.prod
exit 0

$ omega permissions list --permission-store .omega/approve.json --status pending
Tool permission queue: .omega/approve.json
Requests: 1
- <request-id> status=pending tool=deploy run=<run-id> session=<session-id>
  Deploys change what customers run.
  permissions=deploy.prod
exit 0

$ omega permissions approve <request-id> --permission-store .omega/approve.json --reviewer ops-lead --reason "Change window is open."
Permission: <request-id>
Status: approved
Tool: deploy
Reason: Change window is open.
Grants: 1
Store: .omega/approve.json
exit 0

$ omega permissions approve <request-id> --permission-store .omega/approve.json
Permission request is already resolved: <request-id>
exit 1

$ omega permissions grants --permission-store .omega/approve.json
Tool permission grants: .omega/approve.json
Grants: 1
- <grant-id> status=active tool=deploy duration=until-revoked session=<session-id> request=<request-id>
exit 0

$ omega permissions revoke <grant-id> --permission-store .omega/approve.json --reason "Window closed."
Grant: <grant-id>
Status: revoked
Tool: deploy
exit 0

$ omega permissions grants --permission-store .omega/approve.json
Tool permission grants: .omega/approve.json
Grants: 0
exit 0

$ omega permissions reject <request-id> --permission-store .omega/reject.json --reason "Not during the freeze."
Permission: <request-id>
Status: rejected
Tool: deploy
Reason: Not during the freeze.
Grants: 0
Store: .omega/reject.json
exit 0

$ omega permissions list --permission-store .omega/reject.json --status rejected
Tool permission queue: .omega/reject.json
Requests: 1
- <request-id> status=rejected tool=deploy run=<run-id> session=<session-id>
  Deploys change what customers run.
  permissions=deploy.prod
exit 0

$ omega permissions approve no-such-request --permission-store .omega/reject.json
Permission request not found: no-such-request
exit 1
```

Three things to read from it. The `expired` view with `--request-ttl-ms 1` did not change the request: the `--status pending` listing that follows still shows it. The second `approve` exits 1 because the first one decided the request. After `revoke`, `grants` lists none.

## Run the check by hand

The how-to's check deletes its temporary directory when it ends. To keep the store and type the commands yourself, export one key, then run each process on its own. The runner takes the store file and the run number: `1` queues the request, `2` runs after the approval and is covered by the grant:

<!-- verified-by: examples/docs/how-to/tools/ht1/keep-approvals-across-restarts.test.ts -->
```bash
export OMEGA_STORE_KEY="$(openssl rand -base64 32)"
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/keep-approvals-across-restarts-run.ts .omega/tool-permissions.json 1
node packages/cli/dist/index.js permissions list --status pending
node packages/cli/dist/index.js permissions approve <request-id> --reviewer ops-lead
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/keep-approvals-across-restarts-run.ts .omega/tool-permissions.json 2
```

Without the export, the runner makes a random key for its own process, and `omega permissions list` exits 1 with a message that names `OMEGA_STORE_KEY` and how to fix it, and leaves the file as it was. With `OMEGA_STORE_KEY` unset everywhere, the key is the file `store.key` under `OMEGA_HOME` or `~/.omega`, so every process needs the same home.

## `--json`

Each command with `--json` prints one JSON object on stdout instead of the lines above, with `path` (the store file) first:

| Command | Keys after `path` |
| --- | --- |
| `list` | `permissions`: an array of requests |
| `grants` | `grants`: an array of grants |
| `approve`, `reject` | `permission`: the decided request, and `grants`: the grants it created (empty for `reject`) |
| `revoke` | `grant`: the revoked grant |

A request has `id`, `status`, `toolName`, `callId`, `runId`, `traceId`, `agentId`, `sessionId`, `userId`, `workspaceId`, `reason`, `risk`, `argumentKeys`, `permissions`, `requestedAt`, `updatedAt`, `decidedAt`, `reviewerId`, `decisionReason`, `expiresAt`, `metadata` and `callers`. A grant has `id`, `requestId`, `status` (`active`, `revoked` or `expired`), `toolName`, `agentId`, `sessionId`, `callId`, `duration` (`until-revoked` for a grant that covers later calls, `per-call` for one that covers a single call), `permissions`, `argumentScope` (`exact`, `any` or `keys`), `argumentKeys`, `approvedArgumentKeys`, `grantedAt`, `updatedAt`, `reviewerId`, `expiresAt` and `metadata`. Fields with no value print `null`.

<details><summary>Source</summary>

The JSON writers: `packages/cli/src/permissions-command.ts:249-273`, and `writeJson` at `packages/cli/src/permissions-command.ts:509-511`. The record fields come from `summarizePermissionRequest` and `summarizePermissionGrant`, which the command imports from `@omega/core`.

</details>

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The command ran. `list` and `grants` exit 0 when the store holds no match, or when the store does not exist. |
| 1 | The command refused or failed: a missing id (`Usage: omega permissions approve <permissionId> …`), an unknown or already decided request, an unknown grant, an invalid option, or a store that cannot be opened with this process's key. The message is on stderr. |

## Related

<!-- cards -->
- [Keep approvals across restarts](../../how-to/tools/keep-approvals-across-restarts.md): queue a request in one process, approve it with this CLI, and run the agent again.
- [Require approval](../../how-to/tools/require-approval.md): ask before a tool call from your own code.
- [Encrypted stores](../../deploy/encrypted-stores.md): the store key every process must share.
- [Full CLI help](../cli.md#omega-permissions): every option.
<!-- /cards -->
