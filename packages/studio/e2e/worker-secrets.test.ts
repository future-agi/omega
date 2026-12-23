// Manifest env values never reach an HTTP body, after a reload too: the BUILT `omega dev` CLI as a real OS process
// on a copy of the Studio fixture project, with its real worker and its real SQLite dev store. `nested` has no
// model (its echo_env tool returns STUDIO_FIXTURE_VAR as-is; deterministic). A save adds one value and rotates
// another while making an entry print both and exit as the next worker loads it; neither may reach `info`, a
// 503 body or the dev stream, and a value rotated out stays redacted in the runs that echoed it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, fixtureCopy, followDev, killDevs, poll, removeTempDirs, startDev, type Dev } from "./dev-cli.js";

const PLACEHOLDER = "[redacted]";
const STARTING_VALUE = "studio-fixture-value-for-execution-only";

beforeAll(() => { if (!existsSync(cli)) throw new Error(`This e2e drives the built CLI; build it first: ${cli} is missing`); });
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

/** One authenticated request, its status and its body exactly as sent (the client would parse or throw). */
async function raw(dev: Dev, method: string, route: string, body?: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${dev.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${dev.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, text: await response.text() };
}

describe("manifest env values across reloads (built CLI; nested has no model, deterministic)", () => {
  it("a value added or rotated by a save, printed by an entry that exits while the next worker loads, is redacted in info, " +
    "the 503 and the dev stream; the value rotated out stays redacted in the run that echoed it", async () => {
    const project = await fixtureCopy("secrets");
    const dev = await startDev(project);
    const dev$ = followDev(dev);
    const added = `studio-e2e-added-${process.pid}-${Date.now()}`;
    const rotated = `studio-e2e-rotated-${process.pid}-${Date.now()}`;
    // Before any save: nested's tool echoes the starting value, which the response shows redacted.
    const before = await dev.client.run({ entry: "nested", input: "go" });
    expect(before.status).toBe("succeeded");
    expect(JSON.stringify(before)).toContain(PLACEHOLDER);
    expect((await raw(dev, "GET", `/studio/v1/runs/${before.id}`)).text).not.toContain(STARTING_VALUE);

    // One save: router gets a new variable, nested's existing one a new value, and nested prints both and exits.
    const manifestPath = path.join(project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: Array<{ id: string; env?: Record<string, string> }> };
    manifest.entries.find((entry) => entry.id === "router")!.env = { STUDIO_E2E_ADDED: added };
    manifest.entries.find((entry) => entry.id === "nested")!.env = { STUDIO_FIXTURE_VAR: rotated };
    const nestedFile = path.join(project, "entries", "nested.ts");
    const nestedSource = readFileSync(nestedFile, "utf8");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    writeFileSync(nestedFile, "process.stderr.write(`config check: ${process.env.STUDIO_E2E_ADDED} ${process.env.STUDIO_FIXTURE_VAR}\\n`);\n" +
      `process.exit(1);\n${nestedSource}`);
    const failed = await poll(() => dev$.events.find((event) => event.kind === "studio.worker.failed"), (event) => event !== undefined,
      "the worker that exits while loading");
    // One reload saw both files (else a worker that loaded the manifest alone could have taught the parent the values).
    expect(dev$.events.filter((event) => event.kind === "studio.worker.reloading")).toEqual([
      expect.objectContaining({ files: expect.arrayContaining(["omega.studio.json", "entries/nested.ts"]) })
    ]);
    expect(failed).toMatchObject({ failure: "load" });

    const info = await raw(dev, "GET", "/studio/v1/info");
    const worker = (JSON.parse(info.text) as { worker: { state: string; problem: string } }).worker;
    expect(worker.state).toBe("failed");
    // The reason is still there and still useful; only the values are gone.
    expect(worker.problem).toContain("while loading the project: config check: [redacted] [redacted]");
    const refused = await raw(dev, "POST", "/studio/v1/runs", { entry: "router", input: { question: "Which lane?" } });
    expect(refused.status).toBe(503);
    expect(refused.text).toContain("config check: [redacted] [redacted]");
    for (const value of [added, rotated]) {
      expect(info.text, "GET info").not.toContain(value);
      expect(refused.text, "the 503 body").not.toContain(value);
      expect(JSON.stringify(dev$.events), "the dev stream").not.toContain(value);
    }
    // A second reader replays the dev stream from the start: the recorded event is clean too.
    const replay = followDev(dev);
    await poll(() => replay.events.find((event) => event.kind === "studio.worker.failed"), (event) => event !== undefined, "the replayed failure");
    for (const value of [added, rotated]) expect(JSON.stringify(replay.events)).not.toContain(value);
    replay.stop();

    // The fix: nested loads again with the rotated value; the run that echoed the value rotated out keeps it redacted.
    writeFileSync(nestedFile, nestedSource);
    await poll(() => dev.client.info(), (next) => next.worker?.state === "ready", "the next worker after the fix");
    const old = await raw(dev, "GET", `/studio/v1/runs/${before.id}`);
    expect(old.status).toBe(200);
    expect(old.text).toContain(PLACEHOLDER);
    expect(old.text, "the run that echoed the value rotated out").not.toContain(STARTING_VALUE);
    const after = await dev.client.run({ entry: "nested", input: "go" });
    expect(after.status).toBe("succeeded");
    const afterText = (await raw(dev, "GET", `/studio/v1/runs/${after.id}`)).text;
    expect(afterText).toContain(PLACEHOLDER);
    expect(afterText).not.toContain(rotated);
    dev$.stop();
  }, 90_000);

  it("a save that leaves the manifest invalid JSON next to a new value: the load failure names the file, never part of the value", async () => {
    const project = await fixtureCopy("secrets-json");
    const dev = await startDev(project);
    const dev$ = followDev(dev);
    const value = `sk-studio-e2e-${process.pid}-${Date.now()}`;
    const manifestPath = path.join(project, "omega.studio.json");
    const manifest = readFileSync(manifestPath, "utf8");
    // A value typed without its quotes: JSON.parse's own message would quote the text around it.
    const broken = manifest.replace('"name": "studio-fixture",', `"name": "studio-fixture",\n  "env": { "STUDIO_E2E_KEY": ${value} },`);
    writeFileSync(manifestPath, broken);
    await poll(() => dev$.events.find((event) => event.kind === "studio.worker.failed"), (event) => event !== undefined, "the load failure");
    const info = await raw(dev, "GET", "/studio/v1/info");
    const before = broken.slice(0, broken.indexOf(value)).split("\n"); // the place is where the value starts
    expect((JSON.parse(info.text) as { worker: { problem: string } }).worker.problem)
      .toBe(`./omega.studio.json is not valid JSON: JSON Unexpected character at line ${before.length} column ${before.at(-1)!.length + 1}`);
    const refused = await raw(dev, "POST", "/studio/v1/runs", { entry: "router", input: { question: "Which lane?" } });
    expect(refused.status).toBe(503);
    // Not even a prefix of the value: the redactor only knows whole values, and this one was never loaded.
    const prefix = value.slice(0, 8);
    for (const text of [info.text, refused.text, JSON.stringify(dev$.events)]) expect(text).not.toContain(prefix);
    dev$.stop();
  }, 60_000);
});
