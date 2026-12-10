# Browse the web inside an allow-list: the code of the tutorial

The code of [Browse the web inside an allow-list](../../../../docs/public-docs/tutorials/browse-the-web.md).
Each step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `01-allow-one-site.ts` | A governed browser agent that may open and act on one site, with an exact-origin network boundary |
| `02-browse-and-extract.ts` | A task that reads a table, follows a link by its role and name and answers from the page |
| `03-refuse-a-redirect.ts` | A link that redirects to another site, run with the host gate alone and with the origin boundary |
| `04-approve-a-form-post.ts` | A person approves each click and keystroke, after the host gate, before it runs |
| `challenges/` | The solutions to the page's challenges, with their tests |

`sites.ts` is the web the agent browses: a lamp shop at `http://127.0.0.1:<port>/`, and another
site at `http://localhost:<port>/` that is never on the list. Both run on loopback and log the
requests they receive.

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies, `replies.ts` holds those replies, and `checkpoints.test.ts` checks every step. `model.ts`
picks the provider and starts the practice sites when you run a step file yourself.

## Run it

From the repository root, after `pnpm install && pnpm build` and, once per machine,
`pnpm --filter @omega/browser-tools-provider exec playwright install chromium` (on Linux, add
`--with-deps` to install the system libraries Chromium needs, as CI does):

```sh
pnpm docs:snippets --only tutorials/browse-the-web     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/browse-the-web/checkpoint.ts 3   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx \
  --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/tutorials/browse-the-web/02-browse-and-extract.ts
```

The loader resolves `@omega/browser-tools-provider`, which the repository root does not link.

A step file run directly calls the vendor and bills your account; the browser only visits the two
practice sites. Pass another `vendor:model` id as the first argument, or set `OMEGA_LIVE_VERTEX=1`
and `OMEGA_VERTEX_CREDS` for Vertex AI. Step 4 asks you at the terminal before each click and
keystroke.

## Use it as a template

To start your own browser agent from this one, copy `01-allow-one-site.ts` to
`04-approve-a-form-post.ts`, `model.ts` and `sites.ts` into your project, then:

- Replace the practice sites with the site your agent should use, in both `allowedDomains` and
  `allowedOrigins`. A step file run directly starts the practice sites with `model.ts`'s
  `withPracticeSites`, which imports `sites.ts`: call each step's `main` with your site's URL
  instead, and drop `withPracticeSites` and `sites.ts`.
- The step files import `@omega/core` and `@omega/browser-tools-provider`. Neither is published to
  npm: your project needs them from a built checkout of this repository.
- The tests replay the model with `withReplay` and `replyExchange` from `@omega/core/testing` and take the
  model ids from `examples/docs/_shared/models.ts`: replace `MODELS` with your own model ids.
