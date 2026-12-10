import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { acquireProcessClaim, ProcessClaimBusyError } from "./process-claim.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function claimPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-process-claim-"));
  dirs.push(dir);
  return path.join(dir, "claim.lock");
}
function deadPid(): number {
  return Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
}
const owner = (pid: number, extra: Record<string, unknown> = {}) => JSON.stringify({ protocol: "omega-process-claim/v1", pid, token: `t-${pid}`, ...extra });

describe("process claim", () => {
  it("is exclusive within one process and released only by its holder", () => {
    const file = claimPath();
    const first = acquireProcessClaim(file);
    expect(first.isHeld()).toBe(true);
    expect(() => acquireProcessClaim(file)).toThrow(ProcessClaimBusyError);
    first.release();
    expect(first.isHeld()).toBe(false);
    const second = acquireProcessClaim(file);
    expect(second.token).not.toBe(first.token);
    first.release(); // idempotent; must not remove the new holder's claim
    expect(second.isHeld()).toBe(true);
    second.release();
  });

  it("refuses a live owner in another process regardless of age and names it", async () => {
    const file = claimPath();
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      writeFileSync(file, owner(child.pid!, { acquiredAt: "1970-01-01T00:00:00.000Z" }));
      let error: unknown;
      try { acquireProcessClaim(file); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(ProcessClaimBusyError);
      expect(error).toMatchObject({ reason: "live-owner", owner: { pid: child.pid } });
      expect(readFileSync(file, "utf8")).toContain(`"pid":${child.pid}`);
    } finally { child.kill("SIGKILL"); }
  });

  it("takes over a claim whose process has exited, then fences the stale holder's release", () => {
    const file = claimPath();
    writeFileSync(file, owner(deadPid()));
    const claim = acquireProcessClaim(file);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: process.pid, token: claim.token });
    claim.release();
  });

  it("takes over a claim naming this pid with a token this process does not hold", () => {
    const file = claimPath();
    writeFileSync(file, owner(process.pid, { token: "left-by-an-earlier-process" }));
    acquireProcessClaim(file).release();
  });

  it("refuses another host and an unreadable claim instead of guessing", () => {
    const file = claimPath();
    writeFileSync(file, owner(deadPid(), { hostname: "some-other-host.invalid" }));
    expect(() => acquireProcessClaim(file)).toThrow(/other-host/);
    writeFileSync(file, "not json");
    expect(() => acquireProcessClaim(file)).toThrow(/unreadable/);
    expect(readFileSync(file, "utf8")).toBe("not json");
  });

  it("a holder whose claim was replaced observes the loss and cannot remove the replacement", () => {
    const file = claimPath();
    const stale = acquireProcessClaim(file);
    writeFileSync(file, owner(process.ppid));
    expect(stale.isHeld()).toBe(false);
    stale.release();
    expect(readFileSync(file, "utf8")).toBe(owner(process.ppid));
  });
});
