import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LABELS } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { revisionsSummary } from "./deploy-local-management.js";

const docker = vi.hoisted(() => vi.fn<(argv: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>>());
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return {
    ...actual,
    localDockerStatus: (input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }),
    revisionNamesProvenHere: async () => false
  };
});

const ID = "a".repeat(64);
const PORT = 43123;
const AT = "2026-11-25T10:00:00.000Z";
const OWN_STOP = { at: AT, by: "omega deploy", cancelInFlight: false };
const RUNTIME_STOP = { at: "2026-11-25T11:00:00.000Z", by: "token", reason: "incident 42", cancelInFlight: true };

describe("revisionsSummary", () => {
  const single = { current: 1, revisions: [{ revision: 1, status: "live" }] };

  it("reports r1 stopped and omits r1 live when stopped is true", () => {
    const value = revisionsSummary(single, { stopped: true }, "see x");
    expect(value.startsWith("r1 stopped")).toBe(true);
    expect(value).toBe("r1 stopped");
    expect(value).not.toContain("r1 live");
  });

  it("keeps earlier revision counts after r2 stopped", () => {
    const multi = { current: 2, revisions: [{ revision: 1, status: "replaced" }, { revision: 2, status: "live" }] };
    const value = revisionsSummary(multi, { stopped: true }, "see x");
    expect(value).toBe("r2 stopped; 1 earlier: 1 replaced; see x");
    expect(value).not.toContain("r2 live");
  });

  it("reports r1 live when stopped is omitted or false", () => {
    expect(revisionsSummary(single, {}, "see x").startsWith("r1 live")).toBe(true);
    expect(revisionsSummary(single, { stopped: false }, "see x").startsWith("r1 live")).toBe(true);
  });

  it("prefers missing over stopped", () => {
    const missing = "r1 recorded live, but its container omega-deploy-sample-r1 is missing (redeploy as above)";
    expect(revisionsSummary(single, { missing, stopped: true }, "see x")).toBe(missing);
  });

  it("keeps none live when current is null", () => {
    expect(revisionsSummary({ current: null, revisions: [] }, { stopped: true }, "see x")).toBe("none live");
  });
});

describe("omega deploy status --local-docker Revisions line when stopped", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-status-stopped-rev-"));
    docker.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  interface PlantOptions {
    readonly current?: number;
    readonly withEarlier?: boolean;
    readonly recorded?: typeof OWN_STOP | undefined;
    readonly runtime?: typeof OWN_STOP | typeof RUNTIME_STOP | null;
    readonly managed?: boolean;
    readonly state?: "running" | "exited" | "missing";
  }

  function plant(options: PlantOptions = {}): void {
    const current = options.current ?? 1;
    const managed = options.managed ?? true;
    const state = options.state ?? "running";
    const directory = path.join(root, ".omega", "deploy", "local", "sample");
    const token = randomUUID();
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "token"), token);
    const revisions = [
      ...(options.withEarlier === true
        ? [{
          revision: current - 1,
          container: `omega-deploy-sample-r${current - 1}`,
          image: `omega-deploy-sample:r${current - 1}`,
          status: "replaced",
          bundleSha256: "a".repeat(64),
          contentSha256: "b".repeat(64),
          createdAt: "2026-11-24T10:00:00.000Z"
        }]
        : []),
      {
        revision: current,
        container: `omega-deploy-sample-r${current}`,
        image: `omega-deploy-sample:r${current}`,
        status: "live",
        bundleSha256: "c".repeat(64),
        contentSha256: "d".repeat(64),
        createdAt: AT
      }
    ];
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({
      schema: "omega-local-deployment/1",
      name: "sample",
      prefix: "omega-deploy",
      port: PORT,
      volume: "omega-deploy-sample-data",
      studio: false,
      current,
      ...(options.recorded === undefined ? {} : { stopped: options.recorded }),
      revisions,
      ...(managed
        ? {
          managed: {
            containerId: ID,
            controlUrl: "http://127.0.0.1:8791",
            receipt: {
              phase: "active",
              operationId: "bootstrap",
              runtime: { deploymentId: "sample", revision: current, runtimeId: `runtime-${ID}`, incarnation: "boot" },
              committedAdmissionGeneration: current
            }
          }
        }
        : {})
    }));
    const labels = {
      [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"),
      [LABELS.name]: "sample",
      [LABELS.prefix]: "omega-deploy",
      [LABELS.revision]: String(current),
      [LABELS.managed]: "local-docker"
    };
    docker.mockImplementation(async (argv) => {
      if (state === "missing") {
        return { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${String(argv.at(-1))}` };
      }
      if (argv.includes("{{.State.Status}}")) return { code: 0, stdout: state, stderr: "" };
      if (argv[0] === "context") return { code: 0, stdout: "unix:///var/run/docker.sock", stderr: "" };
      if (argv.includes("port")) return { code: 0, stdout: `127.0.0.1:${PORT}`, stderr: "" };
      if (argv.some((arg) => arg.includes(".Config.Labels"))) return { code: 0, stdout: JSON.stringify({ id: ID, labels }), stderr: "" };
      return { code: 0, stdout: "{}", stderr: "" };
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url) === `http://127.0.0.1:${PORT}/health`) return Response.json({ status: "ok" });
      if (String(url) !== `http://127.0.0.1:${PORT}/studio/v1/deployment/stop`) throw new Error("unexpected URL");
      if (init?.method !== "GET" || new Headers(init.headers).get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      return Response.json({ stopped: options.runtime ?? null });
    });
  }

  async function runStatus(json = false): Promise<{ readonly code: number; readonly out: readonly string[]; readonly err: readonly string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await deployCommand(
      ["status", "--local-docker", "--project", root, "--name", "sample", ...(json ? ["--json"] : [])],
      { print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {} }
    );
    return { code, out, err };
  }

  const stoppedCases: readonly (readonly [string, PlantOptions])[] = [
    ["managed recorded stop", { recorded: OWN_STOP, runtime: OWN_STOP, managed: true, state: "running" }],
    ["unmanaged recorded stop", { recorded: OWN_STOP, managed: false, state: "exited" }],
    ["runtime-only stop", { runtime: RUNTIME_STOP, managed: true, state: "running" }]
  ];

  it.each(stoppedCases)("prints r1 stopped on the Revisions line for a %s", async (_label, options) => {
    plant(options);
    const result = await runStatus();
    expect(result.code).toBe(1);
    expect(result.err).toEqual([]);
    expect(result.out.find((line) => line.trimStart().startsWith("Revisions"))?.trim()).toBe("Revisions  r1 stopped");
    expect(result.out.join("\n")).not.toMatch(/\br1 live\b/u);
  });

  it("prints r2 stopped with earlier revision counts on a multi-revision stopped deployment", async () => {
    plant({ current: 2, withEarlier: true, recorded: OWN_STOP, runtime: OWN_STOP, managed: true, state: "running" });
    const result = await runStatus();
    expect(result.code).toBe(1);
    expect(result.err).toEqual([]);
    expect(result.out.find((line) => line.trimStart().startsWith("Revisions"))?.trim())
      .toBe(`Revisions  r2 stopped; 1 earlier: 1 replaced; see omega deploy revisions --local-docker --project ${root} --name sample`);
    expect(result.out.join("\n")).not.toMatch(/\br2 live\b/u);
  });

  it("prints r1 live on an active unstopped deployment", async () => {
    plant({ runtime: null, managed: true, state: "running" });
    const result = await runStatus();
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out.find((line) => line.trimStart().startsWith("Revisions"))?.trim()).toBe("Revisions  r1 live");
  });

  it("keeps the missing-container wording on the Revisions line when a stopped container is missing", async () => {
    plant({ recorded: OWN_STOP, managed: false, state: "missing" });
    const result = await runStatus();
    expect(result.code).toBe(3);
    expect(result.err).toEqual([]);
    expect(result.out.find((line) => line.trimStart().startsWith("Revisions"))?.trim())
      .toBe("Revisions  r1 recorded live, but its container omega-deploy-sample-r1 is missing (redeploy as above)");
  });

  it("leaves --json record output intact for a stopped deployment", async () => {
    plant({ recorded: OWN_STOP, runtime: OWN_STOP, managed: true, state: "running" });
    const result = await runStatus(true);
    expect(result.code).toBe(1);
    expect(result.err).toEqual([]);
    const parsed = JSON.parse(result.out.join("\n")) as {
      readonly serving: boolean;
      readonly record: { readonly current: number; readonly stopped: { readonly at: string }; readonly revisions: readonly { readonly status: string }[] };
    };
    expect(parsed.serving).toBe(false);
    expect(parsed.record.current).toBe(1);
    expect(parsed.record.stopped.at).toBe(AT);
    expect(parsed.record.revisions[0]?.status).toBe("live");
  });
});
