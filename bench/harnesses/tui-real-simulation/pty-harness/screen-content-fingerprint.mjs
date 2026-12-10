import { createHash } from "node:crypto";

export function normalizedVisibleLines(lines) {
  const normalized = Array.from(lines ?? [], (line) => {
    const text = typeof line === "string" ? line : String(line?.text ?? "");
    return text.replace(/[ \t]+$/u, "");
  });
  while (normalized.at(-1) === "") normalized.pop();
  return normalized;
}

export function screenContentFingerprint(lines) {
  const normalized = normalizedVisibleLines(lines);
  return {
    lineCount: normalized.length,
    sha256: createHash("sha256").update(JSON.stringify(normalized)).digest("hex"),
  };
}

export function compareTerminalScreenModels(legacyScreen, exactScreen) {
  if (legacyScreen?.countsPartial === true) {
    return { comparable: false, reason: "legacy-screen-counts-partial" };
  }
  const legacySha256 = legacyScreen?.content?.sha256;
  const exactSha256 = exactScreen?.content?.sha256;
  if (typeof legacySha256 !== "string" || typeof exactSha256 !== "string") {
    return { comparable: false, reason: "screen-content-fingerprint-missing" };
  }
  return {
    comparable: true,
    match: legacySha256 === exactSha256,
    legacySha256,
    exactSha256,
    legacyLineCount: legacyScreen.content.lineCount,
    exactLineCount: exactScreen.content.lineCount,
  };
}
