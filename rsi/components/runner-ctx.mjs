// The minimal ctx a candidate's runner gets under the behaviour sandbox (lead ruling 2026-11-20, item 1): a per-run directory holding
// ONLY the execution helpers the runner loads for the agent side (runtime/runner-agent-loads.mjs), each checked against the operator
// copy at staging. The runner is pointed at them by launch variables, never by its ctx root, so the operator ctx tree (graders,
// references, checksums, gate records, the grading client's repo) is not bound.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { AGENT_CTX_FILES } from "../runtime/runner-agent-loads.mjs";

const refuse = (detail) => ({ ok: false, verdict: "sandbox_unavailable: runner-ctx", detail, files: [], env: {} });
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Stages the helpers into `dest`: { ok: true, dir, files: [{ name, sha256 }], env } or { ok: false, verdict }. A helper that is missing,
 * is not a regular file directly inside `ctx` (a symlink is refused, even one that stays inside), or differs from the operator copy once
 * staged refuses the whole staging and leaves nothing in `dest`. `afterRead` is a test seam run between the read and the check.
 */
export function stageRunnerCtx({ ctx, dest, afterRead } = {}) {
  let root;
  try { root = realpathSync(ctx); } catch { return refuse("ctx"); }
  const read = [];
  for (const { file } of Object.values(AGENT_CTX_FILES)) {
    const source = join(root, file);
    let st;
    try { st = lstatSync(source); } catch { return refuse(file); }
    if (!st.isFile() || st.isSymbolicLink()) return refuse(file);
    read.push({ name: file, source, bytes: readFileSync(source) });
  }
  afterRead?.();
  for (const item of read) {
    // The operator copy must still be exactly what was read (a helper rewritten while staging is refused).
    if (sha(readFileSync(item.source)) !== sha(item.bytes)) return refuse(item.name);
  }
  try {
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const item of read) writeFileSync(join(dest, item.name), item.bytes, { mode: 0o600 });
    for (const item of read) if (sha(readFileSync(join(dest, item.name))) !== sha(item.bytes)) throw new Error(item.name);
  } catch {
    for (const item of read) rmSync(join(dest, item.name), { force: true });
    return refuse("copy");
  }
  const env = {};
  for (const { env: name, file } of Object.values(AGENT_CTX_FILES)) env[name] = join(dest, file);
  return { ok: true, dir: dest, files: read.map((item) => ({ name: item.name, sha256: sha(item.bytes) })), env };
}
