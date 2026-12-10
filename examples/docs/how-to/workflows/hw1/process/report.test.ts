// "Recover a crashed process": a real SIGKILL of the host, what the next boot finds on disk, the
// recovery and the rerun from the saved draft, with no second model call.
import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { tempDir } from "../plumbing.ts";
import { REPORT, crashWhilePublishing, fixture, serviceLog } from "./check.ts";
import { METRICS, bootHarness, finishReport, main, recoverAfterCrash, reportWriter } from "./report.ts";
import { published, useServiceLog } from "./services.ts";

test("step 2: a run that is not interrupted reports its tokens, saves the draft and publishes once", async (t) => {
  const root = tempDir("omega-howto-process-run-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  useServiceLog(serviceLog(root));
  const harness = await bootHarness(root);
  const { result: run, requests } = await withReplay(fixture, () => reportWriter(harness).start());
  assert.equal(run.record.status, "stopped");
  assert.equal(run.record.spend.tokens, 204);
  assert.deepEqual(run.value, { report: REPORT });
  assert.equal(requests[0]!.view.messages.at(-1)!.text, `Metrics: ${JSON.stringify(METRICS)}`);
  const [draft] = harness.os.memory.list();
  assert.equal(draft!.content?.text, REPORT);
  assert.deepEqual(draft!.tags, ["draft"]);
  assert.equal(draft!.producer.processId, run.record.ref.id);
  assert.deepEqual(published(serviceLog(root)), [REPORT]);
  await harness.stop();
});

test("steps 3-4: after a real SIGKILL the next boot fails the orphan and finishes from its draft", async (t) => {
  const root = tempDir("omega-howto-process-crash-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const crash = await crashWhilePublishing(root);
  assert.deepEqual(crash, { code: null, signal: "SIGKILL" });
  useServiceLog(serviceLog(root));

  const harness = await bootHarness(root);
  const [orphan, ...others] = harness.os.processes.listProcesses();
  assert.deepEqual(others, []);
  assert.equal(orphan!.status, "running", "nothing marked the dead process");
  assert.equal(orphan!.spend.tokens, 204, "the spend it recorded survived");

  // No replay installed: a model call here would be blocked by the network guard and fail the rerun.
  const { orphans, rerun } = await finishReport(harness);
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0]!.status, "failed");
  assert.equal(orphans[0]!.endReason, "host died; main() is not resumed");
  assert.equal(rerun.record.status, "stopped");
  assert.notEqual(rerun.record.ref.id, orphan!.ref.id, "the rerun is a new process");
  assert.equal(rerun.record.spend.tokens, 0, "with a fresh budget, and no model call");
  assert.deepEqual(rerun.value, { report: REPORT });
  assert.deepEqual(published(serviceLog(root)), [REPORT, REPORT], "the call in flight at the kill ran again");
  await harness.stop();

  const again = await bootHarness(root);
  assert.deepEqual(again.os.processes.listProcesses().map((r) => [r.identity.role, r.status, r.spend.tokens]),
    [["report-writer", "failed", 204], ["report-writer", "stopped", 0]]);
  assert.deepEqual(recoverAfterCrash(again).orphans, [], "a second recovery finds nothing running");
  await again.stop();
  const workspaces = readdirSync(join(root, "sandboxes")).filter((name) => name.startsWith("omega-sbx-"));
  assert.equal(workspaces.length, 0, "the next boot removed the killed process's workspace");
});

test("main runs the report writer once", async (t) => {
  const root = tempDir("omega-howto-process-main-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  useServiceLog(serviceLog(root));
  const { result } = await withReplay(fixture, () => main(root));
  assert.equal(result.record.status, "stopped");
});
