// Behavioral RED uses existing entrypoints only, never the new configuration helper.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployEnvNameProblem } from "../deploy/protocol.js";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const ITEMS = "/studio/v1/store/items";
const REFERENCE = "./embeddings.mjs#embedder";
const FAILURE = /^Invalid memory store embedder configuration$/;
const roots: string[] = [];
const handles: AgentServerHandle[] = [];
const source = `import { appendFileSync } from 'node:fs';
appendFileSync(new URL('./loads.txt', import.meta.url), 'loaded\\n');
export const embedder = {
  id: 'config-test-space',
  embed(text, kind) {
    appendFileSync(new URL('./calls.txt', import.meta.url), kind + '\\n');
    return kind === 'query' || text.includes('rescue hound') ? [1, 0] : [0, 1];
  }
};
`;
afterEach(async () => {
  vi.unstubAllEnvs();
  try { for (const handle of handles.splice(0)) await handle.close(); }
  finally { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); }
});
async function project(code = source) {
  // Match custom module tests: Vite admits workspace files, not arbitrary /tmp modules.
  const root = await mkdtemp(path.join(process.cwd(), "omega-store-config-"));
  roots.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [] }));
  await writeFile(path.join(root, "embeddings.mjs"), code);
  return root;
}
async function serve(root: string, extra: Partial<AgentServerOptions> = {}, inheritEnv = false) {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: root, token, port: 0,
    storePath: path.join(root, "runs.sqlite"), ...(inheritEnv ? {} : { env: {} }), ...extra });
  handles.push(handle);
  return {
    handle,
    async call(method: string, route: string, body: unknown, authorization = `Bearer ${token}`) {
      const response = await fetch(handle.url + route, { method,
        headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    }
  };
}
async function seed(served: Awaited<ReturnType<typeof serve>>) {
  for (const [key, text] of [["a-decoy", "canine companion newsletter"], ["z-pet", "rescue hound"]]) {
    expect((await served.call("PUT", ITEMS, { namespace: [], key, value: { text } })).status).toBe(200);
  }
}
const search = { namespace: [], query: "canine companion", limit: 1 };

describe("trusted memory embedder launch configuration", () => {
  it.each(["directory", "manifest"])("CONFIG-R1 loads once and ranks semantics from a %s project", async kind => {
    const root = await project();
    const env = { OMEGA_STORE_EMBEDDER: REFERENCE };
    const served = await serve(root, { env,
      projectPath: kind === "manifest" ? path.join(root, "omega.studio.json") : root,
      memoryStore: { clock: () => 1_000 } });
    await seed(served);
    const ttl = await served.call("PUT", ITEMS, { namespace: ["clock"], key: "ttl", value: {}, ttlSeconds: 2 });
    expect(ttl.body.expiresAt).toBe(3_000);
    env.OMEGA_STORE_EMBEDDER = "invalid-after-start";
    for (let i = 0; i < 2; i++) {
      const answer = await served.call("POST", `${ITEMS}/search`, search);
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ mode: "semantic", items: [{ key: "z-pet", score: 1 }] });
      expect(answer.body.items).toHaveLength(1);
    }
    expect(await readFile(path.join(root, "loads.txt"), "utf8")).toBe("loaded\n");
  });

  it("CONFIG-R2 reads the process environment when no env option is supplied", async () => {
    vi.stubEnv("OMEGA_STORE_EMBEDDER", REFERENCE);
    const served = await serve(await project(), {}, true);
    await seed(served);
    expect((await served.call("POST", `${ITEMS}/search`, search)).body)
      .toMatchObject({ mode: "semantic", items: [{ key: "z-pet" }] });
  });

  it("CONFIG-C1 explicit env omission keeps legacy lexical/list modes", async () => {
    vi.stubEnv("OMEGA_STORE_EMBEDDER", "invalid-process-value");
    const root = await project();
    const served = await serve(root, { env: {} });
    await seed(served);
    expect((await served.call("POST", `${ITEMS}/search`, search)).body)
      .toMatchObject({ mode: "lexical", items: [{ key: "a-decoy" }] });
    expect((await served.call("POST", `${ITEMS}/search`, { namespace: [] })).body.mode).toBe("list");
    expect(existsSync(path.join(root, "loads.txt"))).toBe(false);
  });

  it("CONFIG-C2 preserves explicit programmatic precedence and the clock", async () => {
    const root = await project();
    const served = await serve(root, { env: { OMEGA_STORE_EMBEDDER: "malformed" },
      memoryStore: { clock: () => 2_000, embedder: { embed: () => [1, 0] } } });
    const put = await served.call("PUT", ITEMS, { namespace: [], key: "row", value: {}, ttlSeconds: 1 });
    expect(put.body.expiresAt).toBe(3_000);
    expect((await served.call("POST", `${ITEMS}/search`, search)).body.mode).toBe("semantic");
    expect(existsSync(path.join(root, "loads.txt"))).toBe(false);
  });

  it("CONFIG-R7 an embedder from a file keeps its document vectors when both cache variables are set", async () => {
    const root = await project(`import { appendFileSync } from 'node:fs';
const count = (n) => appendFileSync(new URL('./calls.txt', import.meta.url), n + '\\n');
const vector = (text, kind) => kind === 'query' || text.includes('rescue hound') ? [1, 0] : [0, 1];
export const embedder = {
  id: 'config-test-batched',
  embed(text, kind) { count(1); return vector(text, kind); },
  async embedMany(texts, kind) { count(texts.length); return texts.map((text) => ({ vector: vector(text, kind) })); }
};
`);
    const served = await serve(root, { env: { OMEGA_STORE_EMBEDDER: REFERENCE,
      OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "100", OMEGA_STORE_EMBEDDING_CACHE_BYTES: "1000000" } });
    await seed(served);
    for (let i = 0; i < 3; i++) {
      expect((await served.call("POST", `${ITEMS}/search`, search)).body)
        .toMatchObject({ mode: "semantic", items: [{ key: "z-pet", score: 1 }] });
    }
    // Two documents and the query, then only the query.
    expect(await readFile(path.join(root, "calls.txt"), "utf8")).toBe("2\n1\n1\n1\n");
  });

  it("CONFIG-C3 permits the setting name through the existing deploy transport", () => {
    expect(deployEnvNameProblem("OMEGA_STORE_EMBEDDER")).toBeUndefined();
  });

  it.each([
    "", "/embeddings.mjs#embedder", "https://example.invalid/embeddings.mjs#embedder",
    "../embeddings.mjs#embedder", "./../embeddings.mjs#embedder", "./a//embeddings.mjs#embedder",
    "./embeddings.ts#embedder", "./embeddings.mjs", "./embeddings.mjs#",
    "./embeddings.mjs#embedder#extra", "./embeddings.mjs#bad-name", "././embeddings.mjs#embedder"
  ])("CONFIG-R3 rejects malformed or escaping reference %j", async reference => {
    const root = await project();
    await expect(serve(root, { env: { OMEGA_STORE_EMBEDDER: reference } })).rejects.toThrow(FAILURE);
    expect(existsSync(path.join(root, "loads.txt"))).toBe(false);
  });

  it.each([
    ["missing export", "export const other = {};"],
    ["number", "export const embedder = 1;"],
    ["null", "export const embedder = null;"],
    ["array", "export const embedder = [];"],
    ["missing embed", "export const embedder = {};"],
    ["wrong embed", "export const embedder = { embed: true };"],
    ["wrong batch", "export const embedder = { embed() {}, embedMany: true };"],
    ["import failure", "throw new Error('synthetic module detail');"]
  ])("CONFIG-R4 masks %s with the fixed startup error", async (_name, code) => {
    const root = await project(code);
    await expect(serve(root, { env: { OMEGA_STORE_EMBEDDER: REFERENCE } })).rejects.toThrow(FAILURE);
  });

  it.each(["missing", "directory", "outside-symlink"])("CONFIG-R5 rejects a %s module before import", async kind => {
    const root = await project();
    await rm(path.join(root, "embeddings.mjs"));
    if (kind === "directory") await mkdir(path.join(root, "embeddings.mjs"));
    if (kind === "outside-symlink") {
      const outside = await project();
      await symlink(path.join(outside, "embeddings.mjs"), path.join(root, "embeddings.mjs"));
    }
    await expect(serve(root, { env: { OMEGA_STORE_EMBEDDER: REFERENCE } })).rejects.toThrow(FAILURE);
    for (const directory of roots) expect(existsSync(path.join(directory, "loads.txt"))).toBe(false);
  });

  it("CONFIG-R6 denies bearer/auth before embedding and then serves an authorized semantic query", async () => {
    const root = await project();
    let deny = true;
    const served = await serve(root, { env: { OMEGA_STORE_EMBEDDER: REFERENCE },
      auth: { "store:search": () => deny ? { allow: false, status: 403, reason: "Denied" } : { allow: true } } });
    await seed(served);
    expect((await served.call("POST", `${ITEMS}/search`, search, "")).status).toBe(401);
    expect((await served.call("POST", `${ITEMS}/search`, search)).status).toBe(403);
    expect(existsSync(path.join(root, "calls.txt"))).toBe(false);
    deny = false;
    expect((await served.call("POST", `${ITEMS}/search`, search)).body)
      .toMatchObject({ mode: "semantic", items: [{ key: "z-pet" }] });
    expect(await readFile(path.join(root, "calls.txt"), "utf8")).toContain("query\n");
  });
});
