// `omega deploy open --local-docker`: record-only. readLocalRecord is a synthetic seam; fetch and Docker must never be reached.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { localOpenCommand } from "./deploy-local-open.js";

const local = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"), readLocalRecord: local.read
}));

let dir: string;
let fetchSpy: { readonly mock: { readonly calls: readonly unknown[] } };
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-local-open-cli-"));
  local.read.mockReset();
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
});
afterEach(async () => {
  const networkCalls = fetchSpy.mock.calls.length;
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
  expect(networkCalls).toBe(0);
});

function capture(env: NodeJS.ProcessEnv = { BROWSER: "fixture-browser" }) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];
const live = (extra: object = {}) => ({ name: "sample", port: 18100, studio: true, current: 2, revisions: [], ...extra });

describe("omega deploy open --local-docker", () => {
  it("OPEN-LOCAL-PRINT prints the Studio URL from the record and starts no browser", async () => {
    local.read.mockReturnValue(live());
    const run = capture();
    expect(await deployCommand(["open", ...FLAGS(), "--print"], run.io)).toBe(0);
    expect(run.out).toEqual(["http://127.0.0.1:18100/studio"]);
    expect(local.read).toHaveBeenCalledWith(dir, "sample");
  });

  it("OPEN-LOCAL-PRINT prints the plain URL when the deployment has no Studio (--no-studio)", async () => {
    local.read.mockReturnValue(live({ studio: false }));
    const run = capture();
    expect(await deployCommand(["open", ...FLAGS(), "--print"], run.io)).toBe(0);
    expect(run.out).toEqual(["http://127.0.0.1:18100"]);
  });

  it("OPEN-LOCAL-JSON prints {deployment, url, studioUrl}, and omits studioUrl without Studio", async () => {
    local.read.mockReturnValue(live());
    const run = capture();
    expect(await deployCommand(["open", ...FLAGS(), "--json"], run.io)).toBe(0);
    expect(JSON.parse(run.out.join("\n"))).toEqual({ deployment: { name: "sample" }, url: "http://127.0.0.1:18100", studioUrl: "http://127.0.0.1:18100/studio" });
    local.read.mockReturnValue(live({ studio: false }));
    const bare = capture();
    expect(await deployCommand(["open", ...FLAGS(), "--json"], bare.io)).toBe(0);
    expect(JSON.parse(bare.out.join("\n"))).toEqual({ deployment: { name: "sample" }, url: "http://127.0.0.1:18100" });
  });

  it("OPEN-LOCAL-NO-DEPLOYMENT refuses when there is no record", async () => {
    local.read.mockReturnValue(undefined);
    const run = capture();
    expect(await deployCommand(["open", ...FLAGS(), "--print"], run.io)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("No local Docker deployment named sample");
  });

  it("OPEN-LOCAL-NO-LIVE-REVISION refuses a record with no live revision", async () => {
    local.read.mockReturnValue(live({ current: null }));
    const run = capture();
    expect(await deployCommand(["open", ...FLAGS()], run.io)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("no live revision");
  });

  it("OPEN-LOCAL-BROWSER opens the Studio URL in the browser, and falls back to printing it when none starts", async () => {
    local.read.mockReturnValue(live());
    const started: Array<[string, readonly string[]]> = [];
    const opener = (code: number) => (command: string, args: readonly string[]) => {
      started.push([command, args]);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", code));
      return child as unknown as ReturnType<NonNullable<Parameters<typeof localOpenCommand>[3]>>;
    };
    const parsed = parseDeployArgs(["open", ...FLAGS()]);
    const ok = capture();
    expect(await localOpenCommand(parsed, ok.io, createDeployOutputRedactor(), opener(0))).toBe(0);
    expect(started).toHaveLength(1);
    expect(started[0]![1].join(" ")).toContain("http://127.0.0.1:18100/studio");
    expect(ok.out).toEqual([]);
    const failed = capture();
    expect(await localOpenCommand(parsed, failed.io, createDeployOutputRedactor(), opener(1))).toBe(0);
    expect(failed.out).toEqual(["http://127.0.0.1:18100/studio"]);
  });

  it("OPEN-LOCAL-PARSE takes --local-docker, refuses a bad --name, and --region still needs a control plane", () => {
    expect(parseDeployArgs(["open", ...FLAGS()]).target).toBe("local-docker");
    expect(() => parseDeployArgs(["open", "--local-docker", "--name", "Bad_Name"])).toThrow("valid --name");
    expect(() => parseDeployArgs(["open", "--local-docker", "--region", "eu"])).toThrow();
  });
});
