import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectStudioKey } from "./dev-key.js";
import { startStudioDev, type StudioDevHandle } from "./dev-start.js";
import { writeStudioTokenFile } from "./token-file.js";
import type { StudioDevArgs } from "./dev-command.js";
// Partial mock: keep the real @omega/studio constants the dev command reads at load
// (e.g. DEFAULT_STUDIO_STORE_PATH) and override only the runtime pieces below.
vi.mock("@omega/studio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/studio")>()),
  StudioWorkerHost: { start: async () => ({ project: { entries: [] }, moduleStore: () => undefined,
    tracing: () => "off", close: async () => undefined, subscribe: () => () => undefined }) },
  // The store has no run notices to send; omega dev's run webhook sender polls this queue.
  StudioDevStore: { open: async () => ({ close: () => undefined, policies: { queued: () => [] }, notices: { due: () => [], expire: () => 0, capPending: () => 0, purge: () => 0 } }) }, LegacyStudioRuns: { find: () => undefined },
  startStudioServer: async (options: { token: string }) => ({ token: options.token, port: 4192, close: async () => undefined }),
  studioTraceDirectory: (file: string) => path.join(path.dirname(file), "traces"),
  studioAuditLocation: (file: string) => `${file}.audit`, watchStudioProject: () => ({ close: () => undefined }),
  loadStudioProject: vi.fn(), workflowModuleSource: vi.fn()
}));
vi.mock("./dev-port.js", () => ({ DEFAULT_STUDIO_PORT: 4191,
  startOnFreePort: async (_request: unknown, start: (port: number) => Promise<unknown>) => await start(4192) }));
vi.mock("./dev-print.js", () => ({ retentionFailureLine: () => "fixture", tracingChangeLine: () => "fixture" }));
const roots: string[] = [], handles: StudioDevHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map(h => h.close())); vi.unstubAllEnvs(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  vi.stubEnv("OMEGA_STUDIO_TOKEN", undefined);
  const root = mkdtempSync(path.join(tmpdir(), "c26-rest-dev-")); roots.push(root);
  const file = path.join(root, "export");
  const args: StudioDevArgs = { projectPath: root, host: "127.0.0.1", open: false, newKey: false,
    storePath: path.join(root, "runs"), legacyStorePath: path.join(root, "legacy"), tokenFile: file,
    reload: "off", disabledRouteGroups: [], allowOrigins: [], contentLane: "off" };
  return { root, file, args };
}
describe("C26-CLI-REST", () => {
  it("cli-a-24 closing a start preserves a replacement export", async () => {
    const f = fixture(), handle = await startStudioDev(f.args); handles.push(handle);
    const replacement = randomUUID(); writeStudioTokenFile(f.file, replacement);
    await handle.close();
    expect(existsSync(f.file) && readFileSync(f.file, "utf8").trim() === replacement, "earlier start does not remove replacement bytes").toBe(true);
  });
  it("NEW-cli-013 environment Studio key wins without a disk write", () => {
    const f = fixture(), token = randomBytes(32).toString("base64url");
    const key = projectStudioKey(f.root, { env: { OMEGA_STUDIO_TOKEN: token } });
    expect(key.key === token && key.origin === "environment", "validated environment key is the selected credential").toBe(true);
    expect(existsSync(path.join(f.root, ".omega/studio.key"))).toBe(false);
    expect(() => projectStudioKey(f.root, { rotate: true, env: { OMEGA_STUDIO_TOKEN: token } })).toThrow();
  });
  it("NEW-cli-014 unidentified publication lock refuses without changing export", () => {
    const f = fixture(), old = randomUUID(); writeFileSync(f.file, old, { mode: 0o600 });
    writeFileSync(f.file + ".lock", "", { mode: 0o600 });
    let refused = false; try { writeStudioTokenFile(f.file, randomUUID()); } catch { refused = true; }
    expect(refused && readFileSync(f.file, "utf8") === old, "anonymous publisher authority cannot be inferred").toBe(true);
    expect(existsSync(f.file + ".lock")).toBe(true);
  });
  it("NEW-cli-015 startup failure after publication cleans the owned export", async () => {
    const f = fixture(); let publishedBeforeFailure = false;
    await expect(startStudioDev(f.args, { print: () => {
      publishedBeforeFailure = existsSync(f.file); throw new Error("fixture print refusal after publication");
    } })).rejects.toThrow("fixture print refusal");
    expect(publishedBeforeFailure, "test failure occurs after the export exists").toBe(true);
    expect(existsSync(f.file), "startup rollback removes its own published credential").toBe(false);
  });
});
