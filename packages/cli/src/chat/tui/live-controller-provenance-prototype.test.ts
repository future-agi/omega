import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  governedCommandSurvivorEvidence,
  governedSnapshotObservedController,
  reconcileOwnedGovernedProcessGroups,
  signalRevalidatedOwnedGovernedProcessGroup,
  type GovernedProcessGroupOwnership,
  type GovernedProcessLifetimeRow,
} from "./live-controller.js";
import { isAfterCompactedGovernedProcessBaseline } from "./governed-process-baseline.js";

const token = "npr-owned-generation";
const pgid = 731_200;
const controllerRow: GovernedProcessLifetimeRow = {
  pid: 731_100, ppid: 1, pgid: 731_100, command: "controller", lifetime: "controller-birth", provenance: undefined,
};
const memberFields = { pid: pgid, ppid: 1, pgid, command: "child", lifetime: "child-birth" };
const member = (provenance = token): GovernedProcessLifetimeRow => ({ ...memberFields, provenance });
const ownership = (): Map<number, GovernedProcessGroupOwnership> => new Map([[pgid, {
  lifecycleId: 1, command: "child", leaderLifetime: "child-birth", provenance: token,
  memberLifetimes: new Map([[pgid, "child-birth"]]),
}]]);
const survivorOptions = () => ({
  rows: [controllerRow, member()], controllerPid: controllerRow.pid, lifecycleId: 1,
  ownedGroups: new Map<number, GovernedProcessGroupOwnership>(), knownDescendants: new Map<number, string>(),
});

// Exercise the actual private closures without exporting a test-only production API or copying
// their implementation. Both declarations are extracted by AST from the source under test;
// their two external dependencies are the real exported implementations, not decision stubs.
function descendantRecorder(): (lifecycle: object, rows: readonly GovernedProcessLifetimeRow[], ancestors: ReadonlySet<number>) => void {
  const source = ts.createSourceFile("live-controller.ts", readFileSync(new URL("./live-controller.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const declarations = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && ["couldBeBaselineProcess", "rememberGovernedCommandDescendants"].includes(node.name.text)) {
      if (declarations.has(node.name.text)) throw new Error(`Duplicate closure ${node.name.text}`);
      declarations.set(node.name.text, `const ${node.getText(source)};`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (declarations.size !== 2) throw new Error("Expected both production descendant closures");
  const code = ts.transpileModule([...declarations.values()].join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return new Function("governedSnapshotObservedController", "isAfterCompactedGovernedProcessBaseline",
    `${code}\nreturn rememberGovernedCommandDescendants;`)(
    governedSnapshotObservedController, isAfterCompactedGovernedProcessBaseline,
  );
}

const rememberDescendants = descendantRecorder();

describe("NPR governed process provenance ownership", () => {
  it("does not signal a group whose row only inherits matching provenance", () => {
    const row: GovernedProcessLifetimeRow = Object.assign(Object.create({ provenance: token }), memberFields);
    const owned = ownership();
    const signals: number[] = [];
    const target = signalRevalidatedOwnedGovernedProcessGroup({
      pgid, signal: "SIGTERM", ownedGroups: owned, readSnapshot: () => [row],
      controllerAncestorPids: () => new Set(), sendSignal: (pid) => { signals.push(pid); },
    });
    expect(signals).toEqual([]);
    expect(target).toBeUndefined();
    expect(owned.has(pgid)).toBe(true); // unreadable identity is discovery evidence, not signal authority
  });

  it("does not discard retained ownership because a row inherits contradictory provenance", () => {
    const row: GovernedProcessLifetimeRow = Object.assign(Object.create({ provenance: "unrelated-generation" }), memberFields);
    const owned = ownership();
    expect(reconcileOwnedGovernedProcessGroups([row], owned, new Set(), { retainUnobservable: true })).toEqual([]);
    expect(owned.has(pgid)).toBe(true);
  });

  it("does not invoke a row's inherited provenance getter", () => {
    let reads = 0;
    const row: GovernedProcessLifetimeRow = Object.assign(Object.create({ get provenance() { reads++; return token; } }), memberFields);
    expect(reconcileOwnedGovernedProcessGroups([row], ownership(), new Set())).toEqual([]);
    expect(reads).toBe(0);
  });

  it("still signals an own matching identity and discards an own contradiction", () => {
    const signals: number[] = [];
    expect(signalRevalidatedOwnedGovernedProcessGroup({
      pgid, signal: "SIGTERM", ownedGroups: ownership(), readSnapshot: () => [member()],
      controllerAncestorPids: () => new Set(), sendSignal: (pid) => { signals.push(pid); },
    })).toEqual(member());
    expect(signals).toEqual([-pgid]);
    const owned = ownership();
    expect(reconcileOwnedGovernedProcessGroups([member("unrelated-generation")], owned, new Set(), { retainUnobservable: true })).toEqual([]);
    expect(owned.has(pgid)).toBe(false);
  });

  it("does not prove a survivor alive from inherited options provenance", () => {
    const options = Object.assign(Object.create({ provenance: token }), survivorOptions());
    expect(governedCommandSurvivorEvidence(options)).toBe("exited");
  });

  it("does not confuse absent options provenance with an untagged controller row", () => {
    const options = Object.assign(Object.create(null), survivorOptions());
    expect(governedCommandSurvivorEvidence(options)).toBe("exited");
  });

  it("still proves a survivor alive from own options provenance", () => {
    expect(governedCommandSurvivorEvidence({ ...survivorOptions(), provenance: token })).toBe("alive");
  });

  it("does not remember a descendant from inherited lifecycle provenance", () => {
    const knownDescendants = new Map<number, string>();
    const lifecycle = Object.assign(Object.create({ provenance: token }), {
      knownDescendants, baselineProcessLifetimes: new Map<number, string>(), compactedBaseline: undefined,
    });
    rememberDescendants(lifecycle, [member()], new Set());
    expect([...knownDescendants]).toEqual([]);
  });

  it("still remembers a non-baseline descendant from own lifecycle provenance", () => {
    const knownDescendants = new Map<number, string>();
    const lifecycle = { provenance: token, knownDescendants, baselineProcessLifetimes: new Map<number, string>(), compactedBaseline: undefined };
    rememberDescendants(lifecycle, [member()], new Set());
    expect([...knownDescendants]).toEqual([[pgid, "child-birth"]]);
  });
});
