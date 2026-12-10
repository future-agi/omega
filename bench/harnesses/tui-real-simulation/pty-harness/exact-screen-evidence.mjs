import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const EXACT_SCREEN_EVIDENCE_KIND = "omega-exact-terminal-evidence/v1";

const here = dirname(fileURLToPath(import.meta.url));
const SHA256_RE = /^[a-f0-9]{64}$/u;

function pathWithin(root, candidate) {
  const child = relative(root, candidate);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

function artifactReference(path, relativeTo) {
  if (relativeTo === undefined) return basename(path);
  const root = resolve(relativeTo);
  return pathWithin(root, path) ? relative(root, path) : basename(path);
}

function parseOutput(run, artifactPath) {
  for (const value of [run.stdout, existsSync(artifactPath) ? readFileSync(artifactPath, "utf8") : ""]) {
    try {
      return JSON.parse(String(value ?? "").trim() || "{}");
    } catch {
      // Fall through to the durable artifact or the bounded runner error.
    }
  }
  return {};
}

function booleanRecord(value, keys) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const output = {};
  for (const key of keys) {
    if (typeof value[key] === "boolean") output[key] = value[key];
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function integerRecord(value, keys) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const output = {};
  for (const key of keys) {
    if (Number.isSafeInteger(value[key])) output[key] = value[key];
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function digestFile(path) {
  if (!existsSync(path)) return undefined;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function boundedError(value, rawPath, artifactPath) {
  if (value === undefined) return undefined;
  return String(value)
    .replaceAll(rawPath, basename(rawPath))
    .replaceAll(artifactPath, basename(artifactPath))
    .slice(-500);
}

export function collectExactScreenEvidence(rawPath, options = {}) {
  const raw = resolve(rawPath);
  const artifactPath = resolve(options.outPath ?? `${raw}.xterm.json`);
  const reference = artifactReference(artifactPath, options.relativeTo);
  if (!existsSync(raw)) {
    return {
      kind: EXACT_SCREEN_EVIDENCE_KIND,
      artifact: reference,
      ok: false,
      error: "raw capture missing",
    };
  }

  mkdirSync(dirname(artifactPath), { recursive: true });
  const args = [resolve(here, "xterm-snapshot.mjs"), raw, "--out", artifactPath];
  if (options.columns !== undefined) args.push("--cols", String(options.columns));
  if (options.rows !== undefined) args.push("--rows", String(options.rows));
  const run = spawnSync(process.execPath, args, {
    cwd: here,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  const parsed = parseOutput(run, artifactPath);
  const error = parsed.error ?? run.error?.message ?? (
    parsed.ok === true && run.status === 0
      ? undefined
      : Object.keys(parsed).length > 0
        ? "exact terminal replay reported an unhealthy state"
        : String(run.stderr || "exact terminal replay failed")
  );
  const artifactSha256 = digestFile(artifactPath);
  const cursor = integerRecord(parsed.cursor, ["x", "y", "absoluteY", "baseY", "viewportY"]);
  const health = booleanRecord(parsed.health, [
    "normalBufferRestored",
    "cursorInBounds",
    "exactCaptureFinalized",
  ]);
  const styles = integerRecord(parsed.styles, [
    "populatedCells",
    "styledCells",
    "wideCells",
    "combinedCells",
    "inverseCells",
  ]);
  const capture = parsed.capture === null || typeof parsed.capture !== "object" || Array.isArray(parsed.capture)
    ? undefined
    : {
        ...(typeof parsed.capture.format === "string" ? { format: parsed.capture.format } : {}),
        ...(typeof parsed.capture.state === "string" ? { state: parsed.capture.state } : {}),
        ...(typeof parsed.capture.exact === "boolean" ? { exact: parsed.capture.exact } : {}),
        ...(typeof parsed.capture.compressed === "boolean" ? { compressed: parsed.capture.compressed } : {}),
        ...(Number.isSafeInteger(parsed.capture.rawBytes) ? { rawBytes: parsed.capture.rawBytes } : {}),
        ...(SHA256_RE.test(String(parsed.capture.rawSha256 ?? "")) ? { rawSha256: parsed.capture.rawSha256 } : {}),
        ...(Number.isSafeInteger(parsed.capture.segmentCount) ? { segmentCount: parsed.capture.segmentCount } : {}),
      };

  return {
    kind: EXACT_SCREEN_EVIDENCE_KIND,
    artifact: reference,
    ...(artifactSha256 !== undefined ? { artifactSha256 } : {}),
    ...(typeof parsed.protocol === "string" ? { protocol: parsed.protocol } : {}),
    ok: parsed.ok === true && run.status === 0 && run.error === undefined,
    ...(typeof parsed.activeBuffer === "string" ? { activeBuffer: parsed.activeBuffer } : {}),
    ...(typeof parsed.unicodeVersion === "string" ? { unicodeVersion: parsed.unicodeVersion } : {}),
    ...(Number.isSafeInteger(parsed.columns) ? { columns: parsed.columns } : {}),
    ...(Number.isSafeInteger(parsed.rows) ? { rows: parsed.rows } : {}),
    ...(SHA256_RE.test(String(parsed.viewportSha256 ?? "")) ? { viewportSha256: parsed.viewportSha256 } : {}),
    ...(Number.isSafeInteger(parsed.content?.lineCount) && SHA256_RE.test(String(parsed.content?.sha256 ?? ""))
      ? { content: { lineCount: parsed.content.lineCount, sha256: parsed.content.sha256 } }
      : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(health !== undefined ? { health } : {}),
    ...(styles !== undefined ? { styles } : {}),
    ...(Number.isSafeInteger(parsed.retainedBuffer?.lineCount)
      ? { retainedLineCount: parsed.retainedBuffer.lineCount }
      : {}),
    ...(capture !== undefined ? { capture } : {}),
    ...(Number.isInteger(run.status) && run.status !== 0 ? { runnerStatus: run.status } : {}),
    ...(typeof run.signal === "string" ? { runnerSignal: run.signal } : {}),
    ...(error !== undefined ? { error: boundedError(error, raw, artifactPath) } : {}),
  };
}
