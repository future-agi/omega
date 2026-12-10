import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createFileBrain, openSocietyBrain } from "./brain-store.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-brain-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("createFileBrain (Phase D2 — store-backed shared brain)", () => {
  it("CROSS-INSTANCE: an insight contributed by one instance is recalled by a FRESH instance (cross-session)", async () => {
    const a = createFileBrain(dir, true);
    const write = await a.contribute({
      goal: "how to configure the payment webhook retry policy",
      artifact: "set max_retries=5 with exponential backoff",
      executionVerified: false,
      insight: "payment webhook retries should use exponential backoff capped at 5 attempts",
      provenance: { source: "society-chat", sessionId: "s1" },
    });
    expect(write.written).toBe(true);

    // a brand-new instance against the SAME dir (simulates another terminal / a later session)
    const b = createFileBrain(dir, true);
    const recall = await b.recall({ text: "payment webhook retry" });
    expect(recall.insights.join(" ")).toContain("exponential backoff");
  });

  it("never writes a secret-shaped token into the brain file, and keeps the file 0600 (red-team F3)", async () => {
    const brain = createFileBrain(dir, true);
    const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const write = await brain.contribute({
      goal: "remember the deploy token",
      artifact: "n/a",
      executionVerified: false,
      insight: `the deploy token is ${token} for the staging pipeline`,
      provenance: { source: "society-chat" },
    });
    expect(write.written).toBe(true);
    const file = path.join(dir, "insights-brain.json");
    expect(await readFile(file, "utf8")).not.toContain(token);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("a contribution holding name=value text with a quote keeps the file valid JSON and every earlier insight", async () => {
    const brain = createFileBrain(dir, true);
    const insights = [
      "deploy previews need the staging flag turned on first",
      "the billing export runs nightly at two in the morning",
      'my config line reads: token=abcdefgh12345678" end',
      'set password="hunter2" before running the seed script'
    ];
    for (const insight of insights) {
      const write = await brain.contribute({ goal: `note ${insight.slice(0, 12)}`, artifact: "n/a", executionVerified: false, insight, provenance: { source: "society-chat" } });
      expect(write.written).toBe(true);
    }
    const raw = await readFile(path.join(dir, "insights-brain.json"), "utf8");
    const state = JSON.parse(raw) as { entries: { record: { content: string } }[] };
    const stored = state.entries.map((entry) => entry.record.content);
    expect(stored).toHaveLength(4);
    expect(stored).toContain(insights[0]);
    expect(stored).toContain(insights[1]);
    expect(raw).not.toContain("abcdefgh12345678");
  });

  it("FUZZY recall RANKS by relevance with a distractor present (associative, not 'returns the only row')", async () => {
    const brain = createFileBrain(dir, true);
    // an UNRELATED insight (the distractor) — a one-row brain would return this regardless; ranking must not.
    await brain.contribute({
      goal: "OAuth token rotation policy",
      artifact: "rotate refresh tokens every 30 days",
      executionVerified: false,
      insight: "rotate OAuth refresh tokens every 30 days and revoke on logout",
      provenance: { source: "society-chat" },
    });
    // the relevant insight
    await brain.contribute({
      goal: "database connection pooling for high traffic",
      artifact: "use a pool size of 20",
      executionVerified: false,
      insight: "for high-traffic services, size the database connection pool to about 20 connections",
      provenance: { source: "society-chat" },
    });
    // different words, same topic as the SECOND insight — exact match would miss "pooling"/"connections"
    const recall = await brain.recall({ text: "what pool size should I use for the db under load" });
    expect(recall.insights.length).toBeGreaterThan(0);
    // the connection-pool insight RANKS ABOVE the OAuth distractor (top hit), proving associative ranking
    expect(recall.insights[0]).toMatch(/connection pool/i);
    expect(recall.insights[0]).not.toMatch(/oauth/i);
  });

  it("SEMANTIC RECALL: an injected embedder surfaces a PARAPHRASE that lexical recall is blind to", async () => {
    // The decisive case: a query that shares ZERO content tokens with EITHER insight (so lexical relevance is 0 for
    // both — keyword recall cannot tell them apart). A mock embedder maps text to a small MEANING space by topic, so
    // cosine reflects semantics. (The real adapter is createVertexEmbedder; this proves the wiring + scorer path.)
    const vectorFor = (text: string): number[] => {
      const lower = text.toLowerCase();
      // dim 0 = database/concurrency topic; dim 1 = security/credentials topic.
      const v = [0, 0];
      if (/(database|connection|pool|concurrent|simultaneous|users|load|traffic)/.test(lower)) v[0] = 1;
      if (/(authentication|credentials|security|rotate|token|password|api)/.test(lower)) v[1] = 1;
      return v;
    };
    const embedder = {
      id: "test-meaning-embedder",
      dimensions: 2,
      embed: async (t: string) => vectorFor(t),
      embedBatch: async (texts: readonly string[]) => texts.map(vectorFor),
    };

    const correct = "size the connection pool to about twenty for heavy concurrent load";
    const distractor = "rotate the authentication credentials every thirty days for security";

    async function topInsight(emb?: typeof embedder): Promise<string> {
      const d = await mkdtemp(path.join(tmpdir(), "omega-sem-"));
      const brain = createFileBrain(d, true, emb);
      // Empty tags (goal="x"/"y") so the ONLY relevance signal is content — isolating lexical-vs-semantic.
      await brain.contribute({ goal: "x", artifact: "...", executionVerified: false, insight: distractor, provenance: { source: "society-chat" } });
      await brain.contribute({ goal: "y", artifact: "...", executionVerified: false, insight: correct, provenance: { source: "society-chat" } });
      const r = await brain.recall({ text: "what database settings handle many simultaneous users", limit: 2 });
      await rm(d, { recursive: true, force: true });
      return r.insights[0] ?? "";
    }

    // LEXICAL: the query shares no content tokens with either insight → both score equally (relevance 0); keyword
    // recall is BLIND to the paraphrase. SEMANTIC: the embedder maps the query to the database topic, so the
    // connection-pool insight wins. The contrast is the whole point of the keystone.
    const semanticTop = await topInsight(embedder);
    expect(semanticTop).toContain("connection pool");
    expect(semanticTop).not.toContain("authentication");
  });

  it("SEMANTIC RECALL works with REAL (non-empty) tags — the prewarm haystack matches the scorer's content+tags", async () => {
    // PRODUCTION REALITY: contribute() always stores tags = keywords(goal) (non-empty for any real goal). The
    // scorer embeds `content + " " + [...entry.tags]`, so the prewarm MUST embed the same string or every real
    // insight cache-misses → silent lexical fallback. This test uses non-empty goals (real tags present) and a
    // topic embedder over content+tags, proving the live path is genuinely semantic, not silently lexical.
    const vectorFor = (text: string): number[] => {
      const lower = text.toLowerCase();
      const v = [0, 0];
      if (/(database|connection|pool|concurrent|simultaneous|users|load|traffic|scaling)/.test(lower)) v[0] = 1;
      if (/(authentication|credentials|security|rotate|token|password|api|oauth)/.test(lower)) v[1] = 1;
      return v;
    };
    const embedder = {
      id: "test-meaning-embedder",
      dimensions: 2,
      embed: async (t: string) => vectorFor(t),
      embedBatch: async (texts: readonly string[]) => texts.map(vectorFor),
    };
    const brain = createFileBrain(dir, true, embedder);
    await brain.contribute({
      goal: "API credential rotation and security hygiene",
      artifact: "...",
      executionVerified: false,
      insight: "rotate the secrets regularly and revoke on logout",
      provenance: { source: "society-chat" },
    });
    await brain.contribute({
      goal: "database connection pooling under heavy concurrent load",
      artifact: "...",
      executionVerified: false,
      insight: "keep the pool sized for peak parallelism and recycle idle handles",
      provenance: { source: "society-chat" },
    });
    // Query overlaps NEITHER insight's content words; only the goal-derived tags + meaning connect it.
    const recall = await brain.recall({ text: "how do I tune throughput for many simultaneous sessions", limit: 2 });
    expect(recall.insights.length).toBeGreaterThan(0);
    expect(recall.insights[0]).toMatch(/pool|parallelism|handles/i);
    expect(recall.insights[0]).not.toMatch(/secrets|revoke/i);
  });

  it("HONEST GATE: a self-assessed turn lands as an INSIGHT, never as a verified ground-truth record", async () => {
    const brain = createFileBrain(dir, true);
    await brain.contribute({
      goal: "draft the Q2 marketing brief",
      artifact: "the brief text…",
      executionVerified: false, // text-only chat = self-assessed
      insight: "the Q2 brief should lead with the retention numbers",
      provenance: { source: "society-chat" },
    });
    // it's recallable as a soft prior…
    expect((await brain.recall({ text: "Q2 marketing brief" })).insights.length).toBeGreaterThan(0);
    // …but NOTHING was written to the verified-tree ground-truth store
    await expect(readFile(path.join(dir, "verified-tree.json"), "utf8")).rejects.toThrow();
  });

  it("execution-grounded path: an executionVerified contribution DOES land in the verified store", async () => {
    const brain = createFileBrain(dir, true);
    const goal = "compute the 10th fibonacci number";
    await brain.contribute({
      goal,
      artifact: "55",
      executionVerified: true, // a tool/test actually ran and passed
      provenance: { source: "society-chat" },
    });
    const recall = await brain.recall({ text: goal });
    expect(recall.verifiedSolutions.some((s) => s.artifact === "55")).toBe(true);
    // the verified-tree file now exists (ground truth was persisted)
    await expect(readFile(path.join(dir, "verified-tree.json"), "utf8")).resolves.toContain("55");
  });

  it("writes NOTHING when there's no insight and it's not execution-verified", async () => {
    const brain = createFileBrain(dir, true);
    const r = await brain.contribute({ goal: "g", artifact: "a", executionVerified: false, provenance: { source: "society-chat" } });
    expect(r.written).toBe(false);
    expect(r.reason).toMatch(/nothing to contribute/);
  });

  it("IN-PROCESS: 12 concurrent contributions in one process all land (serialized by the in-process queue)", async () => {
    const brain = createFileBrain(dir, true);
    const N = 12;
    const writes = Array.from({ length: N }, (_, i) =>
      brain.contribute({
        goal: `concurrent goal ${i}`,
        artifact: `artifact ${i}`,
        executionVerified: false,
        insight: `concurrent-insight-marker-${i} about widget ${i}`,
        provenance: { source: "society-chat", sessionId: `s${i}` },
      })
    );
    const results = await Promise.all(writes);
    expect(results.every((r) => r.written)).toBe(true);

    // the snapshot is still valid JSON (no torn write) …
    const raw = await readFile(path.join(dir, "insights-brain.json"), "utf8");
    const parsed = JSON.parse(raw) as { entries: unknown[] };
    // … and ALL N entries survived (no lost update under the lock)
    expect(parsed.entries.length).toBe(N);
  });

  it("CROSS-PROCESS: N separate processes contending for one brain dir don't lose updates (the real 100-terminal claim)", async () => {
    // The in-process queue can't coordinate SEPARATE processes — only `withFileStoreLock`'s mkdir directory lock
    // can. This forks real `node` workers (against the built dist) that each read-modify-write the same insights
    // file; without the cross-process lock, the load→store→write-full-state pattern would lose updates.
    const distPath = path.join(process.cwd(), "dist", "society", "brain-store.js");
    // Skip honestly if the dist isn't built (the worker needs compiled JS) rather than fail misleadingly.
    const haveDist = await readFile(distPath, "utf8").then(() => true).catch(() => false);
    if (!haveDist) {
      console.warn("[brain-store] dist not built — skipping cross-process concurrency test");
      return;
    }
    const workerPath = path.join(dir, "worker.mjs");
    await writeFile(
      workerPath,
      [
        'import { pathToFileURL } from "node:url";',
        "const [, , distPath, brainDir, idx] = process.argv;",
        "const { createFileBrain } = await import(pathToFileURL(distPath).href);",
        "const brain = createFileBrain(brainDir, true);",
        "await brain.contribute({",
        '  goal: "xproc goal " + idx,',
        '  artifact: "xproc artifact " + idx,',
        "  executionVerified: false,",
        '  insight: "xproc-insight-" + idx + " about subsystem " + idx,',
        '  provenance: { source: "society-chat", sessionId: "s" + idx },',
        "});",
      ].join("\n"),
      "utf8"
    );

    const N = 6;
    const runWorker = (i: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerPath, distPath, dir, String(i)], { cwd: process.cwd(), stdio: "ignore" });
        child.on("exit", (code) => resolve(code ?? -1));
        child.on("error", reject);
      });

    const codes = await Promise.all(Array.from({ length: N }, (_, i) => runWorker(i)));
    expect(codes.every((c) => c === 0), `worker exit codes: ${codes.join(",")}`).toBe(true);

    const raw = await readFile(path.join(dir, "insights-brain.json"), "utf8");
    const parsed = JSON.parse(raw) as { entries: { record?: { content?: string } }[] };
    // every worker's entry survived — no cross-process lost update
    expect(parsed.entries.length).toBe(N);
    const contents = parsed.entries.map((e) => e.record?.content ?? "").join(" ");
    for (let i = 0; i < N; i++) {
      expect(contents).toContain(`xproc-insight-${i}`);
    }
  }, 30000);

  it("HONESTY: a failed write reports written:false (not a silent {written:true}) — Phase D audit fix", async () => {
    // Point the brain at a path that is a FILE, not a dir → every lock/write op throws. The contribute must
    // surface the failure as written:false, never claim success for a learning it silently dropped.
    const filePath = path.join(dir, "not-a-dir");
    await writeFile(filePath, "x", "utf8");
    const brain = createFileBrain(filePath, true);
    const r = await brain.contribute({
      goal: "remember this",
      artifact: "a",
      executionVerified: false,
      insight: "an insight that cannot be persisted because the path is a file",
      provenance: { source: "society-chat" },
    });
    expect(r.written).toBe(false);
    expect(r.reason).toMatch(/write failed/i);
  });

  it("recall on an empty/never-written brain is empty, not an error", async () => {
    const brain = createFileBrain(dir, true);
    const recall = await brain.recall({ text: "anything at all" });
    expect(recall.insights).toEqual([]);
    expect(recall.verifiedSolutions).toEqual([]);
    expect(recall.toolNames).toEqual([]);
  });
});

describe("openSocietyBrain (D1+D2 wiring)", () => {
  it("--solo opens an isolated (non-shared) brain under the workspace", async () => {
    const brain = openSocietyBrain(["--solo"], { workspaceRoot: dir });
    expect(brain.shared).toBe(false);
    expect(brain.dir).toBe(path.join(dir, ".omega", "brain-solo"));
  });

  it("disabled → the null brain (recall empty, contribute writes nothing)", async () => {
    const brain = openSocietyBrain([], { disabled: true });
    expect((await brain.recall({ text: "x" })).insights).toEqual([]);
    expect((await brain.contribute({ goal: "g", artifact: "a", executionVerified: true, provenance: { source: "society-chat" } })).written).toBe(false);
  });

  it("default → a shared brain rooted at the resolved dir", () => {
    const brain = openSocietyBrain([], { env: { OMEGA_BRAIN_DIR: dir } });
    expect(brain.shared).toBe(true);
    expect(brain.dir).toBe(path.resolve(dir));
  });
});

// RL 1188/1190: the execution-verified path writes verified-tree.json and decompositions-tree.json. Each string of the
// answer and of the decomposition is masked there with the same redactor and known values as insights-brain.json.
describe("createFileBrain: the execution-verified files are masked like the insights file (RL 1188)", () => {
  const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const known = "plainvaluewithnoshape0123";
  let saved: { home: string | undefined; key: string | undefined };
  beforeEach(() => {
    // OMEGA_HOME points the connect store at the empty temp dir, so no real store is read; one credential
    // variable holds a value of no known shape, so only the known-value list can mask it.
    saved = { home: process.env.OMEGA_HOME, key: process.env.RL1188_SERVICE_API_KEY };
    process.env.OMEGA_HOME = path.join(dir, "omega-home");
    process.env.RL1188_SERVICE_API_KEY = known;
  });
  afterEach(() => {
    for (const [name, value] of [["OMEGA_HOME", saved.home], ["RL1188_SERVICE_API_KEY", saved.key]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("never writes a secret-shaped token or a known credential value into either file", async () => {
    const brain = createFileBrain(dir, true);
    const goal = "deploy the staging pipeline";
    const write = await brain.contribute({
      goal,
      artifact: `deployed with token ${token} and service key ${known}`,
      executionVerified: true,
      decomposition: [`export GITHUB_TOKEN=${token}`, `use the service key ${known}`, "run the deploy"],
      provenance: { source: "society-chat" },
    });
    expect(write.written).toBe(true);
    const verified = await readFile(path.join(dir, "verified-tree.json"), "utf8");
    const decompositions = await readFile(path.join(dir, "decompositions-tree.json"), "utf8");
    // Both files were written, with the text around the secrets intact.
    expect(verified).toContain("deployed with token");
    expect(decompositions).toContain("run the deploy");
    for (const text of [verified, decompositions]) {
      expect(!text.includes(token), "stored content contains no shaped fixture").toBe(true);
      expect(!text.includes(known), "stored content contains no held fixture").toBe(true);
    }
    const recall = await brain.recall({ text: goal });
    expect(recall.verifiedSolutions.length === 0, "sanitized output is not a verified solution").toBe(true);
    expect(recall.decompositions.length === 1, "the sanitized split remains a planning hint").toBe(true);
    const recalled = [...recall.verifiedSolutions.map((s) => s.artifact), ...recall.decompositions.flatMap((d) => d.subtasks)].join("\n");
    expect(!recalled.includes(token), "recalled hints contain no shaped fixture").toBe(true);
    expect(!recalled.includes(known), "recalled hints contain no held fixture").toBe(true);
  });

  it("a repeated decomposition that held a secret still counts as the same split", async () => {
    const brain = createFileBrain(dir, true);
    const contribution = {
      goal: "rotate the staging key",
      artifact: "rotated",
      executionVerified: true,
      decomposition: [`revoke ${token}`, "issue a new key"],
      provenance: { source: "society-chat" as const },
    };
    await brain.contribute(contribution);
    await brain.contribute(contribution);
    const doc = JSON.parse(await readFile(path.join(dir, "decompositions-tree.json"), "utf8")) as { decompositions: Array<{ successCount: number }> };
    expect(doc.decompositions.map((d) => d.successCount)).toEqual([2]);
  });
});
