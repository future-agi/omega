import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore, InMemoryMemoryStore, MemorySnapshotBundleStore, type MemoryConnector } from "@omega/memory/stores";
import { SqliteMemoryStore } from "./sqlite.js";

/**
 * EVERY FIELD ON `MemoryConnectorCapabilities` MUST BE WITNESSED BY SOMETHING OTHER THAN ITSELF.
 *
 * This is the sibling of `memory-retrieval-policy-reachability.test.ts`, and it exists because the
 * same disease turned up on the other side of the connector. That file guards an INPUT: a caller sets
 * `retrieval.foo`, and if no code reads it the caller is silently ignored. This file guards an
 * OUTPUT: a store publishes `capabilities.foo`, and if nothing can check it the store is silently
 * believed.
 *
 * ## What was actually found, and it is worse than one flag
 *
 * `vectorSearch` was the flag this programme went looking for: declared on the interface, hard-coded
 * `false` in all four `describe()` bodies, read by no code path anywhere in the repository. Fixing it
 * required knowing whether the rest of the interface was any better. It is not:
 *
 *   field                  occurrences outside tests    what they are
 *   -------------------    -------------------------    -------------------------------------------
 *   keywordSearch          5                            1 declaration + 4 hard-coded literals
 *   entityLinking          5                            1 declaration + 4 hard-coded literals
 *   relationGraph          5                            1 declaration + 4 hard-coded literals
 *   sharedBlocks           5                            1 declaration + 4 hard-coded literals
 *   operationLog           5                            1 declaration + 4 hard-coded literals
 *   versionedSnapshots     5                            1 declaration + 4 hard-coded literals
 *   restorableSnapshots    5                            1 declaration + 4 hard-coded literals
 *   transactions           5                            1 declaration + 4 hard-coded literals
 *
 * NINE of the ten fields are declared and read by nothing. `vectorSearch` is the tenth, and it has a
 * reader only because this lane wrote one. So the honest description of the starting state is not "a
 * dead flag" but "a dead interface with one flag now alive", and this file's job is to stop the
 * eleventh field being added the same way.
 *
 * ## Why "must have a reader" is the WRONG rule for an output, and what replaces it
 *
 * Requiring an in-repo consumer for a published descriptor would be cargo-culted from the input case
 * and would be satisfied by writing a consumer that exists to satisfy it — theatre, and worse than a
 * waiver because it looks like progress. The descriptor's legitimate readers are outside this
 * process: an SDK caller, the console, an operator choosing where to deploy memory.
 *
 * For an output, the defect is not "unread" but **"unfalsifiable"**: a boolean whose only evidence is
 * itself. So the rule here is that every field must carry a WITNESS, and the file checks it:
 *
 *   1. a SURFACE — a method on the connector that must exist on every store declaring the flag
 *      `true`. This is what makes the claim checkable at runtime, over the real shipped connectors,
 *      rather than by reading four `describe()` bodies and believing them; and/or
 *   2. a READER — a named source file that genuinely consumes the flag, verified to still do so; and
 *   3. where a field has neither, a REASON, plus an explicit statement of whether the field VARIES
 *      between connectors — which the test checks against the connectors themselves. A field that is
 *      constant across every store is inert but harmless; the moment it starts varying, somebody is
 *      expected to act on the difference, and if nothing does, that is the defect. Making a constant
 *      field vary therefore turns this test red and forces the question to be answered.
 *
 * A new field added to `MemoryConnectorCapabilities` with no registry entry fails test 1. That is the
 * mechanism this programme keeps discovering it needs, and it replaces a person happening to notice.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

interface CapabilityWitness {
  readonly field: string;
  /** A connector method that MUST exist wherever the flag is `true`. `null` when none can witness it. */
  readonly surface: string | null;
  /** A source file that reads the flag, verified below. `null` when nothing in this repo consumes it. */
  readonly reader: string | null;
  /** Does the flag differ between the shipped connectors? Checked against them, not trusted. */
  readonly varies: boolean;
  /** Required when `reader` is null. Must justify, not restate. */
  readonly reason: string;
}

/**
 * THE REGISTRY. One entry per field on `MemoryConnectorCapabilities`; a field without one fails.
 *
 * The `reason` on each unread entry is the same argument applied to a different field, and it is
 * written out per field rather than shared so that deleting a field deletes its justification with
 * it, and so that a reason which stops being true stands alone where it can be seen to be wrong.
 */
const CAPABILITY_WITNESSES: readonly CapabilityWitness[] = [
  {
    field: "backend",
    surface: null,
    reader: null,
    varies: true,
    reason:
      "Not a boolean: it names which of the MemoryConnectorBackend family a store is, and test 5 " +
      "checks every shipped connector's value against that union rather than against a method. Its " +
      "witness is the union itself — a store cannot claim a backend the type does not define, and a " +
      "backend added to the union with no store behind it is visible as an unused member."
  },
  {
    field: "keywordSearch",
    surface: "search",
    reader: null,
    varies: false,
    reason:
      "Witnessed by `search`, which every connector implements, so the flag is constant true and " +
      "cannot currently lie. It is published for a caller outside this process deciding whether a " +
      "backend can answer a text query at all; this repository never branches on it because it only " +
      "ever holds stores for which it is true. Test 2 catches the first store that declares it " +
      "without the method."
  },
  {
    field: "vectorSearch",
    surface: "vectorSearch",
    reader: "memory-vector-capability.ts",
    varies: true,
    reason:
      "Has both witnesses: the `vectorSearch` method, and `memoryConnectorServesVectorSearch`, which " +
      "refuses to believe the flag unless a method backs it. This is the field the rule was written for."
  },
  {
    field: "entityLinking",
    surface: "createLink",
    reader: null,
    varies: false,
    reason:
      "Witnessed by `createLink`. Constant true across every shipped connector, so no caller can be " +
      "misled by it today; it exists so a future connector over a store with no link table can " +
      "decline, and test 2 is what will hold that connector to the claim it makes."
  },
  {
    field: "relationGraph",
    surface: "listLinks",
    reader: null,
    varies: false,
    reason:
      "Witnessed by `listLinks`, the read side of the relation projection — the surface a caller " +
      "needs in order to use a relation graph at all. Constant true, published for backend selection " +
      "outside this process, and checked against the method on every connector that declares it."
  },
  {
    field: "sharedBlocks",
    surface: "listBlocks",
    reader: null,
    varies: false,
    reason:
      "Witnessed by `listBlocks`. Constant true. The read surface is deliberately the witness rather " +
      "than `createBlock`, because the read-only snapshot connector declares the capability and " +
      "serves reads while refusing writes — witnessing on the write method would make a truthful " +
      "descriptor fail."
  },
  {
    field: "operationLog",
    surface: "listOperations",
    reader: null,
    varies: false,
    reason:
      "Witnessed by `listOperations`. Constant true across the shipped connectors, and the flag is " +
      "the thing a compliance caller reads before promising an audit trail, which is a decision made " +
      "outside this process by someone choosing a deployment."
  },
  {
    field: "versionedSnapshots",
    surface: "snapshot",
    reader: null,
    varies: false,
    reason:
      "Witnessed by `snapshot`. Constant true. Paired with restorableSnapshots below, which is the " +
      "half that actually varies, and the pair is what a caller reads to tell a store that can " +
      "record a version from one that can also put it back."
  },
  {
    field: "restorableSnapshots",
    surface: "restoreSnapshot",
    reader: null,
    varies: true,
    reason:
      "Witnessed by `restoreSnapshot` on every connector that declares it true. It VARIES — the " +
      "read-only snapshot-bundle connector declares false — and the surface check is asymmetric on " +
      "purpose: that connector still exposes the method and answers by throwing, so method presence " +
      "can confirm a true claim but can never confirm a false one. A false claim is a store " +
      "declining to be trusted, which needs no gate; a false claim that is wrong costs a caller " +
      "nothing but a fallback."
  },
  {
    field: "transactions",
    surface: null,
    reader: null,
    varies: true,
    reason:
      "THE ONE FIELD THIS FILE CANNOT CHECK, recorded so the count of unwitnessed fields is one " +
      "rather than unknown. Atomicity is a property of how a mutation EXECUTES, not of any method " +
      "existing — sqlite declares true because its writes run inside a transaction, the other three " +
      "declare false because theirs do not, and no signature distinguishes the two. A surface check " +
      "here would be a check in name only. It varies, nothing reads it, and the honest position is " +
      "that a caller who needs the guarantee must test the store, not the descriptor."
  }
];

/* --------------------------------------------------------------------------- shipped connectors */

const temporaries: string[] = [];
afterAll(() => {
  for (const dir of temporaries) rmSync(dir, { recursive: true, force: true });
});

/**
 * The connector CLASSES the arms below construct. Kept beside the constructions and checked against
 * the tree by test 7, so adding a fifth connector without sweeping it fails rather than passes.
 */
const SWEPT_CONNECTOR_CLASSES = ["InMemoryMemoryStore", "FileMemoryStore", "SqliteMemoryStore", "MemorySnapshotBundleStore"] as const;

async function shippedConnectors(): Promise<ReadonlyArray<{ name: string; connector: MemoryConnector }>> {
  const dir = mkdtempSync(join(tmpdir(), "omega-capability-gate-"));
  temporaries.push(dir);
  const seed = new InMemoryMemoryStore({});
  await seed.put({
    scope: "agent",
    agentId: "agent-a",
    content: "a record so the exported bundle is not empty",
    tags: [],
    importance: 0.5
  } as never);
  return [
    { name: "InMemoryMemoryStore", connector: new InMemoryMemoryStore({}) },
    {
      name: "InMemoryMemoryStore(vectorSource)",
      connector: new InMemoryMemoryStore({ vectorSource: { vectorSearch: () => undefined } })
    },
    { name: "FileMemoryStore", connector: new FileMemoryStore(join(dir, "memory.json"), {}) },
    {
      name: "FileMemoryStore(vectorSource)",
      connector: new FileMemoryStore(join(dir, "memory-vec.json"), { vectorSource: { vectorSearch: () => undefined } })
    },
    { name: "SqliteMemoryStore", connector: await SqliteMemoryStore.open(join(dir, "memory.db")) },
    { name: "MemorySnapshotBundleStore", connector: new MemorySnapshotBundleStore(await seed.exportSnapshot()) }
  ];
}

/* ------------------------------------------------------------------------------ static parsing */

// The store layer moved to `@omega/memory` (phase B of the package extraction); the sources this
// gate reads live there now. `sqlite.ts` stayed in core.
const PACKAGE_SRC = join(HERE, "..", "..", "memory", "src");
const MOVED_TO_PACKAGE: Readonly<Record<string, string>> = {
  "memory.ts": "stores/memory.ts",
  "memory-vector-capability.ts": "memory-vector-capability.ts"
};

function source(file: string): string {
  const moved = MOVED_TO_PACKAGE[file];
  return readFileSync(join(moved === undefined ? HERE : PACKAGE_SRC, moved ?? file), "utf8");
}

function capabilityFields(): string[] {
  const text = source("memory.ts");
  const start = text.indexOf("interface MemoryConnectorCapabilities");
  expect(start, "MemoryConnectorCapabilities must exist in memory.ts").toBeGreaterThan(-1);
  const body = text.slice(start, text.indexOf("\n}", start));
  const fields = [...body.matchAll(/^\s*readonly\s+([A-Za-z][A-Za-z0-9]*)\??:/gm)].map((m) => m[1]!);
  // Vacuity guard. Every static check of this shape dies the same way: the regex drifts, matches
  // nothing, and the test passes by asserting that the empty set is empty.
  expect(fields.length, "the field regex has drifted — this test would pass vacuously").toBeGreaterThan(8);
  return fields;
}

function declaredBackends(): string[] {
  const text = source("memory.ts");
  const start = text.indexOf("export type MemoryConnectorBackend");
  expect(start, "MemoryConnectorBackend must exist in memory.ts").toBeGreaterThan(-1);
  const body = text.slice(start, text.indexOf(";", start));
  const members = [...body.matchAll(/"([a-z]+)"/g)].map((m) => m[1]!);
  expect(members.length, "the backend union regex has drifted").toBeGreaterThan(3);
  return members;
}

/* ------------------------------------------------------------------------------------- the gate */

describe("MemoryConnectorCapabilities reachability", () => {
  it("1. every declared field has a witness entry, and every entry names a live field", () => {
    const fields = capabilityFields();
    const registered = new Set(CAPABILITY_WITNESSES.map((entry) => entry.field));

    const unregistered = fields.filter((field) => !registered.has(field));
    expect(
      unregistered,
      `These MemoryConnectorCapabilities fields are declared with no witness, so a store can assert ` +
        `them and no caller can ever check. Give each a surface, a reader, or an entry in ` +
        `CAPABILITY_WITNESSES with a reason that is not "not wired yet".`
    ).toEqual([]);

    const live = new Set(fields);
    for (const entry of CAPABILITY_WITNESSES) {
      expect(live, `witness for a field that no longer exists: ${entry.field}`).toContain(entry.field);
    }
  });

  it("2. every connector declaring a capability TRUE exposes the surface that witnesses it", async () => {
    const connectors = await shippedConnectors();
    const failures: string[] = [];
    for (const { name, connector } of connectors) {
      const capabilities = connector.describe().capabilities as unknown as Record<string, unknown>;
      for (const entry of CAPABILITY_WITNESSES) {
        if (entry.surface === null || capabilities[entry.field] !== true) continue;
        if (typeof (connector as unknown as Record<string, unknown>)[entry.surface] !== "function") {
          failures.push(`${name} declares ${entry.field}: true but has no ${entry.surface}()`);
        }
      }
    }
    expect(failures, "a descriptor is advertising something the connector cannot do").toEqual([]);
  });

  it("3. a reader named by a witness really does read the flag", () => {
    for (const entry of CAPABILITY_WITNESSES) {
      if (entry.reader === null) continue;
      const text = source(entry.reader);
      const reads = new RegExp(`capabilities\\s*\\.\\s*${entry.field}\\b`);
      expect(
        reads.test(text),
        `${entry.reader} is named as the reader of ${entry.field} but no longer reads it — the ` +
          `witness has rotted and the flag is decoration again`
      ).toBe(true);
    }
  });

  it("4. an unread field's reason justifies rather than restates", () => {
    for (const entry of CAPABILITY_WITNESSES) {
      if (entry.reader !== null) continue;
      expect(entry.reason.length, `${entry.field} needs a real reason`).toBeGreaterThan(60);
      expect(
        /not wired|todo|later|yet\b|soon|for now/i.test(entry.reason),
        `"${entry.reason}" restates the defect instead of justifying it`
      ).toBe(false);
    }
  });

  it("5. the declared `varies` matches what the shipped connectors actually do", async () => {
    const connectors = await shippedConnectors();
    const disagreements: string[] = [];
    for (const entry of CAPABILITY_WITNESSES) {
      const values = new Set(
        connectors.map(({ connector }) => (connector.describe().capabilities as unknown as Record<string, unknown>)[entry.field])
      );
      const varies = values.size > 1;
      if (varies !== entry.varies) {
        disagreements.push(
          `${entry.field}: registry says varies=${entry.varies}, connectors say varies=${varies} ` +
            `(values: ${[...values].map(String).join(", ")})`
        );
      }
    }
    expect(
      disagreements,
      `A capability that starts varying between backends is one a caller is expected to act on. If ` +
        `nothing reads it, that is the defect this file exists to surface — wire a reader or update ` +
        `the witness and say why the difference is nobody's business.`
    ).toEqual([]);
  });

  it("6. every connector's declared backend is a member of the MemoryConnectorBackend union", async () => {
    const allowed = new Set(declaredBackends());
    for (const { name, connector } of await shippedConnectors()) {
      expect(allowed, `${name} declares a backend outside the union`).toContain(connector.describe().capabilities.backend);
    }
  });

  it("7. every connector in the tree is actually swept — the enumeration cannot silently fall behind", () => {
    // Tests 2, 5 and 6 run over a HAND-WRITTEN list, because the four connectors are constructed
    // four different ways (a path, a bundle, an async `open`, nothing) and no factory can guess them.
    // A hand-written list is a list that goes stale, and a gate that silently stops covering a new
    // backend is worse than no gate: it reports a green over a connector it never looked at. So the
    // list is checked against the tree.
    //
    // The scan is for `implements MemoryConnector` specifically, which is the interface that carries
    // `describe()`. A store that implements only `MemoryStore` has no descriptor and nothing to
    // advertise — `PgVectorMemoryStore` is exactly that shape at the time of writing, and it is
    // correctly out of scope here rather than waived into it.
    const classes = new Set<string>();
    for (const file of ["memory.ts", "sqlite.ts"]) {
      for (const m of source(file).matchAll(/export class (\w+) implements MemoryConnector\b/g)) {
        classes.add(m[1]!);
      }
    }
    expect(classes.size, "the implements-scan found nothing — the regex has drifted").toBeGreaterThan(3);
    const swept = new Set(SWEPT_CONNECTOR_CLASSES);
    expect(
      [...classes].filter((name) => !swept.has(name)),
      `These classes implement MemoryConnector but no arm of this gate constructs them, so their ` +
        `capability descriptors are never checked against their surfaces. Add them to ` +
        `shippedConnectors() and to SWEPT_CONNECTOR_CLASSES.`
    ).toEqual([]);
  });

  it("8. FALSIFIER: the field parser sees the real interface, not an empty set", () => {
    // Tests 1 and 5 are set comparisons, and a set comparison over nothing is green. Name the
    // fields this file was written against so a silent parse failure cannot masquerade as a pass.
    const fields = capabilityFields();
    for (const expected of ["backend", "vectorSearch", "transactions", "restorableSnapshots"]) {
      expect(fields, `capabilityFields() lost ${expected} — the parser has drifted`).toContain(expected);
    }
    expect(fields.length).toBe(CAPABILITY_WITNESSES.length);
  });
});
