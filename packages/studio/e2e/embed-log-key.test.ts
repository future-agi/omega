// J07 A27, ruling (b), end to end: the BUILT `omega dev --no-open --embed-origin <app>` as a real OS process whose
// stdout and stderr are pipes, so not a terminal (as under a script, CI or a log). While a page may frame Studio,
// the framed page gets its key from Future AGI. Output that is not a terminal prints no link with its key, the
// "Open in Future AGI" link included: each shows <key>, and the key stays in the project's .omega/studio.key.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, killDevs, poll, removeTempDirs, spawnDev, tempDir } from "./dev-cli.js";
import { devKeyIn } from "./dev-key-file.js";

const APP = "https://app.embed-log.test";

beforeAll(() => {
  if (!existsSync(cli)) throw new Error(`The embed key e2e drives the built CLI; build it first (pnpm --filter "@omega/cli..." build): ${cli} is missing`);
});
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

/** A directory holding one workflow module (HOME and XDG go beside it), and that module's path. */
async function moduleProject(name: string): Promise<{ readonly project: string; readonly module: string }> {
  const project = path.join(await tempDir(name), "project");
  mkdirSync(project);
  const module = path.join(project, "workflow.mjs");
  writeFileSync(module, "export default { id: 'embed-log', name: 'Embed log', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
  return { project, module };
}

describe("omega dev's listing while Future AGI may frame Studio (built CLI, output not a terminal)", () => {
  it("prints the key in no link, on stdout or on stderr; the Future AGI link shows <key>", async () => {
    const { project, module } = await moduleProject("embed-log");
    const dev = spawnDev(project, ["--workflow", module, "--no-open", "--embed-origin", APP]);
    await poll(() => dev.stdout(), (out) => out.includes("Runs are kept in"), "the full listing", 60_000);
    const out = dev.stdout();
    const link = /^Open in Future AGI: (\S+)$/m.exec(out)?.[1] ?? "";
    const token = devKeyIn(project);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link).toMatch(/#connect=http:\/\/127\.0\.0\.1:\d+&t=<key>$/);
    expect(out).not.toContain(token);
    expect(out).not.toMatch(/#t=[A-Za-z0-9_-]{43}/);
    expect(dev.stderr()).not.toContain(token);
  }, 90_000);

  it("leaves the key out of the local link when no page may frame Studio", async () => {
    const { project, module } = await moduleProject("embed-log-none");
    const dev = spawnDev(project, ["--workflow", module, "--no-open"]);
    await poll(() => dev.stdout(), (out) => out.includes("Runs are kept in"), "the full listing", 60_000);
    expect(dev.stdout()).toMatch(/^Open http:\/\/127\.0\.0\.1:\d+\/$/m);
    expect(dev.stdout()).toContain("The key is left out because this output is not a terminal; it is in .omega/studio.key, readable only by you.");
    expect(dev.stdout()).not.toContain(devKeyIn(project));
    expect(dev.stdout()).not.toContain("Open in Future AGI");
  }, 90_000);
});
