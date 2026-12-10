// The prompt write paths refuse provider-key shapes (OpenAI, Anthropic, GitHub, Slack, Google) with 422 secret_in_prompt that names
// the shape class and carries none of the value, accept prose that only mentions a prefix, and still refuse the earlier classes.
// Every synthetic value is built at run time from parts, so no key-shaped literal sits in the source.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioProtocolError, withStudioToken } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-prompt-shapes-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(async () => { await server.close(); store.close(); });
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(server.url + route, withStudioToken(server.token, {
      method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }));
    const text = await response.text();
    return { status: response.status, text, json: () => JSON.parse(text) };
  };
  const push = (promptId: string, body: Record<string, unknown>) =>
    call("POST", `/studio/v1/prompts/${encodeURIComponent(promptId)}/versions`, { name: "Greeting", role: "system", template: "Hello {{who}}", variables: [], ...body });
  return { call, push };
}

const A = (count: number) => "A".repeat(count);
const a = (count: number) => "a".repeat(count);
/** The shape classes with a synthetic value each (lowercase body where the value may also be a tag) and the label the message carries. */
const SHAPES: ReadonlyArray<{ readonly shape: string; readonly label: string; readonly values: readonly string[]; readonly tagValues: readonly string[] }> = [
  { shape: "openai-key", label: "OpenAI API key", values: ["sk-" + A(48), "sk-proj-" + A(40)], tagValues: ["sk-" + a(48), "sk-proj-" + a(40)] },
  { shape: "anthropic-key", label: "Anthropic API key", values: ["sk-ant-" + A(40), "sk-ant-api03-" + A(40)], tagValues: ["sk-ant-" + a(40)] },
  {
    shape: "github-token", label: "GitHub token",
    values: ["ghp_" + A(36), "gho_" + A(36), "ghu_" + A(36), "ghs_" + A(36), "ghr_" + A(36), "github_pat_" + A(50)],
    tagValues: ["ghp_" + a(36), "gho_" + a(36), "ghu_" + a(36), "ghs_" + a(36), "ghr_" + a(36), "github_pat_" + a(50)]
  },
  {
    shape: "slack-token", label: "Slack token",
    values: ["xoxa-" + "1".repeat(12) + "-" + A(12), "xoxb-" + "1".repeat(12) + "-" + A(12), "xoxp-" + "1".repeat(12) + "-" + A(12)],
    tagValues: ["xoxa-" + "1".repeat(12) + "-" + a(12), "xoxb-" + "1".repeat(12) + "-" + a(12), "xoxp-" + "1".repeat(12) + "-" + a(12)]
  },
  { shape: "google-api-key", label: "Google API key", values: ["AIza" + A(35)], tagValues: [] }
];
const PROSE = ["use scikit-learn (sk-learn) here", "use the sk- prefix", "ghp_ tokens look like this", "AIza is Google's prefix", "an xoxb-like token", "sk-ant- is a prefix"];
const LEGACY = ["AKIA" + "A".repeat(16), "-----BEGIN PRIVATE " + "KEY-----\nabc\n-----END PRIVATE " + "KEY-----", "password = hunter2hunter2"];

/** The fields a push can carry text in, each built from one value. */
const FIELDS: ReadonlyArray<readonly [string, (value: string) => Record<string, unknown>]> = [
  ["template", (value) => ({ template: `Use ${value} {{who}}` })],
  ["name", (value) => ({ name: `Name ${value}` })],
  ["label", (value) => ({ label: `release ${value}` })],
  ["model", (value) => ({ model: value })],
  ["variables", (value) => ({ variables: [{ name: "who", defaultValue: value }] })],
  ["tags", (value) => ({ tags: [value] })],
  ["metadata", (value) => ({ metadata: { note: value } })]
];

describe("prompt writes refuse provider-key shapes", () => {
  it("refuses each shape class in every pushed field with 422 naming the class and none of the value, on create and on update", async () => {
    const f = await start();
    for (const { shape, label, values } of SHAPES) {
      for (const value of values) {
        for (const [field, build] of FIELDS) {
          const reply = await f.push("shapes", build(value));
          expect([shape, field, reply.status, reply.json().error?.code]).toEqual([shape, field, 422, "secret_in_prompt"]);
          expect(reply.json().error.message).toContain(label);
          expect(reply.json().error.details).toMatchObject({ field, shape });
          expect(reply.text).not.toContain(value);
          expect(reply.text).not.toContain(value.slice(0, 12));
        }
      }
    }
    expect((await f.call("GET", "/studio/v1/prompts/shapes/versions")).status).toBe(404);
    const first = await f.push("shapes", {});
    expect(first.status).toBe(201);
    for (const { shape, values } of SHAPES) {
      const reply = await f.push("shapes", { template: `Updated ${values[0]} {{who}}`, previousVersionId: first.json().version.id });
      expect([shape, reply.status, reply.json().error?.code]).toEqual([shape, 422, "secret_in_prompt"]);
    }
    expect((await f.call("GET", "/studio/v1/prompts/shapes/versions")).json().items).toHaveLength(1);
  }, 120_000);

  it("refuses a tag name of each shape class on a tag move, naming the class", async () => {
    const f = await start();
    const first = await f.push("tagged", {});
    const versionId = first.json().version.id;
    for (const { shape, label, tagValues } of SHAPES) {
      for (const tag of tagValues) {
        const reply = await f.call("PUT", `/studio/v1/prompts/tagged/tags/${tag}`, { versionId });
        expect([shape, tag.length > 0, reply.status, reply.json().error?.code]).toEqual([shape, true, 422, "secret_in_prompt"]);
        expect(reply.json().error.message).toContain(label);
        expect(reply.text).not.toContain(tag);
      }
    }
    expect((await f.call("GET", "/studio/v1/prompts/tagged/tags/ok")).status).toBe(404);
    expect((await f.call("PUT", "/studio/v1/prompts/tagged/tags/ok", { versionId })).status).toBe(200);
  });

  it("accepts prose that only mentions a prefix, on create, update and tag", async () => {
    const f = await start();
    let previous: string | undefined;
    for (const [index, text] of PROSE.entries()) {
      const reply = await f.push("prose", { template: `${text} {{who}}`, name: text, label: text, metadata: { note: text }, ...(previous === undefined ? {} : { previousVersionId: previous }) });
      expect([text, reply.status]).toEqual([text, 201]);
      previous = reply.json().version.id;
      expect(index).toBeGreaterThanOrEqual(0);
    }
    for (const tag of ["sk-learn", "ghp-tokens", "xoxb-like", "sk-ant"]) {
      expect([tag, (await f.call("PUT", `/studio/v1/prompts/prose/tags/${tag}`, { versionId: previous })).status]).toEqual([tag, 200]);
    }
  });

  it("still refuses the earlier classes", async () => {
    const f = await start();
    for (const value of LEGACY) {
      const reply = await f.push("legacy", { template: `${value} {{who}}` });
      expect([reply.status, reply.json().error?.code]).toEqual([422, "secret_in_prompt"]);
    }
  });

  it("leaves none of the value in the server log or the receipts of a refused push", async () => {
    const f = await start();
    const value = "sk-" + A(48);
    const written: string[] = [];
    const out = process.stdout.write.bind(process.stdout), err = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    let reply;
    try { reply = await f.push("logged", { template: `Use ${value} {{who}}` }); } finally { process.stdout.write = out; process.stderr.write = err; }
    expect(reply.status).toBe(422);
    expect(written.join("")).not.toContain(value.slice(0, 12));
    const receipts = (await f.call("GET", "/studio/v1/receipts")).text;
    expect(receipts).not.toContain(value.slice(0, 12));
  });

  it("refuses at the store's write boundary, so a route that skips its own check cannot store a shape", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-prompt-store-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    cleanups.push(() => store.close());
    const value = "sk-" + A(48);
    const request = { name: "Greeting", role: "system", template: `Use ${value}`, variables: [] } as never;
    let error: unknown;
    try { store.prompts.push("{}", undefined, "direct", request, "user", "2026-01-01T00:00:00.000Z"); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(StudioProtocolError);
    expect([(error as StudioProtocolError).code, (error as StudioProtocolError).status, (error as StudioProtocolError).message.includes(value)]).toEqual(["secret_in_prompt", 422, false]);
    expect(store.prompts.has("{}", "direct")).toBe(false);
    const ok = store.prompts.push("{}", undefined, "direct", { ...(request as object), template: "Hello" } as never, "user", "2026-01-01T00:00:00.000Z");
    let tagError: unknown;
    try { store.prompts.setTag("{}", "direct", "sk-" + a(48), ok.version.id, "2026-01-01T00:00:00.000Z"); } catch (caught) { tagError = caught; }
    expect((tagError as StudioProtocolError).code).toBe("secret_in_prompt");
  });
});
