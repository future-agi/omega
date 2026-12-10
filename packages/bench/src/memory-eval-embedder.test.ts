import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOfflineHashingEmbedder,
  resolveEvalEmbedder,
  resolveVertexEvalEmbedder,
  vertexEvalCredential,
  type EvalEmbedderFallbacks
} from "./memory-eval-embedder.js";

const cos = (a: readonly number[], b: readonly number[]) => a.reduce((s, v, i) => s + v * (b[i] as number), 0);

describe("offline hashing embedder", () => {
  const e = createOfflineHashingEmbedder(64);
  it("is deterministic, unit length, and dims-sized", async () => {
    const a = await e.embed("The quick brown fox");
    expect(a).toHaveLength(64);
    expect(Math.hypot(...a)).toBeCloseTo(1, 10);
    expect(await e.embed("The quick brown fox")).toEqual(a);
    expect(e.id).toBe("offline-hashing-ngram-64");
  });
  it("lexically close text is closer than unrelated text; empty text is the zero vector", async () => {
    const q = await e.embed("moved to Lisbon last spring");
    expect(cos(q, await e.embed("Ann moved to Lisbon in spring"))).toBeGreaterThan(cos(q, await e.embed("quarterly invoice reconciliation ledger")));
    expect((await e.embed("")).every((v) => v === 0)).toBe(true);
  });
});

describe("embedder selection", () => {
  it("off -> null, undefined -> defer, offline-hashing -> the hashing embedder, unknown name refused", () => {
    expect(resolveEvalEmbedder(undefined)).toBeUndefined();
    expect(resolveEvalEmbedder("off")).toBeNull();
    expect(resolveEvalEmbedder("offline-hashing")?.id).toMatch(/^offline-hashing-ngram-/);
    expect(() => resolveEvalEmbedder("gpt")).toThrow(/Unknown --embedder/);
  });
  it("vertex without a credential refuses instead of silently substituting the offline vectorizer", () => {
    const saved = { ...process.env };
    for (const k of ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"]) delete process.env[k];
    try {
      expect(() => resolveEvalEmbedder("vertex")).toThrow(/Refusing to substitute/);
    } finally {
      Object.assign(process.env, saved);
    }
  });
  it("credential discovery: absolute readable SA files only, project from env or the SA", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-sa-"));
    const good = path.join(dir, "sa.json");
    writeFileSync(good, JSON.stringify({ private_key: "k", client_email: "e@x", project_id: "proj-a" }));
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    const noKey = path.join(dir, "nokey.json");
    writeFileSync(noKey, JSON.stringify({ client_email: "e@x" }));
    expect(vertexEvalCredential({ OMEGA_VERTEX_CREDS: good })?.project).toBe("proj-a");
    expect(vertexEvalCredential({ GOOGLE_APPLICATION_CREDENTIALS: good, GOOGLE_CLOUD_PROJECT: "proj-b" })?.project).toBe("proj-b");
    expect(vertexEvalCredential({ OMEGA_VERTEX_CREDS: "relative.json" })).toBeUndefined();
    expect(vertexEvalCredential({ OMEGA_VERTEX_CREDS: bad })).toBeUndefined();
    expect(vertexEvalCredential({ OMEGA_VERTEX_CREDS: noKey })).toBeUndefined();
    expect(vertexEvalCredential({ OMEGA_VERTEX_CREDS: dir })).toBeUndefined();
    expect(vertexEvalCredential({})).toBeUndefined();
    expect(resolveVertexEvalEmbedder({})).toBeUndefined();
  });
});

const creds = process.env.OMEGA_VERTEX_CREDS;
describe.skipIf(creds === undefined || creds === "")("Vertex embedder with the real service account (live)", () => {
  it("returns real semantic vectors: paraphrases are nearer than unrelated text; no fail-soft fallback fired", async () => {
    const fallbacks: EvalEmbedderFallbacks = { count: 0, reasons: [] };
    const embedder = resolveVertexEvalEmbedder(process.env, fallbacks);
    expect(embedder).toBeDefined();
    const [q, para, other] = await Promise.all([
      embedder!.embed("Where does Ann live now?"),
      embedder!.embed("Ann's current city of residence is Lisbon."),
      embedder!.embed("Quarterly revenue grew twelve percent on strong cloud demand.")
    ]);
    expect(q.length).toBeGreaterThan(100);
    expect(cos(q, para)).toBeGreaterThan(cos(q, other));
    expect(fallbacks).toEqual({ count: 0, reasons: [] });
  }, 60_000);
});
