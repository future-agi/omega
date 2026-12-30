import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer, StudioDevStore } from "@omega/studio";
import { evaluatorsCommand } from "./evaluators-command.js";

// End to end: omega evaluators push|pull against the real Studio evaluator routes (gwcv2 S2), not a stub server.
// A Studio token is 32 random bytes in base64url (43 characters); those characters also satisfy the CLI token grammar.
const TOKEN = randomBytes(32).toString("base64url");
const greeting = { kind: "output.contains", params: { text: "hello" } };
const farewell = { kind: "output.exact", params: { text: "bye" } };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function studio(token = TOKEN) {
  const dir = await mkdtemp(join(tmpdir(), "omega-cli-evaluators-e2e-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: join(dir, "studio.sqlite") });
  const server = await startStudioServer({ token: TOKEN, devStore: store,
    project: { name: "evaluators-e2e", root: dir, source: "manifest", secretValues: [], entries: [] } });
  cleanups.push(async () => { await server.close(); await store.close(); });
  const tokenFile = join(dir, "token"), local = join(dir, "local");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const run = async (...args: string[]) => {
    let text = "";
    const code = await evaluatorsCommand([...args, "--server", server.url, "--token-file", tokenFile, "--store", local], { stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  const save = async (spec: unknown) => { await mkdir(local, { recursive: true }); await writeFile(join(local, "greeting.json"), JSON.stringify(spec)); };
  const saved = async () => JSON.parse(await readFile(join(local, "greeting.json"), "utf8")) as unknown;
  return { run, save, saved, local };
}

describe("omega evaluators push and pull against the Studio evaluator registry", () => {
  it("pushes versions, reports an unchanged push, and pulls the latest and a pinned version", async () => {
    const s = await studio();
    await s.save(greeting);
    expect(await s.run("push", "greeting")).toEqual({ code: 0, text: "Pushed greeting as version 1\n" });
    expect(await s.run("push", "greeting")).toEqual({ code: 0, text: "greeting is unchanged at version 1\n" });
    await s.save(farewell);
    expect(await s.run("push", "greeting", "--description", "Says bye")).toEqual({ code: 0, text: "Pushed greeting as version 2\n" });
    await rm(s.local, { recursive: true, force: true });
    expect(await s.run("pull", "greeting")).toEqual({ code: 0, text: "Pulled greeting version 2\n" });
    expect(await s.saved()).toEqual(farewell);
    expect(await s.run("pull", "greeting@1", "--force")).toEqual({ code: 0, text: "Pulled greeting version 1\n" });
    expect(await s.saved()).toEqual(greeting);
  });
  it("pushes and pulls a judge that compares with each row's expected answer", async () => {
    const s = await studio(), reference = { kind: "output.contains", usesReference: true };
    await s.save(reference);
    expect(await s.run("push", "greeting")).toEqual({ code: 0, text: "Pushed greeting as version 1\n" });
    await rm(s.local, { recursive: true, force: true });
    expect(await s.run("pull", "greeting")).toEqual({ code: 0, text: "Pulled greeting version 1\n" });
    expect(await s.saved()).toEqual(reference);
  });
  it("push --json prints the registry's version record", async () => {
    const s = await studio();
    await s.save(greeting);
    const result = await s.run("push", "greeting", "--json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.text)).toMatchObject({ name: "greeting", version: 1, judge: greeting });
  });
  it("reports the registry's own not-found codes", async () => {
    const s = await studio();
    const missing = await s.run("pull", "absent");
    expect(missing).toEqual({ code: 1, text: "error: evaluator_not_found (HTTP 404)\n" });
    await s.save(greeting); await s.run("push", "greeting");
    const version = await s.run("pull", "greeting@9", "--force");
    expect(version).toEqual({ code: 1, text: "error: version_not_found (HTTP 404)\n" });
  });
  it("is refused with a wrong token and never prints it", async () => {
    const wrong = randomBytes(32).toString("base64url");
    const s = await studio(wrong);
    await s.save(greeting);
    const result = await s.run("push", "greeting");
    expect(result.code).toBe(1); expect(result.text).not.toContain(wrong); expect(result.text).not.toContain(TOKEN);
  });
});
