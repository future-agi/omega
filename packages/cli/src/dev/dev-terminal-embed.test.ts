// J07 step 1 starts from "the host link printed by omega dev". A person at a terminal gets the short start
// (dev-terminal.ts), and with --embed-origin naming the Future AGI app it must print that link too, as the
// listing a script reads does (dev-print.ts): the real omega dev start, the real server, no browser.
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { studioPlatformLink } from "@omega/studio";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { parseStudioDevArgs, startStudioDev, type StudioDevHandle } from "./dev-command.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";

// Core's keyless setup installs the in-process sign-in guard AND appends its Node-child preload.
// These synthetic projects exercise the real protected worker, which must refuse every preload (L06).
// Remove ONLY that exact test-owned suffix for this file; keep the in-process guard/report hooks and
// every other startup option. Descendant preload coverage is intentionally absent for these fixtures.
// Restore the exact original environment after the file; no product code filters a forbidden option.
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
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-dev-embed-link-")));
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

describe("omega dev at a terminal, framed by Future AGI", () => {
  it("prints the Future AGI link with --embed-origin, the same link the script listing prints", async () => {
    const app = "https://app.studio-embed.test";
    const { lines, handle } = await terminalLines(["--embed-origin", app]);
    const link = studioPlatformLink(app, handle.server.url, handle.server.token);
    expect(lines).toContain(`Open in Future AGI: ${link}`);
    expect(lines.filter((line) => line.includes("/dashboard/studio#connect="))).toHaveLength(1);
  }, 60_000);

  it("prints no Future AGI link without an embed origin", async () => {
    const { lines } = await terminalLines([]);
    expect(lines.some((line) => line.includes("Open in Future AGI"))).toBe(false);
    expect(lines.some((line) => line.includes("/dashboard/studio#connect="))).toBe(false);
  }, 60_000);
});
