// Layout H: a real StudioWorkerHost started by startAgentServer (the start is observed, then passed through) is given the Layout H decision and
// the one host configuration. Removing the lines that set them fails this test.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ env: undefined as NodeJS.ProcessEnv | undefined }));
vi.mock("@omega/studio", async importOriginal => {
  const original = await importOriginal<typeof import("@omega/studio")>();
  const start = original.StudioWorkerHost.start.bind(original.StudioWorkerHost);
  return { ...original, StudioWorkerHost: Object.assign(Object.create(original.StudioWorkerHost) as object, {
    start: (options: { env?: NodeJS.ProcessEnv }) => { seen.env = options.env; return start(options as never); }
  }) };
});
const { startAgentServer } = await import("./agent-server.js");

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe("SERVE-FLAG-REACHES-WORKER", () => {
  it("the real worker host gets the decision and the configuration", async () => {
    const root = await mkdtemp(path.join(process.cwd(), "omega-layout-h-reach-"));
    dirs.push(root);
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [] }));
    const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_BRIDGE_CHILD_UID: String(process.getuid!() + 1), OMEGA_BRIDGE_CHILD_GID: String(process.getgid!() + 1) };
    const handle = await startAgentServer({ projectPath: root, port: 0, token: "t".repeat(40), storePath: path.join(root, "s.sqlite"), env });
    try {
      expect(seen.env?.OMEGA_LAYOUT_H_CHILD_IDENTITY).toBe("1");
      expect(seen.env?.OMEGA_BRIDGE_CHILD_UID).toBe(env.OMEGA_BRIDGE_CHILD_UID);
      expect(seen.env?.OMEGA_BRIDGE_CHILD_GID).toBe(env.OMEGA_BRIDGE_CHILD_GID);
    } finally { await handle.close(); }
  }, 90_000);
});
