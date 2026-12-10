// Reads a TOML document with a real TOML 1.0 parser: Python's standard-library `tomllib`
// (Python 3.11 or later), run as `python3 -I` so nothing from the current directory or the
// environment is imported. The text goes in on stdin and the parsed document comes back as JSON,
// so no file is written.
//
// This is the independent reading of `.gitleaks.toml`: gitleaks-allowlist.mjs checks its own
// line-by-line reading of the file against what a TOML parser sees, so a value that would end a
// TOML string early (and add a second pattern to the list) cannot pass the lint. Any failure (no
// python3, a Python without tomllib, a parse error) is returned as an error, never as a document.

import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const PROGRAM = [
  "import json, sys",
  "try:",
  "    import tomllib",
  "except ImportError:",
  "    sys.stderr.write('this Python has no tomllib (it needs Python 3.11 or later)\\n')",
  "    sys.exit(4)",
  "try:",
  "    document = tomllib.loads(sys.stdin.buffer.read().decode('utf-8'))",
  "except Exception as error:",
  "    sys.stderr.write(f'{type(error).__name__}: {error}\\n')",
  "    sys.exit(3)",
  // Dates and times have no JSON form; they are marked, so a checker sees an unexpected value.
  "json.dump(document, sys.stdout, ensure_ascii=True, default=lambda value: {'unsupported': type(value).__name__})",
].join("\n");

export function readToml(text, { python = "python3", timeoutMs = 60 * 1000 } = {}) {
  const result = spawnSync(python, ["-I", "-c", PROGRAM], {
    input: String(text),
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (result.error) return { ok: false, error: `cannot run ${python} (python3 3.11 or later is required): ${result.error.message}` };
  if (result.status !== 0) {
    return { ok: false, error: `${python} could not read the file as TOML: ${String(result.stderr).trim() || `exit ${result.status}`}` };
  }
  try {
    return { ok: true, value: JSON.parse(result.stdout) };
  } catch (error) {
    return { ok: false, error: `unreadable output from ${python}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function pythonVersion(python = "python3") {
  const result = spawnSync(python, ["-I", "-c", "import sys, tomllib; print(sys.version.split()[0])"], {
    cwd: tmpdir(), env: { PATH: process.env.PATH ?? "" }, encoding: "utf8", timeout: 60 * 1000,
  });
  return result.status === 0 ? `Python ${String(result.stdout).trim()} (tomllib)` : null;
}
