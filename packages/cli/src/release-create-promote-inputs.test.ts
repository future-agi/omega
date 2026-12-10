import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseCommand, type ReleaseCommandIo } from "./release-command.js";

// Two inputs `omega release` accepted and then dropped:
// - `release create --release-server` took the model-route policy flags but sent none of the policies, so a
//   hosted release lost the routing evidence a local one carries (W5-B05-1).
// - a release created with `--capabilities <file>` could not be promoted: promote read only
//   omega.capabilities.json in the working directory and refused `--capabilities` (W5-B05-2).

let tmp: string;
let cwd: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-release-inputs-"));
  cwd = process.cwd();
  // No omega.capabilities.json here, so only the files a test names can register a capability.
  process.chdir(tmp);
});
afterEach(async () => {
  process.chdir(cwd);
  await rm(tmp, { recursive: true, force: true });
});

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed for these command-path tests.
}

async function run(
  args: string[],
  overrides: Partial<Omit<ReleaseCommandIo, "stdout" | "stdin">> = {}
): Promise<{ readonly code: number; readonly stdout: string }> {
  let stdout = "";
  const io: ReleaseCommandIo = {
    stdout: {
      write(chunk: string): void {
        stdout += chunk;
      }
    },
    stdin: emptyStdin(),
    env: {},
    ...overrides
  };
  const code = await releaseCommand(args, io);
  return { code, stdout };
}

interface CapturedRequest {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

function hostedReleaseServer(requests: CapturedRequest[]): Partial<Omit<ReleaseCommandIo, "stdout" | "stdin">> {
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({
        release: { id: "hosted-route-release", status: "ready" },
        text: "Hosted release ready."
      }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  };
}

function routePolicyRecord(id: string): Record<string, unknown> {
  return {
    id,
    policyId: "hosted-release-route",
    version: 1,
    status: "promoted",
    fingerprint: `${id}_fingerprint`,
    routerId: "hosted-model-router",
    optimizationRecommendationId: "hosted-route-opt",
    action: "promote-stable-provider",
    reason: "Repeated route evidence favors the stable route.",
    confidence: 0.93,
    fallbackRate: 0.04,
    routedCalls: 16,
    policy: {
      id: "hosted-learned-route",
      priorityWeight: 1,
      costWeight: 0.2,
      latencyWeight: 0.2,
      qualityWeight: 0.4,
      capabilityWeight: 0.2
    },
    routePriorities: [{ providerId: "stable-route", priority: 10, reason: "Best recent route." }],
    providerStats: [{
      providerId: "stable-route",
      selected: 12,
      firstRanked: 11,
      candidateAppearances: 16,
      fallbackRecoveries: 1,
      fallbackFailures: 0
    }],
    evalGate: { kind: "model.route", params: { routerId: "hosted-model-router", policyId: "hosted-learned-route" } },
    tags: ["release-bound"],
    createdAt: "2026-05-23T00:00:03.000Z",
    updatedAt: "2026-05-23T00:00:03.000Z",
    reviewerId: "release-reviewer",
    reviewedAt: "2026-05-23T00:00:03.000Z"
  };
}

async function writeHostedSpec(): Promise<string> {
  const specPath = path.join(tmp, "omega.agent.json");
  await writeFile(specPath, `${JSON.stringify({
    id: "agent_release_hosted_route_policy",
    name: "Hosted Route Policy Agent",
    instructions: "Create the release through the hosted control plane.",
    model: "echo",
    sandbox: { mode: "none" }
  }, null, 2)}\n`, "utf8");
  return specPath;
}

describe("release create --release-server sends the model-route policies it was given (W5-B05-1)", () => {
  it("sends a policy read from --model-route-policy", async () => {
    const specPath = await writeHostedSpec();
    const policyPath = path.join(tmp, "model-route-policy.json");
    await writeFile(policyPath, `${JSON.stringify(routePolicyRecord("mrp_hosted_file_v1"), null, 2)}\n`, "utf8");
    const requests: CapturedRequest[] = [];

    const created = await run([
      "create", "--spec", specPath, "--release-server", "http://omega.test/", "--policy", "development",
      "--model-route-policy", policyPath, "--require-model-route-policy", "--json"
    ], hostedReleaseServer(requests));

    expect(created.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("http://omega.test/releases");
    expect(requests[0]!.body).toMatchObject({ releasePolicy: { requireModelRoutePolicyEvidence: true } });
    // Before: the request asked for model-route evidence and carried no policy.
    expect(requests[0]!.body.modelRoutePolicies).toEqual([
      expect.objectContaining({
        id: "mrp_hosted_file_v1",
        policyId: "hosted-release-route",
        status: "promoted",
        routerId: "hosted-model-router"
      })
    ]);
  });

  it("sends a policy picked from --model-route-policy-store by --model-route-policy-id", async () => {
    const specPath = await writeHostedSpec();
    const storePath = path.join(tmp, "model-route-policies.json");
    await writeFile(storePath, `${JSON.stringify({ version: 1, policies: [routePolicyRecord("mrp_hosted_store_v1")] }, null, 2)}\n`, "utf8");
    const requests: CapturedRequest[] = [];

    const created = await run([
      "create", "--spec", specPath, "--release-server", "http://omega.test/", "--policy", "development",
      "--model-route-policy-id", "mrp_hosted_store_v1", "--model-route-policy-store", storePath, "--json"
    ], hostedReleaseServer(requests));

    expect(created.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.modelRoutePolicies).toEqual([
      expect.objectContaining({ id: "mrp_hosted_store_v1", policyId: "hosted-release-route" })
    ]);
  });

  it("sends nothing when the named policy file cannot be read", async () => {
    const specPath = await writeHostedSpec();
    const requests: CapturedRequest[] = [];

    // Before: the file was never opened, and the release was created without it.
    await expect(run([
      "create", "--spec", specPath, "--release-server", "http://omega.test/", "--policy", "development",
      "--model-route-policy", path.join(tmp, "missing-route-policy.json"), "--json"
    ], hostedReleaseServer(requests))).rejects.toThrow(/missing-route-policy\.json/u);
    expect(requests).toHaveLength(0);
  });
});

describe("release promote takes the --capabilities file the release was created with (W5-B05-2)", () => {
  async function createWithCapabilities(): Promise<string> {
    await mkdir(path.join(tmp, "project"), { recursive: true });
    await writeFile(path.join(tmp, "project", "omega.agent.json"), JSON.stringify({
      id: "project-guide-agent",
      name: "Project Guide Agent",
      instructions: "Answer with the project guide.",
      model: "echo",
      skills: ["project-guide"],
      sandbox: { mode: "none" }
    }), "utf8");
    await writeFile(path.join(tmp, "project", "caps.json"), JSON.stringify({
      protocol: "omega-project-capabilities/v0",
      tools: [],
      skills: [{ name: "project-guide", instructions: "Reply briefly." }]
    }), "utf8");
    const created = await run([
      "create", "--spec", "project/omega.agent.json", "--capabilities", "project/caps.json",
      "--policy", "development", "--store", "releases.json", "--json"
    ]);
    expect(created.code).toBe(0);
    const release = (JSON.parse(created.stdout) as { release: { id: string; status: string } }).release;
    expect(release.status).toBe("ready");
    return release.id;
  }

  it("promotes with the same --capabilities file", async () => {
    const releaseId = await createWithCapabilities();

    const promoted = await run([
      "promote", releaseId, "--store", "releases.json", "--environment", "staging", "--capabilities", "project/caps.json", "--json"
    ]);

    // Before: exit 2, unknown flag --capabilities.
    expect(promoted.code).toBe(0);
    expect(JSON.parse(promoted.stdout)).toMatchObject({ promoted: true, release: { status: "promoted", environment: "staging" } });
  });

  it("reads the release id after a --capabilities value", async () => {
    const releaseId = await createWithCapabilities();

    const promoted = await run([
      "promote", "--capabilities", "project/caps.json", "--store", "releases.json", "--environment", "staging", releaseId, "--json"
    ]);

    expect(promoted.code).toBe(0);
    expect(JSON.parse(promoted.stdout)).toMatchObject({ promoted: true, release: { status: "promoted" } });
  });

  it("still refuses when the --capabilities file does not declare the skill", async () => {
    const releaseId = await createWithCapabilities();
    await writeFile(path.join(tmp, "project", "other-caps.json"), JSON.stringify({
      protocol: "omega-project-capabilities/v0",
      tools: [],
      skills: []
    }), "utf8");

    const refused = await run([
      "promote", releaseId, "--store", "releases.json", "--environment", "staging", "--capabilities", "project/other-caps.json", "--json"
    ]);

    expect(refused.code).toBe(1);
    const payload = JSON.parse(refused.stdout) as { promoted: boolean; reasons: Array<{ code: string }> };
    expect(payload.promoted).toBe(false);
    expect(payload.reasons.map((reason) => reason.code)).toContain("skill.unregistered");
  });

  it("without --capabilities still refuses, and says to pass the file", async () => {
    const releaseId = await createWithCapabilities();

    const refused = await run(["promote", releaseId, "--store", "releases.json", "--environment", "staging", "--json"]);
    expect(refused.code).toBe(1);
    expect((JSON.parse(refused.stdout) as { reasons: Array<{ code: string }> }).reasons.map((reason) => reason.code))
      .toContain("skill.unregistered");

    const text = await run(["promote", releaseId, "--store", "releases.json", "--environment", "staging"]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("Promotion refused:");
    expect(text.stdout).toContain(
      "If you created the release with --capabilities <file>, run promote again with --capabilities <file>."
    );
  });
});
