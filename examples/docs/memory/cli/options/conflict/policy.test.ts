// The default policy leaves two gates pending: more open contradictions than the budget (0) and an
// unreviewed high-risk cluster. Raising the budget clears one; a cluster over --max-cluster-size
// adds one; --reviewed-cluster clears the cluster gates; --strict fails what was pending; a link that
// `delete --no-cascade` left without its record fails its gate until --allow-missing-endpoints.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./policy.ts";

const verdict = (stdout: string) => /policy: (\w+) \((\w+)\); (\d+) pending gates, (\d+) failed gates/.exec(stdout)!.slice(1);

test("conflict policy flags", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs } = await main();
  const shown = runs.slice(6);
  assert.ok(
    shown.every((run, index) => run.status === (index === 5 ? 3 : 0)),
    "every command exits 0 but the delete that leaves a link behind, which exits 3"
  );
  assert.match(shown[5]!.stdout, /DANGLING=1 .*VERIFY FAILED/);
  assert.deepEqual(verdict(shown[0]!.stdout), ["review_required", "high", "2", "0"]);
  assert.deepEqual(verdict(shown[1]!.stdout), ["review_required", "high", "1", "0"]);
  assert.deepEqual(verdict(shown[2]!.stdout), ["review_required", "high", "2", "0"]);
  assert.deepEqual(verdict(shown[3]!.stdout), ["passed", "high", "0", "0"]);
  assert.deepEqual(verdict(shown[4]!.stdout), ["blocked", "critical", "0", "2"]);
  assert.deepEqual(verdict(shown[6]!.stdout).slice(0, 1), ["blocked"]);
  assert.equal(verdict(shown[6]!.stdout)[3], "1", "the missing endpoint fails");
  assert.deepEqual(verdict(shown[7]!.stdout).slice(0, 1), ["review_required"]);
  assert.equal(verdict(shown[7]!.stdout)[3], "0", "--allow-missing-endpoints");
});
