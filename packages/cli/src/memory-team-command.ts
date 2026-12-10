/**
 * `omega memory team`: the managed (team) memory service's scope tree and grants, from the command line.
 *
 * Each invocation opens `createManagedMemoryService` over `--root` (default `.omega`), whose
 * control-plane logs live in `<root>/memory-service/` (`tree.jsonl`, `grants.jsonl`, appended with
 * fsync), and replays them. The local user owns those files, so the CLI acts as the service's
 * admin: `--as <principal>` names the admin recorded on each change (default `local-admin`).
 */
import path from "node:path";
import {
  createManagedMemoryService,
  createMemoryEventLog,
  createMemoryScopeTree,
  type ManagedMemoryService,
  type MemoryRight
} from "@omega/core";

export interface MemoryTeamCommandIo {
  readonly stdout: { write(chunk: string): unknown };
}

const RIGHTS: readonly MemoryRight[] = ["read", "write", "consolidate", "delete"];
const VALUE_FLAGS = ["--root", "--as", "--rights", "--right", "--event-log"] as const;

export const MEMORY_TEAM_USAGE = [
  "omega memory team tree [--root .omega] [--json]",
  "omega memory team add <path> [--root .omega] [--as admin] [--json]",
  "omega memory team grant <path> <principal> --rights read,write [--no-inherit] [--root .omega] [--as admin] [--json]",
  "omega memory team revoke <path> <principal> [--rights write] [--root .omega] [--as admin] [--json]",
  "omega memory team grants <path> [--root .omega] [--json]",
  "omega memory team access <path> <principal> --right read [--root .omega] [--json]"
] as const;

export async function memoryTeamCommand(args: string[], io: MemoryTeamCommandIo): Promise<number> {
  const command = args[0];
  const rest = args.slice(1);
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    io.stdout.write(`omega memory team\n\nThe team memory scope tree and its grants, kept in <root>/memory-service/.\n\nCommands:\n${MEMORY_TEAM_USAGE.map((line) => `  ${line}`).join("\n")}\n\nPaths are kind:id segments from org to task, such as org:acme/team:search/agent:triage; a node's parent must exist. Rights: ${RIGHTS.join(", ")}.\n`);
    return 0;
  }
  const service = openService(rest);
  const actor = valueAfter(rest, "--as") ?? "local-admin";
  const json = rest.includes("--json");
  const [first, second] = positionals(rest);

  if (command === "tree") {
    const nodes = service.listTree();
    write(io, json, { nodes }, nodes.length === 0
      ? ["No team memory nodes."]
      : nodes.map((node) => `${node.path} (${node.kind}) memories=${node.memoryCount} grants=${node.grantCount}`));
    return 0;
  }
  if (command === "add") {
    const node = service.addNode(actor, { path: required(first, "a node path") });
    write(io, json, { node }, [`Added ${node.path} (${node.kind}).`]);
    return 0;
  }
  if (command === "grant") {
    const node = required(first, "a node path");
    const principal = required(second, "a principal id");
    const rights = rightsFrom(valueAfter(rest, "--rights"));
    if (rights === undefined) throw new Error("omega memory team grant needs --rights, such as --rights read,write.");
    const grant = service.grant(actor, node, principal, rights, { inherited: !rest.includes("--no-inherit") });
    write(io, json, { grant }, [`Granted ${grant.rights.join(", ")} on ${grant.node} to ${grant.principalId}${grant.inherited ? " (and its descendants)" : ""}.`]);
    return 0;
  }
  if (command === "revoke") {
    const node = required(first, "a node path");
    const principal = required(second, "a principal id");
    const rights = rightsFrom(valueAfter(rest, "--rights"));
    service.revoke(actor, node, principal, rights);
    write(io, json, { node, principalId: principal, rights: rights ?? "all" },
      [`Revoked ${rights === undefined ? "every right" : rights.join(", ")} on ${node} from ${principal}.`]);
    return 0;
  }
  if (command === "grants") {
    const inspection = service.inspectNode(actor, required(first, "a node path"));
    write(io, json, { node: inspection.node.path, grants: inspection.grants },
      inspection.grants.length === 0
        ? [`No grants reach ${inspection.node.path}.`]
        : inspection.grants.map((grant) =>
          `${grant.principalId}: ${grant.rights.join(", ")}${grant.source === inspection.node.path ? "" : ` (from ${grant.source})`}`));
    return 0;
  }
  if (command === "access") {
    const right = rightsFrom(valueAfter(rest, "--right"));
    if (right === undefined || right.length !== 1) throw new Error("omega memory team access needs one --right, such as --right read.");
    const decision = service.evaluateAccess(required(second, "a principal id"), required(first, "a node path"), right[0]!);
    write(io, json, { decision }, [`${decision.allowed ? "allowed" : "denied"}: ${decision.reason}`]);
    return decision.allowed ? 0 : 1;
  }
  throw new Error(`Unknown memory team command: ${command}. Run omega memory team --help.`);
}

function openService(args: readonly string[]): ManagedMemoryService {
  const root = path.resolve(valueAfter(args, "--root") ?? ".omega");
  const actor = valueAfter(args, "--as") ?? "local-admin";
  return createManagedMemoryService({
    eventLog: createMemoryEventLog({ filePath: valueAfter(args, "--event-log") ?? path.join(root, "memory-service", "events.jsonl") }),
    tree: createMemoryScopeTree(),
    rootDir: root,
    superAdminIds: [actor]
  });
}

function write(io: MemoryTeamCommandIo, json: boolean, payload: object, lines: readonly string[]): void {
  io.stdout.write(json ? `${JSON.stringify(payload, null, 2)}\n` : `${lines.join("\n")}\n`);
}

function rightsFrom(value: string | undefined): MemoryRight[] | undefined {
  if (value === undefined) return undefined;
  const rights = value.split(",").map((right) => right.trim()).filter((right) => right.length > 0);
  for (const right of rights) {
    if (!RIGHTS.includes(right as MemoryRight)) {
      throw new Error(`Unknown memory right: ${right}. Use ${RIGHTS.join(", ")}.`);
    }
  }
  if (rights.length === 0) throw new Error(`Name at least one right: ${RIGHTS.join(", ")}.`);
  return rights as MemoryRight[];
}

function required(value: string | undefined, what: string): string {
  if (value === undefined) throw new Error(`Expected ${what}. Run omega memory team --help.`);
  return value;
}

function positionals(args: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if ((VALUE_FLAGS as readonly string[]).includes(arg)) index += 1;
      continue;
    }
    values.push(arg);
  }
  return values;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
