# omega dev
<!-- page: type=reference status=ready applies-to=cli -->

Local Studio for a project. The full flag list is under [`omega dev` in the CLI reference](../cli.md#omega-dev).

## Synopsis

<!-- verified-by: packages/cli/src/dev/dev-command.test.ts -->
```sh
omega dev [--project <dir|omega.studio.json> | --workflow <module>] [--port <n>] [--no-open] [--new-key] [--tunnel] [--host <loopback>] [--store <path>] [--token-file <path>] [--reload <restart|defer|off>] [--max-concurrent-runs <n>] [--queued-runs-on-restart <resume|cancel>] [--content-lane <local|off>]
```

`omega dev` serves a project's Studio and its `/studio/v1` API on a loopback address and keeps runs in a SQLite store under `.omega/studio/`. The project key is in `.omega/studio.key`; `--new-key` replaces it. The sections below cover the link with the key, TypeScript modules, what leaves your machine, content capture, the token file and run webhooks; every flag is in the [CLI reference](../cli.md#omega-dev).

## The link with the key

At a terminal, `omega dev` prints the Studio link with the key in its fragment, `http://127.0.0.1:<port>/#t=<key>`, when the browser did not open it. Output that is not a terminal (a script, CI, a log file) prints the plain address, `http://127.0.0.1:<port>/`, with no key.

When a Future AGI app may frame Studio (`--embed-origin`, `FI_APP_URL`, or `FI_API_KEY` with `FI_SECRET_KEY`), an `Open in Future AGI` link follows. At a terminal that link carries the key too; in other output it holds the literal text `<key>` in place of the key.

The line under the address says where the key is: the project's `.omega/studio.key` (mode 0600), or `OMEGA_STUDIO_TOKEN` when the key comes from that variable; with `--token-file <path>` it is also in `<path>`. The next line gives the command that prints a working link, `echo "http://127.0.0.1:<port>/#t=$(cat .omega/studio.key)"`. It is the command the API's `401` and Studio's key card give. When the key comes from `OMEGA_STUDIO_TOKEN`, the command reads `$OMEGA_STUDIO_TOKEN` in place of the file.

### Troubleshooting: the page asks for the key

- **Run:** `omega dev | tee dev.log` in the project, then open the `Open` address from `dev.log`, `http://127.0.0.1:<port>/`.
- **What you see:** the card `Studio needs the Studio key to open.` It says the link needs this project's Studio key and names `.omega/studio.key` (readable only by you) and `OMEGA_STUDIO_TOKEN`. It shows `echo "http://127.0.0.1:<port>/#t=$(cat .omega/studio.key)"` with a copy button; `dev.log` has the same command under the address. An API request without the key gets `401` `unauthorized` with the same facts.
- **What to do:** run that command in the project directory, then open the link it prints or paste it into the card.
- **If it fails:** `cat` reporting `No such file or directory` means the key comes from `OMEGA_STUDIO_TOKEN`; put that variable's value after `#t=`. `That key is from an earlier start` after a paste means `omega dev --new-key` replaced the key; run the command again.
- **Source:** `packages/studio/src/auth/request-gate.ts` (`studioKeyRefusal`), `packages/studio-ui/src/connection/KeyFacts.tsx` (`KeyFacts`), `packages/cli/src/dev/dev-print.ts` (`keylessLinkLines`), `packages/cli/src/dev/dev-key.ts` (`STUDIO_KEY_FILE`).

## What your project prints

`omega dev` prints your project's own output (`console.log`, `print`, an error's trace) in the terminal. Studio shows the same lines beside a run.

- **Open it:** choose **⋯ → Program output** beside a turn, or in Chat's **⋯** next to **Chat** and **Graph**. You see the lines that came while that turn ran, each with its time, and new ones as they come. `err` marks a line written to standard error.
- **See more or less:** **Everything** shows the other lines too, such as those printed while the project loaded. **Find** picks out the lines with a word. **Save** writes the lines on the screen to `program-output.txt`.
- **Which run printed a line:** Studio knows only when a line came. When several runs were going at that moment, the line says how many, for example `2 runs`: any of them may have printed it.
- **What is hidden:** the values that your project gives its variables (in `omega.studio.json`, an env file or `langgraph.json`) and text that looks like a key show as `[redacted]`. Where your shell sets one of these variables, its value is the one in use, and it is hidden too. A variable that only your shell sets is shown as your code printed it, and so is a value of fewer than eight characters (four in `langgraph.json`).
- **What is kept:** the newest 2,000 lines, 1 MB at most, in memory until `omega dev` stops. Of a line longer than 8,192 characters only the start is kept. Where older lines are gone, the list says how many.
- **Where it is missing:** with `--content-lane=off` and under `omega serve` Studio keeps no lines, and the menu has no such item. The lines are only for the page on the same machine: through a `--tunnel` link the panel says that it can't read them.

<details><summary>Source</summary>

- `packages/studio/src/worker/output-log.ts` (`StudioOutputLog`): masks, bounds and keeps the lines.
- `packages/studio/src/worker/dev-routes.ts` (`streamDevOutput`): `GET /studio/v1/dev/output`, for Studio's own page on this machine.
- `packages/studio-protocol/src/dev.ts` (`STUDIO_OUTPUT_LIMITS`): the bounds.
- `packages/studio-ui/src/output/OutputDrawer.tsx` (`OutputDrawer`): the panel.

</details>

## TypeScript entry modules

`omega dev` loads the TypeScript modules of its own entries (`omega.studio.json`, an `omega init` project, `--workflow`) with Node's built-in type stripping. It does not use the project's `tsx`, installed or not.

Type stripping removes types and changes nothing else, so a module with an `enum`, a `namespace` with code in it or a parameter property does not load. The entry's load error names the module and the line, says that Node's type stripping does not support the syntax, and ends with `Use const objects or a JS build step.` Replace the enum with a const object, or build to JavaScript and name the built module in `omega.studio.json` or after `--workflow`.

Graphs that a `langgraph.json` selects are compiled by the Node bridge instead, so an enum works there: see [LangGraph JS](../../deploy/frameworks/langgraph-js.md).

<details><summary>Source</summary>

- `packages/studio/src/worker/typescript.ts:1-3`: Node's type stripping, and an installed `tsx` that is not used.
- `packages/studio/src/worker/typescript.ts:87-94`: The load error of such a module.
- `packages/bridge-runtime-node/src/typescript-resolution.mjs:97-114`: How the Node bridge compiles TypeScript.

</details>

## What leaves your machine

Studio listens on loopback, and it keeps runs, threads and their content in the store on this machine. `omega dev` and your project send these to other hosts:

| What | When | To send none |
| --- | --- | --- |
| Anonymous usage data, and crash reports without the text of the error. They hold no prompts, file contents, paths or keys: see [Product telemetry](../telemetry.md) | By default, from the `omega` command, the Studio server and, through that server, the Studio page. The first `omega` command you run in a terminal prints a notice, once; output that is not a terminal gets no notice | `omega telemetry off`, `OMEGA_TELEMETRY=0` or `DO_NOT_TRACK=1` |
| What your project calls: model vendors, tools, MCP servers | When a run calls them | Run on the `echo` model, without such tools |
| Traces to Future AGI | With both `FI_API_KEY` and `FI_SECRET_KEY` set | `OMEGA_FI_TRACING=off` |
| Traces to your own collector | With `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` set | Leave both unset |
| A model key you paste in Studio, to its provider, to check it | When you save the key | Set the key's variable before you start `omega dev` |
| A run's callback | When the run names a webhook ([below](#run-webhooks-under-omega-dev)) | Name no webhook |
| Studio's traffic, through Cloudflare | With `--tunnel` | Leave `--tunnel` off |

<details><summary>Source</summary>

- `packages/cli/src/cli-main.ts:12308`: The usage event of a command.
- `packages/studio/src/telemetry/routes.ts:220-234`: The usage event of a Studio start.
- `packages/cli/src/telemetry/config.ts:308-311`: The one-time notice.
- `packages/core/src/futureagi-tracing.ts:68-83`: Tracing to Future AGI needs both keys.
- `packages/core/src/default-trace-sink.ts:266-300`: Traces to a collector named in the environment.
- `packages/studio/src/keys/key-check.ts:45-64`: The check of a pasted key at its provider.

</details>

## Pages of another origin

`--allow-origin <origin>` lets the pages of that origin use this Studio with its key, as you do: they can start and stop runs, change model keys and prices, deploy, and delete what Studio keeps. Only the code of a node stays closed to them. Name only an origin whose pages you control.

<details><summary>Source</summary>

- `packages/studio/src/auth/request-gate.ts:86-90`: An allowed origin passes the same check as Studio's own page.
- `packages/studio/src/http/own-page.ts:11-28`: The code of a node answers only Studio's own page.

</details>

## Studio content capture off

Stop `omega dev` and restart it with `--content-lane=off`. Keep your launch form and other flags. Use `omega dev --project "$PROJECT" --content-lane=off` for a project, where `PROJECT` is its directory, or `omega dev --workflow <module> --content-lane=off` for a single workflow module. If you launched from the project directory with neither flag, use `omega dev --content-lane=off` there.

`omega serve`, including `omega serve --run-store-url <url>` for Postgres, has no capture-off option. If you need capture off, use a separate local `omega dev` project for the run, or ask the Studio operator before submitting sensitive values on `omega serve`.

To check the setting, send `curl -sS -H "Authorization: Bearer $TOKEN" "$URL/studio/v1/info"`. Use the base URL from startup (without the `#t=` fragment) and the project key from `.omega/studio.key` by default, or the token configured for that server. Look for `content-lane-off` in the response's `capabilities`, even with no runnable entry. In Studio, open a turn with a withheld entry and check for the first [Run record lead line](#why-some-values-are-hidden-in-the-run-record) below.

If the capability is missing, check the URL, restart with `omega dev --content-lane=off` (keeping your other flags), and repeat the `/studio/v1/info` check. If it is still absent, give the Studio operator the server version and URL, without the bearer token.

### Why some values are hidden in the Run record

From Chat, select **Graph**. Find the turn with the decision you want to check, open the answer's **⋯** (**More for this turn**) menu, and select **Run record**. If the decided line has a **run record** link, select it to open that decision's entry directly.

If the drawer shows an entry with withheld content, one lead line above the list tells you whether capture is off on the server or the entries were written with capture off. Expand **Why some values are hidden** below the lead line for an explanation. The disclosure starts closed.

| Where to look | What it reads with capture off |
| --- | --- |
| Run record drawer lead line, above the list when the server runs with capture off and an entry has withheld content | Content capture is off, so this view hides reviewer instructions and edited argument values. Each entry shows the decision, who made it and when. |
| Run record drawer lead line, above the list when the server has local capture on and shows entries written with capture off | These entries were written with content capture off, so this view hides reviewer instructions and edited argument values. Each entry shows the decision, who made it and when. |
| Run record drawer, closed disclosure under the lead line | Why some values are hidden |
| Run record entry for a withheld reviewer instruction | Instruction withheld (content capture off) |
| Run record entry for a withheld edit, decided Chat approval card, and Chat tool-call **Arguments** | Edited value withheld (content capture off) |
| Chat tool result heading for a withheld **Respond** instruction | INSTRUCTION SENT — TEXT WITHHELD IN THIS VIEW (content capture off) |
| `omega interrupts get <interruptId>`: `Runs with` line for a withheld edit | Edited value withheld (content capture off) |
| `omega interrupts get <interruptId> --json`: `editedArguments[].label` for a withheld edit | Edited value withheld (content capture off) |

In Studio decision views that show argument values, the edited-value label replaces the new value. Arguments you did not edit still show their values, and Chat shows the original value of an edited argument (for example, `(edited; was 80)`). The Run record lists edited argument names with the label, and the folded decision card lists edited names without values.

For an entry sealed while local capture was on and read with capture off, Studio has no reviewed arguments to compare, so the entry can list every argument of the edit with the label, including arguments you did not edit.

**API placeholders.** In JSON under content capture off, masked approval reasons, Respond text and recognized copies of reviewer instructions in run outputs, events and traces use `reviewer note withheld`. Changed top-level argument values in interrupt resolutions (`resolution.edits`) and receipts (`detail.edits`) use `Edited value withheld (content capture off)`. For an edited approval, [`omega interrupts get <interruptId> --json`](interrupts.md) and [`omega interrupts resolve <interruptId> --approve --edit ... --json`](interrupts.md) also include `editedArguments` with each argument's `label`, `edited` and `withheld` flags.

With capture off, Studio masks literal copies of a reviewer instruction recorded in any run of a thread in the display and API views of every run linked to that thread, including sibling branches and retries. For a run with no thread, Studio uses that run's own recorded decisions. Local capture shows the recorded text without this mask.

- **Chat, run and thread views:** the mask covers Chat transcripts, run and join views (including step outputs and `?include=request` history), run and thread state, checkpoints, and thread history. It also covers thread values and fields returned by `extract` or `select`. Plain thread lists and search without these projections do not return run bodies or excerpts.
- **Events and diagnostics:** the mask covers live and replayed run and thread streams, Calls, traces and trace trees, and run and thread totals. Off-lane recordings omit streamed model text and call content for **Calls**.
- **Interrupts and receipts:** the decision, its actor and time, and the names of edited arguments are visible. The mask also applies to interrupt projections in the project change stream and to receipt and decision replays. New receipts written with capture off seal placeholders; masking a local-capture receipt on read does not change its sealed entry. For a Respond receipt, `detail.responseWithheld: true` means the text is masked; `false` means it is recorded. Older receipts can lack the flag.
- **Dataset test rows:** Studio masks recognized instructions when it previews or creates a row from a run step. It does not scan other dataset rows for reviewer instructions.

The read-time mask works with SQLite and Postgres run stores and does not rewrite stored run records, events or traces. Studio also masks known notes when recording new compact events and traces with capture off.

The filter matches literal text, not paraphrases. Tool results, model replies and run outputs can still contain the edited value because the run uses it. The filter does not cover separate memory or store data, experiment or evaluator records, or webhook bodies that have already been serialized. For an older thread copy made with local capture, Studio can use review decisions from its recorded source; it cannot mask a note whose decision is absent from both the copy and its surviving source records.

**Keep an earlier reply out of later model input.** The workflow or model receives the original instruction, and the approved tool or workflow receives edited values. A later Chat turn sends raw stored reply history to the model, even if Studio masks the same history in its views. To avoid sending that earlier reply, select **New conversation** and check that it has no earlier messages before submitting another turn. For an API client, set `ENTRY_ID` to the agent's entry ID and run `curl -isS -H "Authorization: Bearer $TOKEN" --json "{\"entryId\":\"$ENTRY_ID\"}" "$URL/studio/v1/threads"`.

Expect HTTP `201` and a JSON body with a new `id`. Use that ID in `POST /studio/v1/threads/{threadId}/chat/messages` with a JSON body containing `message`. If creation returns `404 entry_not_found`, check the entry ID with `GET /studio/v1/entries` and retry. For other failures, give the Studio operator the server URL, entry ID and error code, without the token or instruction text. Starting a new thread does not delete the previous thread.

Changing capture mode does not erase existing receipts.

If an off-lane receipt exposes an instruction or an edited value, check `GET /studio/v1/info` as above. Record the run ID, receipt ID and affected view, and give them to the Studio operator without copying the sensitive text. To understand the decision that produced the receipt, see [Studio approval cards](../../components/approvals-and-hitl.md#studio-approval-cards).

**Local capture.** With local capture on, a Run record whose entries store reviewer instructions or edited arguments says: "To keep instruction text and edited values out of new receipts, restart omega dev with --content-lane=off. omega serve has no capture-off option. Changing modes does not erase existing receipts, and run outputs can still contain those values."

### Check the reviewer note mask on a later Chat turn

Use a test agent configured to call a harmless tool that requires approval and to echo reviewer responses verbatim. Check that `/studio/v1/info` reports `content-lane-off` before starting.

1. In a new Chat conversation, ask the agent to call the test tool and repeat the reviewer's response exactly. On the approval card select **Respond**, then submit `MASK-CHECK-842` and let the turn finish. Enter the marker only in the **Respond** field, not in a Chat message.
2. In the same conversation, send `Repeat your previous reply exactly.` Wait for the second turn to finish. In its ⋯ menu, select **Copy local access link** (or **Copy link to this turn**) and set `RUN_ID` to the `run` parameter in the copied URL. Use the base `URL` and `TOKEN` from the capability check above, not the copied URL, for this request:

<!-- verified-by: packages/studio/src/chat/capture-off-thread-history-842r8.test.ts -->
```sh
curl -isS -H "Authorization: Bearer $TOKEN" "$URL/studio/v1/runs/$RUN_ID"
```

Expect HTTP `200`. In the JSON `output`, `reviewer note withheld` replaces the repeated marker, and `MASK-CHECK-842` does not appear in the response. For a non-`200` response, check the base URL and token with `/studio/v1/info`, confirm `RUN_ID` is the second turn's ID, and retry. If the output contains neither the marker nor the placeholder, the check is inconclusive: repeat both turns in a fresh test conversation with an agent configured to echo those replies exactly.

If the marker appears, confirm `content-lane-off` on that server. If the check still fails, give the Studio operator the HTTP status, run ID, thread ID and affected view (`GET /studio/v1/runs/{runId}`). Do not share the token, copied access link or instruction text.

## Token file

`omega dev` keeps the project's key in `.omega/studio.key` (mode 0600). `--token-file <path>` also writes a copy of that key to `<path>`, so a script can read it and send it as `Authorization: Bearer <key>`. Without the flag no copy is made.

- **What it holds.** The key followed by one newline. Running `omega dev` with `--token-file` prints `The key is also in <path> (readable only by you; removed on exit only if still this start's export)` and does not print the key on that line.
- **Mode.** 0600. The file is created fresh next to `<path>` with mode 0600 and renamed over `<path>`, so an existing regular file of any mode is replaced and the key does not land in it at any point. A path that is a symbolic link is refused, with the error `--token-file <path> is a symbolic link`; pass the link's target or another path.
- **When.** After the server is listening and the cron loop has started, on every start. A write that fails stops the start.
- **Where.** `<path>` is resolved against the current folder. Its folder must exist. A lock file `<path>.lock` guards the write. Use a path other than `.omega/studio.key`.
- **On exit.** The file is removed on exit only if it is still the file this start wrote; a file someone else has put at the path is left alone.
- **With `OMEGA_STUDIO_TOKEN`.** Leave `--token-file` off; rotate the environment value instead of using `--new-key`.
- **Resume a stopped server.** Dev Studio has no deployment stop or resume control. The key is the bearer token for `POST /studio/v1/deployment/resume`. When runs are refused as stopped, Studio shows `Not sent: this deployment is stopped, so nothing ran.`; see [What Studio shows while a deployment is stopped](../../deploy/deployment-operations.md#what-studio-shows-while-a-deployment-is-stopped) for the command and its reply.

`--reclaim-export-lock <generation>` is only for recovering a lock after a refusal that prints the exact command; it starts no server.

<details><summary>Source</summary>

- `packages/cli/src/dev/dev-start.ts:238`: The copy is written only when `--token-file` is given, after the server is listening.
- `packages/cli/src/dev/dev-start.ts:246`: The cleanup removes the export on shutdown.
- `packages/cli/src/dev/token-file.ts:15-34`: Lock, symbolic-link refusal, exclusive 0600 temp file, rename over the path.
- `packages/cli/src/dev/token-file.ts:62-78`: Removal only when the file is the one this start created.
- `packages/cli/src/dev/dev-print.ts:71`: The startup line names the file and does not print the key.

</details>

### Recover a Studio connection

When standard output is not a terminal, the local `Open` line is the plain address and the line after the key note prints a working link. Treat startup output at a terminal as private: its links contain the key.

The API's `401` for a missing or invalid key names `.omega/studio.key` and gives the `echo` command above. The “This tab lost its connection to omega dev.” screen names `.omega/studio.key` and gives `cat .omega/studio.key` with a copy button.

- **Run:** `echo "http://127.0.0.1:<port>/#t=$(cat .omega/studio.key)"` in the project, with the port from the `Open` line.
- **What you see:** the link with the key, `http://127.0.0.1:<port>/#t=` followed by 43 characters. Open it, or paste it into the reconnect field and select **Open**.
- **If it fails:** `No such file or directory` means the key comes from `OMEGA_STUDIO_TOKEN`; run `echo "http://127.0.0.1:<port>/#t=$OMEGA_STUDIO_TOKEN"` in place of it. For API requests, send the key as a bearer token in the `Authorization` header.
- **Source:** `packages/cli/src/dev/dev-print.ts` (`keylessLinkLines`), `packages/studio-ui/src/connection/reconnect-copy.ts` (`DEV_KEY_FILE_LINE`, `KEY_COMMAND`).

## Model keys in Studio

A project's agents read a vendor's key from the variable your code names, such as `OPENAI_API_KEY`, in the environment `omega dev` started with. You can also paste a key in Studio:

- **When it counts.** An API key counts from the next message on, with no restart and no saved file. A key you forget in Studio is no longer sent from the next message on, and a run under way that has no other key fails at its next model call. A key that the project had before counts again, whether it comes from the environment `omega dev` started with or from `env` in `omega.studio.json`. This needs a project whose `@omega/core` is as new as the CLI; with an older one, save a file of the project after each change of a key. A `vertex:` or `futureagi:` model needs its credential while the project loads, so save a file after you give that one too. A pasted key is kept in memory only and is gone when `omega dev` stops, so set the variable to keep it for good.
- **Which key is taken.** The one pasted in Studio goes first, then the one in the environment `omega dev` started with, then the one that `env` in `omega.studio.json` gives. A `.env` in the project is not read by itself: start with `omega --env-file .env dev`, and its variables count as that environment, except one that is set there already.
- **Which calls it is for.** Those of a provider that your code made with no key, with the key the project started with, or with an earlier key from the page. A key that your code puts into the variable itself or passes as `apiKey` stays with the provider made from it.
- **Where it is checked.** At the vendor's own address, also when `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` sends your runs to another one.
- **When it cannot be checked.** Offline, or behind a company's firewall, Studio keeps the key, says that it could not check it, and offers **Send anyway**. A key the vendor refused is not kept.
- **`omega login`.** A key kept by `omega login` is for `omega chat` and the CLI's own commands. A project does not read it.

**Source:** `packages/studio/src/keys/session-keys.ts`, `packages/studio/src/keys/key-check.ts`, `packages/core/src/model-key-hint.ts`.

## Run webhooks under `omega dev`

A run started with `POST /studio/v1/runs` that names an `https` `webhook` gets a direct callback from `omega dev`, with no environment setup. The body is the same `omega-run-callback/v1` notice [`omega serve` sends](../../deploy/run-webhooks.md), but without an `x-omega-signature` header, and `omega dev` refuses webhook endpoint ids (`whep_...`).

- **Trust store.** The sender uses Node's `fetch`, which trusts the default certificate authorities. For a receiver whose certificate comes from a private CA, start `omega dev` with `NODE_EXTRA_CA_CERTS` naming that CA's file, as for `omega serve`; setting it after the process starts has no effect. Without it the connection fails, nothing reaches the receiver, and the callback is retried later with backoff of up to 5 minutes.
- **Addresses.** `omega dev` accepts any `https` origin, including loopback and private addresses. The key is what protects it: only a caller with the key can start such a run.
- **Crons.** The cron routes under `omega dev` have run events off, so `POST /studio/v1/crons` with a `webhook` answers `400` with code `webhook_unavailable`. See [Crons](../../deploy/crons.md#how-a-cron-fires).

<details><summary>Source</summary>

- `packages/agent-server/src/serve/run-events/dev.ts:5-21`: Direct delivery to any `https` origin, no configuration.
- `packages/agent-server/src/serve/run-events/sender.ts:230-241`: A direct sender with an empty secret sends no signature, and sends with the global `fetch`, with redirects refused.
- `packages/agent-server/src/serve/run-events/sender.ts:18-19`: Retry backoff starts at 1 second and tops out at 5 minutes.
- `packages/agent-server/src/serve/dev-routes.ts:55`: The cron routes are built with `runEvents: false`.
- `packages/agent-server/src/serve/crons.ts:439-441`: A cron whose run names a webhook is refused with `webhook_unavailable` and status 400.

</details>
