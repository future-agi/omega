#!/usr/bin/env node
// g1-entry - one headless generation of a self-improvement loop on a learned text block, served over a line channel.
//
//   node rsi/runtime/g1-entry.mjs --generation <n> --tasks-file <path> --previous-artifact <path> --artifact-out <path>
//                                 [--omega-ref <ref>] [--on-cap-mid-round keep-incumbent|keep-passed-candidate]
//   node rsi/runtime/g1-entry.mjs --print-entry-sha256
//
// --on-cap-mid-round chooses what a generation keeps when a cap error ends a round: keep-incumbent (the default) keeps
// the incumbent as the round began; keep-passed-candidate keeps, among the candidates of that round that were fully
// measured and passed the rule against that incumbent, the first by the loop's own ranking and tie-break (more new
// solves, then fewer code points, then proposal order), or the incumbent when there is none. G1-SETTINGS prints the
// value used with the frozen settings, and G1-SUMMARY prints it again. The two values and the default are bound by the
// entry hash; the value chosen for a run is not, and the run's record has to name it. When a cap ended the generation,
// G1-SUMMARY's capRound (right after onCapMidRound) says what the cap cut short: the round, the candidates that round
// produced to measure, how many were fully measured, and whether a candidate (chosen among the fully measured ones
// only) or the incumbent was kept. It is null when no cap ended the generation.
//
// The stage runner that starts this command owns the tasks, the meter and the model: the command's only way to run a
// task is trial(), and its only way to call a model is chat(), both over the line channel on stdin/stdout. Standard
// output carries channel lines and nothing else; every log goes to standard error. The command loads no tool layer,
// no provider, no memory and no network module, and replaces the global fetch with a function that refuses. It reads
// only its own files, the task list and the previous artifact, and writes only --artifact-out (exclusive create).
//
// Exit status: 0 after a normal finish or a cap error (the end line was sent); 2 when an argument is missing or bad or
// an input is unreadable (before any channel line); 3 after a refusal (the run is void), with the artifact written and
// the end line sent; 4 when the channel broke (a trial reply's recorded value outside the six, or missing, is a broken
// channel too: the G1-LOG stop line names the reason recorded-value-outside-contract), a request failed a local check,
// or the artifact or the end line could not be written, after a refusal too (a broken channel: the artifact is written
// and no end line is sent); 5 when an environment variable whose name begins OMEGA_MODEL_RELAY_ is present (names are
// read, never values; before any channel line).
//
// The entry hash is the sha256 of the lines "<sha256 of the file>  <path>\n" for the files in g1-entry.files.json,
// sorted by repository path in byte order (not by hash), which is what `sha256sum <the files, sorted> | sha256sum`
// prints.

import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { BLOCK_MAX_CHARS, codePointLength, countIdentifierLike, normalizeBlock } from "../components/g1-learned-block.mjs";
import { G1_GENERATION_LOOP_PROTOCOL, G1_SETTINGS, ON_CAP_MID_ROUND, emptyDroppedPairs, printedSettings, runGeneration } from "../components/g1-generation-loop.mjs";
import { G1ChannelError, createHandleChannel } from "./g1-handle-channel.mjs";

export const G1_ENTRY_PROTOCOL = "omega-g1-entry/v3";
export const EXIT = Object.freeze({ ok: 0, badInput: 2, refused: 3, channel: 4, relayVariable: 5 });
export const RELAY_VARIABLE_PREFIX = "OMEGA_MODEL_RELAY_";
export const ENTRY_FILES_PATH = "rsi/runtime/g1-entry.files.json";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ARGUMENTS = Object.freeze({
  "--generation": "generation",
  "--tasks-file": "tasksFile",
  "--previous-artifact": "previousArtifact",
  "--artifact-out": "artifactOut",
  "--omega-ref": "omegaRef",
  "--on-cap-mid-round": "onCapMidRound",
});
const REQUIRED = ["generation", "tasksFile", "previousArtifact", "artifactOut"];
const flagOf = (field) => Object.keys(ARGUMENTS).find((flag) => ARGUMENTS[flag] === field);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const strictUtf8 = (bytes) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

/** The agreed arguments only, each once, as "--name value". onCapMidRound defaults to keep-incumbent. */
export function parseArgs(argv) {
  const args = { generation: null, tasksFile: null, previousArtifact: null, artifactOut: null, omegaRef: null, onCapMidRound: null };
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 2) {
    const field = Object.hasOwn(ARGUMENTS, list[i]) ? ARGUMENTS[list[i]] : null;
    if (!field) return { ok: false, message: "unknown argument" };
    if (seen.has(field)) return { ok: false, message: "argument given twice: " + list[i] };
    if (i + 1 >= list.length) return { ok: false, message: "argument without a value: " + list[i] };
    seen.add(field);
    args[field] = list[i + 1];
  }
  for (const field of REQUIRED) {
    if (args[field] === null || args[field] === "") return { ok: false, message: "missing argument " + flagOf(field) };
  }
  if (!/^[1-9][0-9]{0,5}$/.test(args.generation)) return { ok: false, message: "--generation must be a positive integer" };
  args.generation = Number(args.generation);
  if (args.omegaRef !== null && !/^[\x21-\x7e]{1,200}$/.test(args.omegaRef)) return { ok: false, message: "--omega-ref must be printable ASCII without spaces" };
  if (args.onCapMidRound === null) args.onCapMidRound = G1_SETTINGS.onCapMidRound;
  else if (!ON_CAP_MID_ROUND.includes(args.onCapMidRound)) return { ok: false, message: "--on-cap-mid-round must be keep-incumbent or keep-passed-candidate" };
  return { ok: true, args };
}

/** Names that begin OMEGA_MODEL_RELAY_. Only names are looked at. */
export function relayVariableNames(names) {
  return (Array.isArray(names) ? names : []).filter((name) => typeof name === "string" && name.startsWith(RELAY_VARIABLE_PREFIX));
}

/** The entry's file list, the "<sha256>  <path>\n" lines sorted by path, and their sha256 (the entry hash). */
export function entryManifest(repoRoot = REPO_ROOT) {
  const listed = JSON.parse(readFileSync(resolve(repoRoot, ENTRY_FILES_PATH), "utf8"));
  const files = (Array.isArray(listed.files) ? listed.files : []).map(String).sort();
  const lines = files.map((file) => sha256(readFileSync(resolve(repoRoot, file))) + "  " + file + "\n").join("");
  return { files, lines, sha256: sha256(lines) };
}

function readInputs(args) {
  const refuse = (message) => ({ ok: false, message });
  let taskIds;
  try {
    taskIds = JSON.parse(strictUtf8(readFileSync(args.tasksFile)));
  } catch {
    return refuse("--tasks-file is unreadable or is not JSON");
  }
  if (!Array.isArray(taskIds) || taskIds.length === 0 || !taskIds.every((id) => typeof id === "string" && id.length > 0) || new Set(taskIds).size !== taskIds.length) {
    return refuse("--tasks-file must hold a JSON list of distinct non-empty task id strings");
  }
  let previous;
  try {
    previous = readFileSync(args.previousArtifact);
  } catch {
    return refuse("--previous-artifact is unreadable");
  }
  let incumbent = "";
  let normalizedPrevious = false;
  if (args.generation === 1) {
    if (previous.length !== 0) return refuse("generation 1 needs a 0-byte previous artifact");
  } else {
    let text;
    try {
      text = strictUtf8(previous);
    } catch {
      return refuse("--previous-artifact is not UTF-8 text");
    }
    if (text.includes("\u0000") || codePointLength(text) > BLOCK_MAX_CHARS) return refuse("--previous-artifact is not a block of at most 6000 code points");
    incumbent = normalizeBlock(text).block;
    normalizedPrevious = incumbent !== text;
  }
  try {
    lstatSync(args.artifactOut);
    return refuse("--artifact-out already exists");
  } catch (error) {
    if (!error || error.code !== "ENOENT") return refuse("--artifact-out cannot be checked");
  }
  try {
    if (!statSync(dirname(resolve(args.artifactOut))).isDirectory()) return refuse("the folder of --artifact-out is not a folder");
  } catch {
    return refuse("the folder of --artifact-out is unreadable");
  }
  return { ok: true, taskIds, incumbent, normalizedPrevious };
}

function writeArtifact(path, text) {
  const bytes = Buffer.from(text, "utf8");
  const fd = openSync(path, "wx");
  try {
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    try { fsyncSync(fd); } catch (error) { if (!(error && error.code === "ERR_ACCESS_DENIED" && process.permission)) throw error; } // under the permission model Node disables fsync: the bytes are written and closed, not forced to disk
  } finally {
    closeSync(fd);
  }
  return sha256(bytes);
}

/**
 * One generation. readLine() resolves to the next reply line (null at the end of input); writeOut(text, callback)
 * writes channel lines; writeErr(text) writes logs. Returns the exit status.
 */
export async function main({ argv = [], envNames = [], readLine, writeOut, writeErr, repoRoot = REPO_ROOT } = {}) {
  const log = (prefix, value) => writeErr(prefix + " " + JSON.stringify(value) + "\n");
  if (argv.length === 1 && argv[0] === "--print-entry-sha256") {
    try {
      writeOut(entryManifest(repoRoot).sha256 + "\n");
      return EXIT.ok;
    } catch {
      log("G1-START-REFUSED", { reason: "entry-files", message: "the entry's files could not be read" });
      return EXIT.badInput;
    }
  }
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    log("G1-START-REFUSED", { reason: "arguments", message: parsed.message });
    return EXIT.badInput;
  }
  const { args } = parsed;
  const inputs = readInputs(args);
  if (!inputs.ok) {
    log("G1-START-REFUSED", { reason: "inputs", message: inputs.message });
    return EXIT.badInput;
  }
  const relay = relayVariableNames(envNames);
  if (relay.length) {
    log("G1-START-REFUSED", { reason: "relay-variable", message: "an environment variable whose name begins " + RELAY_VARIABLE_PREFIX + " is present", count: relay.length });
    return EXIT.relayVariable;
  }
  let manifest;
  try {
    manifest = entryManifest(repoRoot);
  } catch {
    log("G1-START-REFUSED", { reason: "entry-files", message: "the entry's files could not be read" });
    return EXIT.badInput;
  }
  log("G1-SETTINGS", {
    protocol: G1_ENTRY_PROTOCOL,
    loop: G1_GENERATION_LOOP_PROTOCOL,
    surface: "learned-block",
    tools: [],
    webSearch: false,
    webFetch: false,
    foraging: false,
    memory: false,
    modelPath: "handle chat",
    entrySha256: manifest.sha256,
    omegaRef: args.omegaRef,
    generation: args.generation,
    improveIds: inputs.taskIds.length,
    previousArtifactNormalized: inputs.normalizedPrevious,
    settings: printedSettings(args.onCapMidRound),
  });

  const channel = createHandleChannel({ readLine, write: writeOut, taskIds: new Set(inputs.taskIds) });
  let result;
  try {
    result = await runGeneration({
      generation: args.generation,
      taskIds: inputs.taskIds,
      incumbent: inputs.incumbent,
      trial: channel.trial,
      chat: channel.chat,
      settings: { ...G1_SETTINGS, onCapMidRound: args.onCapMidRound },
      log: (event) => log("G1-LOG", event),
    });
  } catch (error) {
    result = { incumbent: inputs.incumbent, stop: "error", error, repeatsSkipped: 0, repeatsSkippedByKind: null, droppedPairs: emptyDroppedPairs(), droppedPairComparisons: null };
  }

  const artifact = normalizeBlock(result.incumbent).block;
  let artifactSha256 = null;
  try {
    artifactSha256 = writeArtifact(args.artifactOut, artifact);
  } catch (error) {
    log("G1-LOG", { event: "artifact-not-written", code: error && error.code ? String(error.code) : "unknown" });
  }
  const channelBroken = result.stop === "error" && result.error instanceof G1ChannelError;
  let endSent = false;
  if (artifactSha256 !== null && !channelBroken) {
    try {
      await channel.end(args.artifactOut, artifactSha256);
      endSent = true;
    } catch {
      log("G1-LOG", { event: "end-not-sent" });
    }
  }
  // 3 only when the artifact was written and the end line was sent; any other ending of a refusal is 4.
  let code = EXIT.ok;
  if (result.stop === "error" || artifactSha256 === null || !endSent) code = EXIT.channel;
  else if (result.stop === "refused") code = EXIT.refused;
  if (result.stop === "refused") writeErr("refused: the run is void\n");
  log("G1-BLOCK", { codePoints: codePointLength(artifact), identifierLikeTokens: countIdentifierLike(artifact) });
  const stats = channel.stats();
  const droppedPairs = result.droppedPairs || emptyDroppedPairs();
  const comparisons = result.droppedPairComparisons || { championOnly: 0, candidateOnly: 0, both: 0 };
  const repeats = result.repeatsSkippedByKind || { incumbent: 0, sameRound: 0, earlierRound: 0 };
  const capRound = result.capRound
    ? { round: result.capRound.round, proposed: result.capRound.proposed, fullyMeasured: result.capRound.fullyMeasured, kept: result.capRound.kept }
    : null;
  // onCapMidRound: the value G1-SETTINGS printed. capRound: the loop's record of the round a cap fell in, the same
  // object as its stop line's, or null when no cap ended the generation (the key is always there, so the line has 12
  // keys in a fixed order). droppedPairs: rows without a verdict over candidate-against-incumbent comparisons, each
  // counted once with its own cause, under the side of the trial that produced it, and counted under rows.
  // droppedPairComparisons: the dropped pairs summed over every comparison. repeatsSkipped: blocks not measured
  // because they were measured or queued already, the sum of the three kinds.
  writeErr("G1-SUMMARY " + JSON.stringify({
    generation: args.generation,
    chat: { calls: stats.chat.calls, ids: stats.chat.ids },
    trial: { calls: stats.trial.calls, ids: stats.trial.ids },
    capped: stats.capped,
    onCapMidRound: args.onCapMidRound,
    capRound,
    refused: stats.refused,
    droppedPairs,
    droppedPairComparisons: { championOnly: comparisons.championOnly, candidateOnly: comparisons.candidateOnly, both: comparisons.both },
    repeatsSkipped: repeats.incumbent + repeats.sameRound + repeats.earlierRound,
    repeatsSkippedByKind: { incumbent: repeats.incumbent, sameRound: repeats.sameRound, earlierRound: repeats.earlierRound },
    artifactSha256,
  }) + "\n");
  channel.close();
  return code;
}

// Before anything runs: standard output belongs to the channel alone, console output goes to standard error, and
// the global network calls refuse.
function installGuards() {
  const channelWrite = process.stdout.write.bind(process.stdout);
  process.stdout.on("error", () => {});
  process.stdout.write = (chunk, encoding, callback) => process.stderr.write(chunk, encoding, callback);
  const toStderr = (...parts) => {
    process.stderr.write(parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ") + "\n");
  };
  for (const name of ["log", "info", "debug", "warn", "dir", "table"]) console[name] = toStderr;
  const refuseNetwork = function refuseNetwork() {
    process.stderr.write("G1-NETWORK-BLOCKED\n");
    throw new Error("network access is off in the G1 entry");
  };
  globalThis.fetch = refuseNetwork;
  for (const name of ["WebSocket", "EventSource"]) if (name in globalThis) globalThis[name] = refuseNetwork;
  return channelWrite;
}

// Run as a command only when this file is the main module (compared by real path, so a symlinked checkout still runs).
function isMainModule() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  if (resolve(process.argv[1]) === self) return true;
  try {
    return realpathSync(process.argv[1]) === realpathSync(self);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const channelWrite = installGuards();
  let lines = null;
  let reader = null;
  const readLine = async () => {
    if (!lines) {
      reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
      lines = reader[Symbol.asyncIterator]();
    }
    const next = await lines.next();
    return next.done ? null : next.value;
  };
  const finish = (code) => {
    if (reader) {
      reader.close();
      process.stdin.destroy();
    }
    process.exitCode = code;
  };
  main({
    argv: process.argv.slice(2),
    envNames: Object.keys(process.env),
    readLine,
    writeOut: (text, callback) => channelWrite(text, callback),
    writeErr: (text) => process.stderr.write(text),
  }).then(finish, (error) => {
    process.stderr.write("G1-LOG " + JSON.stringify({ event: "crashed", message: String((error && error.message) || error) }) + "\n");
    finish(EXIT.channel);
  });
}
