import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  type AgentWorkflow,
  type JsonObject,
  type JsonValue
} from "@omega/core";
import { main } from "./index.js";
import { useOwnOmegaHome } from "./chat/own-omega-home.test-helper.js";

useOwnOmegaHome();

// KI #50: `omega workflow approve` takes who decided from the CLI user (the OS user, plus OMEGA_APPROVER when set), not
// from a free-text flag. An approval step whose config names `approvers` refuses a decision from a CLI user not on
// the list, before the run is claimed or changed, with a reason code that names no identity. `--approver` can only
// pick one of the CLI user's own identities. This is a local identity check, not authentication.

// The OS user the CLI sees, injected: never the machine's real account. `undefined` makes userInfo() throw, as it does
// for a uid with no passwd entry.
const host = vi.hoisted(() => ({ user: "ana" as string | undefined }));
vi.mock("node:os", async (original) => {
  const actual = await original<typeof import("node:os")>();
  return {
    ...actual,
    userInfo: () => {
      if (host.user === undefined) throw new Error("simulated: no passwd entry for this uid");
      return { username: host.user, uid: 1000, gid: 1000, shell: null, homedir: actual.homedir() };
    }
  };
});

const IDENTITY_VARIABLES = ["OMEGA_APPROVER", "USER", "USERNAME"] as const;

function gated(approvers?: JsonValue): AgentWorkflow {
  return {
    id: "ki50-approval",
    name: "KI50 approval",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "gate", kind: "approval", config: { approvalId: "ship", ...(approvers !== undefined ? { approvers } : {}) } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.gate" } }
    ],
    edges: [
      { id: "input-gate", source: "input", target: "gate" },
      { id: "gate-final", source: "gate", target: "final" }
    ]
  };
}

// The approval step sits in a child workflow the parent runs as its `review` step; its id is scoped `review/ship`.
function nested(approvers: JsonValue): AgentWorkflow {
  const child: AgentWorkflow = {
    id: "ki50-child",
    name: "KI50 child",
    entryNodeIds: ["in"],
    outputNodeId: "out",
    nodes: [
      { id: "in", kind: "input" },
      { id: "sign-off", kind: "approval", config: { approvalId: "ship", approvers } },
      { id: "out", kind: "output", config: { inputFrom: "nodes.sign-off" } }
    ],
    edges: [
      { id: "a", source: "in", target: "sign-off" },
      { id: "b", source: "sign-off", target: "out" }
    ]
  };
  return {
    id: "ki50-parent",
    name: "KI50 parent",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "review", kind: "workflow", config: { workflow: child as unknown as JsonObject } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.review" } }
    ],
    edges: [
      { id: "input-review", source: "input", target: "review" },
      { id: "review-final", source: "review", target: "final" }
    ]
  };
}

let dir: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-ki50-"));
  saved = Object.fromEntries(IDENTITY_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of IDENTITY_VARIABLES) delete process.env[name];
  host.user = "ana";
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const name of IDENTITY_VARIABLES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function park(workflow: AgentWorkflow, storePath: string): Promise<string> {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "T-1" });
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow, input: { input: "T-1" }, run })).id;
}

/** Runs `omega workflow approve` and returns the error it was refused with (undefined when it was not). */
async function approveError(argv: readonly string[]): Promise<Error | undefined> {
  return main(["workflow", "approve", ...argv]).then(() => undefined, (error: unknown) => (error instanceof Error ? error : new Error(String(error))));
}

/** The refusal names its reason code, names no identity, and left the stored run exactly as it was. */
async function expectRefusedUnchanged(storePath: string, id: string, before: string | undefined, error: Error | undefined, code: string, names: readonly string[]): Promise<void> {
  expect(error?.message).toContain(code);
  for (const name of names) expect(error?.message).not.toContain(name);
  const record = await new FileWorkflowRunStore(storePath).get(id);
  expect(record?.status).toBe("waiting");
  expect(record?.updatedAt).toBe(before);
  expect(record?.metadata?.workflowRunClaim).toBeUndefined();
  expect(record?.input.metadata?.workflowApprovals).toBeUndefined();
}

describe("KI50 omega workflow approve takes the approver from the CLI user", () => {
  it("KI50-LISTED-CONFIGURED: a listed OMEGA_APPROVER approves; approvedBy is that name and the OS user is kept beside it", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(["release-manager"]), storePath);
    process.env.OMEGA_APPROVER = "release-manager";

    await main(["workflow", "approve", id, "--approval", "ship", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.input.metadata?.workflowApprovals).toEqual({
      ship: { approved: true, reason: "Approved from omega workflow approve.", approvedBy: "release-manager", metadata: { osUser: "ana" } }
    });
    expect(record?.metadata).toMatchObject({ approvalId: "ship", approved: true, approvedBy: "release-manager" });
    expect(record?.run.output).toMatchObject({ kind: "approval", approved: true, approvedBy: "release-manager", metadata: { osUser: "ana" } });
  });

  it("KI50-LISTED-USER-FALLBACK: with no OS account name, USER is the CLI user; listed, it approves and is recorded", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(["ana"]), storePath);
    host.user = undefined;
    process.env.USER = "ana";

    await main(["workflow", "approve", id, "--approval", "ship", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.input.metadata?.workflowApprovals).toEqual({
      ship: { approved: true, reason: "Approved from omega workflow approve.", approvedBy: "ana" }
    });
    expect(record?.run.output).toMatchObject({ kind: "approval", approved: true, approvedBy: "ana" });
  });

  it("KI50-UNLISTED-REFUSED: an unlisted CLI user is refused with approver_not_listed before the run is claimed or changed", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(["release-manager"]), storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    const error = await approveError([id, "--approval", "ship", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approver_not_listed", ["intern", "release-manager"]);
  });

  it("KI50-UNLISTED-REJECT-REFUSED: an unlisted CLI user's --reject is refused the same way, so the gate does not fail", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(["release-manager"]), storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    const error = await approveError([id, "--approval", "ship", "--reject", "--reason", "No.", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approver_not_listed", ["intern", "release-manager"]);
  });

  it("KI50-NO-IMPERSONATION-LISTED: --approver naming a listed user who is not this CLI user is refused with approver_not_cli_identity", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(["release-manager"]), storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    const error = await approveError([id, "--approval", "ship", "--approver", "release-manager", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approver_not_cli_identity", ["intern", "release-manager"]);
  });

  it("KI50-NO-IMPERSONATION-UNLISTED-STEP: on a step that names no approvers, --approver still cannot record another identity", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(), storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    const error = await approveError([id, "--approval", "ship", "--approver", "release-manager", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approver_not_cli_identity", ["intern", "release-manager"]);
  });

  it("KI50-APPROVER-NARROWS: --approver picks one of the CLI user's own identities, and the OS user is kept beside it", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(["release-manager"]), storePath);
    process.env.OMEGA_APPROVER = "release-manager";

    await main(["workflow", "approve", id, "--approval", "ship", "--approver", "release-manager", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.input.metadata?.workflowApprovals).toEqual({
      ship: { approved: true, reason: "Approved from omega workflow approve.", approvedBy: "release-manager", metadata: { osUser: "ana" } }
    });
  });

  it("KI50-NESTED: a child workflow's approval step that names approvers refuses an unlisted user and records a listed one", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(nested(["release-manager"]), storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    const error = await approveError([id, "--approval", "review/ship", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approver_not_listed", ["intern", "release-manager"]);

    process.env.OMEGA_APPROVER = "release-manager";
    await main(["workflow", "approve", id, "--approval", "review/ship", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.input.metadata?.workflowApprovals).toEqual({
      "review/ship": { approved: true, reason: "Approved from omega workflow approve.", approvedBy: "release-manager", metadata: { osUser: "intern" } }
    });
  });

  it("KI50-IDENTITY-UNKNOWN: with no OS user name, USER, USERNAME or OMEGA_APPROVER, a step that names approvers is refused", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(["release-manager"]), storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = undefined;

    const error = await approveError([id, "--approval", "ship", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approver_identity_unknown", ["release-manager"]);
  });

  it.each([
    ["an empty list", []],
    ["a string", "release-manager"],
    ["a list with a blank name", ["release-manager", " "]]
  ] as const)("KI50-APPROVERS-INVALID: approvers given as %s is refused with approvers_invalid", async (_name, approvers) => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(gated(approvers as unknown as JsonValue), storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "release-manager";

    const error = await approveError([id, "--approval", "ship", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approvers_invalid", ["release-manager"]);
  });
});

// Core feeds a decision key to more than the one step whose `approvalId` it is: an approval step also reads its node
// id when nothing is stored under its approvalId, a key `<step>/<key>` reaches that `workflow` step's child, and a
// handoff route reads `handoff:<edge id>`. A key that more than one step would read, where any of them names
// approvers, is refused with approvers_unresolved, so an unlisted user cannot answer a listed step through another.
describe("KI50 a decision key that reaches more than one approval step", () => {
  it("KI50-KEY-COLLISION: a key that is one step's approvalId and a listed step's node id is refused, and the run is unchanged", async () => {
    const workflow: AgentWorkflow = {
      id: "ki50-collision",
      name: "KI50 collision",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "ship", kind: "approval", config: { approvalId: "release", approvers: ["boss"] } },
        { id: "qa", kind: "approval", config: { approvalId: "ship" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.qa" } }
      ],
      edges: [
        { id: "input-ship", source: "input", target: "ship" },
        { id: "input-qa", source: "input", target: "qa" },
        { id: "ship-final", source: "ship", target: "final" },
        { id: "qa-final", source: "qa", target: "final" }
      ]
    };
    const storePath = path.join(dir, "runs.json");
    const id = await park(workflow, storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    // `ship` is qa's approvalId, and node `ship` (approvers: boss) reads it too when nothing is stored under `release`.
    const error = await approveError([id, "--approval", "ship", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approvers_unresolved", ["intern", "boss"]);
  });

  it("KI50-KEY-COLLISION-TRIMMED: core trims an approvalId, so a padded approvalId on a listed step shares its key with a sibling", async () => {
    const workflow: AgentWorkflow = {
      id: "ki50-collision-trimmed",
      name: "KI50 collision trimmed",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "release", kind: "approval", config: { approvalId: " ship ", approvers: ["boss"] } },
        { id: "qa", kind: "approval", config: { approvalId: "ship" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.qa" } }
      ],
      edges: [
        { id: "input-release", source: "input", target: "release" },
        { id: "input-qa", source: "input", target: "qa" },
        { id: "release-final", source: "release", target: "final" },
        { id: "qa-final", source: "qa", target: "final" }
      ]
    };
    const storePath = path.join(dir, "runs.json");
    const id = await park(workflow, storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    // Both steps read `ship`: core trims release's " ship " (workflow.ts stringConfig).
    const error = await approveError([id, "--approval", "ship", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approvers_unresolved", ["intern", "boss"]);
  });

  it("KI50-SCOPED-KEY-SHADOW: a top-level approvalId equal to a child's scoped key is refused when the child step names approvers", async () => {
    const child: AgentWorkflow = {
      id: "ki50-shadow-child",
      name: "KI50 shadow child",
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "sign-off", kind: "approval", config: { approvalId: "ship", approvers: ["release-manager"] } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.sign-off" } }
      ],
      edges: [
        { id: "a", source: "in", target: "sign-off" },
        { id: "b", source: "sign-off", target: "out" }
      ]
    };
    const workflow: AgentWorkflow = {
      id: "ki50-shadow",
      name: "KI50 shadow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "review", kind: "workflow", config: { workflow: child as unknown as JsonObject } },
        { id: "decoy", kind: "approval", config: { approvalId: "review/ship" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review" } }
      ],
      edges: [
        { id: "input-review", source: "input", target: "review" },
        { id: "input-decoy", source: "input", target: "decoy" },
        { id: "review-final", source: "review", target: "final" },
        { id: "decoy-final", source: "decoy", target: "final" }
      ]
    };
    const storePath = path.join(dir, "runs.json");
    const id = await park(workflow, storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    const error = await approveError([id, "--approval", "review/ship", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approvers_unresolved", ["intern", "release-manager"]);
  });

  it("KI50-HANDOFF-PREFIX-KEY: an approval step whose approvalId starts with handoff: is still checked against its approvers", async () => {
    const workflow: AgentWorkflow = {
      id: "ki50-handoff-prefix",
      name: "KI50 handoff prefix",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "gate", kind: "approval", config: { approvalId: "handoff:ship", approvers: ["release-manager"] } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.gate" } }
      ],
      edges: [
        { id: "input-gate", source: "input", target: "gate" },
        { id: "gate-final", source: "gate", target: "final" }
      ]
    };
    const storePath = path.join(dir, "runs.json");
    const id = await park(workflow, storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    const error = await approveError([id, "--approval", "handoff:ship", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approver_not_listed", ["intern", "release-manager"]);
  });
});

// Core reserves `#pass<N>` only in a graph with a loop approval, and only at the end of a key; elsewhere a literal
// `#pass1` in an approvalId is an ordinary key. The CLI must not strip it before it looks for the step the key answers.
describe("KI50 decision keys with #pass<N>", () => {
  it("KI50-PASS-LITERAL-KEY: in a graph with no loop, a listed step's literal approvalId ship#pass1 is not answered through step ship", async () => {
    const workflow: AgentWorkflow = {
      id: "ki50-pass-literal",
      name: "KI50 pass literal",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "gate", kind: "approval", config: { approvalId: "ship#pass1", approvers: ["boss"] } },
        { id: "ship", kind: "approval" },
        { id: "final", kind: "output", config: { inputFrom: "nodes.ship" } }
      ],
      edges: [
        { id: "input-gate", source: "input", target: "gate" },
        { id: "input-ship", source: "input", target: "ship" },
        { id: "gate-final", source: "gate", target: "final" },
        { id: "ship-final", source: "ship", target: "final" }
      ]
    };
    const storePath = path.join(dir, "runs.json");
    const id = await park(workflow, storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))?.updatedAt;
    host.user = "intern";

    // Core reads `ship#pass1` literally here: it is gate's key (approvers: boss), so step ship must not let intern answer it.
    const error = await approveError([id, "--approval", "ship#pass1", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approvers_unresolved", ["intern", "boss"]);
  });

  it("KI50-LOOP-PASS-KEY: an approval step inside a loop is checked against its approvers under its per-pass key", async () => {
    const workflow: AgentWorkflow = {
      id: "ki50-loop",
      name: "KI50 loop",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "gate", kind: "approval", config: { approvalId: "ship", approvers: ["release-manager"] } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.gate" } }
      ],
      edges: [
        { id: "input-gate", source: "input", target: "gate" },
        { id: "again", source: "gate", target: "gate", loop: { until: { path: "output.approved", equals: true }, maxPasses: 2 } },
        { id: "gate-final", source: "gate", target: "final", kind: "fallback" }
      ]
    };
    const storePath = path.join(dir, "runs.json");
    const id = await park(workflow, storePath);
    const parked = await new FileWorkflowRunStore(storePath).get(id);
    expect(parked?.run.steps.find((step) => step.status === "waiting")?.waiting?.approvalId).toBe("ship#pass1");
    const before = parked?.updatedAt;
    host.user = "intern";

    const error = await approveError([id, "--approval", "ship#pass1", "--run-store", storePath, "--json"]);
    await expectRefusedUnchanged(storePath, id, before, error, "approver_not_listed", ["intern", "release-manager"]);

    process.env.OMEGA_APPROVER = "release-manager";
    await main(["workflow", "approve", id, "--approval", "ship#pass1", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.input.metadata?.workflowApprovals).toEqual({
      "ship#pass1": { approved: true, reason: "Approved from omega workflow approve.", approvedBy: "release-manager", metadata: { osUser: "intern" } }
    });
  });
});
