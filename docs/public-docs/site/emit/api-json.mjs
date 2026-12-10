/**
 * @module emit/api-json
 *
 * The static JSON API (docs spec A4.6 item 4, AR-10): `api/pages.json`, `api/symbols.json`,
 * `api/options/<Type>.json` with `api/options/index.json`, `api/examples.json` and
 * `api/errors.json`. emit/_api.mjs builds the data, from the same pages as the HTML;
 * emit/_shapes.mjs is the documented shape of each file, checked before it is written.
 * Plain files: any static host serves them, and a tool reads them from disk (the local
 * docs MCP server does). Keys keep a fixed order and there is no timestamp, so two builds
 * of one commit write the same bytes.
 */

import { agentContext } from "./_agent.mjs";
import { errorsJson, examplesJson, optionsJson, pagesJson, symbolsJson } from "./_api.mjs";
import { assertShape } from "./_shapes.mjs";

/** Every API file of one build, as `{ path: value }`. */
export function apiFiles(site) {
  const files = {
    "api/pages.json": pagesJson(site),
    "api/symbols.json": symbolsJson(site),
    "api/examples.json": examplesJson(site),
    "api/errors.json": errorsJson(site)
  };
  const options = optionsJson(site);
  for (const { file, document } of options.documents) files[`api/options/${file}`] = document;
  files["api/options/index.json"] = options.index;
  return files;
}

export const emitter = {
  name: "api-json",
  order: 48,
  async emit(site) {
    const context = agentContext(site);
    let total = 0;
    for (const [file, value] of Object.entries(apiFiles(site))) {
      assertShape(file, value);
      const text = `${JSON.stringify(value, null, 2)}\n`;
      total += Buffer.byteLength(text, "utf8");
      if (!file.startsWith("api/options/") || file === "api/options/index.json") context.record(file, text);
      await site.writeFile(file, text);
    }
    site.result.agentOutputs.files["api/**"] = { bytes: total };
  }
};
