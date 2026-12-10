// Build normalized corpus records for the Berkeley Function-Calling Leaderboard
// (BFCL, gorilla repo) single-turn AST categories.
//
// One concern: turn each pinned BFCL AST task into a normalized record whose
// model-visible turn text presents the function schema(s) + the question
// verbatim and instructs the model to emit the call(s) as its final answer in
// BFCL's expected textual format. Grading material (possible-answer values) is
// never embedded: the record carries only the category, source id, language, and
// a content hash. The evaluator (bfcl-evaluator.mjs) reads ground truth from the
// pinned checkout at grade time via the official checker shim.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  BFCL_AST_CATEGORIES,
  BFCL_AST_KIND,
  BFCL_FAMILY,
  BFCL_RUNTIME,
  bfclManifest,
  readBfclCategoryQuestions,
  resolveBfclRoot,
} from "./bfcl-evaluator.mjs";

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const DEFAULT_TIMEOUT_MS = 120_000;

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function renderFunctionSchemas(functionSchema) {
  return functionSchema
    .map((fn, index) => `Function ${index + 1}:\n${JSON.stringify(fn, null, 2)}`)
    .join("\n\n");
}

function renderConversation(messages) {
  return messages
    .map((message) => {
      const role = cleanText(message?.role) ?? "user";
      const content = String(message?.content ?? "");
      return `${role.toUpperCase()}: ${content}`;
    })
    .join("\n");
}

const OUTPUT_FORMAT_INSTRUCTIONS = {
  python: [
    "Respond with ONLY a Python list containing the function call(s) that satisfy the request, for example:",
    "[function_name(param1=value1, param2=value2)]",
    "Use the exact function and parameter names from the schema. If multiple calls are required, put them as comma-separated entries inside the single list. Output nothing else -- no prose, no code fences.",
  ].join("\n"),
  java: [
    "Respond with ONLY a list containing the single function call in Java call syntax, for example:",
    "[functionName(param1=value1, param2=value2)]",
    "Use the exact function and parameter names from the schema and Java literal syntax for values. Output nothing else -- no prose, no code fences.",
  ].join("\n"),
  javascript: [
    "Respond with ONLY a list containing the single function call in JavaScript call syntax, for example:",
    "[functionName(param1=value1, param2=value2)]",
    "Use the exact function and parameter names from the schema and JavaScript literal syntax for values. Output nothing else -- no prose, no code fences.",
  ].join("\n"),
};

export function bfclTurnText({ functionSchema, messages, language }) {
  const format = OUTPUT_FORMAT_INSTRUCTIONS[language] ?? OUTPUT_FORMAT_INSTRUCTIONS.python;
  return [
    "You are a function-calling assistant. You are given one or more function schemas and a user request.",
    "Select and call the function(s) needed to fulfil the request.",
    "",
    "Available functions:",
    renderFunctionSchemas(functionSchema),
    "",
    "Conversation:",
    renderConversation(messages),
    "",
    format,
  ].join("\n");
}

export function bfclTask({ category, index, sourceId, functionSchema, messages, contentSha256, source }) {
  const language = BFCL_AST_CATEGORIES[category];
  if (language === undefined) throw new Error(`unsupported BFCL AST category: ${category}`);
  if (!SHA256_HEX.test(String(contentSha256))) {
    throw new Error(`BFCL task ${sourceId} is missing a valid content hash`);
  }
  const turn = bfclTurnText({ functionSchema, messages, language });
  return {
    id: `bfcl-${category}-${index}`,
    family: BFCL_FAMILY,
    benchlmKey: "bfcl",
    category: "tool-call",
    longRunning: false,
    runnable: true,
    runtime: BFCL_RUNTIME,
    timeout: DEFAULT_TIMEOUT_MS,
    turns: [turn],
    sourcePrompt: turn,
    // Material scoring identity: category + source id + grading-material hash.
    // Ground-truth values are never stored; the evaluator reads them at grade
    // time from the pinned checkout through the official checker.
    evaluator: {
      kind: BFCL_AST_KIND,
      bfclCategory: category,
      sourceId,
      language,
      contentSha256,
    },
    bfcl: {
      dataset: "ShishirPatil/gorilla berkeley-function-call-leaderboard",
      category,
      language,
      sourceId,
      contentSha256,
      astCheckable: true,
    },
    source: {
      dataset: "ShishirPatil/gorilla",
      subset: `berkeley-function-call-leaderboard/${source?.versionPrefix ?? "BFCL_v4"}_${category}`,
      commit: cleanText(source?.commit) ?? null,
      sourceTaskId: sourceId,
    },
  };
}

/**
 * Deterministic aggregate digest over every task's grading-material hash, so the
 * source lock can pin the whole dataset with one value and the build fails loud
 * if the checkout drifts.
 */
export function bfclManifestDigest(manifest) {
  const lines = [];
  for (const category of Object.keys(manifest).sort()) {
    const hashes = manifest[category];
    for (const sourceId of Object.keys(hashes).sort()) {
      lines.push(`${category}\t${sourceId}\t${hashes[sourceId]}`);
    }
  }
  return createHash("sha256").update(lines.join("\n") + "\n").digest("hex");
}

/**
 * Load and normalize BFCL AST tasks for one category. Reads the (non-secret)
 * question file directly; content hashes come from the caller-supplied manifest
 * so ground truth is never read on the Node side.
 */
export function loadBfclCategoryTasks(bfclRoot, category, categoryHashes, source) {
  const questions = readBfclCategoryQuestions(bfclRoot, category);
  return questions.map((entry, index) => {
    const contentSha256 = categoryHashes?.[entry.sourceId];
    if (contentSha256 === undefined) {
      throw new Error(`BFCL manifest is missing a content hash for ${category} ${entry.sourceId}`);
    }
    return bfclTask({
      category,
      index,
      sourceId: entry.sourceId,
      functionSchema: entry.functionSchema,
      messages: entry.messages,
      contentSha256,
      source,
    });
  });
}

/**
 * Build normalized BFCL AST corpus records. Async per the corpus-builder
 * contract; internally uses the checker shim (manifest mode) once to hash all
 * grading material without the Node side reading any ground truth.
 *
 * @param {string} root - checkout root (the `omega` dir; source.path is relative to it).
 * @param {object} source - the corpus-sources lock fragment for family "bfcl".
 */
export async function buildBfclTasks(root, source, options = {}) {
  if (source === null || typeof source !== "object") {
    throw new Error("BFCL source lock fragment is required");
  }
  const bfclRoot = cleanText(source.path)
    ? resolve(root, source.path)
    : resolveBfclRoot(process.env);
  const categories = Array.isArray(source.categories) && source.categories.length > 0
    ? source.categories.map(String)
    : Object.keys(BFCL_AST_CATEGORIES);
  for (const category of categories) {
    if (!Object.hasOwn(BFCL_AST_CATEGORIES, category)) {
      throw new Error(`BFCL source lock lists an unsupported AST category: ${category}`);
    }
  }
  const manifest = bfclManifest(bfclRoot, categories, { env: process.env, ...options });
  const lockedDigest = cleanText(source.manifestSha256);
  if (lockedDigest !== undefined) {
    const actualDigest = bfclManifestDigest(manifest);
    if (actualDigest !== lockedDigest) {
      throw new Error(`BFCL grading material drifted from its locked manifest digest: ${actualDigest}`);
    }
  }
  const records = [];
  for (const category of categories) {
    const hashes = manifest[category];
    if (hashes === undefined) {
      throw new Error(`BFCL manifest returned no hashes for category ${category}`);
    }
    // Optional lock: if source.tasks[category] pins a records count, enforce it.
    const tasks = loadBfclCategoryTasks(bfclRoot, category, hashes, source);
    const expected = source?.tasks?.[category]?.records;
    if (Number.isInteger(expected) && tasks.length !== expected) {
      throw new Error(`BFCL ${category} produced ${tasks.length} records, lock expects ${expected}`);
    }
    records.push(...tasks);
  }
  const totalExpected = source?.records;
  if (Number.isInteger(totalExpected) && records.length !== totalExpected) {
    throw new Error(`BFCL produced ${records.length} records, lock expects ${totalExpected}`);
  }
  return records;
}
