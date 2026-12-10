// arc-train-feedback — compact execution feedback for ARC train mismatches.
//
// Pure helper: it compares produced train outputs with visible train targets and
// returns small, model-readable feedback. It does not grade held-out tests,
// mutate runtime state, or know about society roles.
import { fileURLToPath } from "node:url";

function shapeOf(grid) {
  if (!Array.isArray(grid)) return "non-grid";
  const h = grid.length;
  const w = Array.isArray(grid[0]) ? grid[0].length : 0;
  return h + "x" + w;
}

function cellAt(grid, r, c) {
  try {
    return grid[r][c];
  } catch {
    return undefined;
  }
}

export function firstGridDiff(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual)) {
    return {
      kind: "invalid-grid",
      expectedShape: shapeOf(expected),
      actualShape: shapeOf(actual),
    };
  }
  const eh = expected.length;
  const ah = actual.length;
  const ew = Array.isArray(expected[0]) ? expected[0].length : 0;
  const aw = Array.isArray(actual[0]) ? actual[0].length : 0;
  if (eh !== ah || ew !== aw) {
    return {
      kind: "shape",
      expectedShape: shapeOf(expected),
      actualShape: shapeOf(actual),
    };
  }
  for (let r = 0; r < eh; r += 1) {
    for (let c = 0; c < ew; c += 1) {
      const e = cellAt(expected, r, c);
      const a = cellAt(actual, r, c);
      if (JSON.stringify(e) !== JSON.stringify(a)) {
        return {
          kind: "cell",
          row: r,
          col: c,
          expected: e,
          actual: a,
          expectedShape: shapeOf(expected),
          actualShape: shapeOf(actual),
        };
      }
    }
  }
  return null;
}

export function arcTrainFeedback(task, outputs) {
  const train = Array.isArray(task && task.train) ? task.train : [];
  if (!train.length) return { pass: false, reason: "no-train-pairs", message: "ARC train feedback unavailable: no train pairs." };
  if (!Array.isArray(outputs)) {
    return { pass: false, reason: "no-outputs", message: "ARC train feedback: solver produced no parseable output for train inputs." };
  }
  for (let i = 0; i < train.length; i += 1) {
    const expected = train[i] && train[i].output;
    const actual = outputs[i];
    const diff = firstGridDiff(expected, actual);
    if (diff) {
      const where = diff.kind === "cell" ? " first differing cell r" + diff.row + " c" + diff.col + " expected=" + JSON.stringify(diff.expected) + " actual=" + JSON.stringify(diff.actual) : "";
      return {
        pass: false,
        reason: "train-mismatch",
        failedPair: i,
        diff,
        message: "ARC train feedback: pair " + i + " failed; expected shape " + diff.expectedShape + ", actual shape " + diff.actualShape + "." + where,
      };
    }
  }
  return { pass: true, reason: "train-pass", message: "ARC train feedback: solver reproduces every visible train output." };
}

export function renderArcTrainFeedback(task, outputs, { maxChars = 900 } = {}) {
  const feedback = arcTrainFeedback(task, outputs);
  return String(feedback.message || "").slice(0, Math.max(120, Number(maxChars) || 900));
}

export function runArcTrainFeedbackSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[arc-train-feedback-selftest] FAIL " + name);
    }
  };
  const task = { benchmark: "arc", train: [{ input: [[1]], output: [[2]] }, { input: [[3, 3]], output: [[4, 4]] }] };
  ok("pass", arcTrainFeedback(task, [[[2]], [[4, 4]]]).pass === true);
  const cell = arcTrainFeedback(task, [[[2]], [[4, 5]]]);
  ok("cell mismatch", cell.failedPair === 1 && cell.diff.row === 0 && cell.diff.col === 1);
  const shape = arcTrainFeedback(task, [[[9, 9]], [[4, 4]]]);
  ok("shape mismatch", shape.failedPair === 0 && shape.diff.kind === "shape");
  ok("render", /pair 1 failed/.test(renderArcTrainFeedback(task, [[[2]], [[4, 5]]])));
  console.log("[arc-train-feedback-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runArcTrainFeedbackSelftest() ? 0 : 1;
}
