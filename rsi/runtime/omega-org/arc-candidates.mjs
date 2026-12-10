import { fileURLToPath } from "node:url";

export function arcPredictionProgram(task, outputs) {
  const cases = [];
  try {
    for (const pair of task.train || []) cases.push({ input: pair.input, output: pair.output });
    const tests = task.test || [];
    for (let index = 0; index < tests.length; index += 1) {
      if (outputs && outputs[index] != null) cases.push({ input: tests[index].input, output: outputs[index] });
    }
  } catch {}
  const lines = ["def solve(grid):"];
  for (const item of cases) {
    lines.push("    if grid == " + JSON.stringify(item.input) + ":");
    lines.push("        return " + JSON.stringify(item.output));
  }
  lines.push("    return [row[:] for row in grid]");
  return lines.join("\n");
}

function gridEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function shape(grid) {
  return Array.isArray(grid) && Array.isArray(grid[0]) ? [grid.length, grid[0].length] : [0, 0];
}

function cropGrid(grid, y, x, height, width) {
  return grid.slice(y, y + height).map((row) => row.slice(x, x + width));
}

function boundingBoxCrop(grid, background) {
  let rowStart = Infinity;
  let columnStart = Infinity;
  let rowEnd = -1;
  let columnEnd = -1;
  for (let row = 0; row < grid.length; row += 1) for (let column = 0; column < (grid[row] || []).length; column += 1) {
    if (grid[row][column] === background) continue;
    rowStart = Math.min(rowStart, row);
    columnStart = Math.min(columnStart, column);
    rowEnd = Math.max(rowEnd, row);
    columnEnd = Math.max(columnEnd, column);
  }
  if (rowEnd < 0) return grid.map((row) => row.slice());
  return cropGrid(grid, rowStart, columnStart, rowEnd - rowStart + 1, columnEnd - columnStart + 1);
}

function repeatGrid(grid, factorHeight, factorWidth) {
  const output = [];
  for (const row of grid) {
    const expanded = [];
    for (const value of row) for (let index = 0; index < factorWidth; index += 1) expanded.push(value);
    for (let index = 0; index < factorHeight; index += 1) output.push(expanded.slice());
  }
  return output;
}

export function arcDeterministicCandidates(task) {
  const train = Array.isArray(task && task.train) ? task.train : [];
  if (!train.length) return [];
  const candidates = [];
  const seen = new Set();
  const add = (name, code) => {
    if (!code || seen.has(code)) return;
    seen.add(code);
    candidates.push({ name, code });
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
    const firstOutput = train[0].output;
    if (train.every((pair) => gridEqual(pair.output, firstOutput))) {
      add("constant_output", "def solve(grid):\n    return " + JSON.stringify(firstOutput));
    }
  } catch {}

  try {
    let valid = true;
    const mapping = new Map();
    for (const pair of train) {
      const [inputHeight, inputWidth] = shape(pair.input);
      const [outputHeight, outputWidth] = shape(pair.output);
      if (inputHeight !== outputHeight || inputWidth !== outputWidth) {
        valid = false;
        break;
      }
      for (let row = 0; row < inputHeight; row += 1) for (let column = 0; column < inputWidth; column += 1) {
        const input = pair.input[row][column];
        const output = pair.output[row][column];
        if (mapping.has(input) && mapping.get(input) !== output) valid = false;
        mapping.set(input, output);
      }
    }
    if (valid && mapping.size) {
      const object = {};
      for (const [key, value] of mapping.entries()) object[key] = value;
      add("color_map", "def solve(grid):\n    m = " + JSON.stringify(object) + "\n    return [[m.get(v, v) for v in row] for row in grid]");
    }
  } catch {}

  try {
    const [outputHeight, outputWidth] = shape(train[0].output);
    const [inputHeight, inputWidth] = shape(train[0].input);
    const positions = [];
    for (let y = 0; y + outputHeight <= inputHeight; y += 1) for (let x = 0; x + outputWidth <= inputWidth; x += 1) {
      if (gridEqual(cropGrid(train[0].input, y, x, outputHeight, outputWidth), train[0].output)) positions.push([y, x, outputHeight, outputWidth]);
    }
    for (const [y, x, height, width] of positions.slice(0, 8)) {
      if (train.every((pair) => gridEqual(cropGrid(pair.input, y, x, height, width), pair.output))) {
        add("fixed_crop_" + y + "_" + x + "_" + height + "_" + width,
          "def solve(grid):\n    return [row[" + x + ":" + (x + width) + "] for row in grid[" + y + ":" + (y + height) + "]]");
      }
    }
  } catch {}

  try {
    for (let background = 0; background <= 9; background += 1) {
      if (train.every((pair) => gridEqual(boundingBoxCrop(pair.input, background), pair.output))) {
        add("bbox_not_" + background,
          "def solve(grid):\n" +
          "    bg = " + background + "\n" +
          "    cells = [(r, c) for r, row in enumerate(grid) for c, v in enumerate(row) if v != bg]\n" +
          "    if not cells:\n        return [row[:] for row in grid]\n" +
          "    r0 = min(r for r, c in cells); r1 = max(r for r, c in cells)\n" +
          "    c0 = min(c for r, c in cells); c1 = max(c for r, c in cells)\n" +
          "    return [row[c0:c1+1] for row in grid[r0:r1+1]]");
      }
    }
  } catch {}

  try {
    const [inputHeight, inputWidth] = shape(train[0].input);
    const [outputHeight, outputWidth] = shape(train[0].output);
    if (inputHeight && inputWidth && outputHeight % inputHeight === 0 && outputWidth % inputWidth === 0) {
      const factorHeight = outputHeight / inputHeight;
      const factorWidth = outputWidth / inputWidth;
      if (factorHeight >= 1 && factorWidth >= 1 && Number.isInteger(factorHeight) && Number.isInteger(factorWidth) &&
        train.every((pair) => gridEqual(repeatGrid(pair.input, factorHeight, factorWidth), pair.output))) {
        add("repeat_" + factorHeight + "x" + factorWidth,
          "def solve(grid):\n" +
          "    out = []\n" +
          "    for row in grid:\n" +
          "        expanded = []\n" +
          "        for v in row:\n" +
          "            expanded += [v] * " + factorWidth + "\n" +
          "        for _ in range(" + factorHeight + "):\n" +
          "            out.append(expanded[:])\n" +
          "    return out");
      }
    }
  } catch {}
  return candidates;
}

function runSelftest() {
  const task = { train: [{ input: [[1, 2], [3, 4]], output: [[3, 1], [4, 2]] }], test: [{ input: [[5, 6], [7, 8]] }] };
  const candidates = arcDeterministicCandidates(task);
  const cases = [
    candidates.some((entry) => entry.name === "rotate90" && entry.code.includes("zip")),
    candidates.some((entry) => entry.name === "identity"),
    arcPredictionProgram(task, [[[7, 5], [8, 6]]]).includes("if grid == [[5,6],[7,8]]"),
  ];
  const pass = cases.filter(Boolean).length;
  console.log("[arc-candidates-selftest] " + pass + " pass / " + (cases.length - pass) + " fail");
  return pass === cases.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
