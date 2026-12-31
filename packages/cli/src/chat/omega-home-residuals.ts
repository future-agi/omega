import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

const MAX_FILES = 4096;
const MAX_BYTES = 4 * 1024 * 1024;

/**
 * Stores added by the handoff and gateway lanes are outside trajectory erasure.
 * This scanner is deliberately fail-closed: links, unreadable entries and files
 * over the bounded read size are reported as residuals rather than verified away.
 */
export function omegaHomeResiduals(input: {
  readonly workspaceRoot?: string;
  readonly storePath?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly facts: readonly string[];
}): readonly string[] {
  const facts = [...new Set(input.facts.filter((fact) => fact.length > 0))];
  if (facts.length === 0) return [];
  const out = new Set<string>();
  const workspace = input.workspaceRoot ?? projectFromStore(input.storePath);
  if (workspace !== undefined) {
    const attachments = path.join(workspace, ".omega", "handoff-attachments");
    if (containsFactsInTree(attachments, facts)) out.add(".omega/handoff-attachments");
  }
  const replies = path.join(
    input.env.OMEGA_HOME?.trim()
      ? path.resolve(input.env.OMEGA_HOME)
      : path.join(homedir(), ".omega"),
    "gateway-replies.json",
  );
  if (containsFactsInFile(replies, facts)) out.add("OMEGA_HOME/gateway-replies.json");
  return [...out];
}

function projectFromStore(storePath: string | undefined): string | undefined {
  if (storePath === undefined) return undefined;
  const folder = path.dirname(path.resolve(storePath));
  return path.basename(folder) === ".omega" ? path.dirname(folder) : undefined;
}

function containsFactsInTree(root: string, facts: readonly string[]): boolean {
  const seen = { count: 0 };
  return visit(root, facts, seen);
}

function visit(file: string, facts: readonly string[], seen: { count: number }): boolean {
  if (seen.count >= MAX_FILES) return true;
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (stat.isSymbolicLink()) return true;
  if (stat.isFile()) {
    seen.count += 1;
    return containsFactsInFile(file, facts);
  }
  if (!stat.isDirectory()) return false;
  let entries;
  try {
    entries = readdirSync(file, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (visit(path.join(file, entry.name), facts, seen)) return true;
  }
  return false;
}

/** `true` means a match or an uncertainty; missing files are clear. */
function containsFactsInFile(file: string, facts: readonly string[]): boolean {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_BYTES) return true;
  try {
    const text = readFileSync(file, "utf8");
    return facts.some((fact) => text.includes(fact));
  } catch {
    return true;
  }
}
