import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export function loadJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function loadJsonLines(file, maxRows = 5000) {
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    return lines.slice(-Math.max(1, Number(maxRows) || 5000)).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

export function writeJsonAtomic(file, value, { pid = process.pid, now = Date.now } = {}) {
  const temporary = file + ".tmp-" + pid + "-" + now();
  writeFileSync(temporary, JSON.stringify(value, null, 1));
  renameSync(temporary, file);
}

export function appendJsonLine(file, value) {
  appendFileSync(file, JSON.stringify(value) + "\n");
}
