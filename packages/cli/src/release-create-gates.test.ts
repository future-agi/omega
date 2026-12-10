import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseCommand, type ReleaseCommandIo } from "./release-command.js";

// `omega release create` exit code, policy merging, contract provider and the
// deployment-endpoint default (known issues: "release create exits 0 on a
// blocked release", "A release requirement flag resets the requirements of a
// JSON policy", "release create checks the contract against the echo model
// only", "The deployment endpoint flag marks a deployment ready without
// checking it").

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-release-create-gates-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function spec(name: string, body: Record<string, unknown>): Promise<string> {
  const file = path.join(tmp, name);
  await writeFile(file, JSON.stringify({ id: "support", name: "Support", instructions: "Answer briefly.", tools: [], ...body }), "utf8");
  return file;
}

async function run(args: string[], fetchImpl?: typeof fetch): Promise<{ code: number; json: any }> {
  const chunks: string[] = [];
  const io: ReleaseCommandIo = {
    stdout: { write: (chunk: string) => void chunks.push(chunk) },
    stdin: { isTTY: false, async *[Symbol.asyncIterator]() {} } as unknown as ReleaseCommandIo["stdin"],
    ...(fetchImpl ? { fetch: fetchImpl } : {})
  };
  const code = await releaseCommand(args, io);
  return { code, json: JSON.parse(chunks.join("")) };
}

const gate = (release: any, id: string): any => (release.gates as any[]).find((item) => item.id === id);
const store = () => path.join(tmp, "releases.json");

describe("release create", () => {
  it("exits 1 when the created release is blocked and 0 when it is not", async () => {
    const blocked = await run(["create", "--spec", await spec("bad.json", { model: "echo", tools: ["no_such_tool"] }), "--store", store(), "--json"]);
    expect(blocked.json.release.status).toBe("blocked");
    expect(blocked.code).toBe(1);

    const ready = await run(["create", "--spec", await spec("ok.json", { model: "echo" }), "--store", store(), "--json"]);
    expect(ready.json.release.status).not.toBe("blocked");
    expect(ready.code).toBe(0);
  });

  it("exits 1 when a release created with --release-server comes back blocked", async () => {
    const file = await spec("echo.json", { model: "echo" });
    const posted: string[] = [];
    const server = (status: string): typeof fetch => (async (input: string | URL | Request) => {
      posted.push(String(input));
      return new Response(JSON.stringify({ release: { id: "hosted-release", status }, text: `Hosted release ${status}.` }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;
    const remote = ["create", "--spec", file, "--release-server", "http://127.0.0.1:8787/", "--json"];

    const blocked = await run(remote, server("blocked"));
    expect(blocked.json.release.status).toBe("blocked");
    expect(blocked.code).toBe(1);

    const ready = await run(remote, server("ready"));
    expect(ready.json.release.status).toBe("ready");
    expect(ready.code).toBe(0);
    expect(posted).toEqual(["http://127.0.0.1:8787/releases", "http://127.0.0.1:8787/releases"]);
  });

  it("checks the contract against the spec's vendor model without calling it", async () => {
    const vendor = await run(["create", "--spec", await spec("vendor.json", { model: "openai:gpt-4o-mini" }), "--store", store(), "--json"]);
    const echo = await run(["create", "--spec", await spec("echo.json", { model: "echo" }), "--store", store(), "--json"]);
    expect(vendor.json.release.status).not.toBe("blocked");
    // Same contract verdict as the echo model: no model.missing_provider error.
    expect(gate(vendor.json.release, "contract")?.status).not.toBe("failed");
    expect(gate(vendor.json.release, "contract")?.status).toBe(gate(echo.json.release, "contract")?.status);
    expect(vendor.code).toBe(0);

    const unknown = await run(["create", "--spec", await spec("unknown.json", { model: "nosuchvendor:model" }), "--store", store(), "--json"]);
    expect(unknown.json.release.status).toBe("blocked");
    expect(unknown.code).toBe(1);
  });

  it("a --require-* flag adds to a JSON --policy instead of clearing its requirements", async () => {
    const file = await spec("echo.json", { model: "echo" });
    const policy = JSON.stringify({ requireBenchmarkEvidence: true });
    const { json } = await run(["create", "--spec", file, "--store", store(), "--policy", policy, "--require-sdk-conformance", "--json"]);
    expect(json.release.policy.requireSdkConformance).toBe(true);
    expect(json.release.policy.requireBenchmarkEvidence).toBe(true);
    expect(gate(json.release, "benchmark")?.status).toBe("pending");
  });

  // An invariant only: no named preset sets a flag-backed requirement, so this passes with or
  // without the merge fix. The JSON --policy test above is the one that exercises the merge.
  it("a --require-* flag keeps a named preset's requirements (invariant)", async () => {
    const file = await spec("echo.json", { model: "echo" });
    const preset = (await run(["create", "--spec", file, "--store", store(), "--policy", "enterprise", "--json"])).json.release.policy;
    const flagged = (await run(["create", "--spec", file, "--store", store(), "--policy", "enterprise", "--require-sdk-conformance", "--json"])).json.release.policy;
    for (const [key, value] of Object.entries(preset)) {
      if (key.startsWith("require") && value === true) expect(flagged[key], key).toBe(true);
    }
  });

  it("--deployment-endpoint without --deployment-status records a planned target, not a ready one", async () => {
    const file = await spec("echo.json", { model: "echo" });
    const policy = JSON.stringify({ requireDeploymentTarget: true, requireDeploymentReady: true });
    const unchecked = await run(["create", "--spec", file, "--store", store(), "--policy", policy, "--deployment-endpoint", "http://127.0.0.1:1", "--json"]);
    const target = (unchecked.json.release.evidence as any[]).find((item) => item.kind === "deployment_target");
    expect(target?.status).toBe("planned");
    expect(gate(unchecked.json.release, "deployment_ready")?.status).not.toBe("passed");

    const declared = await run(["create", "--spec", file, "--store", store(), "--policy", policy, "--deployment-endpoint", "http://127.0.0.1:1", "--deployment-status", "ready", "--json"]);
    expect((declared.json.release.evidence as any[]).find((item) => item.kind === "deployment_target")?.status).toBe("ready");
  });
});
