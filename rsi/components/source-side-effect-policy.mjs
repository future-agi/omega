#!/usr/bin/env node
// source-side-effect-policy - reject import-time side effects in self-edits.
//
// Syntax, exports, selftests, and non-vacuity are not enough: a candidate can
// pass them while adding top-level debug logging or file dumps that poison every
// later import. This policy is intentionally narrow. It blocks direct top-level
// effect calls while allowing normal logging inside selftest functions.

import { fileURLToPath } from "node:url";

export const SOURCE_SIDE_EFFECT_POLICY_PROTOCOL = "omega-source-side-effect-policy/v0";

function updateState(line, state) {
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    const n = line[i + 1] || "";
    if (state.mode === "line-comment") break;
    if (state.mode === "block-comment") {
      if (c === "*" && n === "/") {
        state.mode = "code";
        i += 1;
      }
      continue;
    }
    if (state.mode === "string") {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === state.quote) {
        state.mode = "code";
        state.quote = "";
      }
      continue;
    }
    if (c === "/" && n === "/") {
      state.mode = "line-comment";
      break;
    }
    if (c === "/" && n === "*") {
      state.mode = "block-comment";
      i += 1;
      continue;
    }
    if (c === "'" || c === "\"" || c === "`") {
      state.mode = "string";
      state.quote = c;
      escaped = false;
      continue;
    }
    if (c === "{") state.depth += 1;
    else if (c === "}") state.depth = Math.max(0, state.depth - 1);
  }
  if (state.mode === "line-comment") state.mode = "code";
}

export function sourceSideEffectFindings(source = "", file = "") {
  const text = String(source == null ? "" : source);
  if (!/^rsi\/components\/.*\.mjs$/.test(String(file || ""))) return [];
  const lines = text.split(/\r?\n/);
  const state = { mode: "code", quote: "", depth: 0 };
  const findings = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const depthAtStart = state.depth;
    const trimmed = line.trim();
    if (depthAtStart === 0 && /^console\.(log|error|warn|info|debug)\s*\(/.test(trimmed)) {
      findings.push({
        line: i + 1,
        reason: "top-level console." + trimmed.match(/^console\.([a-z]+)/i)[1] + " runs at import time; move diagnostics into a selftest/function or remove them",
      });
    }
    updateState(line, state);
  }
  return findings;
}

export function validateSourceSideEffectPolicy({ source = "", file = "" } = {}) {
  const findings = sourceSideEffectFindings(source, file);
  return {
    protocol: SOURCE_SIDE_EFFECT_POLICY_PROTOCOL,
    ok: findings.length === 0,
    findings,
  };
}

export function runSourceSideEffectPolicySelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[source-side-effect-policy] FAIL " + name);
    }
  };

  const bad = [
    "import fs from \"node:fs\";",
    "console.log(\"FILE_CONTENT_START\");",
    "export function f() { return 1; }",
  ].join("\n");
  ok("rejects top-level console logging", validateSourceSideEffectPolicy({ source: bad, file: "rsi/components/x.mjs" }).ok === false);

  const good = [
    "export function f() {",
    "  console.log(\"inside function is allowed\");",
    "}",
    "if (process.argv.includes(\"--selftest\")) {",
    "  console.log(\"selftest output is allowed\");",
    "}",
  ].join("\n");
  ok("allows function/selftest logging", validateSourceSideEffectPolicy({ source: good, file: "rsi/components/x.mjs" }).ok === true);

  ok("ignores runtime non-component files", validateSourceSideEffectPolicy({ source: bad, file: "rsi/runtime/omega-org.mjs" }).ok === true);

  console.log("[source-side-effect-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourceSideEffectPolicySelftest() ? 0 : 1;
}
