import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { OmegaAgentSessionError } from "./session-errors.js";
import { sessionPaths } from "./session-store.js";

// An atomic replace can rename the new file into place and THEN fail (for example EIO on the directory
// fsync). If that happens to the open's `running` marker, the open must roll it back before releasing
// its claim, so the failed open does not leave the session refused as interrupted.
const fault = vi.hoisted(() => ({ armed: false }));
vi.mock("./session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-store.js")>();
  return { ...actual, writeStateFile(file: string, serialized: string): void {
    actual.writeStateFile(file, serialized);
    if (fault.armed && (JSON.parse(serialized) as { execution?: { state?: string } }).execution?.state === "running") {
      fault.armed = false;
      throw Object.assign(new Error("EIO: i/o error, fsync of the session directory after rename"), { code: "EIO" });
    }
  } };
});

const dirs: string[] = [];
afterEach(async () => { fault.armed = false; await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function workspace(): Promise<string> { const dir = await mkdtemp(path.join(tmpdir(), "omega-session-rollback-")); dirs.push(dir); return realpath(dir); }

it("rolls back a running marker whose write failed after replacing the file, before releasing the claim", async () => {
  const root = await workspace();
  const seed = await createOmegaAgent({ provider: scriptedModel({ turns: ["seeded"] }), workspaceRoot: root });
  expect((await seed.run({ task: "seed", sessionId: "rollback" })).session?.durable).toBe(true); await seed.close();
  const paths = sessionPaths(root, "rollback");
  const before = JSON.parse(readFileSync(paths.state, "utf8"));

  fault.armed = true;
  const provider = scriptedModel({ turns: ["must not be called"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root });
  const error = await handle.run({ task: "continue", sessionId: "rollback" }).then(() => undefined, (caught: unknown) => caught as OmegaAgentSessionError);
  await handle.close();
  expect(fault.armed).toBe(false);
  expect(error).toBeInstanceOf(OmegaAgentSessionError);
  expect(error).toMatchObject({ code: "storage", phase: "open" });
  expect(error!.message).toMatch(/could not be prepared \(EIO/); expect(error!.recovery).not.toMatch(/could not be rolled back/);
  expect(provider.calls).toBe(0);
  const after = JSON.parse(readFileSync(paths.state, "utf8"));
  expect(after.execution).toEqual({ state: "idle" }); expect(after.claim.token).toBeNull();
  expect(after.history).toEqual(before.history); expect(after.lastRun).toEqual(before.lastRun);
  expect(after.revision).toBe(before.revision + 2);
  expect(existsSync(paths.claim)).toBe(false); expect(existsSync(paths.lock)).toBe(false);

  const next = scriptedModel({ turns: ["continued"] });
  const again = await createOmegaAgent({ provider: next, workspaceRoot: root });
  const continued = await again.run({ task: "continue", sessionId: "rollback" });
  await again.close();
  expect(continued.status).toBe("completed"); expect(continued.session?.restoredMessages).toBe(before.history.length);
});
