import { fileURLToPath } from "node:url";
import { isLikelyTb2ScriptArtifact } from "../../components/candidate-submission-quality.mjs";

const ENDED_MEMBER = /^\[member .*ended:|member wall \d+ms|ENOENT|timed out/i;

export function extractCode(text) {
  const match = String(text).match(/```(?:python)?\s*([\s\S]*?)```/);
  const code = match ? match[1] : text;
  return /def\s+solve/.test(code) ? code : null;
}

export function extractSolveProgram(text) {
  const raw = extractCode(text);
  if (!raw) return null;
  const lines = String(raw).replace(/\r\n/g, "\n").split("\n");
  const solveAt = lines.findIndex((line) => /^\s*def\s+solve\s*\(/.test(line));
  if (solveAt < 0) return raw.trim();
  const baseIndent = (lines[solveAt].match(/^\s*/) || [""])[0].length;
  let end = lines.length;
  for (let index = solveAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const indent = (line.match(/^\s*/) || [""])[0].length;
    if (indent <= baseIndent && !/^\s*(#|@)/.test(line)) {
      end = index;
      break;
    }
  }
  return lines.slice(0, end).join("\n").trim();
}

export function extractAnswer(text) {
  const source = String(text).trim();
  if (!source || ENDED_MEMBER.test(source)) return "";
  const explicit = source.match(/FINAL ANSWER:\s*(.+)/i);
  if (explicit) return explicit[1].trim().split("\n")[0].trim();
  const lines = source.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 300) : "";
}

export function extractExplicitAnswer(text) {
  const source = String(text).trim();
  if (!source || ENDED_MEMBER.test(source)) return "";
  const match = source.match(/FINAL ANSWER:\s*(.+)/i);
  return match ? match[1].trim().split("\n")[0].trim() : "";
}

export function extractPatch(text) {
  const match = String(text).match(/```(?:diff|patch)?\s*([\s\S]*?)```/);
  const candidate = match ? match[1] : String(text);
  return /diff --git|^---\s|^\+\+\+\s|@@ /m.test(candidate) ? candidate.trim() : "";
}

export function looksLikeTb2ScriptArtifact(text) {
  return isLikelyTb2ScriptArtifact(text);
}

export function extractTb2ScriptArtifact(text) {
  const source = String(text || "").trim();
  if (!source || ENDED_MEMBER.test(source)) return "";
  const fenced = source.match(/```(?:bash|sh|shell)\s*([\s\S]*?)```/i) || source.match(/```\s*([\s\S]*?)```/);
  if (fenced && looksLikeTb2ScriptArtifact(fenced[1])) return fenced[1].trim();
  const labeled = source.match(/FINAL\s+(?:SCRIPT|ANSWER):\s*([\s\S]*)/i);
  if (labeled && looksLikeTb2ScriptArtifact(labeled[1])) return labeled[1].trim();
  return looksLikeTb2ScriptArtifact(source) ? source : "";
}

function runSelftest() {
  const cases = [
    extractSolveProgram("```python\ndef solve(grid):\n return grid\n```")?.startsWith("def solve"),
    extractExplicitAnswer("work\nFINAL ANSWER: 42") === "42",
    extractPatch("```diff\ndiff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n```").includes("diff --git"),
    extractTb2ScriptArtifact("```bash\n#!/bin/sh\napk add curl\n```").includes("apk add"),
    extractAnswer("[member lead ended: timed out]") === "",
  ];
  const pass = cases.filter(Boolean).length;
  console.log("[candidate-artifacts-selftest] " + pass + " pass / " + (cases.length - pass) + " fail");
  return pass === cases.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
