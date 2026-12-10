// The BUILT `omega dev --no-open` as a real OS process whose stdout and stderr are pipes, so not a terminal (as under a
// script, CI or a log). Its local link is the plain address, which opens as printed, and the line under it gives the
// one command that prints a working link with the key: the same command the 401 gives. Running that command in the
// project prints a link whose key opens the API. The key value appears on neither stdout nor stderr.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, killDevs, poll, removeTempDirs, spawnDev, tempDir } from "./dev-cli.js";
import { devKeyIn } from "./dev-key-file.js";

const LEAD = "  To print a working link with the key, run this in the project: ";

beforeAll(() => {
  if (!existsSync(cli)) throw new Error(`The link command e2e drives the built CLI; build it first (pnpm --filter "@omega/cli..." build): ${cli} is missing`);
});
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

describe("omega dev's local link off a terminal (built CLI, output not a terminal)", () => {
  it("prints the plain address and the 401's command, and that command prints a link whose key opens Studio", async () => {
    const project = path.join(await tempDir("link-command"), "project");
    mkdirSync(project);
    const module = path.join(project, "workflow.mjs");
    writeFileSync(module, "export default { id: 'link-command', name: 'Link command', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
    const dev = spawnDev(project, ["--workflow", module, "--no-open"]);
    await poll(() => dev.stdout(), (out) => out.includes("Runs are kept in"), "the full listing", 60_000);
    const out = dev.stdout();
    const origin = /^Open (http:\/\/127\.0\.0\.1:\d+)\/$/m.exec(out)?.[1];
    expect(origin, out).toBeDefined();
    const page = await fetch(`${origin}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");

    const command = out.split("\n").find((line) => line.startsWith(LEAD))?.slice(LEAD.length);
    expect(command).toBe(`echo "${origin}/#t=$(cat .omega/studio.key)"`);
    const refused = await fetch(`${origin}/studio/v1/entries`);
    expect(refused.status).toBe(401);
    const message = ((await refused.json()) as { error: { message: string } }).error.message;
    expect(message.endsWith(`run this in the project: ${command}`)).toBe(true);

    const key = devKeyIn(project);
    const link = execFileSync("sh", ["-c", command!], { cwd: project, encoding: "utf8" }).trim();
    expect(link).toBe(`${origin}/#t=${key}`);
    const opened = await fetch(`${origin}/studio/v1/entries`, { headers: { authorization: `Bearer ${link.slice(link.indexOf("#t=") + 3)}` } });
    expect(opened.status).toBe(200);
    expect(out).not.toContain(key);
    expect(dev.stderr()).not.toContain(key);
  }, 90_000);
});
