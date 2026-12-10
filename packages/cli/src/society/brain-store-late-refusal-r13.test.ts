import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Real admission, registry, collector and file stores; only the completed collector's
// await boundary is interposed. Fixtures are runtime-built and assertions print booleans.
const originalEnv = process.env;
let root: string;
let core: typeof import("@omega/core");
let registry: typeof import("../connect/known-secret-values.js");
let bridge: typeof import("../chat/mcp-bridge.js");
let brainStore: typeof import("./brain-store.js");
const synthetic = (): string => [String.fromCharCode(102, 105, 120, 116, 117, 114, 101), randomBytes(18).toString("hex")].join("_");
const goal = "recall the orchard plan";
type Stored = { goalKey: string; inputHash: string; output: string; evidence: string; hits: number; sanitized?: true };

beforeEach(async () => {
  vi.resetModules(); // The terminal latch has no production reset; each case owns its module instance.
  root = await mkdtemp(path.join(tmpdir(), "omega-nt03-late-recall-"));
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  core = await import("@omega/core");
  registry = await import("../connect/known-secret-values.js");
  bridge = await import("../chat/mcp-bridge.js");
  brainStore = await import("./brain-store.js");
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  process.env = originalEnv;
  await rm(root, { recursive: true, force: true });
});

async function legacy(needle: string) {
  const dir = path.join(root, "brain");
  const file = path.join(dir, "verified-tree.json");
  await mkdir(dir, { recursive: true });
  const original = JSON.stringify({
    verified: [{ goalKey: core.goalKeyOf(goal), inputHash: core.inputHashOf(goal), output: `ordinary answer ${needle}`,
      certificateKind: "execute", evidence: "society-chat", hits: 0 }],
    decompositions: []
  }, null, 2) + "\n";
  await writeFile(file, original, { mode: 0o600 });
  return { file, original, brain: brainStore.createFileBrain(dir, true) };
}

// Both cases use the same full registry and stale snapshot. L1 alone attempts one
// additional real MCP admission while recall is suspended on that snapshot.
for (const tripping of [true, false]) {
  it(tripping ? "L1" : "L2", async () => {
    const needle = synthetic();
    const prefix = synthetic();
    registry.registerHeldSecretValues(Array.from({ length: 4096 }, (_, index) => `${prefix}_${index}`));
    const { file, original, brain } = await legacy(needle);
    const collect = registry.knownSecretValues;
    let snapshotReady = false;
    let snapshotComplete = false;
    let needleAbsent = false;
    let admissionHealthy = false;
    let boundaryReached = false;
    let mcpRefused = false;
    vi.spyOn(registry, "knownSecretValues").mockImplementationOnce(async (...args) => {
      const values = await collect(...args);
      snapshotReady = true;
      snapshotComplete = values.length === 4096;
      needleAbsent = !values.includes(needle);
      admissionHealthy = !registry.isHeldSecretAdmissionRefused();
      queueMicrotask(() => {
        boundaryReached = true;
        if (tripping) {
          try {
            // Registration happens before construction; no transport is started.
            bridge.createChatMcpClient({ name: "fixture", command: "never-spawned", env: { FI_API_KEY: needle } }, process.env);
          } catch (error) {
            mcpRefused = core.isMcpCredentialAdmissionError(error);
          }
        }
      });
      return values;
    });

    const recalled = await brain.recall({ text: goal });
    const finalBytes = await readFile(file, "utf8");
    const record = (JSON.parse(finalBytes).verified as Stored[])[0];
    expect(snapshotReady && snapshotComplete && needleAbsent && admissionHealthy && boundaryReached,
      "case L crosses a complete real snapshot before admission changes").toBe(true);
    expect(mcpRefused === tripping && registry.isHeldSecretAdmissionRefused() === tripping,
      "case L real MCP overflow alone trips terminal refusal").toBe(true);
    if (tripping) {
      let finalGateRefused = false;
      try { registry.assertHeldSecretAdmission(); } catch (error) { finalGateRefused = core.isMcpCredentialAdmissionError(error); }
      expect(finalGateRefused, "case L1 uses the existing nominal NT03 refusal").toBe(true);
      // A fail-closed recall leaves the legacy file alone; it is not a migration.
      // Inspect actual final bytes, not just a mocked write or an in-memory answer.
      expect.soft(!(finalBytes !== original && finalBytes.includes(needle)), "case L1 never rewrites an unmasked refused value").toBe(true);
      expect.soft(finalBytes === original && record?.hits === 0, "case L1 refuses before the recall write effect").toBe(true);
      expect.soft(!recalled.verifiedSolutions.some((solution) => solution.artifact.includes(needle)), "case L1 does not return the refused value").toBe(true);
      expect.soft(recalled.verifiedSolutions.length === 0, "case L1 fails soft with no verified replay").toBe(true);
    } else {
      expect(finalBytes !== original && finalBytes.includes(needle) && record?.hits === 1,
        "case L2 ordinary recall counts a hit and persists unchanged content").toBe(true);
      expect(record?.output === `ordinary answer ${needle}` && record.sanitized !== true,
        "case L2 ordinary content remains unmarked").toBe(true);
      expect(recalled.verifiedSolutions.length === 1 && recalled.verifiedSolutions[0]?.goal === goal
        && recalled.verifiedSolutions[0]?.artifact === `ordinary answer ${needle}`,
        "case L2 ordinary verified result remains available").toBe(true);
    }
  });
}

it("L3", async () => {
  const needle = synthetic();
  registry.registerHeldSecretValues([needle]);
  const { file, brain } = await legacy(needle);
  // First recall sanitizes a legacy record; the next must retain its marker and
  // persisted content even though the already-masked output changes no further.
  for (const hits of [1, 2]) {
    const recalled = await brain.recall({ text: goal });
    const finalBytes = await readFile(file, "utf8");
    const records = JSON.parse(finalBytes).verified as Stored[];
    const record = records[0];
    expect(!finalBytes.includes(needle), "case L3 held value stays absent from final bytes").toBe(true);
    expect(records.length === 1 && record?.output === "ordinary answer [redacted]" && record.sanitized === true && record.hits === hits,
      "case L3 sanitized entry stays persisted and counts recall hits").toBe(true);
    expect(record?.goalKey === core.goalKeyOf(goal) && record.inputHash === core.inputHashOf(goal) && record.evidence === "society-chat",
      "case L3 record identity and closed-source evidence survive masking").toBe(true);
    expect(recalled.verifiedSolutions.length === 0, "case L3 sanitized entry is excluded from verified replay").toBe(true);
  }
  expect(!registry.isHeldSecretAdmissionRefused(), "case L3 ordinary masking does not trip refusal").toBe(true);
});
