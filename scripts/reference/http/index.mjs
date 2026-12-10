import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { stableJson } from "../cli/shard-io.mjs";
import { sha16 } from "../model/hash.mjs";
import { webOpenApi } from "./openapi.mjs";
import { readWebRoutes } from "./routes.mjs";

export const language = "http";

const ID = "http:omega-web";
const WEB_SOURCE = path.join("packages", "cli", "src", "web-command.ts");

export function availability({ repoRoot }) {
  return existsSync(path.join(repoRoot, WEB_SOURCE)) ? { ok: true } : { notApplicable: `this repository has no ${WEB_SOURCE}` };
}

/**
 * One manifest line per route of `omega web`, like the symbol manifests: the operation's shape (without its
 * prose and source position) and its description are hashed, so a PR diff of docs/api-surface/http reads as a
 * route change and a moved handler is not one.
 */
export function routeManifest(document) {
  const lines = [];
  for (const [route, methods] of Object.entries(document.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods)) {
      const { summary, description, "x-omega-source": _source, ...shape } = operation;
      lines.push({
        id: `${ID}/${method.toUpperCase()} ${route}`,
        kind: "route",
        signature: sha16(stableJson(shape)),
        doc: sha16(description ?? ""),
        documented: Boolean(description),
        operationId: operation.operationId
      });
    }
  }
  return lines.length === 0 ? "[]\n" : `[\n${lines.map((l) => `  ${JSON.stringify(l)}`).join(",\n")}\n]\n`;
}

/**
 * Driver contract: `extract({ repoRoot, packages? })` -> `{ language, shards, surfaceFiles, outFiles, undocumented, stats }`.
 * The HTTP surface is an OpenAPI document, not a reference shard: the route manifest goes to docs/api-surface/http
 * (checked like the others), the full document only to `--out` (as http/omega-web.openapi.json) for the site.
 */
export async function extract({ repoRoot, packages }) {
  if (packages?.length && !packages.includes("omega-web")) return { language, shards: [] };
  const { routes } = readWebRoutes(repoRoot);
  const version = JSON.parse(readFileSync(path.join(repoRoot, "packages", "cli", "package.json"), "utf8")).version;
  const document = webOpenApi({ routes, version });
  const undocumented = routes.filter((r) => !r.summary).length;
  return {
    language,
    shards: [],
    surfaceFiles: [{ path: "http/omega-web.json", text: routeManifest(document) }],
    outFiles: [{ path: "http/omega-web.openapi.json", text: stableJson(document) }],
    undocumented: { [ID]: undocumented },
    stats: { routes: routes.length, undocumented }
  };
}
