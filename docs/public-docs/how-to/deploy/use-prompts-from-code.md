# Use a deployment's prompts from code
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/prompt-library applies-to=sdk -->

Push versions of a prompt to a deployment, point a tag such as `prod` at one, read it back, and fill its variables, from TypeScript or Python.

## When to use

- Several services read one prompt, and you want to change it without redeploying them.
- You pin a service to a version or a tag, and read the history.

## When not to use

- You manage prompt files in a repository: [Version prompts](../models/version-prompts.md) covers `omega prompt push` and `omega prompt pull`.
- You only need to start an agent run: [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md).

## Before you start

- A deployment's URL and token ([Call a deployed agent from code](../../deploy/connect-to-a-deployment.md)). To try it, run this in a built checkout; it writes the token file, and its agent uses the `echo` model, so no model key ([Self-hosting](../../deploy/self-hosting.md)):
  `omega serve --project examples/docs/deploy/omega-deploy/support-bot --port 8787 --token-file .omega/prompts-token --create-token-file`
  The URL is `http://127.0.0.1:8787`, and the token is in that file.
- The JavaScript SDK ([Installation](../../get-started/installation.md)), or the [Python client](../../deploy/connect-from-python.md). Installing it with `pip` needs network access; in a checkout, `PYTHONPATH=sdks/python/omega_client/src` replaces the install.
- An unused prompt id (prompts cannot be deleted): `docs-greeting`, or `OMEGA_PROMPT_ID`.

In Python, use `client = connect(url, token=token)` from `omega_client`. A prompt is a dict plus `compile`. See `examples/docs/how-to/deploy/prompt-library/prompt_library.py`.

`get` and `pull` are one method, as are `push` and `create`. `compile` runs locally.

<details><summary>Source</summary>

Routes: `packages/studio/src/prompts/routes.ts`. JavaScript methods: `packages/sdk/src/remote/prompts.ts`. Python methods: `sdks/python/omega_client/src/omega_client/_prompts.py`.

</details>

## Steps

<!-- steps -->
### Push two versions

Without `variables`, each `{{name}}` in the template becomes a required string variable. Pushing the newest version's template again returns it with `created: false`; an older template makes a new version, so use a new prompt id per run. A push builds on the newest version, which the client reads first; `previousVersionId` skips that read. In Python, `previous_version_id=None` means not given.

Start the file with the import line the six blocks share:

<!-- include: examples/docs/how-to/deploy/prompt-library/prompt-library.ts#L2-L2 -->
```ts
import { connect, PromptCompileError, type RemoteAgentClient, type RemotePrompt } from "@omega/sdk";
```

<!-- include: examples/docs/how-to/deploy/prompt-library/prompt-library.ts#L4-L15 -->
```ts
// Step 1: push two versions of one prompt. Pushing the newest template again returns that version.
export async function pushVersions(client: RemoteAgentClient, id: string) {
  const first = await client.prompts.push(id, "Hello {{name}}, welcome to {{place}}.");
  const repeated = await client.prompts.push(id, "Hello {{name}}, welcome to {{place}}.");
  const second = await client.prompts.push(id, "Hi {{name}}! Welcome to {{place}}.", {
    variables: [
      { name: "name", type: "string", required: true },
      { name: "place", type: "string", required: false, defaultValue: "Omega" }
    ]
  });
  return { first, repeated, second };
}
```

In Python: `first = client.prompts.push(prompt_id, "Hello {{name}}.")`, then `first["created"]`.

### Tag versions and list their pointers

`tag` sets or moves a pointer. `get` reads the newest version, one by tag, or one by version id or number. A version's `tags` are the names given at push; `list()` shows each prompt's current tag map.

`tags()` calls `GET /studio/v1/prompts/{promptId}/tags`. It returns `protocol`, `promptId`, and `tags`, sorted by tag, with `tag`, `versionId`, and `updatedAt` in each entry.

<!-- include: examples/docs/how-to/deploy/prompt-library/prompt-library.ts#L17-L29 -->
```ts
// Step 2: set two tags, list their pointers and read versions.
export async function readVersions(
  client: RemoteAgentClient, id: string, first: RemotePrompt, second: RemotePrompt
) {
  const untagged = await client.prompts.tags(id);
  const tagged = await client.prompts.tag(id, "prod", first.id);
  await client.prompts.tag(id, "beta", second.id);
  const pointers = await client.prompts.tags(id);
  const prod = await client.prompts.get(id, { tag: "prod" });
  const one = await client.prompts.get(id, { version: 1 });
  const latest = await client.prompts.get(id);
  return { untagged, tagged, pointers, prod, one, latest };
}
```

In Python, read `client.prompts.tags(prompt_id)["tags"]`; in TypeScript, read `(await client.prompts.tags(id)).tags`. Both give `[]` for an untagged prompt and raise 404 `prompt_not_found` for an unknown id.

### Fill the variables

`compile` replaces each `{{name}}` with its value, converted to the variable's type; a default fills a variable you leave out.

<!-- include: examples/docs/how-to/deploy/prompt-library/prompt-library.ts#L31-L37 -->
```ts
// Step 3: fill a prompt's variables. A default fills a variable you leave out.
export function compileExamples(prod: RemotePrompt, latest: RemotePrompt) {
  return {
    prod: prod.compile({ name: "Ada", place: "the lab" }),
    latest: latest.compile({ name: "Ada" })
  };
}
```

### See which variable is missing

A required variable with no value and no default raises `PromptCompileError`. Its `missing` list names every such variable.

<!-- include: examples/docs/how-to/deploy/prompt-library/prompt-library.ts#L39-L48 -->
```ts
// Step 4: a variable with no value and no default is named in the error.
export function missingVariable(prod: RemotePrompt) {
  try {
    prod.compile({ name: "Ada" });
  } catch (error) {
    if (!(error instanceof PromptCompileError)) throw error;
    return { message: error.message, missing: error.missing };
  }
  throw new Error("compile should have refused a missing variable");
}
```

### List the library and a prompt's history

`list` returns each prompt with its newest version number and tags. `versions` returns one prompt's versions, newest first. Both take `limit` and `cursor`.

<!-- include: examples/docs/how-to/deploy/prompt-library/prompt-library.ts#L50-L55 -->
```ts
// Step 5: list the library and a prompt's versions, newest first.
export async function listLibrary(client: RemoteAgentClient, id: string) {
  const prompts = await client.prompts.list();
  const versions = await client.prompts.versions(id);
  return { prompts, versions };
}
```

### Run the steps

Put the import line and the six blocks in one file, such as `prompts.ts`, at the root of the built checkout (it resolves `@omega/sdk`, and its `package.json` sets `"type": "module"`), and add `await main();` at the end. Set `OMEGA_URL` and `OMEGA_TOKEN` to the deployment's URL and token, not its digest, and run `node --import tsx prompts.ts`. `main` connects and runs the steps in order. In Python, from the checkout, with the same two variables: `OMEGA_PY_CLIENT=sdks/python/omega_client/src python3 examples/docs/how-to/deploy/prompt-library/prompt_library.py`; the file needs `OMEGA_PY_CLIENT`.

<!-- include: examples/docs/how-to/deploy/prompt-library/prompt-library.ts#L57-L71 -->
```ts
// Step 6: connect with the deployment's URL and bearer token, not its digest, and run the steps.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? "",
  id = process.env.OMEGA_PROMPT_ID ?? "docs-greeting"
) {
  const client = connect(url, { token });
  const pushed = await pushVersions(client, id);
  const read = await readVersions(client, id, pushed.first, pushed.second);
  const filled = compileExamples(read.prod, read.latest);
  const missing = missingVariable(read.prod);
  const library = await listLibrary(client, id);
  const result = { pushed, read, filled, missing, library };
  console.log(JSON.stringify(result));
  return result;
}
```
<!-- /steps -->

| Limit | Value |
| --- | --- |
| Template | Nonblank, at most 64 KiB |
| Variables | At most 100 per prompt |
| Prompt id | At most 200 characters |
| Tag | 1 to 64 lowercase letters, digits, dots, dashes or underscores |
| Secrets | A deployment secret value or a secret shape is refused; see [Secret shapes](#secret-shapes) |

## Secret shapes

A push with a deployment secret value or one of these shapes in any text it carries is refused with 422 `secret_in_prompt`. The refusal names the field and the class, not the matched text, and nothing is written. A key needs its prefix and a body of the minimum length. Short forms and prose pass: `sk-learn`, `sk-ant-api03-abc` and "the `ghp_` prefix".

| Class | Refused | Minimum |
| --- | --- | --- |
| `openai-key` | `sk-`, then any number of segments of letters and digits that each end in `-`, then a last segment of letters, digits and `_`. `sk-proj-`, `sk-svcacct-`, `sk-admin-`, `sk-or-` and `sk-lf-` keys are in this class, also with a `-` near their end. | Last segment: 20 characters |
| `anthropic-key` | The `openai-key` form that starts with `sk-ant-`. | Last segment: 20 characters |
| `github-token` | `ghp_`, `gho_`, `ghu_`, `ghs_` or `ghr_` plus letters and digits; `github_pat_` plus letters, digits and `_`; or `ghs_` plus the number of an app, `_` and a JSON Web Token | 30 characters, 40 characters, the whole token |
| `stripe-key` | `sk_live_` or `rk_live_` plus letters and digits; or `whsec_` plus letters and digits | 16 and 24 characters |
| `aws-access-key-id` | `AKIA` or `ASIA` plus capital letters and digits | Exactly 16 characters |
| `huggingface-token` | `hf_` plus letters and digits | 30 characters |
| `slack-token` | `xoxa-`, `xoxb-`, `xoxp-`, `xoxo-`, `xoxs-` or `xoxr-` plus letters, digits and `-`; or a whole `xapp-` or `xoxe-` token | 10 characters |
| `google-api-key` | `AIza` plus letters, digits, `_` and `-`; or `AQ.` plus the same, with a digit among the first 41 | Exactly 35 characters; 40 characters |
| `groq-key` | `gsk_` plus letters and digits | 40 characters |
| `xai-key` | `xai-` plus letters and digits | 40 characters |
| `fireworks-key` | `fw_` plus letters and digits, with at least one capital letter or digit | 20 characters |
| `together-key` | `tgp_v1_` plus letters, digits, `_` and `-` | 20 characters |
| `bedrock-key` | `ABSK` or `bedrock-api-key-` plus letters, digits, `+` and `/` | 40 and 100 characters |
| `tavily-key` | `tvly-` plus letters, digits and `-` | 20 characters |
| `pinecone-key` | `pcsk_` plus letters, digits and `_` | 20 characters |
| `e2b-key` | `e2b_` plus lowercase hex digits | 20 characters |
| `daytona-key` | `dtn_` plus lowercase hex digits | 20 characters |
| `json-web-token` | `eyJ`, a dot, `eyJ`, a dot, and a third part, each part of letters, digits, `_` and `-` | 8 characters after each `eyJ` and in the third part |
| `private-key` | A PEM block from a five-dash `BEGIN PRIVATE KEY` header to its matching `END PRIVATE KEY` footer, with an optional word such as `RSA` before `PRIVATE` | The whole block |

The server also refuses these without naming a class:

| Shape | Refused | Minimum |
| --- | --- | --- |
| AWS key id | `AKIA`, `ASIA`, `AROA`, `AIDA`, `ANPA`, `ANVA` or `APKA` plus capital letters and digits | 16 characters |
| Private-key header | A five-dash `BEGIN PRIVATE KEY` header, with or without `RSA` or `EC`, on its own | The header |
| Assignment | `password`, `secret`, `api_key`, `auth_token` or `access_token`, then `=` or `:` and a value | 6 characters |
| Bearer literal | `Bearer` and a token | 1 character |
| Hex | Lowercase hex digits | 64 characters |
| Long run | Letters, digits, `+` and `/` | 60 characters |

## Check that it works

The test runs every step of both examples against a real `omega serve` on 127.0.0.1, with no model key.

<!-- verified-by: examples/docs/how-to/deploy/prompt-library/prompt-library.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts --test \
  examples/docs/how-to/deploy/prompt-library/prompt-library.test.ts
```

## If something goes wrong

- **`PromptCompileError`.** It names the variables to pass.
- **404 `prompt_not_found`.** No prompt has that id; push one.
- **404 `version_not_found`.** The prompt exists, but that version or tag does not, such as an unknown tag.
- **422 `invalid_prompt`.** A limit above is broken, such as 101 variables or a template over 64 KiB.
- **`invalid_request`, status `null` (`None`).** The client refused the call before sending it.
- **409 `version_conflict`.** Another push landed first; `details.latestVersionId` names the newest. Read it with `prompts.get()`, apply your change, and push again.
- **422 `secret_in_prompt`.** The named field holds a deployment secret value or a secret shape (see [Secret shapes](#secret-shapes)). Remove it and push again.
- **401 or 403.** The message names the request. Use the deployment's own token, one that may write prompts.

<details><summary>Source</summary>

Conflict and unchanged push: `packages/studio/src/prompts/store.ts`. Secret refusal: `packages/studio/src/prompts/routes.ts`.

</details>

## Related

<!-- cards -->
- [Version prompts](../models/version-prompts.md): the `omega prompt` commands.
- [Connect from Python](../../deploy/connect-from-python.md): install and use the Python client.
- [SDK and core exports](../../reference/sdk-api.md): public JavaScript exports.
<!-- /cards -->
