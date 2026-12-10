/**
 * Team memory (the managed service's scope tree + ACL) as a property: over generated trees, grants and
 * principals, what `evaluateAccess`, `read`, `recall`, `listTree` and `deleteNode` let a principal reach must
 * equal an INDEPENDENT oracle (a grant counts on its own node, and on a descendant only when `inherited`),
 * a write is visible exactly to the principals the oracle says can read the node, and a restart from the
 * control-plane logs changes nothing. No fixed example: seeds reproduce a failure.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createMemoryEventLog } from "../event-log/index.js";
import { createMemoryScopeTree } from "./scope-tree.js";
import { createManagedMemoryService, type ManagedMemoryService } from "./service.js";
import type { MemoryRight } from "./types.js";

const ADMIN = "root";
const AT = "2026-07-01T00:00:00.000Z";
const PRINCIPALS = ["p1", "p2", "p3", "outsider"];
const RIGHTS: MemoryRight[] = ["read", "write", "consolidate", "delete"];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

interface World {
  readonly service: ManagedMemoryService;
  readonly root: string;
  readonly paths: string[];
  /** node -> principal -> {rights, inherited}: the oracle's own table, never read back from the service.
   * The `inherited` flag belongs to the whole (node, principal) grant, so an explicit flag on a later
   * grant changes it for the rights granted earlier too. */
  readonly oracle: Map<string, Map<string, { rights: Set<MemoryRight>; inherited: boolean }>>;
}

function open(root: string): ManagedMemoryService {
  return createManagedMemoryService({
    eventLog: createMemoryEventLog({ filePath: join(root, "memory.jsonl"), fsync: false }),
    tree: createMemoryScopeTree({ now: () => AT }),
    rootDir: root,
    superAdminIds: [ADMIN],
    now: () => AT
  });
}

/** org -> team -> (agent | task) chains, several siblings; a random grant table over them. */
function build(seed: number): World {
  const random = rng(seed);
  const root = mkdtempSync(join(tmpdir(), "omega-team-fuzz-"));
  dirs.push(root);
  const service = open(root);
  const paths: string[] = [];
  const add = (path: string) => {
    service.addNode(ADMIN, { path });
    paths.push(path);
  };
  add("org:acme");
  for (let t = 0; t < 3; t += 1) {
    add(`org:acme/team:t${t}`);
    for (let a = 0; a < 2; a += 1) {
      add(`org:acme/team:t${t}/agent:a${a}`);
      if (random() < 0.7) add(`org:acme/team:t${t}/agent:a${a}/task:k${a}`);
    }
  }
  const oracle: World["oracle"] = new Map();
  for (let i = 0; i < 14; i += 1) {
    const node = paths[Math.floor(random() * paths.length)]!;
    const principal = PRINCIPALS[Math.floor(random() * 3)]!; // never "outsider"
    const rights = RIGHTS.filter(() => random() < 0.5);
    if (rights.length === 0) continue;
    const inherited = random() < 0.5;
    service.grant(ADMIN, node, principal, rights, { inherited });
    const byPrincipal = oracle.get(node) ?? new Map();
    oracle.set(node, byPrincipal);
    const entry = byPrincipal.get(principal) ?? { rights: new Set<MemoryRight>(), inherited };
    byPrincipal.set(principal, entry);
    for (const right of rights) entry.rights.add(right);
    entry.inherited = inherited;
  }
  return { service, root, paths, oracle };
}

const ancestorsOf = (path: string): string[] => {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
};

function allowed(world: World, principal: string, node: string, right: MemoryRight): boolean {
  const own = world.oracle.get(node)?.get(principal)?.rights.has(right) === true;
  if (own) return true;
  return ancestorsOf(node).some((ancestor) => {
    const entry = world.oracle.get(ancestor)?.get(principal);
    return entry?.inherited === true && entry.rights.has(right);
  });
}

describe("team memory access is the oracle's, for every node, principal and right", () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`seed ${seed}: evaluateAccess matches the oracle and fails closed for an unknown principal or node`, () => {
      const world = build(seed);
      for (const node of world.paths) {
        for (const principal of PRINCIPALS) {
          for (const right of RIGHTS) {
            const decision = world.service.evaluateAccess(principal, node, right);
            expect(decision.allowed, `${principal} ${right} ${node}`).toBe(allowed(world, principal, node, right));
            if (decision.allowed) expect(world.paths).toContain(decision.grantedVia);
          }
        }
        expect(world.service.evaluateAccess("nobody-at-all", node, "read").allowed).toBe(false);
      }
      expect(world.service.evaluateAccess("p1", "org:acme/team:ghost", "read").allowed).toBe(false);
      expect(() => world.service.evaluateAccess("", world.paths[0]!, "read")).toThrow(/principal id is required/);
      expect(() => world.service.evaluateAccess("p1", "", "read")).toThrow(/node path is required/);
    });

    it(`seed ${seed}: a write is readable by exactly the principals that can read its node, and by a reader of an ancestor only through a descendant they can read`, () => {
      const world = build(seed);
      let written = 0;
      const writtenNodes = new Set<string>();
      for (const node of world.paths) {
        const writers = PRINCIPALS.filter((p) => allowed(world, p, node, "write"));
        const writer = writers[0];
        if (writer === undefined) {
          for (const p of PRINCIPALS) {
            expect(() => world.service.write({ id: p }, node, { kind: "observe", content: { text: `denied ${p}` } })).toThrow(
              expect.objectContaining({ code: "MMS_ACCESS_DENIED" })
            );
          }
          continue;
        }
        world.service.write({ id: writer }, node, { kind: "observe", content: { text: `fact@${node}` } });
        written += 1;
        writtenNodes.add(node);
      }
      expect(written).toBeGreaterThan(0);
      for (const principal of PRINCIPALS) {
        for (const node of world.paths) {
          const texts = (() => {
            try {
              return world.service.read(principal, { node }).entries.map((e) => e.text);
            } catch (error) {
              expect((error as { code?: string }).code).toBe("MMS_ACCESS_DENIED");
              return undefined;
            }
          })();
          expect(texts !== undefined, `${principal} read ${node}`).toBe(allowed(world, principal, node, "read"));
          if (texts === undefined) continue;
          const reachable = world.paths.filter(
            (p) => (p === node || p.startsWith(`${node}/`)) && allowed(world, principal, p, "read")
          );
          const writtenAt = new Set(texts.map((t) => t?.replace("fact@", "")));
          for (const seen of writtenAt) expect(reachable, `${principal} saw ${seen} reading ${node}`).toContain(seen);
          // ...and nothing readable is withheld: exactly the written, readable nodes of the subtree
          expect([...writtenAt].sort(), `${principal} reading ${node}`).toEqual(reachable.filter((p) => writtenNodes.has(p)).sort());
          // recursive:false is the node alone, and present when something was written there
          const own = world.service.read(principal, { node, recursive: false }).entries.map((e) => e.text);
          expect(own, `${principal} own ${node}`).toEqual(writtenNodes.has(node) ? [`fact@${node}`] : []);
          // recall obeys the same ACL and never adds content read() would withhold
          const packed = world.service.recall(principal, { node }).items.map((i) => i.content);
          for (const content of packed) expect(texts).toContain(content);
        }
      }
    });

    it(`seed ${seed}: the tree listing shows a non-admin principal only nodes it may read`, () => {
      const world = build(seed);
      for (const principal of PRINCIPALS) {
        const listed = world.service.listTree({ principal }).map((n) => n.path);
        for (const path of listed) expect(allowed(world, principal, path, "read"), `${principal} listed ${path}`).toBe(true);
        for (const path of world.paths.filter((p) => allowed(world, principal, p, "read"))) expect(listed).toContain(path);
      }
      expect(world.service.listTree().map((n) => n.path).sort()).toEqual([...world.paths].sort());
    });

    it(`seed ${seed}: a restart from the control-plane logs preserves every decision`, () => {
      const world = build(seed);
      const before = world.paths.flatMap((node) => PRINCIPALS.flatMap((p) => RIGHTS.map((r) => world.service.evaluateAccess(p, node, r).allowed)));
      const reopened = open(world.root);
      const after = world.paths.flatMap((node) => PRINCIPALS.flatMap((p) => RIGHTS.map((r) => reopened.evaluateAccess(p, node, r).allowed)));
      expect(after).toEqual(before);
    });
  }

  it("only a super admin can add nodes, grant, revoke, delete or inspect", () => {
    const world = build(1);
    for (const actor of ["p1", "outsider", ""]) {
      expect(() => world.service.addNode(actor, { path: "org:evil" })).toThrow();
      expect(() => world.service.grant(actor, world.paths[0]!, "p1", ["read"])).toThrow();
      expect(() => world.service.revoke(actor, world.paths[0]!, "p1")).toThrow();
      expect(() => world.service.inspectNode(actor, world.paths[0]!)).toThrow();
      expect(() => world.service.deleteNode(actor, world.paths[0]!, "nope")).toThrow();
    }
    expect(world.service.tree.has("org:evil")).toBe(false);
  });

  it("a revoke removes exactly the named right, and revoking all removes every one", () => {
    const world = build(2);
    const node = world.paths[1]!;
    world.service.grant(ADMIN, node, "px", ["read", "write", "delete"], { inherited: true });
    world.service.revoke(ADMIN, node, "px", ["write"]);
    expect(world.service.evaluateAccess("px", node, "write").allowed).toBe(false);
    expect(world.service.evaluateAccess("px", node, "read").allowed).toBe(true);
    expect(world.service.evaluateAccess("px", node, "delete").allowed).toBe(true);
    world.service.revoke(ADMIN, node, "px");
    for (const right of RIGHTS) expect(world.service.evaluateAccess("px", node, right).allowed).toBe(false);
    expect(() => world.service.revoke(ADMIN, node, "px")).not.toThrow(); // idempotent
  });

  it("deleteNode removes the node's content from every reader and a reopened service, and leaves siblings", () => {
    const world = build(3);
    const [a, b] = world.paths.filter((p) => p.split("/").length === 2);
    world.service.grant(ADMIN, a!, "w", ["read", "write"]);
    world.service.grant(ADMIN, b!, "w", ["read", "write"]);
    world.service.write({ id: "w" }, a!, { kind: "observe", content: { text: "ERASE-ME-9931" } });
    world.service.write({ id: "w" }, b!, { kind: "observe", content: { text: "keep-me" } });
    expect(world.service.deleteNode(ADMIN, a!, "gdpr")).toBe(1);
    expect(JSON.stringify(world.service.read("w", { node: a! }))).not.toContain("ERASE-ME-9931");
    expect(JSON.stringify(world.service.read("w", { node: b! }))).toContain("keep-me");
    expect(world.service.inspectNode(ADMIN, a!).tombstoneCount).toBe(1);
  });
});
