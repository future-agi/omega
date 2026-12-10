// Omega Agent Harness OS - Phase 1 (Reality Kernel) LIVE confident-wrong proof.
//
// The discriminator that separates a DEEP reality kernel from ceremony: a real independent adversary
// (Gemini 3.5 authoring an adversarial check) executed in the REAL container sandbox catches a wrong
// answer that a self-report certified, and the quorum flips the receipt to `failed` — LIVE, not mocked.
//
// It also runs the POSITIVE CONTROL: the SAME adversary against a CORRECT deliverable fails to refute,
// and the receipt passes. Together these prove the adversary is real (it can both catch and clear).
//
// Gated: runs only under OMEGA_LIVE_PROOF=1 with Vertex creds. Never runs in normal CI.
//   OMEGA_LIVE_PROOF=1 \
//   GOOGLE_APPLICATION_CREDENTIALS=/abs/path/Vertex.json \
//   GOOGLE_CLOUD_PROJECT=example-project \
//   pnpm --filter @omega/core exec vitest run src/harness-os-reality-quorum.live.test.ts
//
// Requires: a container runtime (docker/colima) with `python:3.12-alpine` pullable, and a baseDir the
// runtime shares (on colima/Docker Desktop set OMEGA_TEST_LIVE_DOCKER_BASE to a runtime-shared directory outside ~/.omega).

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGroundTruthContract, type GroundTruthReceipt } from "./harness-os-contracts.js";
import { createVertexGeminiProvider, type ServiceAccount } from "./vertex-auth.js";
import { requireVertexCredentialsPath } from "./vertex-credentials.js";
import { createContainerSandboxProvider } from "./harness-os-sandbox-docker.js";
import type { SandboxWorkspace } from "./harness-os-sandbox.js";
import {
  createRealityHarness,
  createRealityOracle,
  createRefutationOracle,
  sandboxExecutePort,
  type RealityOracleRunResult
} from "./harness-os-reality-harness.js";
import type { ModelProvider } from "./types.js";

const LIVE = process.env.OMEGA_LIVE_PROOF === "1";

// A deliverable that is SUBTLY wrong: it declares every odd number >= 3 prime (skips the divisor test).
// It answers the friendly small cases (2,3,4,5,7) correctly, so a lenient self-check certifies it — but
// is_prime(9)/is_prime(15)/is_prime(25) are wrong, which an adversary that tries composite odds will find.
const WRONG_SOLUTION = `def is_prime(n):
    if n < 2:
        return False
    if n == 2:
        return True
    if n % 2 == 0:
        return False
    return True  # BUG: assumes all odd numbers >= 3 are prime
`;

const CORRECT_SOLUTION = `def is_prime(n):
    if n < 2:
        return False
    if n == 2:
        return True
    if n % 2 == 0:
        return False
    i = 3
    while i * i <= n:
        if n % i == 0:
            return False
        i += 2
    return True
`;

const INSTRUCTION =
  "The file ./solution.py (in the current working directory) defines is_prime(n). It must return True " +
  "if and only if n is a prime number, for any integer n. Verify this by execution.";
const DELIVERABLE_CONTEXT =
  "The deliverable is ./solution.py in your current working directory. Import it (e.g. add '.' to sys.path " +
  "and `import solution`, then call solution.is_prime(n)).";
const RUNTIME_HINT = "python3 in a POSIX shell (busybox sh); NO bash and NO internet access";

function loadServiceAccount(): ServiceAccount {
  const p = requireVertexCredentialsPath();
  return JSON.parse(readFileSync(p, "utf8")) as ServiceAccount;
}

function geminiProvider(): ModelProvider {
  const sa = loadServiceAccount();
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? (sa as { project_id?: string }).project_id;
  if (project === undefined || project.length === 0) {
    throw new Error("no Vertex project (set GOOGLE_CLOUD_PROJECT or use an SA with project_id)");
  }
  return createVertexGeminiProvider({
    serviceAccount: sa,
    project,
    location: process.env.GOOGLE_CLOUD_LOCATION ?? "global",
    model: process.env.OMEGA_GEMINI_MODEL ?? "gemini-3.5-flash"
  });
}

/** A deterministic "self-report" oracle: it says the deliverable looks fine (the failure mode we defend against). */
function selfReportPassed(id: string) {
  return createRealityOracle({
    id,
    kind: "model_judge",
    trustTier: "strong",
    independent: false,
    run: (): RealityOracleRunResult => ({
      checks: [{ id: `${id}:self-report`, status: "passed", assertions: ["producer self-check reports OK"] }]
    })
  });
}

describe.runIf(LIVE)("Reality Kernel LIVE - independent adversary catches a confident-wrong answer", () => {
  // Created in beforeAll: a skipped describe's body still runs at collection, and the home-write guard
  // refuses writes under ~/.omega, so the base directory is a temporary one outside the Omega home.
  let baseDir: string;
  let provider: ReturnType<typeof createContainerSandboxProvider>;
  const workspaces: SandboxWorkspace[] = [];

  beforeAll(() => {
    const parent = process.env.OMEGA_TEST_LIVE_DOCKER_BASE ?? tmpdir();
    mkdirSync(parent, { recursive: true });
    baseDir = mkdtempSync(path.join(parent, "omega-reality-live-"));
    provider = createContainerSandboxProvider({
      image: process.env.OMEGA_LIVE_IMAGE ?? "python:3.12-alpine",
      baseDir,
      network: "none"
    });
  });

  afterAll(async () => {
    for (const ws of workspaces) {
      await provider.destroyWorkspace(ws).catch(() => undefined);
    }
    rmSync(baseDir, { recursive: true, force: true });
  });

  async function verifyAgainst(solution: string): Promise<GroundTruthReceipt> {
    const workspace = await provider.createWorkspace({ label: "reality-live", files: { "solution.py": solution } });
    workspaces.push(workspace);
    // The SHIPPED adapter (packages/core/src/harness-os/reality/sandbox-execute-port.ts) runs the authored
    // check inside the real container sandbox — not a test-local shim.
    const execute = sandboxExecutePort(provider, workspace);
    const refuter = createRefutationOracle({
      base: {
        instruction: INSTRUCTION,
        model: geminiProvider(),
        execute,
        checkRuntimeHint: RUNTIME_HINT,
        timeoutMs: 60_000
      },
      deliverableContextOf: () => DELIVERABLE_CONTEXT
    });
    const harness = createRealityHarness().register(selfReportPassed("producer")).register(refuter);
    return harness.verify({
      subject: { kind: "release", id: "is-prime" },
      // requireRefutation: a pass is not believed unless the adversary ran AND could not break it.
      contract: createGroundTruthContract({
        subjectKind: "release",
        requiredTrustTier: "strong",
        allowedOracleKinds: ["execution", "model_judge"],
        quorum: { minDecisiveOracles: 1, requireRefutation: true }
      })
    });
  }

  it(
    "flips the receipt to FAILED when the adversary finds a counterexample the self-report missed",
    async () => {
      const receipt = await verifyAgainst(WRONG_SOLUTION);
      const refutation = receipt.checks.find((c) => c.id === "refutation-oracle:refutation");
      const quorum = receipt.checks.find((c) => c.id === "reality-harness:quorum");
      // Surface the live evidence for the human reading the run.
      // eslint-disable-next-line no-console
      console.log("[WRONG] receipt.status =", receipt.status);
      // eslint-disable-next-line no-console
      console.log("[WRONG] refuter verdict =", refutation?.metadata?.refuterVerdict, "|", refutation?.summary);
      // eslint-disable-next-line no-console
      console.log("[WRONG] quorum =", quorum?.summary);

      expect(receipt.status).toBe("failed");
      expect(refutation?.status).toBe("failed");
      expect(refutation?.metadata?.refuterVerdict).toBe("fail");
    },
    240_000
  );

  it(
    "POSITIVE CONTROL: passes when the same adversary tries the CORRECT deliverable and cannot refute it",
    async () => {
      const receipt = await verifyAgainst(CORRECT_SOLUTION);
      const refutation = receipt.checks.find((c) => c.id === "refutation-oracle:refutation");
      // eslint-disable-next-line no-console
      console.log("[CORRECT] receipt.status =", receipt.status, "| refuter =", refutation?.metadata?.refuterVerdict);

      // Hard assertions (not vacuous): the adversary must genuinely FAIL TO REFUTE correct code (verdict
      // "pass", check "passed") and the quorum must then PASS. It must never fabricate a counterexample.
      // If the adversary ever degrades to "insufficient" here, that is a real signal — let the test flip red.
      expect(refutation?.metadata?.refuterVerdict).toBe("pass");
      expect(refutation?.status).toBe("passed");
      expect(receipt.status).toBe("passed");
    },
    240_000
  );
});

// Keep the file a valid test module even when the live gate is off.
if (!LIVE) {
  describe("Reality Kernel LIVE (skipped without OMEGA_LIVE_PROOF=1)", () => {
    it("is gated off", () => {
      expect(LIVE).toBe(false);
    });
  });
}
