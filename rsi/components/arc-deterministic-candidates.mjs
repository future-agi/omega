// arc-deterministic-candidates — small pure ARC rule bank used before society spend.
//
// This component deliberately does not execute programs or queue candidates. It only
// proposes deterministic `def solve(grid)` snippets that exactly fit the visible
// train pairs; the runtime remains responsible for sandbox execution and oracle
// certification.
import { fileURLToPath } from "node:url";

function gridEq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function shape(g) {
  return Array.isArray(g) && Array.isArray(g[0]) ? [g.length, g[0].length] : [0, 0];
}

function cropGrid(g, y, x, h, w) {
  return g.slice(y, y + h).map((r) => r.slice(x, x + w));
}

function bboxCrop(g, bg) {
  let r0 = Infinity, c0 = Infinity, r1 = -1, c1 = -1;
  for (let r = 0; r < g.length; r += 1) {
    for (let c = 0; c < (g[r] || []).length; c += 1) {
      if (g[r][c] === bg) continue;
      r0 = Math.min(r0, r);
      c0 = Math.min(c0, c);
      r1 = Math.max(r1, r);
      c1 = Math.max(c1, c);
    }
  }
  if (r1 < 0) return g.map((r) => r.slice());
  return cropGrid(g, r0, c0, r1 - r0 + 1, c1 - c0 + 1);
}

function repeatGrid(g, fh, fw) {
  const out = [];
  for (const row of g) {
    const expanded = [];
    for (const v of row) for (let i = 0; i < fw; i += 1) expanded.push(v);
    for (let i = 0; i < fh; i += 1) out.push(expanded.slice());
  }
  return out;
}

export function arcDeterministicCandidates(task) {
  const train = Array.isArray(task && task.train) ? task.train : [];
  if (!train.length) return [];
  const cands = [];
  const seen = new Set();
  const add = (name, code) => {
    if (!code || seen.has(code)) return;
    seen.add(code);
    cands.push({ name, code });
  };
  add("identity", "def solve(grid):\n    return [row[:] for row in grid]");
  add("rotate90", "def solve(grid):\n    return [list(row) for row in zip(*grid[::-1])]");
  add("rotate180", "def solve(grid):\n    return [row[::-1] for row in grid[::-1]]");
  add("rotate270", "def solve(grid):\n    return [list(row) for row in zip(*grid)][::-1]");
  add("flip_h", "def solve(grid):\n    return [row[::-1] for row in grid]");
  add("flip_v", "def solve(grid):\n    return grid[::-1]");
  add("transpose", "def solve(grid):\n    return [list(row) for row in zip(*grid)]");
  add("anti_transpose", "def solve(grid):\n    return [list(row)[::-1] for row in zip(*grid[::-1])][::-1]");

  try {
    const firstOut = train[0].output;
    if (train.every((p) => gridEq(p.output, firstOut))) {
      add("constant_output", "def solve(grid):\n    return " + JSON.stringify(firstOut));
    }
  } catch {}

  try {
    let ok = true;
    const mp = new Map();
    for (const p of train) {
      const [ih, iw] = shape(p.input), [oh, ow] = shape(p.output);
      if (ih !== oh || iw !== ow) { ok = false; break; }
      for (let r = 0; r < ih; r += 1) {
        for (let c = 0; c < iw; c += 1) {
          const a = p.input[r][c], b = p.output[r][c];
          if (mp.has(a) && mp.get(a) !== b) ok = false;
          mp.set(a, b);
        }
      }
    }
    if (ok && mp.size) {
      const obj = {};
      for (const [k, v] of mp.entries()) obj[k] = v;
      add("color_map", "def solve(grid):\n    m = " + JSON.stringify(obj) + "\n    return [[m.get(v, v) for v in row] for row in grid]");
    }
  } catch {}

  try {
    const [oh, ow] = shape(train[0].output);
    const [ih, iw] = shape(train[0].input);
    const positions = [];
    for (let y = 0; y + oh <= ih; y += 1) {
      for (let x = 0; x + ow <= iw; x += 1) {
        if (gridEq(cropGrid(train[0].input, y, x, oh, ow), train[0].output)) positions.push([y, x, oh, ow]);
      }
    }
    for (const [y, x, h, w] of positions.slice(0, 8)) {
      if (train.every((p) => gridEq(cropGrid(p.input, y, x, h, w), p.output))) {
        add("fixed_crop_" + y + "_" + x + "_" + h + "_" + w,
          "def solve(grid):\n    return [row[" + x + ":" + (x + w) + "] for row in grid[" + y + ":" + (y + h) + "]]");
      }
    }
  } catch {}

  try {
    for (let bg = 0; bg <= 9; bg += 1) {
      if (train.every((p) => gridEq(bboxCrop(p.input, bg), p.output))) {
        add("bbox_not_" + bg,
          "def solve(grid):\n" +
          "    bg = " + bg + "\n" +
          "    cells = [(r, c) for r, row in enumerate(grid) for c, v in enumerate(row) if v != bg]\n" +
          "    if not cells:\n        return [row[:] for row in grid]\n" +
          "    r0 = min(r for r, c in cells); r1 = max(r for r, c in cells)\n" +
          "    c0 = min(c for r, c in cells); c1 = max(c for r, c in cells)\n" +
          "    return [row[c0:c1+1] for row in grid[r0:r1+1]]");
      }
    }
  } catch {}

  try {
    const [ih, iw] = shape(train[0].input), [oh, ow] = shape(train[0].output);
    if (ih && iw && oh % ih === 0 && ow % iw === 0) {
      const fh = oh / ih, fw = ow / iw;
      if (fh >= 1 && fw >= 1 && Number.isInteger(fh) && Number.isInteger(fw) &&
        train.every((p) => gridEq(repeatGrid(p.input, fh, fw), p.output))) {
        add("repeat_" + fh + "x" + fw,
          "def solve(grid):\n" +
          "    out = []\n" +
          "    for row in grid:\n" +
          "        expanded = []\n" +
          "        for v in row:\n" +
          "            expanded += [v] * " + fw + "\n" +
          "        for _ in range(" + fh + "):\n" +
          "            out.append(expanded[:])\n" +
          "    return out");
      }
    }
  } catch {}
  return cands;
}

export function runArcDeterministicCandidatesSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[arc-deterministic-candidates-selftest] FAIL " + name); } };
  const namesFor = (task) => new Set(arcDeterministicCandidates(task).map((c) => c.name));
  ok("empty task produces no candidates", arcDeterministicCandidates({ benchmark: "arc", id: "empty", train: [] }).length === 0);
  ok("identity baseline is present", namesFor({ train: [{ input: [[1]], output: [[1]] }] }).has("identity"));
  ok("constant output is detected", namesFor({ train: [{ input: [[1]], output: [[7]] }, { input: [[2]], output: [[7]] }] }).has("constant_output"));
  ok("color map is detected", namesFor({ train: [{ input: [[1, 2]], output: [[3, 4]] }, { input: [[2, 1]], output: [[4, 3]] }] }).has("color_map"));
  ok("fixed crop is detected", [...namesFor({ train: [{ input: [[0, 0], [0, 5]], output: [[5]] }] })].some((x) => x.startsWith("fixed_crop_")));
  ok("bbox crop is detected", namesFor({ train: [{ input: [[0, 0, 0], [0, 8, 0]], output: [[8]] }] }).has("bbox_not_0"));
  ok("repeat is detected", namesFor({ train: [{ input: [[1]], output: [[1, 1], [1, 1]] }] }).has("repeat_2x2"));
  console.log("[arc-deterministic-candidates-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runArcDeterministicCandidatesSelftest() ? 0 : 1;
}
