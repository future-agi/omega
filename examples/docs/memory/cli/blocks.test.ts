// Blocks carry their label, namespace, description, tags and read-only flag; a read-only block
// refuses new content; each edit bumps the version and is logged with the actor; --writable lifts
// the lock; --limit cuts content; an agent filter also lists blocks attached to no agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";
import { main } from "./blocks.ts";

test("create, list, update, attach and detach blocks", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, store } = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 1, 0, 0, 0, 0]);
  assert.match(runs[3]!.stderr, /^Memory block is read-only: memblock_/);

  const [style, refunds] = store.blocks as Array<Record<string, unknown>>;
  assert.equal(style?.label, "style");
  assert.equal(style?.namespace, "support");
  assert.equal(style?.workspaceId, "acme");
  assert.equal(style?.description, "House style");
  assert.deepEqual(style?.tags, ["style"]);
  assert.equal(style?.content, "Answer in British English. Use metric units.");
  assert.equal(style?.version, 4, "create, update, attach and detach each bump the version");
  assert.deepEqual(style?.agentIds, [], "detached again");
  assert.equal(refunds?.readOnly, true);
  assert.equal(refunds?.content, "Escalate refunds above 500 USD.", "the refused update changed nothing");

  const created = store.operations.find((operation) => operation.kind === "block.create" && operation.blockId === refunds?.id);
  assert.equal(created?.actorUserId, "dana", "--actor-user-id is recorded on the operation");
});

test("--writable, --limit, --tag replacement and the agent filter", () => {
  const cli = new MemoryCliSession();
  try {
    cli.run(["block", "create", "--label", "refunds", "--content", "Escalate above 500 USD.", "--read-only"]);
    assert.equal(cli.run(["block", "update", "{memblock_1}", "--writable"]).status, 0);
    assert.equal(cli.run(["block", "update", "{memblock_1}", "--content", "Escalate above 1000 USD."]).status, 0);
    cli.run(["block", "create", "--label", "brief", "--content", "Plain words only, please.", "--limit", "11", "--truncate"]);
    cli.run(["block", "update", "{memblock_1}", "--tag", "policy", "--tags", "refunds,finance"]);
    cli.run(["block", "attach", "{memblock_2}", "--agent-id", "writer-bot"]);
    const forOther = cli.run(["block", "list", "--agent-id", "support-bot"]);
    const store = cli.readJson<StoreFile>();
    const [refunds, brief] = store.blocks as Array<Record<string, unknown>>;
    assert.equal(refunds?.readOnly, false);
    assert.equal(refunds?.content, "Escalate above 1000 USD.");
    assert.deepEqual(refunds?.tags, ["policy", "refunds", "finance"], "--tag and --tags replace the tag list");
    assert.equal(brief?.content, "Plain words", "--limit 11 keeps the first 11 characters");
    assert.match(forOther.stdout, /refunds/, "a block attached to no agent is listed for every agent");
    assert.doesNotMatch(forOther.stdout, /brief/, "a block attached to another agent is not");
  } finally {
    cli.dispose();
  }
});
