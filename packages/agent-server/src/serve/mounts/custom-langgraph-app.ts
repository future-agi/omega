// A Python LangGraph project's langgraph.json `http.app` on the custom mount's existing ASGI path (custom.ts): one
// uvicorn child at the root that answers only the routes its Starlette routes table declares, never a built-in path.
import { existsSync } from "node:fs";
import path from "node:path";
import { discoverStudioProject } from "@omega/studio";

type Matcher = (pathname: string) => boolean;
/** The declaration custom.ts serves like an ASGI mount; `patterns` are filled from the app's own routes table at startup. */
export type LangGraphApp = {
  asgi: string; prefix: "/"; authorize: { method: string; path: string }; appFile: string; selector: string; patterns: Matcher[];
  /** The config's inline `env`, set for the app's child as it is for the graph bridge. */
  variables: Readonly<Record<string, string>>;
};
// Beyond the custom mounts' reserved namespaces, the root app must also leave these to the mounts and launcher that answer them;
// the front server rewrites /deployment/stop and /deployment/resume to the built-in API before any mount is chosen.
const LANGGRAPH_RESERVED = ["v1", "channels", ".well-known", "__omega_asgi", "deployment"];
// The launcher's fixed refusals (_asgi_launch.py); any other child output stays private.
const LAUNCH_REFUSALS = ["Python imported the app from a different file", "the app has no Starlette routes table", "the app has a route without a path"];

/** The app a runnable Python langgraph.json names; Studio already checked its selector and file. Imports nothing. */
export function langGraphApp(root: string, projectPath: string): LangGraphApp | undefined {
  if (!existsSync(path.join(root, "langgraph.json"))) return undefined;
  let project: ReturnType<typeof discoverStudioProject>;
  try { project = discoverStudioProject(projectPath); }
  catch { return undefined; } // The worker reports project errors; no app is mounted.
  const selected = project.langgraphHttpApp;
  return selected === undefined ? undefined : {
    variables: project.langgraphEnv ?? {},
    asgi: selected.app, prefix: "/", authorize: { method: "GET", path: "/studio/v1/info" },
    appFile: selected.module, selector: `${selected.module}:${selected.export}`, patterns: []
  };
}

/** Starlette matches the decoded path; the front server's pathname is still percent-encoded. */
export function langGraphAppMatches(app: LangGraphApp, pathname: string): boolean {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }
  return app.patterns.some(pattern => pattern(decoded));
}

/** The startup failure for the app's child; only the launcher's fixed refusals are named. */
export function langGraphAppFailure(app: LangGraphApp, error: unknown, detail: string): Error {
  const refusal = error instanceof Error
    ? LAUNCH_REFUSALS.find(reason => error.message === `ASGI application did not become ready: omega-http-app: ${reason}`) : undefined;
  return new Error(`langgraph.json http.app ${app.selector} failed to start: ${refusal ?? detail}`);
}

/**
 * Reads the started child's routes table into `app.patterns`, or returns why a route would shadow the built-in API
 * (`reserved`: first path segments) or the manifest's own custom HTTP (`taken`: their first path segments).
 */
export async function loadLangGraphRoutes(app: LangGraphApp, fetch: (request: Request) => Promise<Response>,
  reserved: readonly string[], taken: readonly string[]): Promise<string | undefined> {
  const table: unknown = await (await fetch(new Request("http://custom.invalid/__omega_asgi/routes"))).json();
  const rows = table !== null && typeof table === "object" && Object.hasOwn(table, "routes") ? (table as { routes: unknown }).routes : undefined;
  if (!Array.isArray(rows)) return "langgraph.json http.app reported no routes table";
  const patterns: Matcher[] = [];
  for (const row of rows as unknown[]) {
    const fields = row !== null && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : {};
    const template = typeof fields.path === "string" && typeof fields.mount === "boolean" ? fields.path : undefined;
    if (template === undefined || (template !== "" && !template.startsWith("/"))) return "langgraph.json http.app reported an invalid route";
    const name = template === "" ? "/" : template, first = name.split("/")[1]!;
    if (first === "" || first.includes("{") || reserved.includes(first) || LANGGRAPH_RESERVED.includes(first)) {
      return `langgraph.json http.app route ${name} would shadow the built-in API${first === "" || first.includes("{") ? "" : ` under /${first}`}; serve custom routes outside the built-in paths`;
    }
    if (taken.includes(first)) return `langgraph.json http.app route ${name} collides with omega.studio.json custom HTTP under /${first}`;
    const pattern = routePattern(template, fields.mount === true);
    if (pattern === undefined) return `langgraph.json http.app route ${name} has a path parameter this server cannot match`;
    patterns.push(pattern);
  }
  app.patterns.push(...patterns);
  return undefined;
}

/** A Starlette route (exact) or Mount (it and its subpaths) template: `{name}` matches one segment, `{name:path}` the rest. */
function routePattern(template: string, mount: boolean): Matcher | undefined {
  let source = "";
  for (const part of template.split(/(\{[^{}]*\})/)) {
    if (!part.startsWith("{")) { source += part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); continue; }
    const parameter = /^\{[A-Za-z_]\w*(?::(\w+))?\}$/.exec(part);
    if (parameter === null) return undefined;
    source += parameter[1] === "path" ? ".*" : "[^/]+";
  }
  const pattern = new RegExp(mount ? `^${source}(?:/.*)?$` : `^${source}$`, "su");
  return pathname => pattern.test(pathname);
}
