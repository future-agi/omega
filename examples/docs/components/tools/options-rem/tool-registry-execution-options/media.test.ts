// mediaAdmission caps the media a run keeps; supportsResultMedia drops media the model cannot
// receive. Optional media is omitted and the call succeeds; a tool that requires its media fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolExecutionContext } from "@omega/core";
import { main } from "./media.ts";

// execute() passes the context to the tool; these tools read only emitMedia, which the registry adds.
const context = {} as ToolExecutionContext;

test("without options every emitted part is kept", async () => {
  const { unbounded } = await main(context);
  assert.equal(unbounded.ok, true);
  assert.deepEqual(unbounded.content, { page1: true, page2: true });
  assert.equal(unbounded.media?.length, 2);
  assert.equal(unbounded.metadata?.mediaAdmissionOmitted, undefined);
});

test("mediaAdmission keeps what fits and records what it left out", async () => {
  const { capped } = await main(context);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.content, { page1: true, page2: false }, "the tool saw the second part refused");
  assert.equal(capped.media?.length, 1);
  assert.equal(capped.metadata?.mediaAdmissionOmitted, true);
  assert.equal(capped.metadata?.omittedMediaParts, 1);
  assert.equal(capped.metadata?.mediaAdmissionOmissionReason, "budget_exceeded");
});

test("a tool whose resultMedia is refused by a spent budget fails", async () => {
  const { chart, spent } = await main(context);
  assert.equal(chart.ok, false);
  assert.equal(
    chart.error,
    "Tool media budget exceeded for this run (part count): the attempted emission would retain 2/1 parts. " +
      "Reuse already returned media or emit fewer/smaller items."
  );
  assert.equal(chart.metadata?.mediaAdmissionRejected, true);
  assert.deepEqual(spent, { maxParts: 1, maxEncodedBytes: 65_536, admittedParts: 1, admittedEncodedBytes: spent.admittedEncodedBytes });
  assert.ok(spent.admittedEncodedBytes > 100 && spent.admittedEncodedBytes < 200);
});

test("supportsResultMedia false drops the media and keeps the call", async () => {
  const { textOnly } = await main(context);
  assert.equal(textOnly.ok, true);
  assert.deepEqual(textOnly.content, { page1: false, page2: false });
  assert.equal(textOnly.media, undefined);
  assert.equal(textOnly.metadata?.omittedMediaParts, 2);
  assert.equal(textOnly.metadata?.mediaAdmissionOmissionReason, "provider_unsupported");
});
