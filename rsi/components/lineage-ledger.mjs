/**
 * lineage-ledger.mjs — ORGAN: lineage-memory (the succession organ).
 * =================================================================================================
 * GROUNDING HEADER
 * -------------------------------------------------------------------------------------------------
 * GROUNDING (distributed systems / version control):
 *   Knowledge is acquired BY an unbroken chain of succession, not re-derived each generation (the
 *   anti-context-fragmentation principle). A broken link is the exact failure mode verify() defends
 *   against. The succession encodes the three properties the math formalizes — exactly a Merkle DAG
 *   (Merkle 1987) / a git commit-history:
 *     (1) UNALTERED TRANSMISSION (append-only + tamper-evidence, hash-chained),
 *     (2) BRANCHING + MERGING (the DAG with two-parent recombination nodes),
 *     (3) COMPOUNDING ACROSS generations — each version builds on and is ATTRIBUTED to its
 *         predecessors (the later generation inherits all prior state; credit is assigned).
 *
 * FORMAL LAW (the theorems — soundness is structural, NOT prompt-luck):
 *   (A) INTEGRITY — hash-linked tamper-evidence. Each entry/node n stores
 *         h(n) = H(content(n) · prevOrParentHashes(n)).  THEOREM (conditional on H being
 *       collision-resistant): any post-hoc edit to content or any re-pointing of a parent edge
 *       changes h(n) and every descendant's hash up to the head; forging an undetectable
 *       alternative history reduces to finding an H-collision. verify() is one O(V+E) recompute
 *       pass returning the exact tampered set.
 *         GUARANTEE IS CONDITIONAL ON H: default = SHA-256 (node:crypto) ⇒ ADVERSARIAL
 *       tamper-evidence. Inject FNV-1a ⇒ fast, accidental-corruption detection only. Stating that
 *       conditionally is the rigor.
 *   (B) CAUSAL ORDER — Lamport's happened-before partial order: n ≺ m iff n is a transitive
 *       ancestor of m. genesis = 0 parents, mutation = 1, recombination = 2, merge-n = ≥2 (a JOIN /
 *       least-upper-bound). Cycles forbidden (referencing an unknown/future parent throws). A
 *       topological sort yields a deterministic replay/credit order. This is what makes a
 *       multi-machine, MERGEABLE history well-defined rather than a single brittle chain — and why
 *       "two concurrent appends both survive": each branch keeps its own append-chain, then a
 *       2-parent commitGeneration JOINS both heads; both branches are ancestors of the merge node
 *       and verify() still passes.
 *   (C) CREDIT + COMPOUNDING — Shapley value (1953): the UNIQUE allocation satisfying efficiency,
 *       symmetry, dummy and additivity. Over the coalition = ancestor set of the head, it assigns
 *       each ancestor its average marginal contribution to head fitness — deterministic, fair credit
 *       (the model never adjudicates its own credit). Cumulative-advantage dynamics (Yule 1925 /
 *       Pólya 1923) are the law by which productive lineages compound (heavy-tailed sizes); selection
 *       reads lineage statistics off this structure.
 *
 *   KEY GUARANTEE (ties to the org's anti-Goodhart law): integrity, order and credit are COMPUTED,
 *   never adjudicated by a model — no organ writes its own provenance record's success criterion
 *   (the niche-construction firewall). The LLM's fallibility is confined to the opaque `content` /
 *   `summary` blob, which the verify/credit machinery never trusts for structure.
 *
 * KEY PAPERS:
 *   - Merkle, R. C. (1979/1987), hash trees — compact verifiable integrity via a single root hash;
 *     the tamper-evidence primitive the hash-DAG generalizes.
 *   - Haber, S. & Stornetta, W. S. (1991), "How to Time-Stamp a Digital Document", J. Cryptology
 *     3(2):99–111 — hash-linking records into a chain nothing can be inserted/deleted/back-dated
 *     into; the canonical tamper-evident append-only log.
 *   - Shapley, L. S. (1953), "A Value for n-Person Games", Contributions to the Theory of Games II —
 *     the unique axiomatic fair credit-assignment over a coalition (basis for modern SHAP).
 *   - (order) Lamport, L. (1978), "Time, Clocks, and the Ordering of Events in a Distributed System",
 *     CACM 21(7) — happened-before partial order over a mergeable lineage across generations.
 *   - (compounding) Yule (1925) / Eggenberger–Pólya (1923) — cumulative-advantage branching: the law
 *     by which good lineages get richer across generations.
 *
 * DETERMINISTIC CORE: the ENTIRE module. Hashing, verify, seq/logical-clock assignment, ancestor /
 *   topological / merge queries, and Shapley credit are pure functions of inputs — byte-reproducible,
 *   no wall-clock, no RNG (exact Shapley over all permutations for small lineages). There is NO model
 *   in the decision loop and NO prompt: the "thin prompt for actuation" clause is permission, not a
 *   requirement — here the model only ever authors the opaque `content`/`summary` payload that this
 *   module treats as a blob, so the right amount of prompt is none.
 *
 * Extracted/unified from: examples/omega-tb-bridge.mjs SocietyLedger (append, hardened with a hash)
 *   + packages/core dist createLineageDag (Merkle-style DAG, 2-parent joins). Adds: entry-level
 *   hash-chain, SHA-256 default, fail-closed verify-on-load, and Shapley credit.
 *
 * Pure module — importable by the org, the bridge, and any society. NO benchmark/bridge glue.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const SCHEMA_VERSION = 2;
const ENTRY_KINDS = ["finding", "result", "decision", "failure", "artifact", "question"];

/** Default hash: SHA-256 (adversarial tamper-evidence). Injectable. */
function sha256(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Fast, NON-cryptographic FNV-1a — accidental-corruption detection only. Exported for callers who
 *  knowingly trade the adversarial guarantee for speed (the documented conditional). */
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function kindOf(parentCount) {
  if (parentCount === 0) return "genesis";
  if (parentCount === 1) return "mutation";
  if (parentCount === 2) return "recombination";
  return "merge-n";
}

/**
 * Construct a lineage ledger.
 * @param {string|undefined} path  Optional persistence path. If a path is given AND it already
 *   exists, the ledger is loaded from it and verify() runs FIRST — a tampered inheritance is
 *   rejected fail-closed (a broken succession is not silently inherited).
 * @param {{hash?: (s:string)=>string}} [opts]  Inject a hash fn (default SHA-256).
 * @returns the deterministic interface { append, commitGeneration, verify, ancestors, credit,
 *   serialize, ...helpers }.
 */
export function lineageLedger(path, opts = {}) {
  const hash = opts.hash ?? sha256;

  // ---- Layer 1: intra-run append-only hash-CHAIN (one society's working memory) ----
  // entries[] is a linear chain: each entry binds to the previous entry's hash. Mutating any entry's
  // content (or seq/kind/author) breaks its hash and every later entry's hash.
  let entries = [];
  let nextSeq = 0;

  // ---- Layer 2: inter-generation hash-DAG (lineage across runs/teams/machines) ----
  // nodes seal a run's ledger into ONE lineage node; parents = the lineage(s) it descends from.
  const nodeOrder = [];
  const nodeById = new Map();

  const entryContentString = (e) =>
    JSON.stringify({ id: e.id, seq: e.seq, author: e.author, kind: e.kind, content: e.content, refs: e.refs ?? null });
  const entryHashOf = (e, prevHash) => hash(`${entryContentString(e)}|${prevHash ?? ""}`);

  const nodeContentString = (n) =>
    JSON.stringify({ id: n.id, parents: [...n.parents], fitness: n.fitness, summary: n.summary ?? null, ledgerRoot: n.ledgerRoot ?? null, meta: n.meta ?? null });
  const nodeHashOf = (n, parentHashes) => hash(`${nodeContentString(n)}|${[...parentHashes].sort().join(",")}`);

  /** Root hash of the current intra-run entry chain (the hash sealed into a lineage node). */
  function ledgerRoot() {
    return entries.length === 0 ? hash("∅") : entries[entries.length - 1].hash;
  }

  // -------------------------------------------------------------------------------------------------
  // INTERFACE
  // -------------------------------------------------------------------------------------------------

  /** A member posts a finding/result/decision/failure/artifact/question to the shared run memory.
   *  Append-only; returns the stored, hash-linked entry. */
  function append(input) {
    const author = String(input.author ?? "").trim();
    const content = String(input.content ?? "").trim();
    if (author === "") throw new Error("lineageLedger.append: author is required");
    if (content === "") throw new Error("lineageLedger.append: content is required");
    if (!ENTRY_KINDS.includes(input.kind)) throw new Error(`lineageLedger.append: invalid kind '${input.kind}'`);
    const seq = nextSeq++;
    const prevHash = entries.length === 0 ? null : entries[entries.length - 1].hash;
    const base = {
      id: `e${seq}`,
      seq,
      author,
      kind: input.kind,
      content,
      ...(input.refs && input.refs.length ? { refs: [...input.refs] } : {}),
    };
    const entry = { ...base, prevHash, hash: entryHashOf(base, prevHash) };
    entries.push(entry);
    return entry;
  }

  /** Seal the current (or a supplied) run's ledger into ONE lineage node.
   *  parents = the lineage(s) this descends from: 0 = genesis, 1 = mutation, 2 = recombination,
   *  ≥2 = n-way merge (the JOIN that makes concurrent branches "both survive"). */
  function commitGeneration(input) {
    const id = String(input.id ?? `g${nodeOrder.length}`);
    if (nodeById.has(id)) throw new Error(`lineageLedger.commitGeneration: duplicate node id '${id}'`);
    const parents = [...(input.parents ?? [])];
    const parentHashes = [];
    for (const pid of parents) {
      const parent = nodeById.get(pid);
      if (parent === undefined) throw new Error(`lineageLedger.commitGeneration: node '${id}' references unknown parent '${pid}'`);
      parentHashes.push(parent.hash);
    }
    const base = {
      id,
      parents,
      fitness: Number(input.fitness ?? 0),
      summary: input.summary ?? null,
      ledgerRoot: input.ledgerRoot ?? ledgerRoot(),
      meta: input.meta ?? null,
      kind: kindOf(parents.length),
    };
    const node = { ...base, hash: nodeHashOf(base, parentHashes) };
    nodeOrder.push(node);
    nodeById.set(id, node);
    return node;
  }

  /** Recompute every hash (entry chain AND lineage DAG) from current content; report mismatches.
   *  Sound under collision-resistant H. Returns { ok, tampered: string[] } (ids). */
  function verify() {
    const tampered = [];
    // Entry chain: each entry must bind to the actual previous entry's stored hash.
    let prevHash = null;
    for (const e of entries) {
      if (e.prevHash !== (prevHash ?? null) || entryHashOf(e, prevHash) !== e.hash) tampered.push(e.id);
      prevHash = e.hash;
    }
    // Lineage DAG: each node's hash must match its content + its parents' current hashes.
    for (const n of nodeOrder) {
      const parentHashes = n.parents.map((pid) => nodeById.get(pid)?.hash ?? "<missing>");
      if (nodeHashOf(n, parentHashes) !== n.hash) tampered.push(n.id);
    }
    return { ok: tampered.length === 0, tampered };
  }

  /** Transitive ancestors of a lineage node, topologically ordered (Lamport happened-before):
   *  an ancestor always precedes its descendants in the returned array. */
  function ancestors(id) {
    const start = nodeById.get(id);
    if (start === undefined) return [];
    const collected = new Set();
    const stack = [...start.parents];
    while (stack.length > 0) {
      const pid = stack.pop();
      if (collected.has(pid)) continue;
      const p = nodeById.get(pid);
      if (p === undefined) continue;
      collected.add(pid);
      stack.push(...p.parents);
    }
    // Topo order over the collected set: a node comes after all of its parents that are in the set.
    const inSet = (x) => collected.has(x);
    const out = [];
    const placed = new Set();
    let progress = true;
    while (placed.size < collected.size && progress) {
      progress = false;
      for (const nid of collected) {
        if (placed.has(nid)) continue;
        const n = nodeById.get(nid);
        if (n.parents.filter(inSet).every((pp) => placed.has(pp))) {
          out.push(n);
          placed.add(nid);
          progress = true;
        }
      }
    }
    return out;
  }

  /** The recombination/merge nodes (≥2 parents) — the JOINs in the lineage DAG. */
  function mergeNodes() {
    return nodeOrder.filter((n) => n.parents.length >= 2);
  }

  /**
   * Shapley credit (Shapley 1953): for the coalition N = ancestors(headId) ∪ {head}, assign each
   * member its average marginal contribution to the head's fitness — the UNIQUE allocation satisfying
   * efficiency, symmetry, dummy and additivity.
   *
   * CHARACTERISTIC FUNCTION v(S) (the explicit choice the math requires — documented, deterministic):
   *   v(S) = max fitness among nodes that are "REACHABLE within S", where a node is reachable iff it
   *   is in S AND all of its in-coalition parents are reachable (a genesis/leaf with no in-coalition
   *   parents is reachable on its own). Intuition: a contribution can only count toward final fitness
   *   if the lineage that produced it is actually present — you cannot credit a descendant whose
   *   ancestors were removed. v(∅) = 0; v(N) = max fitness in the closure (= head fitness under a
   *   keep-best RSI regime where the head is always the fittest node; under a non-keep-best regime an
   *   ancestor may outrank the head, then v(N) = that ancestor's peak — shares always sum to v(N)).
   *
   * EXACT over all |N|! permutations for small lineages (|N| ≤ 8). For larger lineages, callers
   * should use seeded Monte-Carlo Shapley (still deterministic) — this implementation keeps the exact
   * form so the axioms are provable, and throws above the exact bound rather than silently changing
   * method.
   *
   * @returns Map<nodeId, share>  (shares are signed marginal contributions; sum = v(N) − v(∅)).
   */
  function credit(headId) {
    const head = nodeById.get(headId);
    if (head === undefined) throw new Error(`lineageLedger.credit: unknown head '${headId}'`);
    const coalitionNodes = [head, ...ancestors(headId)];
    const members = coalitionNodes.map((n) => n.id);
    const n = members.length;
    if (n > 8) throw new Error(`lineageLedger.credit: lineage too large for exact Shapley (|N|=${n}>8); use seeded Monte-Carlo`);

    const fitnessOf = new Map(coalitionNodes.map((node) => [node.id, Number(node.fitness ?? 0)]));
    const parentsInSet = new Map(
      coalitionNodes.map((node) => [node.id, node.parents.filter((p) => fitnessOf.has(p))]),
    );

    // v(S): max fitness over nodes reachable within S (a node is reachable iff in S and all of its
    // in-coalition parents are reachable).
    const v = (S) => {
      const inS = new Set(S);
      const reachable = new Set();
      let progress = true;
      while (progress) {
        progress = false;
        for (const id of S) {
          if (reachable.has(id)) continue;
          if (parentsInSet.get(id).every((p) => reachable.has(p))) {
            reachable.add(id);
            progress = true;
          }
        }
      }
      let best = 0;
      for (const id of reachable) best = Math.max(best, fitnessOf.get(id));
      return best;
    };

    // Exact Shapley: average over all permutations of the marginal contribution of each member.
    const shares = new Map(members.map((m) => [m, 0]));
    let permCount = 0;
    const permute = (remaining, prefix) => {
      if (remaining.length === 0) {
        permCount += 1;
        const before = [];
        let prev = v(before);
        for (const m of prefix) {
          before.push(m);
          const now = v(before);
          shares.set(m, shares.get(m) + (now - prev));
          prev = now;
        }
        return;
      }
      for (let i = 0; i < remaining.length; i += 1) {
        const rest = remaining.slice(0, i).concat(remaining.slice(i + 1));
        permute(rest, [...prefix, remaining[i]]);
      }
    };
    permute(members, []);
    for (const m of members) shares.set(m, shares.get(m) / permCount);
    return shares;
  }

  // ---- helpers (additive; not part of the 6-method contract) ----

  /** Read accumulated run knowledge, optionally filtered (kind/author) or incremental (sinceSeq). */
  function read(filter = {}) {
    return entries.filter(
      (e) =>
        (filter.kind === undefined || e.kind === filter.kind) &&
        (filter.author === undefined || e.author === filter.author) &&
        (filter.sinceSeq === undefined || e.seq > filter.sinceSeq),
    );
  }

  /** Compact, most-recent-first rendering of run state for injecting into a member's context. */
  function digest(options = {}) {
    let rows = entries;
    if (options.kinds && options.kinds.length) {
      const allow = new Set(options.kinds);
      rows = rows.filter((e) => allow.has(e.kind));
    }
    rows = [...rows].reverse();
    if (typeof options.max === "number" && options.max >= 0) rows = rows.slice(0, options.max);
    if (rows.length === 0) return "";
    const lines = rows.map((e) => {
      const refs = e.refs && e.refs.length ? ` (refs: ${e.refs.join(", ")})` : "";
      return `  • [${e.kind}] ${e.author}: ${e.content}${refs}`;
    });
    return `LINEAGE LEDGER — what is already known (build on this; do NOT repeat a recorded failure):\n${lines.join("\n")}\n`;
  }

  function nodes() {
    return [...nodeOrder];
  }

  /** Serialize BOTH layers for cross-task / cross-machine persistence (the succession handoff).
   *  If a path was provided at construction (or passed here), also writes it to disk. */
  function serialize(toPath = path) {
    const payload = { v: SCHEMA_VERSION, entries, nextSeq, nodes: nodeOrder };
    const json = JSON.stringify(payload);
    if (toPath) writeFileSync(toPath, json, "utf8");
    return json;
  }

  function _hydrate(json) {
    const parsed = JSON.parse(json);
    if (!parsed || parsed.v !== SCHEMA_VERSION || !Array.isArray(parsed.entries) || !Array.isArray(parsed.nodes)) {
      throw new Error("lineageLedger.load: unrecognized or corrupt ledger payload");
    }
    entries = parsed.entries.map((e) => ({ ...e }));
    nextSeq = typeof parsed.nextSeq === "number" ? parsed.nextSeq : entries.length;
    nodeOrder.length = 0;
    nodeById.clear();
    for (const node of parsed.nodes) {
      nodeOrder.push({ ...node });
      nodeById.set(node.id, node);
    }
    // FAIL-CLOSED: a tampered inheritance is rejected. A broken succession is not silently inherited.
    const v = verify();
    if (!v.ok) throw new Error(`lineageLedger.load: tampered inheritance rejected (tampered: ${v.tampered.join(", ")})`);
  }

  // If a persistence path was supplied and it already exists, inherit from it (verify-first).
  if (path) {
    try {
      const existing = readFileSync(path, "utf8");
      _hydrate(existing);
    } catch (err) {
      // Only swallow "file does not exist" (fresh ledger); surface tamper/corruption fail-closed.
      if (err && err.code !== "ENOENT") throw err;
    }
  }

  return {
    append,
    commitGeneration,
    verify,
    ancestors,
    credit,
    serialize,
    // additive helpers (not part of the 6-method contract)
    read,
    digest,
    mergeNodes,
    nodes,
    ledgerRoot,
    load: _hydrate,
    get entrySize() {
      return entries.length;
    },
    get nodeSize() {
      return nodeOrder.length;
    },
  };
}

export default lineageLedger;

// =================================================================================================
// SELF-TEST — proves the PRINCIPLE (run: `node lineage-ledger.mjs`). Exits non-zero on any failure.
// =================================================================================================
if (import.meta.url === `file://${process.argv[1]}`) {
  let failures = 0;
  const assert = (cond, msg) => {
    if (cond) {
      console.log(`  ok   ${msg}`);
    } else {
      failures += 1;
      console.error(`  FAIL ${msg}`);
    }
  };

  console.log("lineage-ledger self-test (proves succession integrity + merge + Shapley credit)\n");

  // ---- 1. TAMPER DETECTION — mutating an ENTRY breaks verify (Merkle / Haber–Stornetta) ----
  console.log("[1] tamper-evidence (entry chain): a post-hoc edit is detected");
  {
    const led = lineageLedger();
    const e0 = led.append({ author: "scout", kind: "finding", content: "param sigma ~ 2.3" });
    led.append({ author: "solver", kind: "result", content: "fit converged" });
    led.append({ author: "critic", kind: "decision", content: "accept candidate" });
    assert(led.verify().ok, "clean ledger verifies");

    // Mutate the FIRST entry's content in place (the attack the test must catch).
    const before = led.read({ kind: "finding" })[0];
    before.content = "param sigma ~ 9.9 (TAMPERED)";
    const v = led.verify();
    assert(!v.ok, "mutating an entry's content fails verify");
    assert(v.tampered.includes(e0.id), `tampered entry id (${e0.id}) is reported (got ${JSON.stringify(v.tampered)})`);
  }

  // ---- 1b. TAMPER DETECTION at the lineage-node layer ----
  console.log("\n[1b] tamper-evidence (lineage DAG): editing a sealed node is detected");
  {
    const led = lineageLedger();
    const g0 = led.commitGeneration({ id: "g0", parents: [], fitness: 0.1, summary: "genesis" });
    const g1 = led.commitGeneration({ id: "g1", parents: ["g0"], fitness: 0.5, summary: "mutation" });
    assert(led.verify().ok, "clean lineage verifies");
    const tampNode = led.nodes().find((n) => n.id === "g1");
    tampNode.fitness = 99; // forge a better fitness
    const v = led.verify();
    assert(!v.ok && v.tampered.includes("g1"), "editing a node's fitness fails verify and reports it");
    void g0; void g1;
  }

  // ---- 2. MERGE — two concurrent branches BOTH survive via a 2-parent recombination ----
  console.log("\n[2] merge: two concurrent append-branches both survive (DAG join)");
  {
    // Each team builds its OWN run-ledger, seals it, then a recombination joins both heads.
    const teamA = lineageLedger();
    teamA.append({ author: "A1", kind: "finding", content: "approach A: vectorize" });
    teamA.append({ author: "A2", kind: "result", content: "A passed 7/10" });

    const teamB = lineageLedger();
    teamB.append({ author: "B1", kind: "finding", content: "approach B: cache" });
    teamB.append({ author: "B2", kind: "result", content: "B passed 6/10" });

    // The canonical lineage records both as generations, then merges them.
    const canon = lineageLedger();
    const base = canon.commitGeneration({ id: "base", parents: [], fitness: 0.3 });
    const branchA = canon.commitGeneration({ id: "branchA", parents: ["base"], fitness: 0.7, ledgerRoot: teamA.ledgerRoot() });
    const branchB = canon.commitGeneration({ id: "branchB", parents: ["base"], fitness: 0.6, ledgerRoot: teamB.ledgerRoot() });
    const merged = canon.commitGeneration({ id: "merged", parents: ["branchA", "branchB"], fitness: 0.85, summary: "kept; beat both" });

    assert(merged.kind === "recombination", `merge node kind is recombination (got ${merged.kind})`);
    const anc = canon.ancestors("merged").map((n) => n.id);
    assert(anc.includes("branchA") && anc.includes("branchB"), "BOTH concurrent branches are ancestors of the merge");
    assert(anc.includes("base"), "the shared ancestor is reachable through both branches once");
    assert(canon.verify().ok, "the merged lineage verifies (both branches survive, history intact)");
    // topo order: base must precede branchA/branchB which must precede nothing here; check base first
    assert(anc.indexOf("base") < anc.indexOf("branchA") && anc.indexOf("base") < anc.indexOf("branchB"),
      "ancestors are topologically ordered (base before its children)");
    assert(canon.mergeNodes().length === 1, "exactly one merge/recombination node");
    void base; void branchA; void branchB;
  }

  // ---- 3. CREDIT — Shapley AXIOMS hold (proves it is Shapley, not arbitrary numbers) ----
  console.log("\n[3] credit: Shapley value satisfies efficiency + symmetry");
  {
    // Lineage: g0 (genesis) -> g1 and g0 -> g2 ; head merges g1,g2. Give g1,g2 identical fitness so
    // they are SYMMETRIC players ⇒ must receive equal credit. head fitness = 1.0 (efficiency target).
    const led = lineageLedger();
    led.commitGeneration({ id: "g0", parents: [], fitness: 0.2 });
    led.commitGeneration({ id: "g1", parents: ["g0"], fitness: 0.6 });
    led.commitGeneration({ id: "g2", parents: ["g0"], fitness: 0.6 });
    const head = led.commitGeneration({ id: "head", parents: ["g1", "g2"], fitness: 1.0 });

    const shares = led.credit("head");
    const sum = [...shares.values()].reduce((a, b) => a + b, 0);
    // Efficiency: shares sum to v(N) − v(∅) = head fitness − 0 = 1.0.
    assert(Math.abs(sum - 1.0) < 1e-9, `efficiency: shares sum to head fitness 1.0 (got ${sum.toFixed(6)})`);
    // Symmetry: g1 and g2 are interchangeable ⇒ equal share.
    const s1 = shares.get("g1");
    const s2 = shares.get("g2");
    assert(Math.abs(s1 - s2) < 1e-9, `symmetry: g1 and g2 get equal credit (${s1.toFixed(4)} vs ${s2.toFixed(4)})`);
    // Cumulative-advantage / bottleneck: g0 is the genesis WITHOUT WHICH no fitness is reachable, so
    // Shapley correctly credits the foundational ancestor the most (the rich-get-richer / Matthew law,
    // Yule 1925). This is a non-obvious, distinctively-Shapley outcome — a naive "credit the highest
    // fitness node" heuristic would (wrongly) credit `head`; Shapley does not.
    assert(shares.get("g0") > shares.get("head") + 1e-9,
      `foundational ancestor g0 (${shares.get("g0").toFixed(3)}) out-credits the high-fitness head (${shares.get("head").toFixed(3)})`);
    // Dummy: every coalition member appears.
    assert(shares.size === 4, "all 4 lineage members receive a credit share");
    void head;
  }

  // ---- 3b. CREDIT — Shapley DUMMY axiom: a zero-marginal player gets zero credit ----
  console.log("\n[3b] credit: Shapley dummy axiom (a no-marginal-contribution node gets 0)");
  {
    // chain g0(0.5) -> g1(0.5) -> head(0.5): every node has fitness 0.5, so under v(S)=max reachable
    // fitness, adding any later node never raises the max above 0.5 once g0 is present ⇒ g1 and head
    // are "dummy" players (zero marginal) and Shapley must give them 0; g0 gets all of v(N)=0.5.
    const led = lineageLedger();
    led.commitGeneration({ id: "g0", parents: [], fitness: 0.5 });
    led.commitGeneration({ id: "g1", parents: ["g0"], fitness: 0.5 });
    led.commitGeneration({ id: "head", parents: ["g1"], fitness: 0.5 });
    const shares = led.credit("head");
    assert(Math.abs(shares.get("g0") - 0.5) < 1e-9, `dummy: g0 receives all credit (${shares.get("g0").toFixed(3)})`);
    assert(Math.abs(shares.get("g1")) < 1e-9 && Math.abs(shares.get("head")) < 1e-9,
      "dummy: zero-marginal nodes g1 and head receive exactly 0 credit");
  }

  // ---- 4. SERIALIZE / FAIL-CLOSED INHERITANCE — a tampered handoff is rejected on load ----
  console.log("\n[4] serialize + fail-closed inheritance: a tampered handoff is rejected");
  {
    const led = lineageLedger();
    led.append({ author: "x", kind: "finding", content: "seed knowledge" });
    led.commitGeneration({ id: "g0", parents: [], fitness: 0.4 });
    const json = led.serialize();

    // Clean round-trip survives.
    const clean = lineageLedger();
    clean.load(json);
    assert(clean.verify().ok && clean.entrySize === 1 && clean.nodeSize === 1, "clean serialize→load round-trips and verifies");

    // Tamper the serialized payload, then attempt to inherit it: must throw (fail-closed).
    const obj = JSON.parse(json);
    obj.entries[0].content = "FORGED knowledge";
    let threw = false;
    try {
      const victim = lineageLedger();
      victim.load(JSON.stringify(obj));
    } catch {
      threw = true;
    }
    assert(threw, "loading a tampered inheritance throws (broken succession not silently inherited)");
  }

  console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
}
