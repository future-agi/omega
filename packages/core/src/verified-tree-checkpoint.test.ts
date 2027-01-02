import { expect, it } from "vitest";
import { sha256Hex } from "./canonical-json.js";
import {
  computeDeadlineReserveMs, shouldStartNewModelTurn, VerifiedTreeCheckpoint, type VerifiedTreeManifest,
} from "./goal-loop-policy.js";

function tree(score: number, verified = true): VerifiedTreeManifest {
  const treeHash = String(score);
  const content = "version" + score;
  const file = { content, sha256: sha256Hex(content) };
  return { files: { a: file, b: file }, score, treeHash, verified, receipts: [
    { command: "check", exitCode: 0, treeHash, kind: "targeted", newlyFailing: [], timestampMs: score },
  ] };
}

it("uses a hard inclusive reserve", () => {
  expect(computeDeadlineReserveMs(100_000)).toBe(60_000);
  expect(computeDeadlineReserveMs(900_006)).toBe(90_001);
  expect(shouldStartNewModelTurn(900_000, 90_001)).toBe(true);
  expect(shouldStartNewModelTurn(900_000, 90_000)).toBe(false);
});

it("promotes only strictly better verified evidence, isolating the retained snapshot", () => {
  const state = new VerifiedTreeCheckpoint();
  expect(state.phase).toBe("exploring");
  state.observe(tree(10, false));
  expect(state.phase).toBe("provisional");
  const best = tree(3);
  state.observe(best);
  expect(state.phase).toBe("verified_best");
  best.files.a!.content = "external";
  state.observe(tree(2));
  state.observe({ ...tree(5), receipts: tree(4).receipts });
  expect(state.best).toEqual(tree(3));
  expect(state.phase).toBe("improving");
  const current = tree(6, false);
  const writes = state.reserve(current, { a: current.files.a!.sha256, b: "someone-else" });
  expect(writes).toEqual([{ path: "a", content: "version3", expectedSha256: current.files.a!.sha256 }]);
  expect(state.phase).toBe("reserve");
  state.settle();
  state.observe(tree(10));
  expect(state.phase).toBe("settled");
  expect(state.best).toEqual(tree(3));
});

it.each([3, 4])("leaves an already verified incumbent of score %s alone", score => {
  const state = new VerifiedTreeCheckpoint();
  state.observe(tree(3));
  const current = tree(score);
  expect(state.reserve(current, { a: current.files.a!.sha256 })).toEqual([]);
  expect(state.best?.score).toBe(score);
});
