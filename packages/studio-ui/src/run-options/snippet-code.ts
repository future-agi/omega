import type { StudioRunView } from "@omega/studio-protocol/client";

export type SnippetLanguage = "curl" | "typescript" | "python";

/**
 * The module a reader imports the Studio client from: studio-protocol's published name (release/distribution.json:
 * names.npm + "-studio-protocol"; snippet-published-name.test.ts pins it). The workspace name is internal only, and an
 * @omega/ import line in the page's bundle would stop the release staging.
 */
export const STUDIO_CLIENT_PUBLISHED_MODULE = "@future-agi/omega-studio-protocol/client";
const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** Only request fields, never connection credentials, metadata or output. Missing input is not an empty input. */
export function buildRunSnippets(view: StudioRunView, baseUrl: string): Readonly<Record<SnippetLanguage, string>> | undefined {
  // Core appends checkpoints in order; step.input may already have inputFrom/config.input applied.
  const state = view.checkpoints[0]?.state;
  const input = state !== undefined && Object.hasOwn(state, "input") ? state.input : undefined;
  if (view.entryId === null || input === undefined) return undefined;
  const preset = Object.hasOwn(view, "preset") ? view.preset : undefined;
  // Explicit null preserves an as-written run even if the entry now has a default preset.
  const body = JSON.stringify({ entry: view.entryId, input, preset: preset === undefined ? null : { id: preset.id, version: preset.version }, ...chosenModel(view) }, null, 2);
  const origin = new URL(baseUrl).origin;
  const url = origin + (view.threadId === null ? "/studio/v1/runs" : `/studio/v1/threads/${encodeURIComponent(view.threadId)}/runs`);
  const call = view.threadId === null ? "run(" : `runOnThread(${JSON.stringify(view.threadId)}, `;
  // JSON's __proto__ is data, not JavaScript object-literal prototype syntax.
  const tsBody = body.replace(/^(\s*)"__proto__":/gm, '$1["__proto__"]:');
  const pythonBody = body.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  return {
    curl: `curl -X POST ${shellQuote(url)} \\\n  -H "Authorization: Bearer $OMEGA_TOKEN" \\\n  -H 'Content-Type: application/json' \\\n  --data-raw ${shellQuote(body)}`,
    typescript: `import { StudioClient } from "${STUDIO_CLIENT_PUBLISHED_MODULE}";\n\nconst client = new StudioClient({\n  baseUrl: ${JSON.stringify(origin)},\n  token: process.env.OMEGA_TOKEN!\n});\n\nconst run = await client.${call}${tsBody});\nconsole.log(run);`,
    python: `import json\nimport os\nimport httpx\n\nresponse = httpx.post(\n    ${JSON.stringify(url)},\n    headers={"Authorization": "Bearer " + os.environ["OMEGA_TOKEN"]},\n    json=json.loads('''${pythonBody}'''),\n    timeout=None,\n)\nresponse.raise_for_status()\nprint(response.json())`
  };
}

/** The model that the person chose for the run; none where the agent's or the assistant's ran. */
function chosenModel(view: StudioRunView): { readonly model?: string } {
  const model = Object.hasOwn(view, "model") ? view.model?.requested : undefined;
  return model === undefined ? {} : { model };
}
