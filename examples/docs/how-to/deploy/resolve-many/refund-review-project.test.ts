// The `refund-review` fixture the resolve-many page runs against, written by refund-review-project.ts and loaded
// keyless: one workflow entry, two approval nodes that both follow the input (so both wait at one checkpoint),
// the web-UI example's refund policy, and no model step. The project lives under ignored .omega/ and is removed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { refundOrder } from "../hd/approve-tool-calls-from-a-web-ui.ts";
import { REFUND_POLICY, writeRefundReviewProject } from "./refund-review-project.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));

interface Node { id: string; type?: string; kind?: string; config?: Record<string, unknown> }
interface Edge { source: string; target: string; condition?: { path?: string; equals?: unknown } }

test("the refund-review project has one workflow entry with two parallel approvals and no model", async () => {
  assert.deepEqual(REFUND_POLICY, { tool: refundOrder.name, reason: refundOrder.annotations?.approval?.reason });
  // Under the repository's ignored .omega/ tree, so the project's `@omega/core` import resolves.
  const scratch = join(REPO, ".omega", "docs-resolve-many");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "project-")));
  try {
    writeRefundReviewProject(root);
    const studio = JSON.parse(readFileSync(join(root, "omega.studio.json"), "utf8")) as unknown;
    assert.deepEqual(studio, { entries: [{ id: "refund-review", kind: "workflow", module: "./entry.ts", export: "workflow" }] });
    const entry = readFileSync(join(root, "entry.ts"), "utf8");
    assert.doesNotMatch(entry, /model|agent\(/u, "the fixture calls no model");
    const loaded = (await import(pathToFileURL(join(root, "entry.ts")).href)) as { workflow: Record<string, unknown> };
    const definition = (loaded.workflow.workflow ?? loaded.workflow) as { id: string; nodes: Node[]; edges: Edge[] };
    assert.equal(definition.id, "refund-review");
    const kindOf = (node: Node) => node.type ?? node.kind;
    const approvals = definition.nodes.filter((node) => kindOf(node) === "approval");
    assert.deepEqual(approvals.map((node) => node.id), ["refund-a", "refund-b"]);
    assert.deepEqual(approvals.map((node) => (node.config?.input as { orderId?: string; amountUsd?: number })),
      [{ tool: "refund_order", orderId: "A-7", amountUsd: 30 }, { tool: "refund_order", orderId: "B-8", amountUsd: 40 }]);
    for (const node of approvals) {
      assert.equal(node.config?.reason, "Refunds move money.");
      // Both approvals follow the input directly, so a run waits at both at once.
      assert.ok(definition.edges.some((edge) => edge.source === "input" && edge.target === node.id), node.id);
      // Each routes to the output on the decision, approved or not.
      assert.deepEqual(definition.edges.filter((edge) => edge.source === node.id).map((edge) => [edge.target, edge.condition?.equals]),
        [["final", true], ["final", false]]);
    }
    assert.deepEqual(definition.nodes.map(kindOf).filter((kind) => kind !== "approval"), ["input", "output"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
