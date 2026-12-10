import assert from "node:assert/strict";
import test from "node:test";
import { bindExactTimelineEvidence } from "./exact-timeline-evidence.mjs";

const digest = "a".repeat(64);
const actionsDigest = "b".repeat(64);
const screenDigest = "c".repeat(64);

test("exact timeline acceptance binds raw capture, action journal, and final xterm viewport", () => {
  const evidence = {
    ok: true,
    captureRawBytes: 42,
    captureRawSha256: digest,
    actionHeadHash: actionsDigest,
    actionSha256: digest,
    finalViewportSha256: screenDigest,
  };
  const exactScreen = {
    viewportSha256: screenDigest,
    capture: { rawBytes: 42, rawSha256: digest },
  };
  const actions = { headHash: actionsDigest, sha256: digest };

  assert.equal(bindExactTimelineEvidence(evidence, exactScreen, actions).ok, true);
  const wrong = bindExactTimelineEvidence(
    { ...evidence, finalViewportSha256: "d".repeat(64) },
    exactScreen,
    actions,
  );
  assert.equal(wrong.ok, false);
  assert.equal(wrong.finalScreenBound, false);
});
