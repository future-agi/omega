// A start at a terminal with the key from OMEGA_STUDIO_TOKEN. The omega command masks the value of a variable that holds a
// credential in all it prints, so a printed link with that key would read "#t=[redacted]" and open nothing. The start says
// where the key is instead, and the command that prints a working link, as the listing for a script does.
import { randomBytes } from "node:crypto";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { parseStudioDevArgs, type StudioDevHandle, startStudioDev } from "./dev-command.js";
import { keyVariableLine } from "./dev-human-print.js";
import { printStudioDevStart } from "./dev-print.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";

const KEY = randomBytes(32).toString("base64url");
const FUTURE_AGI = "https://app.futureagi.com";
let root: string;
let handle: StudioDevHandle | undefined;

beforeEach(async () => {
  vi.stubEnv(
    "NODE_OPTIONS",
    (process.env.NODE_OPTIONS ?? "").replace(signInGuardNodeOption(), "").trim(),
  );
  vi.stubEnv("OMEGA_STUDIO_TOKEN", KEY);
  root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-dev-key-variable-")));
  writeFileSync(
    path.join(root, "workflow.mjs"),
    "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }, { id: 'final', kind: 'output', config: { inputFrom: 'input' } }], " +
      "edges: [{ id: 'e', source: 'input', target: 'final', kind: 'next' }], entryNodeIds: ['input'], outputNodeId: 'final' };\n",
  );
  writeFileSync(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }],
    }),
  );
});
afterEach(async () => {
  await handle?.close().catch(() => undefined);
  handle = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("omega dev at a terminal with OMEGA_STUDIO_TOKEN", () => {
  it("prints the plain address, where the key is and the command for a link, and the key nowhere", async () => {
    const args = parseStudioDevArgs(
      ["--project", root, "--port", "0", "--no-open", "--embed-origin", FUTURE_AGI],
      root,
      {},
    );
    handle = await startStudioDev(args);
    const lines: string[] = [];
    const terminal = runStudioDevInTerminal(handle, args, (line) => lines.push(line));
    await expect
      .poll(() => lines.some((line) => line.includes("conversations are kept in")), {
        timeout: 20_000,
      })
      .toBe(true);
    const url = handle.server.url;
    expect(lines[0]).toMatch(new RegExp(`^Studio is ready at ${url}/ {2}\\(open this link`));
    expect(lines).toContain(keyVariableLine(url));
    expect(keyVariableLine(url)).toContain(`echo "${url}/#t=$OMEGA_STUDIO_TOKEN"`);
    expect(lines.join("\n")).not.toContain(KEY);
    expect(
      lines
        .filter((line) => line.startsWith("Open in Future AGI"))
        .every((line) => line.endsWith("<key>")),
    ).toBe(true);
    // The full listing, printed when the short one cannot be.
    const full: string[] = [];
    printStudioDevStart(
      handle.server,
      args.storePath,
      (line) => full.push(line),
      undefined,
      handle.worker,
      {
        key: "environment",
        terminal: true,
        platformOrigin: FUTURE_AGI,
      },
    );
    expect(full).toContain(`Open ${url}/`);
    expect(full.join("\n")).toContain(keyVariableLine(url));
    expect(full.join("\n")).not.toContain(KEY);
    await handle.close();
    await terminal;
  }, 60_000);
});
