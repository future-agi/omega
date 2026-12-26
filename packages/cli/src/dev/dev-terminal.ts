// `omega dev` for a person at a terminal (STUDIO-10X §6.1): one concern, the wiring. Once Studio listens it reads
// what the server says about each agent (`runnable`) and what it can do (`/info`), opens the page in the browser
// (unless --no-open), prints the four lines, and answers `o` (open again) and `q` (stop) until omega dev stops.
// Studio is already listening when this runs, so nothing here may leave the person with no way in: if reading the
// server or opening the page fails, it says so in one line and prints the full listing with the link instead.

import { discoverStudioProject } from "@omega/studio";
import type { StudioDevArgs } from "./dev-command.js";
import { projectEnvFileLine } from "./dev-env-file.js";
import { studioDevHumanLines } from "./dev-human-print.js";
import { STUDIO_KEY_FILE } from "./dev-key.js";
import { listenForDevKeys } from "./dev-keys-input.js";
import { credentialNames, declaredEnvNames, modelsLine, projectModels, projectModelSpecs, projectUsesEcho } from "./dev-models.js";
import { studioOpener, type StudioOpenResult } from "./dev-open.js";
import { platformLinkLine, printStudioDevStart } from "./dev-print.js";
import type { StudioDevHandle } from "./dev-start.js";

/** The capability a Studio advertises when its page asks for a model key itself (Add a model, lane L3). */
export const MODEL_KEYS_CAPABILITY = "model-keys";

/** The parts of `GET /studio/v1/entries` and `GET /studio/v1/info` these lines read. */
interface EntriesRead { readonly entries: ReadonlyArray<{ readonly id: string; readonly runnable: boolean }> }
interface InfoRead { readonly capabilities: readonly string[] }

export async function runStudioDevInTerminal(handle: StudioDevHandle, args: StudioDevArgs, print: (line: string) => void): Promise<void> {
  let stop: (() => void) | undefined;
  try { stop = await startInTerminal(handle, args, print); }
  catch (error) {
    print(`Studio could not print its short start (${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}); here is the full one:`);
    printStudioDevStart(handle.server, args.storePath, print, args.tokenFile, handle.worker, {
      key: handle.key.origin, keyNote: handle.key.note, keyShared: handle.key.shared, terminal: true, ...(args.platformOrigin === undefined ? {} : { platformOrigin: args.platformOrigin })
    });
  }
  try { await handle.wait; }
  finally { stop?.(); }
}

/** Reads, opens, prints and listens; returns what puts the terminal and the forwarding page back. */
async function startInTerminal(handle: StudioDevHandle, args: StudioDevArgs, print: (line: string) => void): Promise<() => void> {
  const { server, root } = handle;
  const read = async <T>(route: string): Promise<T> => {
    const response = await fetch(`${server.url}${route}`, { headers: { authorization: `Bearer ${server.token}` } });
    if (!response.ok) throw new Error(`${route} answered ${response.status}`);
    return response.json() as Promise<T>;
  };
  const [entries, info] = await Promise.all([read<EntriesRead>("/studio/v1/entries"), read<InfoRead>("/studio/v1/info")]);
  const runnable = new Set(entries.entries.filter((entry) => entry.runnable).map((entry) => entry.id));
  const models = projectModels(
    projectModelSpecs(server.project), credentialNames(process.env, declaredEnvNames(root)), inheritedModelEnv(args), server.project
  );
  const envFile = projectEnvFileLine(server.project);
  const opener = studioOpener(root, server.pageUrl);
  // The browser gets the whole link; the terminal, which masks the value of OMEGA_STUDIO_TOKEN, the plain address.
  const keyFromVariable = handle.key.origin === "environment";
  const shownUrl = keyFromVariable ? `${server.url}/` : server.pageUrl;
  let opened: StudioOpenResult | undefined;
  if (args.open) opened = await opener.open();
  const keys = listenForDevKeys({
    open: () => { void opener.open().then((result) => { if (!result.opened) print(`Could not open a browser (${result.reason}); open ${shownUrl}`); }); },
    stop: () => { void handle.close().catch(() => undefined); }
  });
  const platformLine = platformLinkLine(server, args.platformOrigin, !keyFromVariable);
  for (const line of studioDevHumanLines({
    url: server.url, pageUrl: shownUrl, opened, project: server.project, runnable,
    models: modelsLine(models, info.capabilities.includes(MODEL_KEYS_CAPABILITY), projectUsesEcho(server.project)),
    ending: endingModelLines(projectModelSpecs(server.project)), ...(envFile === undefined ? {} : { envFile }),
    storePath: args.storePath, root, keys: keys !== undefined, ...(platformLine === undefined ? {} : { platformLine }),
    // The key file, as the script listing names it; OMEGA_STUDIO_TOKEN's key is not saved there.
    ...(keyFromVariable ? { keyFromVariable } : { keyFile: STUDIO_KEY_FILE.split("\\").join("/"), keyShared: handle.key.shared === true }),
    ...(handle.key.note === undefined ? {} : { keyNote: handle.key.note })
  })) print(line);
  if (handle.key.origin === "rotated") print("A new key: links with the old key cannot open this server. Other instances still running keep their keys.");
  return () => { keys?.close(); opener.close(); };
}

/**
 * Only describe the inherited Core route when there is no worker-local env declaration. Discovering
 * declarations loads no entry code or dotenv file. A named manifest (not just omega.studio.json), an
 * empty env declaration and an unreadable/invalid project all need the same conservative treatment:
 * names-only hints, not a guessed effective key. Project-supplied providers remain project-defined.
 */
function inheritedModelEnv(args: StudioDevArgs): Readonly<Record<string, string | undefined>> | undefined {
  if (args.workflowPath !== undefined) return process.env;
  try {
    const source = discoverStudioProject(args.projectPath);
    if (source.env !== undefined || source.declarations.some((entry) =>
      entry.type === "invalid" || (entry.type === "module" && entry.env !== undefined))) return undefined;
    return process.env;
  } catch {
    return undefined;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { endingModelLines } from "./dev-ending-models.js";
import { maskCaughtErrorText } from "../environment-variable-name.js";
