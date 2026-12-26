/**
 * Phase N-FLEET forge — persistence for inline-code forged tools, so they COMPOUND across turns/sessions. A simple
 * JSON store at `<workspaceRoot>/.omega/forged-tools.json` (mirrors the scheduler store convention). Every read AND
 * write passes the admission firewall, so a secret-reader can neither load NOR persist — even if the file is
 * hand-edited. A write saves only tools whose own tests ran in the sandbox and passed, with a test-result digest, and a
 * read loads only records whose digest still matches. Corrupt/missing file → empty (a broken file never crashes chat).
 */
import path from "node:path";
import { CorruptStoreFileError, OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL, readJsonFileOrQuarantine, writeFileAtomicSync } from "@omega/core";
import { admitForgedTool } from "./forge-admission.js";
import { forgedToolRecordProblem, forgedToolTestDigest, type ForgeSandbox, type ForgedTool } from "./forged-tools.js";
import { testForgedTools, type ForgedToolRefusal, type ForgedToolTestGate } from "./forged-tool-tests.js";

export function resolveForgedToolStorePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "forged-tools.json");
}

/** What one `add` did: the tools saved (with how many tests each passed) and the ones refused, with the reason. */
export interface ForgedToolSaveResult {
  readonly saved: readonly { readonly name: string; readonly tests: number }[];
  readonly refused: readonly ForgedToolRefusal[];
}

export class ForgedToolStore {
  /** Set when the last load() found and quarantined a corrupt file. */
  lastCorruption?: CorruptStoreFileError;
  /** The records the last load() did not return, each with why (`forgedToolRecordProblem`: no test, too many
   *  tests, a malformed test, no test-result digest, or a digest mismatch). They stay in the file. */
  lastNotAttached: readonly ForgedToolRefusal[] = [];
  /** What a person is told when the last load() could not read the file at all, and so returned no tools. */
  lastUnread?: string;
  private refusedSinceTaken: ForgedToolRefusal[] = [];
  constructor(private readonly file: string) {}

  /** The file's entries as they are: [] when it is missing or not an array; a corrupt one is moved aside (`lastCorruption`). */
  private readEntries(): readonly unknown[] {
    try {
      const parsed = readJsonFileOrQuarantine(this.file);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      if (!(e instanceof CorruptStoreFileError)) throw e;
      this.lastCorruption = e; // moved aside as <file>.corrupt-<ts>; chat continues with no tools
      return [];
    }
  }

  /** Every admitted record of `entries` (the file's), tested or not (rejects secret-readers/junk even if the file was tampered). */
  private loadAdmitted(entries: readonly unknown[]): readonly ForgedTool[] {
    return entries.filter((t): t is ForgedTool =>
      t !== null && typeof t === "object" && typeof (t as ForgedTool).name === "string" &&
      typeof (t as ForgedTool).code === "string" && typeof (t as ForgedTool).description === "string" &&
      admitForgedTool({ name: (t as ForgedTool).name, code: (t as ForgedTool).code, description: (t as ForgedTool).description }).ok
    );
  }

  /** The file's entries; undefined when it cannot be read, and `lastUnread` says why. Nothing may be written then: it would replace the file. */
  private entriesIfReadable(): readonly unknown[] | undefined {
    delete this.lastUnread;
    try {
      return this.readEntries();
    } catch (error) {
      this.lastUnread = `Tools saved for this project are left out, because Omega cannot read ${this.file} (${(error instanceof Error ? error.message : String(error)).replace(/, \w+ '.*'$/u, "")}).`;
      return undefined;
    }
  }

  /** Load the tools that may be attached: admitted, with a saved test-result digest that matches. See `lastNotAttached`, `lastUnread`. */
  load(): readonly ForgedTool[] {
    const admitted = this.loadAdmitted(this.entriesIfReadable() ?? []).filter((t) => !isForgeRecord(t)); // the forge's own records: `--forge-tools` restores them (chat-forge-wiring.ts)
    const notAttached: ForgedToolRefusal[] = [];
    const attachable = admitted.filter((t) => {
      const problem = forgedToolRecordProblem(t);
      if (problem !== undefined) notAttached.push({ name: t.name, reason: problem });
      return problem === undefined;
    });
    this.lastNotAttached = notAttached;
    return attachable;
  }

  /**
   * Run each tool's own tests through the gate (`testForgedTools`: admission, test shape, approval, budget, the
   * sandboxed run), then merge the tools whose every test passed into the store (last-wins by name), each with its
   * test-result digest, and persist. Nothing is saved for a refused tool. The team-written records already in the
   * file are kept. The forge's records (`omega chat --forge-tools`, chat-forge-wiring.ts) are written back as they are,
   * never checked or replaced here, and a tool named like one of them is refused (`FORGED_TOOL_NAME_HELD_BY_FORGE_REASON`):
   * before its tests run, and again at the write, in case the forge adopted that name while they ran.
   */
  async add(tools: readonly ForgedTool[], sandbox: ForgeSandbox, gate: ForgedToolTestGate): Promise<ForgedToolSaveResult> {
    const before = this.entriesIfReadable();
    if (before === undefined) { // nobody is asked and nothing runs for a tool that cannot be saved
      const unsaved = tools.map(({ name }) => ({ name, reason: FORGED_TOOL_FILE_UNREADABLE_REASON }));
      this.refusedSinceTaken.push(...unsaved);
      return { saved: [], refused: unsaved };
    }
    const atStart = splitByForgeHeldName(tools, (t) => t.name, before); // a held name asks nobody and runs nothing
    const { passed, refused } = await testForgedTools(sandbox, atStart.free, gate);
    refused.unshift(...atStart.refused);
    let saved: { name: string; tests: number }[] = [];
    const entries = passed.length > 0 ? this.entriesIfReadable() : undefined;
    if (passed.length > 0 && entries === undefined) refused.push(...passed.map((p) => ({ name: p.tool.name, reason: FORGED_TOOL_FILE_UNREADABLE_REASON })));
    if (entries !== undefined) {
      const { free, refused: heldNow } = splitByForgeHeldName(passed, (p) => p.tool.name, entries);
      refused.push(...heldNow);
      const byName = new Map<string, ForgedTool>();
      for (const t of this.loadAdmitted(entries.filter((entry) => !isForgeRecord(entry)))) byName.set(t.name, t);
      for (const p of free) byName.set(p.tool.name, { ...p.tool, testResultDigest: forgedToolTestDigest(p.tool) });
      const written = free.length > 0 && this.write([...byName.values(), ...entries.filter(isForgeRecord)]);
      if (written) saved = free.map((p) => ({ name: p.tool.name, tests: p.tests }));
      else refused.push(...free.map((p) => ({ name: p.tool.name, reason: "its tests passed, but the store file could not be written" })));
    }
    this.refusedSinceTaken.push(...refused);
    return { saved, refused };
  }

  /** Returns true only when the bytes reached disk (atomic temp+rename). */
  private write(entries: readonly unknown[]): boolean {
    try {
      writeFileAtomicSync(this.file, `${JSON.stringify(entries, null, 2)}\n`);
      return true;
    } catch {
      return false; // a write failure must not crash the live session, but it must not be reported as saved
    }
  }

  /** The refusals of every `add` since the last call (for the next society turn's members), then forget them. */
  takeRefused(): readonly ForgedToolRefusal[] {
    const refused = this.refusedSinceTaken;
    this.refusedSinceTaken = [];
    return refused;
  }
}

/** Why a team-written tool is not saved under a name the chat's forge already keeps in the same file. */
export const FORGED_TOOL_NAME_HELD_BY_FORGE_REASON =
  "the chat's forge (--forge-tools) keeps a tool by this name in this file, and a team-written tool may not replace it; give it another name";

/** Why a team-written tool is not saved where the file of the saved tools cannot be read. */
export const FORGED_TOOL_FILE_UNREADABLE_REASON = "the tools saved for this project cannot be read, so nothing is saved there";

/** A record `omega chat --forge-tools` wrote (`forgedToolRecordToJson` stamps the protocol); team-written records have none. */
function isForgeRecord(entry: unknown): boolean {
  return entry !== null && typeof entry === "object" && (entry as { protocol?: unknown }).protocol === OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL;
}

/** `items` whose name no forge record of `entries` holds, and a refusal for each of the others. */
function splitByForgeHeldName<T>(items: readonly T[], nameOf: (item: T) => string, entries: readonly unknown[]): { readonly free: T[]; readonly refused: ForgedToolRefusal[] } {
  const held = new Set(entries.filter(isForgeRecord).map((entry) => (entry as { name?: unknown }).name));
  return {
    free: items.filter((item) => !held.has(nameOf(item))),
    refused: items.filter((item) => held.has(nameOf(item))).map((item) => ({ name: nameOf(item), reason: FORGED_TOOL_NAME_HELD_BY_FORGE_REASON }))
  };
}
