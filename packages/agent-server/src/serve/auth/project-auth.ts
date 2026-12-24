import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { bridgeChildOwner, bridgeDataRoot, bridgeHostConfiguration } from "@omega/studio-adapter-bridge";
import { importedLangGraphAuth, importUserModule, readConfinedManifestEnv } from "@omega/studio";
import { LAYOUT_H_JS_AUTH_REFUSAL, layoutHChildIdentity, layoutHRefusal, LayoutHRefusal } from "../layout-h.js";
import { parseStudioProjectManifest, STUDIO_PROJECT_AUTH_PATH_PATTERN } from "@omega/studio-protocol";
import type { ServeAuthenticate, ServeAuthHandlers } from "./actions.js";
import { startLangGraphAuth } from "./langgraph-auth.js";
import { authKeyValid, startPythonAuth, type PythonAuthHandOff } from "./python-auth.js";
import { principalStorePolicy, type ServeStorePolicy } from "./store-policy.js";

const ERROR = "Invalid project auth configuration";
// Capture exec itself: a captured test would still look up the mutable exec method.
const authPathExec = RegExp.prototype.exec.bind(STUDIO_PROJECT_AUTH_PATH_PATTERN);
function check(value: unknown): asserts value { if (!value) throw new Error(ERROR); }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The Layout H hand-off of a Python auth worker: the child identity and host configuration the bridges are given (the server's start
 * environment and this process's), the bridge data root of the project, and OMEGA_AUTH_PYTHON from the host's own environment. The decision
 * itself is the caller's; this only reads the owner it names. Undefined when no owner is named (the worker start then refuses).
 */
export function pythonAuthHandOff(root: string, env: NodeJS.ProcessEnv | undefined): PythonAuthHandOff | undefined {
  const hostConfiguration: Record<string, string | undefined> = { ...bridgeHostConfiguration(env ?? {}), ...bridgeHostConfiguration(process.env) };
  // The same precedence as the owner above: this process's value over the server's start environment's.
  const python = (Object.hasOwn(process.env, "OMEGA_AUTH_PYTHON") ? process.env.OMEGA_AUTH_PYTHON : undefined) ?? (env !== undefined && Object.hasOwn(env, "OMEGA_AUTH_PYTHON") ? env.OMEGA_AUTH_PYTHON : undefined);
  if (python !== undefined) hostConfiguration.OMEGA_AUTH_PYTHON = python;
  let owner: ReturnType<typeof bridgeChildOwner>;
  try { owner = bridgeChildOwner(hostConfiguration as Record<string, string>); } catch { return undefined; }
  if (owner === undefined) return undefined;
  return { owner, dataRoot: bridgeDataRoot(root, env ?? process.env), hostConfiguration, ...(env === undefined ? {} : { environment: env }) };
}

/**
 * Trusted host deployment code, loaded before worker/server resources; not a worker isolation boundary. A `.py` policy
 * runs in a worker process of its own (python-auth.ts), which `close` stops. A langgraph.json `auth.path` worker's
 * environment is built from `env`, the server's environment (AgentServerOptions.env), not the parent process's.
 */
export async function loadProjectAuth(projectPath: string, env?: NodeJS.ProcessEnv, layoutH?: boolean): Promise<{ readonly authenticate: ServeAuthenticate; readonly auth?: ServeAuthHandlers; readonly storePolicy?: ServeStorePolicy; readonly close?: () => Promise<void> } | undefined> {
  try {
    const directory = (await stat(projectPath)).isDirectory();
    const root = await realpath(directory ? projectPath : path.dirname(projectPath));
    const manifest = directory ? path.join(root, "omega.studio.json") : projectPath;
    // A root langgraph.json `auth.path` names a langgraph_sdk.Auth (langgraph-auth.ts); with a manifest `auth` too, neither runs.
    if (directory && !existsSync(manifest)) {
      const langGraph = importedLangGraphAuth(root);
      const handOff = (layoutH ?? layoutHChildIdentity()) ? pythonAuthHandOff(root, env) : undefined;
      return langGraph === undefined ? undefined : await startLangGraphAuth(root, langGraph, { ...(env === undefined ? {} : { env }), ...(layoutH === undefined ? {} : { layoutH }), ...(handOff === undefined ? {} : { handOff }) });
    }
    const manifestFile = await realpath(manifest);
    check(inside(root, manifestFile) && (await stat(manifestFile)).isFile());
    const parsed = parseStudioProjectManifest(JSON.parse(decodeProjectText(await readFile(manifestFile))));
    const declaration = parsed.auth;
    // Only a manifest that names the root langgraph.json runs its auth.path.
    const langGraph = parsed.foreignSources?.some(source => source.format === "langgraph" && path.resolve(root, source.path) === path.join(root, "langgraph.json"))
      ? importedLangGraphAuth(root) : undefined;
    const handOff = (layoutH ?? layoutHChildIdentity()) ? pythonAuthHandOff(root, env) : undefined;
    if (declaration === undefined) return langGraph === undefined ? undefined : await startLangGraphAuth(root, langGraph, { ...(env === undefined ? {} : { env }), ...(layoutH === undefined ? {} : { layoutH }), ...(handOff === undefined ? {} : { handOff }) });
    check(langGraph === undefined);
    const [module, name] = declaration.path.split(":") as [string, string];
    const file = await realpath(path.resolve(root, module));
    check(inside(root, file) && (await stat(file)).isFile());
    const reference = `./${path.relative(root, file).split(path.sep).join("/")}`;
    check(authPathExec(`${reference}:${name}`) !== null);
    check(path.extname(file) === path.extname(module));
    const scoped = declaration.storeScope === "principal";
    if (path.extname(file) === ".py") {
      // The worker gets the environment a graph child of this project gets: the manifest env's values, and bridge.env names from the server.
      // A manifest env file is read with the langgraph.json env file's containment (inside the real root, no symbolic link, capped):
      // anything else refuses the start before a worker runs, with the fixed message and a reason that names the file and not a value.
      let declared: Record<string, string> = {};
      if (parsed.env !== undefined) {
        try { declared = readConfinedManifestEnv(parsed.env, root); }
        catch (error) {
          process.stderr.write(`omega serve: project auth did not start: ${error instanceof Error ? error.message : "the env file could not be read."}\n`);
          throw error;
        }
      }
      const worker = await startPythonAuth(root, file, name, { ...(layoutH === undefined ? {} : { layoutH }), ...(handOff === undefined ? {} : { handOff }),
        ...(env === undefined ? {} : { environment: env }), declared, serverNames: parsed.bridge?.env ?? [] });
      return scoped ? { ...worker, storePolicy: principalStorePolicy } : worker;
    }
    if (layoutH ?? layoutHChildIdentity()) throw layoutHRefusal("project JS auth", LAYOUT_H_JS_AUTH_REFUSAL); // Before any import.
    const exported = (await importUserModule(reference, root))[name];
    check(record(exported) && Object.hasOwn(exported, "authenticate") &&
      Reflect.ownKeys(exported).every(key => key === "authenticate" || key === "auth" || key === "storePolicy"));
    const authenticate = Object.getOwnPropertyDescriptor(exported, "authenticate")?.value;
    check(typeof authenticate === "function");
    let auth: ServeAuthHandlers | undefined;
    if (Object.hasOwn(exported, "auth")) {
      const handlers = Object.getOwnPropertyDescriptor(exported, "auth")?.value;
      check(record(handlers));
      const entries = Reflect.ownKeys(handlers).map(key => {
        check(typeof key === "string");
        check(authKeyValid(key));
        const handler = Object.getOwnPropertyDescriptor(handlers, key)?.value;
        check(typeof handler === "function");
        return [key, handler] as const;
      });
      auth = Object.freeze(Object.fromEntries(entries));
    }
    let storePolicy: ServeStorePolicy | undefined;
    if (Object.hasOwn(exported, "storePolicy")) {
      const policy = Object.getOwnPropertyDescriptor(exported, "storePolicy")?.value;
      check(typeof policy === "function");
      check(!scoped);
      storePolicy = policy as ServeStorePolicy;
    }
    if (scoped) storePolicy = principalStorePolicy;
    return { authenticate: authenticate as ServeAuthenticate, ...(auth === undefined ? {} : { auth }),
      ...(storePolicy === undefined ? {} : { storePolicy }) };
  } catch (error) { throw error instanceof LayoutHRefusal ? error : new Error(ERROR); }
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { decodeProjectText } from "../../project-text.js";
