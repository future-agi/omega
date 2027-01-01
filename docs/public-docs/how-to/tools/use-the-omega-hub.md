# Use the Omega Hub
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/hub/use-the-omega-hub.ts applies-to=cli -->

Find an entry on Omega Hub, copy it into your project, run it with no key, then with yours. When you have changed it, publish it.

## When to use

- **You want a working starting point** rather than a blank file ([Find an entry](#find-an-entry)).
- **You want to see an agent run before you give it a key** ([Run it with no key](#run-it-with-no-key)).
- **You built something others could reuse** and want CI to keep it running ([Publish your own](#remix-it-or-publish-your-own)).

## When not to use

- **You only need one tool or MCP server in `omega chat`.** Install it directly ([Install a plugin](install-a-plugin.md), [Connect an MCP server](connect-an-mcp-server.md)).
- **You want someone else to host the run.** Entries run on your machine, with your keys ([Limits](#limits)).

## Before you start

- Install the published CLI: `npm install -g @future-agi/omega`. Use `--local`, `--from github:<owner>/<repo>@<sha-or-tag>`, or `hub:<publisher>/<name>` for the source you want.
- Node.js <!-- n: node-tested -->22<!-- /n -->, release 22.18 or later.
- To run with your model, that vendor's key in your shell or in a `.env` file.

## Steps

<!-- steps -->
### Find an entry

Start from a checkout (`--local` or `OMEGA_HUB_DIR`) or a GitHub repository (`--from github:<owner>/<repo>@<sha-or-tag>`). `show` prints key names, not values, and any disclosure:

<!-- verified-by: examples/docs/how-to/tools/hub/hub.test.ts -->
```bash
omega hub list --kind app --local
omega hub search café --local
omega hub show cafe-chat-page --local
```

Without a checkout, pass `--from github:<owner>/<repo>@<sha-or-tag>` (for example `--from github:future-agi/omega@<release>` or `github:future-agi/omega@main`). The archive is streamed and filtered on the fly to extract only `hub/**`, manifest-referenced source folders, and runner preloads.

With an optional hosted registry (`--registry <url>` or `OMEGA_HUB_REGISTRY`), omit `--local` and use `hub:<publisher>/<name>[@<version>]`:

<!-- verified-by: examples/docs/how-to/tools/hub/hub.test.ts -->
```bash
omega hub list --kind app --registry <url>
omega hub search café --registry <url>
omega hub show hub:future-agi/cafe-chat-page --registry <url>
```

<!-- verified-by: examples/docs/how-to/tools/hub/hub.test.ts -->
```text
hub:future-agi/cafe-chat-page      app
```

### Read what it needs

Every entry is a folder, `hub/<id>/`, whose manifest names what plays the model with no key, the live models, the call cap of one live run, and the keys it reads, by name only:

<!-- include: hub/cafe-chat-page/omega.hub.json -->
```json
{
  "$schema": "../../packages/hub/schema/omega.hub.schema.json",
  "schema": "omega-hub/v1",
  "id": "cafe-chat-page",
  "title": "A café chat page",
  "tagline": "A web page where visitors ask a café's agent about opening hours and today's menu, served by node:http.",
  "kind": "app",
  "cover": { "emoji": "☕", "from": "yellow", "to": "red" },
  "author": { "github": "future-agi", "name": "Future AGI", "kind": "maintainer" },
  "tags": ["web", "chat", "tools", "starter"],
  "difficulty": "starter",
  "license": "Apache-2.0",
  "added": "2026-10-08",
  "models": {
    "keyless": "scripted",
    "live": [
      { "model": "openai:gpt-6-luna", "keys": ["OPENAI_API_KEY"] },
      { "model": "anthropic:claude-sonnet-4-6", "keys": ["ANTHROPIC_API_KEY"] },
      { "model": "vertex:gemini-3.5-flash", "keys": ["OMEGA_VERTEX_CREDS"] }
    ],
    "maxCalls": 4
  },
  "keys": [
    { "name": "OPENAI_API_KEY", "why": "The café agent's model on OpenAI.", "get": "https://platform.openai.com/api-keys", "for": "live", "secret": true },
    { "name": "ANTHROPIC_API_KEY", "why": "The café agent's model on Anthropic.", "get": "https://console.anthropic.com/settings/keys", "for": "live", "secret": true },
    { "name": "OMEGA_VERTEX_CREDS", "why": "Path to a Vertex AI service-account file for Gemini.", "get": "https://cloud.google.com/vertex-ai/docs/start/cloud-environment", "for": "live", "secret": true }
  ],
  "requires": { "node": ">=22.13" },
  "run": { "keyless": ["node", "--import", "tsx", "main.ts"] },
  "test": "main.test.ts",
  "demo": { "cast": "demo.cast" },
  "files": ["main.ts", "server.ts", "agent.ts", "page.html", "main.test.ts"]
}
```

### Copy it into your project

`add` copies the files into `./<id>` and records the source, commit and a digest of the files in `.omega/hub.lock.json`. It does not run the entry's code:

<!-- verified-by: examples/docs/how-to/tools/hub/hub.test.ts -->
```bash
omega hub add cafe-chat-page
```

### Run it with no key

`run` runs your copy (`./<id>`, or `add --dir`), a checkout entry with `--local`, a hosted `hub:<publisher>/<name>` with `--registry <url>`, or a public source with `--from github:<owner>/<repo>@<sha-or-tag>` (with runner preloads, e.g. `github:future-agi/omega@<release>`). It strips live keys (`keys`, `*_API_KEY`, `*_TOKEN`, cloud credentials) and blocks non-loopback network access, but is no sandbox ([Limits](#limits)). A scripted model plays the agent:

<!-- verified-by: examples/docs/how-to/tools/hub/hub.test.ts -->
```bash
omega hub run cafe-chat-page
```

### Run it with your key

`--live` takes one of the models the manifest lists. It prints each key's name as `set` or `missing`, then runs with at most `maxCalls` model calls:

<!-- verified-by: examples/docs/how-to/tools/hub/hub.live.test.ts -->
```bash
export OPENAI_API_KEY=...
omega hub run cafe-chat-page --live openai:gpt-6-luna
```

### Remix it, or publish your own

`new --from` copies an entry and records it in `remix_of`; `new --kind` starts from the template for that kind. Then record the keyless run and run every check CI runs:

<!-- verified-by: examples/docs/how-to/tools/hub/hub-publish.test.ts -->
```bash
omega hub new my-cafe --from cafe-chat-page --author your-account
omega hub check my-cafe --record
```

Local `new` writes into the checkout's `hub/` folder; `new --from hub:<publisher>/<name>[@<version>]` (no checkout needed) and `add` write into your current folder. Pass `--dir path` to choose.

To publish to the registry, create a publisher and Hub token in Future AGI Hub settings. Fill in `version`, `author.github` and `disclosure`, then publish the scaffolded folder, not its parent. [Publish to the Hub](https://docs.futureagi.com/hub/submit) provides login and publish commands for the catalog's registry. Every uploaded version goes through automated checks and maintainer review.
<!-- /steps -->

## Check that it works

The add and keyless run, in a fresh project folder:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/hub/use-the-omega-hub.ts timeout=60 -->
```text
$ omega hub add cafe-chat-page --local
Copied 9 files of cafe-chat-page to cafe-chat-page (recorded in .omega/hub.lock.json).
It imports @omega/core.
omega hub run cafe-chat-page takes that from your Omega checkout. To start it with plain Node instead:
  cd cafe-chat-page
  npm install "@omega/core@npm:@future-agi/omega-core@^1"
  node main.ts
Next: omega hub run cafe-chat-page
$ omega hub run cafe-chat-page --local
Keyless run of cafe-chat-page. Scripted models play the agents; the runtime and the checks are real.
Running ./cafe-chat-page.

GET /  -> the "Café chat" page
POST /chat  you: When are you open on Saturday?
            café: On saturday we are open 9:00-15:00.   (tools: opening_hours)
POST /chat  you: What do you serve today?
            café: Today we serve flat white (3.20 EUR), cardamom bun (3.80 EUR), tomato soup (6.50 EUR).   (tools: menu)
Keep it running with `omega hub run cafe-chat-page -- --serve` and open the page in a browser to chat yourself.
```

## Variations

| Kind | What it is | `--install` does |
| --- | --- | --- |
| `app` | Something with a user surface: a web page, a voice line, a chat bot | nothing; run it |
| `agent` | One agent with tools, memory and guards | nothing; run it |
| `team` | Several agents: a supervisor, a society, a task tree | nothing; run it |
| `workflow` | A workflow: a saga, a gate, a nightly job | nothing; run it |
| `skill` | `SKILL.md` folders | `omega capability-packs inspect` and `plan` |
| `plugin` | An `omega.plugin.json` and its server | `omega plugins add --disabled` |
| `mcp` | An MCP server | `omega mcp add` (checkout required) |

`add` takes an entry from:

| Source | Write | What it checks and requires |
| --- | --- | --- |
| A checkout | `--local` (or `OMEGA_HUB_DIR`) | Reads `hub/` offline; requires a checkout |
| A GitHub tarball | `--from github:<owner>/<repo>@<sha-or-tag>` | Streams gunzip + tar up to 256 MiB compressed (64 MiB extracted); keeps `hub/**`, manifest `source` folders, and runner preloads, blocks links/escapes, rechecks entries. Works without a checkout (including full `future-agi/omega` release tags) |
| A hosted registry (optional) | `hub:<publisher>/<name>@<version>`, e.g. `omega hub add hub:future-agi/first-agent@1.0.0` | Verifies approval, bundle SHA-256, and file digest; mismatches end with "Nothing was installed". `add` and `new --from hub:...` need no checkout; `run hub:<publisher>/<name>` requires one |

A hosted Hub registry is optional; checkout and `--from github:<owner>/<repo>@<sha-or-tag>` sources need none. If using a staged registry, [sign in first](#if-something-goes-wrong). Your token goes only to `--registry`, else `OMEGA_HUB_REGISTRY`, else your login's registry—never to one named only in `.omega/hub.lock.json`. Public reads carry no token.

## The rules CI runs

CI runs `omega hub check` on every entry from a checkout; the Hub itself checks every upload:

| Rule | What it checks |
| --- | --- |
| R1-R2 | The manifest's shape, and that its `id` is its folder name |
| R3-R4 | The files: sizes, no links, no `node_modules`, no `.env` with values, a `package.json` with `"type": "module"` that asks only for Omega's packages, by published names such as `"@omega/core": "npm:@future-agi/omega-core@^1"`, scripts only by the names `build`, `dev`, `format`, `lint`, `start`, `test` and `typecheck`, no `bin`, no lock files or package manager settings, and `.env.example` naming every key. Of names that begin with a dot only `.env.example` and `.gitignore`. In a new version one `package.json`, other `.json` and `.yaml` files in a folder, and no settings as code at the top, such as `vitest.config.ts`. A warning for code that no file names, and for texts agents read by themselves, such as `AGENTS.md` |
| R5-R6 | The entry imports only `node:*` built-ins and Omega workspace packages (the packages under `packages/*`); every key a model needs is documented; no file matches its credential-value patterns |
| R7-R8 | Wording (no claims of adoption or guarantees, no exclamation marks) and the README's five sections |
| R9-R13 | The recording, remixes, dates and the license. A `source` folder keeps the rules of the entry folder; only texts that are not code may be larger, 1 MiB each and 2 MiB in all |
| R14 | The keyless test passes under the repository's sign-in guard and network guard, within 180 seconds |
| R15 | A fresh keyless run prints what `demo.cast` recorded |
| P1-P5 | In a pull request: one community entry, opened by its author, and only maintainers set `featured`, `hidden` or a maintainer author |

## Limits

> [!WARNING]
> **Limits.**
> - Hub entries import Omega packages by their short names, such as `@omega/core`. `omega hub run` from a checkout supports local copies; an installed CLI can fetch with `--from github:...` or a hosted `hub:<publisher>/<name>`. `omega hub add` prints the lines that start a copy with plain `node`.
> - `--from github:...` fetches public tarballs without credentials, up to 256 MiB compressed and 64 MiB extracted.
> - CI runs the keyless path only. A `models.live` model is called only when someone runs `omega hub check <id> --live <model> --stamp`, which records the date.
> - A registry install trusts the registry that served it: versions are not signed, and maintainer review is not a code audit.
> - Entry code runs with your permissions. `run` asks before it runs an entry that is not Omega's own, and `add` does not run code, but neither is a sandbox. Omega's own are those that `add` took from Omega's repository or an Official publisher. What changes in such a folder later runs without the question.

## If something goes wrong

| What you see | Why | What to do |
| --- | --- | --- |
| `this form requires an Omega checkout` | No checkout found | Without a checkout: `--from github:<owner>/<repo>@<sha-or-tag>` (e.g. `github:future-agi/omega@<release>`) for `list`/`search`/`show`/`add`/`run` (with runner preloads), or a hosted registry for `list`/`search`/`show`/`add`/`new --from hub:<publisher>/<name>`/`login`/`logout`/`status`/`outdated`. Checkout-only: `--local`/local-id forms, local `new` (`--kind` or local `--from`), `check`, `index`, `publish`, `run` (local copies or `hub:<publisher>/<name>`), and MCP `add --install` |
| `... is over the 256 MiB limit for a hub archive` | Tarball exceeds the 256 MiB compressed archive limit | Use a smaller repository, a local checkout (`--local` / `OMEGA_HUB_DIR`), or a hosted registry |
| `Cannot find package '@omega/core'` | The entry was started with plain `node` before its packages were installed. npm has them under their published names, and `@omega/core` there is not Omega's | In the entry's folder run `npm install`. If its `package.json` names no packages: `npm install "@omega/core@npm:@future-agi/omega-core@^1"` |
| `R15 ... the recording is stale at line N` | The run's output changed | `omega hub check <id> --record`; print fixed dates and ids, or add a `demo.redact` pattern |
| `OPENAI_API_KEY  missing` | The key is not in your shell or `--env-file` | Set it, then run again |
| `Removed from the Omega Hub: ...` | The entry, its digest or its bundle hash is on the Hub blocklist. `add` and `run` refuse it, copies already on disk included | Replace it. `omega hub outdated` fetches the list again and reports every removed, yanked or moved entry in your lock. `--allow-removed` runs it anyway, unless it was removed for a security issue |
| `"1.0.03" is not a version` | Versions are plain MAJOR.MINOR.PATCH with no leading zeros | Write `1.0.3` |
| `The Omega Hub at ... is not open to everyone yet` | The Hub is in its staged rollout and the request carried no Hub token | Create a token in the app's Hub settings, run `omega hub login --registry <url> --token-stdin` (or set `OMEGA_HUB_TOKEN`), then run the command again |
| `... has not admitted your organisation yet` | Your token's organisation is not in the Hub's current rollout stage | Ask your Future AGI contact for early access |
| `... is paused by its operators for now` | An operator paused the Hub or its installs | Try again after the time it prints |
| `a Hub registry entry is written with hub: in front` | You wrote `<publisher>/<name>@<version>` without `hub:` | Write `hub:<publisher>/<name>@<version>` |
| `R10 ... is not publisher/name@version` | A remix of a Hub registry version names it as `publisher/name@version` | Use the `remix_of` that `omega hub new <id> --from hub:<publisher>/<name>@<version>` wrote, replace the placeholder after "Derived from" in `disclosure.summary`, then `omega hub publish <id>` |

## Related

- [Omega Hub](../../showcases/community.md): the entries and how likes work.
- [Share your agent, team or skill](../../tutorials/share-your-agent.md): package a team and publish it.
- [packages/hub](../../reference/packages/hub.md): the entry format, validator and catalog.
