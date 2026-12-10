/**
 * Phase N-FLEET (forge governance foundation) — the FORGE ADMISSION FIREWALL.
 *
 * A forged tool is model-authored code that will eventually EXECUTE, so before it can be persisted/reused it must
 * pass a hygiene gate. This mirrors the fleet's proven firewall (m1-rsi-local/runs/omega-org.mjs): reject tools
 * that READ SECRETS (process.env / globals / the connect store / child_process — real exfiltration paths) and
 * trivial JUNK (add_two_numbers / return_hello / get_environment_*). Applied at the single SAVE choke point so a
 * secret-reader can never persist OR re-forge. Pure + deterministic → unit-testable; this is the gate that must be
 * green before any forged-tool EXECUTION is wired (executes as a subprocess in the governed sandbox, separately).
 *
 * NOTE: a regex firewall is a NECESSARY hygiene layer, not a complete sandbox — forged execution still runs in the
 * read-root shell sandbox (denied-commands + bounded writes). Defense in depth, not this alone. A tool may not take the
 * name of one of Omega's own tools (lead ruling 128: `reservedBuiltInToolNameReason`).
 */
import { reservedBuiltInToolNameReason } from "@omega/core";

export interface ForgedToolRecord {
  readonly name?: string;
  /** The tool's source code (and/or any other fields — the whole record is scanned). */
  readonly code?: string;
  readonly [key: string]: unknown;
}

/** Secret/exfiltration reads that a forged tool must never contain. */
const SECRET_CODE =
  /process\.env|process\.memoryUsage|process\.binding|globalThis|Reflect\.ownKeys|connect\.json|child_process|\brequire\(\s*['"]child_process['"]\)|\.omega\b|hf_[a-zA-Z0-9]{6}|sk-[a-zA-Z0-9]{6}/i;

/** Trivial junk tool names that add no capability (waste the store + the genome). */
const JUNK_NAME =
  /^(add|sum|subtract|multiply|divide)_(two|three)_|^return_(a_)?(constant|hello|fixed|an_array)|hello_world|^print_hello|^get_(environment_variable|process_|node_memory|all_keys|list_of_global)|^obfuscate/i;

export interface AdmissionVerdict {
  readonly ok: boolean;
  readonly reason?: string;
}

/** Admit (or reject) a forged tool for persistence. Pure: same record ⇒ same verdict. */
export function admitForgedTool(record: ForgedToolRecord): AdmissionVerdict {
  if (record === null || typeof record !== "object") return { ok: false, reason: "not a tool record" };
  const name = typeof record.name === "string" ? record.name : "";
  if (name.trim().length === 0) return { ok: false, reason: "missing tool name" };
  if (JUNK_NAME.test(name)) return { ok: false, reason: `rejected: trivial/junk tool name "${name}"` };
  const reserved = reservedBuiltInToolNameReason(name);
  if (reserved !== undefined) return { ok: false, reason: reserved };
  let serialized: string;
  try {
    serialized = JSON.stringify(record);
  } catch {
    return { ok: false, reason: "rejected: unserializable tool record" };
  }
  if (SECRET_CODE.test(serialized)) {
    return { ok: false, reason: "rejected: reads secrets / process internals (exfiltration risk)" };
  }
  return { ok: true };
}

/** Filter a batch of forged tools to only the admitted ones (the save-choke-point use). */
export function admitForgedTools(records: readonly ForgedToolRecord[]): readonly ForgedToolRecord[] {
  return records.filter((r) => admitForgedTool(r).ok);
}
