// broker2 L6: `omega deploy events --local-docker`. The reader is scripted (an agent-server test covers it on real records).
import { afterEach, describe, expect, it, vi } from "vitest";

const local = vi.hoisted(() => ({ events: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({ ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"), localDockerEvents: local.events }));
const { parseDeployArgs, deployCommand } = await import("./deploy-command.js");

const FLAGS = ["--local-docker", "--project", "/synthetic/local-events", "--name", "sample"];
const event = (seq: number, action: string, revision: number | null) => ({ id: `e${seq}`, seq, at: `2026-11-0${seq}T00:00:00.000Z`, recordedAt: `2026-11-0${seq}T00:00:00.000Z`,
  actor: "local", actorDisplayName: null, action, outcome: "succeeded", operation: "deploy", revision, previousRevision: null, bundleSha256: null, requestId: null,
  operationId: null, message: null, previousHash: null, hash: `h${seq}`, changes: null });
const page = { schemaVersion: "omega-workspace-deployments/v1", deploymentId: "sample", name: "sample", deleted: null,
  events: [event(1, "deployment.revision_live", 1), event(2, "deployment.revision_live", 2), event(3, "deployment.stopped", 2)],
  integrity: { count: 3, headHash: "h3", verified: true, firstBreak: null, matchesTombstone: null } };
function io() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => out.push(line), printError: (line: string) => err.push(line), env: {} } as never };
}
afterEach(() => { local.events.mockReset(); });

describe("omega deploy events --local-docker", () => {
  it("EVENTS-LOCAL-ORDER: prints the table oldest first, with the same columns as the remote command", async () => {
    local.events.mockReturnValue(page);
    const run = io();
    expect(await deployCommand(["events", ...FLAGS], run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).toMatch(/sample: 3 events, oldest first/);
    expect(text.indexOf("revision_live")).toBeLessThan(text.indexOf("deployment.stopped"));
    expect(text).toMatch(/time \(UTC\)\s+actor\s+action\s+revision\s+outcome\s+summary/);
  });
  it("EVENTS-LOCAL-LIMIT: --limit keeps the newest n, in the table and in --json", async () => {
    local.events.mockReturnValue(page);
    const run = io();
    expect(await deployCommand(["events", ...FLAGS, "--limit", "2", "--json"], run.io)).toBe(0);
    const json = JSON.parse(run.out.join("\n"));
    expect(json.events.map((item: { seq: number }) => item.seq)).toEqual([2, 3]);
  });
  it("EVENTS-LOCAL-JSON-SHAPE: --json prints {deployment, ...page} like the remote command", async () => {
    local.events.mockReturnValue(page);
    const run = io();
    expect(await deployCommand(["events", ...FLAGS, "--json"], run.io)).toBe(0);
    const json = JSON.parse(run.out.join("\n"));
    expect(Object.keys(json).sort()).toEqual(["deleted", "deployment", "events", "integrity", "schemaVersion"]);
    expect(json.deployment).toEqual({ id: "sample", name: "sample" });
  });
  it("EVENTS-LOCAL-OLD-RECORD: no local deployment exits 1 naming the project; --id is control-plane only", async () => {
    local.events.mockReturnValue(undefined);
    const run = io();
    expect(await deployCommand(["events", ...FLAGS], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/No local Docker deployment named sample/);
    expect(() => parseDeployArgs(["events", "--local-docker", "--id", "dep-0123456789abcdef"])).toThrow(/--id/);
  });
});
