// omega dev at a terminal names its key file in the short start, as the listing a script reads does (dev-print.ts): a
// tab that asks for the Studio key can be given .omega/studio.key. The pure lines, and the real omega dev start with the
// real server and no browser.
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { parseStudioDevArgs, startStudioDev, type StudioDevHandle } from "./dev-command.js";
import { studioDevHumanLines, type StudioDevHumanInput } from "./dev-human-print.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";

const KEY_LINE = "Key: .omega/studio.key (only you can read it; paste it when Studio asks for the Studio key)";

let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

const dirs: string[] = [];
const handles: StudioDevHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close().catch(() => undefined)));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function project(): Promise<string> {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-dev-key-line-")));
  dirs.push(root);
  writeFileSync(path.join(root, "workflow.mjs"), [
    "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }, { id: 'final', kind: 'output', config: { inputFrom: 'input' } }],",
    "  edges: [{ id: 'e', source: 'input', target: 'final', kind: 'next' }], entryNodeIds: ['input'], outputNodeId: 'final' };"
  ].join("\n"));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }] }));
  return root;
}

async function terminalLines(extra: readonly string[]): Promise<{ lines: string[]; handle: StudioDevHandle }> {
  const root = await project();
  // An explicit empty environment: FI_APP_URL or FI keys in the shell would otherwise add or pick the Future AGI app.
  const args = parseStudioDevArgs(["--project", root, "--port", "0", "--no-open", ...extra], root, {});
  const handle = await startStudioDev(args);
  handles.push(handle);
  const lines: string[] = [];
  const terminal = runStudioDevInTerminal(handle, args, (line) => lines.push(line));
  await expect.poll(() => lines.some((line) => line.includes("conversations are kept in")), { timeout: 20_000 }).toBe(true);
  await handle.close();
  await terminal;
  return { lines, handle };
}

const base: StudioDevHumanInput = {
  url: "http://127.0.0.1:4191", pageUrl: "http://127.0.0.1:4191/#t=x", opened: { opened: true } as StudioDevHumanInput["opened"],
  project: { name: "support-desk", source: "manifest", entries: [] } as unknown as StudioDevHumanInput["project"],
  runnable: new Set(), models: "Models: none", storePath: "/p/.omega/studio/studio.sqlite", root: "/p", keys: true
};

describe("omega dev's short start names the key file", () => {
  it("prints the key file line under the link line when the key is in the project's key file", () => {
    const lines = studioDevHumanLines({ ...base, keyFile: ".omega/studio.key" });
    expect(lines[1]).toBe(KEY_LINE);
  });

  it("prints no key file line when the key is not in the file (OMEGA_STUDIO_TOKEN)", () => {
    expect(studioDevHumanLines(base).some((line) => line.startsWith("Key:"))).toBe(false);
  });

  it("the real omega dev start at a terminal prints the key file line", async () => {
    const { lines } = await terminalLines([]);
    expect(lines).toContain(KEY_LINE);
  }, 60_000);
});
