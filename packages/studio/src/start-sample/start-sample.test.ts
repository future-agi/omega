// Start from a sample on a real folder OUTSIDE this repository (no node_modules above it to fall back on): the list
// says when one can be created and why not; creating one writes only ./studio-samples/support-desk and
// omega.studio.json (its agents, their modules under that folder), refuses before writing anything when it cannot, and
// the created modules load in a plain Node process started in that folder (its @omega/core is the link to the one this
// Studio runs on). The routes answer through the server, behind the token. No model is involved.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { StudioProtocolError, withStudioToken } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { createStudioSample, omegaCoreFolder, shippedSamples, STUDIO_SAMPLES_DIR, studioSampleList } from "./start-sample.js";
import { execFileChild } from "../../e2e/run-child.js";

const REPO = path.resolve(STUDIO_SAMPLES_DIR, "..", "..", "..");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** An empty project folder outside the repository (TMPDIR; refused if it would sit inside the repo). */
function emptyProject(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-start-sample-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  expect(path.relative(REPO, dir).startsWith(".."), "the project folder is outside the repository").toBe(true);
  const root = path.join(dir, "scratch");
  mkdirSync(root);
  return root;
}

const TOKEN = "studio_unit_test_token_00000000000000000000";
const emptyStudioProject = (root: string): StudioProject => ({ name: path.basename(root), root, source: "fallback", secretValues: [], entries: [] });
const memoryStore = () => new InMemoryWorkflowRunStore();

describe("start from a sample", () => {
  it("lists Support desk with its four agents, and says why not when the project has a manifest, agents or the folder", () => {
    expect(shippedSamples()).toEqual([{
      id: "support-desk", name: "Support desk", purpose: expect.stringContaining("Order router needs no model"), folder: "studio-samples/support-desk",
      agents: [
        { label: "Support", kind: "Workflow" }, { label: "Research team", kind: "Team" }, { label: "Order router", kind: "Workflow" },
        { label: "Draft and review", kind: "Workflow" }
      ]
    }]);
    const root = emptyProject();
    expect(studioSampleList(root, 0)).toMatchObject({ canCreate: true, reason: null });
    expect(studioSampleList(root, 2)).toMatchObject({ canCreate: false, reason: "This project already has agents; a sample goes in a folder with none." });
    mkdirSync(path.join(root, "studio-samples", "support-desk"), { recursive: true });
    expect(studioSampleList(root, 0)).toMatchObject({ canCreate: false, reason: "./studio-samples/support-desk is already there." });
    writeFileSync(path.join(root, "omega.studio.json"), "{}");
    expect(studioSampleList(root, 0).reason).toBe("This project already has omega.studio.json; a sample goes in a folder with none.");
  });

  it("writes only the sample's folder and omega.studio.json, whose modules point into it; the modules load from a folder outside the repo", async () => {
    const root = emptyProject();
    const created = createStudioSample(root, "support-desk", 0);
    expect(created).toEqual({ sample: "support-desk", folder: "studio-samples/support-desk", manifest: "omega.studio.json", entries: ["support", "research-team", "order-router", "draft-review"] });
    expect(readdirSync(root).sort()).toEqual(["omega.studio.json", "studio-samples"]);
    expect(readdirSync(path.join(root, "studio-samples"))).toEqual(["support-desk"]);
    const manifest = JSON.parse(readFileSync(path.join(root, "omega.studio.json"), "utf8"));
    expect(manifest.name).toBe("scratch");
    expect(manifest.$schema).toBeUndefined();
    expect(manifest.entries.map((entry: { module: string }) => entry.module)).toEqual([
      "./studio-samples/support-desk/entries/support.ts", "./studio-samples/support-desk/entries/research-team.ts", "./studio-samples/support-desk/entries/order-router.ts",
      "./studio-samples/support-desk/entries/draft-review.ts"
    ]);
    // The rest of each entry is the sample's own (labels, input schemas).
    const shipped = JSON.parse(readFileSync(path.join(STUDIO_SAMPLES_DIR, "support-desk", "omega.studio.json"), "utf8"));
    expect(manifest.entries.map(({ module: _module, ...rest }: Record<string, unknown>) => rest))
      .toEqual(shipped.entries.map(({ module: _module, ...rest }: Record<string, unknown>) => rest));
    // The copy is the sample's files, no store of its own, and one link: @omega/core, to the one this Studio runs on.
    const folder = path.join(root, "studio-samples", "support-desk");
    expect(existsSync(path.join(folder, ".omega"))).toBe(false);
    expect(readFileSync(path.join(folder, "entries", "support.ts"), "utf8")).toBe(readFileSync(path.join(STUDIO_SAMPLES_DIR, "support-desk", "entries", "support.ts"), "utf8"));
    const link = path.join(folder, "node_modules", "@omega", "core");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(omegaCoreFolder());
    // A plain Node process in the created folder imports every module and finds what the manifest names: the samples
    // load with no install (type stripping, as omega dev's worker loads them on Node 22.18 and later).
    const script = `const m = ${JSON.stringify(manifest)};\n` +
      "for (const e of m.entries) { const mod = await import(new URL(e.module, " + JSON.stringify(pathToFileURL(`${root}/`).href) + ")); " +
      "if (mod[e.export] === undefined) throw new Error(e.id + ' has no ' + e.export); }\nconsole.log('loaded ' + m.entries.length);";
    const out = await execFileChild(process.execPath, ["--input-type=module", "-e", script], { cwd: folder, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    expect(out.trim()).toBe("loaded 4");
  });

  it("refuses before writing anything: an unknown sample is a 404, a project with a manifest or agents a 409", () => {
    const root = emptyProject();
    const refused = (run: () => unknown) => { try { run(); return undefined; } catch (error) { return error as StudioProtocolError; } };
    expect(refused(() => createStudioSample(root, "no-such-sample", 0))).toMatchObject({ status: 404, code: "not_found" });
    expect(refused(() => createStudioSample(root, "support-desk", 1))).toMatchObject({ status: 409, code: "sample_not_here" });
    writeFileSync(path.join(root, "omega.studio.json"), "{\"entries\": []}");
    expect(refused(() => createStudioSample(root, "support-desk", 0))).toMatchObject({ status: 409, code: "sample_not_here" });
    expect(readdirSync(root)).toEqual(["omega.studio.json"]);
    expect(readFileSync(path.join(root, "omega.studio.json"), "utf8")).toBe("{\"entries\": []}");
  });

  it("GET and POST /studio/v1/samples through the server, behind the token; a bad body is a 400; a second create a 409", async () => {
    const root = emptyProject();
    const server = await startStudioServer({ project: emptyStudioProject(root), store: memoryStore(), token: TOKEN });
    cleanups.push(() => server.close());
    const call = (method: string, body?: unknown, token = true) => fetch(`${server.url}/studio/v1/samples`, token
      ? withStudioToken(TOKEN, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })
      : { method });
    expect((await call("GET", undefined, false)).status).toBe(401);
    const list = await call("GET");
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ canCreate: true, reason: null, samples: [{ id: "support-desk" }] });
    expect((await call("POST", { sample: "support-desk", extra: 1 })).status).toBe(400);
    expect((await call("POST", {})).status).toBe(400);
    const created = await call("POST", { sample: "support-desk" });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ sample: "support-desk", folder: "studio-samples/support-desk", manifest: "omega.studio.json" });
    expect(created.headers.get("studio-receipt-id")).toMatch(/\S/);
    const again = await call("POST", { sample: "support-desk" });
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatchObject({ code: "sample_not_here" });
  });
});
