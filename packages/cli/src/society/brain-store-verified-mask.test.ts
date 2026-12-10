import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { goalKeyOf, inputHashOf } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileBrain } from "./brain-store.js";

// The society brain's
// verified-tree and decomposition files carry no exact credential value the process holds. Core masks each record's content
// fields (answer, evidence, subgoals) on save, recall rewrite, snapshot and for legacy records, marks a changed record
// `sanitized`, and never touches identities or receipts. A contribution's provenance is a closed vocabulary (omega-agent's
// three callers); anything else is refused and nothing is written. Checks are booleans with fixed messages.
// Values are synthetic.

const SECRET = "rl2026aVerifiedTreeProbe0123456789";
const SAVED = ["OMEGA_HOME", "HOME", "RL2026A_PROBE_API_KEY", "RL2026A_PLACEHOLDER_API_KEY"] as const;
let dir = "";
let home = "";
let before: Record<string, string | undefined> = {};
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-brain-mask-"));
  home = await mkdtemp(path.join(tmpdir(), "omega-brain-mask-home-"));
  before = Object.fromEntries(SAVED.map((name) => [name, process.env[name]]));
  process.env.OMEGA_HOME = home;
  process.env.HOME = home;
  process.env.RL2026A_PROBE_API_KEY = SECRET;
  delete process.env.RL2026A_PLACEHOLDER_API_KEY;
});
afterEach(async () => {
  for (const name of SAVED) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

const verifiedFile = (): string => path.join(dir, "verified-tree.json");
const decompositionFile = (): string => path.join(dir, "decompositions-tree.json");
type Verified = { goalKey: string; inputHash: string; output: unknown; evidence: string; hits?: number; sanitized?: true };
const exists = async (file: string): Promise<boolean> => stat(file).then(() => true, () => false);

describe("the brain's verified-tree files carry no exact credential value", () => {
  it("a contribution whose provenance is not one of the closed sources is refused and writes nothing", async () => {
    const write = await createFileBrain(dir, true).contribute({
      goal: "rotate the staging deploy key", artifact: "rotated", executionVerified: true, provenance: { source: `society run using ${SECRET}` as never }
    });
    expect(write.written, "the contribution was written").toBe(false);
    expect(await exists(verifiedFile()), "a verified file was created").toBe(false);
  });

  it("an answer holding a held value is stored masked and marked sanitized; the closed source is the evidence", async () => {
    const write = await createFileBrain(dir, true).contribute({
      goal: "rotate the staging deploy key", artifact: `rotated with ${SECRET}`, executionVerified: true, provenance: { source: "society-chat" }
    });
    expect(write.written, "the contribution was written").toBe(true);
    const bytes = await readFile(verifiedFile(), "utf8");
    expect(bytes.includes(SECRET), "the file holds the secret").toBe(false);
    const record = JSON.parse(bytes).verified[0] as Verified;
    expect(record.output === "rotated with [redacted]" && record.evidence === "society-chat" && record.sanitized === true, "masked, evidence kept, marked").toBe(true);
    expect(record.goalKey === goalKeyOf("rotate the staging deploy key"), "the cache identity is unchanged").toBe(true);
  });

  it("a verified record an earlier version saved unmasked is masked by the next write, kept and marked", async () => {
    await writeFile(verifiedFile(), JSON.stringify({
      verified: [{ goalKey: "0000abcd", inputHash: "0000beef", output: `legacy answer ${SECRET}`, code: `legacy answer ${SECRET}`, certificateKind: "execute", evidence: `legacy ${SECRET}` }],
      decompositions: []
    }));
    const write = await createFileBrain(dir, true).contribute({ goal: "a later verified goal", artifact: "done", executionVerified: true, provenance: { source: "society-chat" } });
    expect(write.written, "the contribution was written").toBe(true);
    const bytes = await readFile(verifiedFile(), "utf8");
    expect(bytes.includes(SECRET), "the file holds the secret").toBe(false);
    const legacy = (JSON.parse(bytes).verified as Verified[]).find((record) => record.goalKey === "0000abcd");
    expect(legacy?.output === `legacy answer [redacted]` && legacy.sanitized === true && legacy.inputHash === "0000beef", "kept, masked, marked, identity unchanged").toBe(true);
  });

  it("a recall alone, which bumps the hit count and rewrites the file, masks it too", async () => {
    const goal = "recall the legacy verified answer";
    await writeFile(verifiedFile(), JSON.stringify({
      verified: [{ goalKey: goalKeyOf(goal), inputHash: inputHashOf(goal), output: `legacy answer ${SECRET}`, certificateKind: "execute", evidence: `legacy ${SECRET}`, hits: 0 }],
      decompositions: []
    }));
    await createFileBrain(dir, true).recall({ text: goal });
    const bytes = await readFile(verifiedFile(), "utf8");
    expect(bytes.includes(SECRET), "the rewritten file holds the secret").toBe(false);
    const record = (JSON.parse(bytes).verified as Verified[])[0]!;
    expect(record.hits === 1 && record.output === `legacy answer [redacted]` && record.sanitized === true, "the hit was counted and the record kept, masked, marked").toBe(true);
  });

  it("a held value in an object member name of a legacy answer is masked and the member is kept", async () => {
    await writeFile(verifiedFile(), JSON.stringify({
      verified: [{ goalKey: "0000feed", inputHash: "0000face", output: { [SECRET]: "member value", plain: 1 }, certificateKind: "execute", evidence: "society-chat" }],
      decompositions: []
    }));
    await createFileBrain(dir, true).contribute({ goal: "another verified goal", artifact: "done", executionVerified: true, provenance: { source: "society-chat" } });
    const bytes = await readFile(verifiedFile(), "utf8");
    expect(bytes.includes(SECRET), "the file holds the secret").toBe(false);
    const output = (JSON.parse(bytes).verified as Verified[]).find((record) => record.goalKey === "0000feed")?.output as Record<string, unknown>;
    expect(output?.["[redacted]"] === "member value" && output?.plain === 1, "the masked member and its sibling are kept").toBe(true);
  });

  it("a repeated split counts again and a held value inside the placeholder never grows it", async () => {
    process.env.RL2026A_PLACEHOLDER_API_KEY = "redacted";
    const brain = createFileBrain(dir, true);
    for (let round = 0; round < 3; round += 1) {
      await brain.contribute({ goal: "split and verify", artifact: "done", executionVerified: true, decomposition: ["revoke redacted", `use ${SECRET}`], provenance: { source: "elastic-society-chat" } });
    }
    const stored = JSON.parse(await readFile(decompositionFile(), "utf8")).decompositions[0] as { subgoals: string[]; successCount: number; sanitized?: true };
    expect(JSON.stringify(stored.subgoals) === JSON.stringify(["revoke [redacted]", "use [redacted]"]), "each subgoal masked once").toBe(true);
    expect(stored.successCount === 3 && stored.sanitized === true, "the same split counted three times, marked").toBe(true);
  });

  it("a decomposition an earlier version saved unmasked is masked by the next write", async () => {
    await writeFile(decompositionFile(), JSON.stringify({ verified: [], decompositions: [{ goalKey: "0000cafe", subgoals: [`step with ${SECRET}`], successCount: 1 }] }));
    const write = await createFileBrain(dir, true).contribute({
      goal: "split and verify", artifact: "done", executionVerified: true, decomposition: ["first step", "second step"], provenance: { source: "society-chat" }
    });
    expect(write.written, "the contribution was written").toBe(true);
    const bytes = await readFile(decompositionFile(), "utf8");
    expect(bytes.includes(SECRET), "the file holds the secret").toBe(false);
    expect((JSON.parse(bytes).decompositions as { goalKey: string; sanitized?: true }[]).some((record) => record.goalKey === "0000cafe" && record.sanitized === true), "the legacy split is kept and marked").toBe(true);
  });

  it("control: a contribution with no held value is stored as given and is not marked", async () => {
    await createFileBrain(dir, true).contribute({ goal: "an ordinary verified goal", artifact: "done", executionVerified: true, provenance: { source: "assistant-remember-tool" } });
    const record = JSON.parse(await readFile(verifiedFile(), "utf8")).verified[0] as Verified;
    expect(record.output === "done" && record.evidence === "assistant-remember-tool" && record.sanitized === undefined, "unchanged and unmarked").toBe(true);
  });
});


// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { formatRecall } from "./society-turn.js";

describe("r4 verified consumer and cross-string PEM regressions", () => {
  it("a newly sanitized answer is absent from verifiedSolutions and the society's verified prompt", async () => {
    const goal = "remember a newly sanitized result";
    const brain = createFileBrain(dir, true);
    const write = await brain.contribute({ goal, artifact: `answer ${SECRET}`, executionVerified: true, provenance: { source: "society-chat" } });
    expect(write.written, "the masked record is persisted").toBe(true);
    const recall = await brain.recall({ text: goal });
    expect(recall.verifiedSolutions.length === 0, "sanitized records are not verified solutions").toBe(true);
    expect(!(formatRecall(recall) ?? "").includes("verified solution"), "the prompt does not relabel a projection as verified").toBe(true);
  });

  it("a legacy sanitized flag is respected even when today's redactor makes no further change", async () => {
    const goal = "remember a legacy sanitized result";
    await writeFile(verifiedFile(), JSON.stringify({ verified: [{ goalKey: goalKeyOf(goal), inputHash: inputHashOf(goal), output: "already masked", certificateKind: "execute", evidence: "society-chat", sanitized: true }], decompositions: [] }));
    const recall = await createFileBrain(dir, true).recall({ text: goal });
    expect(recall.verifiedSolutions.length === 0 && !(formatRecall(recall) ?? "").includes("verified solution"), "legacy sanitized status is not discarded").toBe(true);
  });

  it("control: an unchanged executed answer still reaches the verified prompt", async () => {
    const goal = "remember an unchanged executed result";
    const brain = createFileBrain(dir, true);
    await brain.contribute({ goal, artifact: "ordinary answer", executionVerified: true, provenance: { source: "society-chat" } });
    const recall = await brain.recall({ text: goal });
    expect(recall.verifiedSolutions.length === 1 && (formatRecall(recall) ?? "").includes("verified solution"), "unchanged execution evidence still supports verified recall").toBe(true);
  });

  it("PEM bodies in one subgoal mask sibling excerpts and repeated splits retain their counter", async () => {
    const body = "PemBodyProbeAbCdEf0123456789XYZ";
    const excerpt = body.slice(5, 22);
    const subgoals = [`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`, `use excerpt ${excerpt}`, "ordinary step"];
    const brain = createFileBrain(dir, true);
    let previous = "";
    for (let round = 1; round <= 3; round += 1) {
      const write = await brain.contribute({ goal: "split a private key operation", artifact: "done", executionVerified: true, decomposition: subgoals, provenance: { source: "society-chat" } });
      expect(write.written, "the contribution is persisted").toBe(true);
      const bytes = await readFile(decompositionFile(), "utf8");
      const stored = JSON.parse(bytes).decompositions[0] as { subgoals: string[]; successCount: number; sanitized?: true };
      expect(!bytes.includes(body) && !bytes.includes(excerpt), "no cross-string body excerpt is persisted").toBe(true);
      expect(stored.sanitized === true && stored.successCount === round, "the same sanitized split increments its count").toBe(true);
      const text = JSON.stringify(stored.subgoals);
      expect(round === 1 || text === previous, "masked subgoals remain stable").toBe(true);
      previous = text;
    }
  });
});
