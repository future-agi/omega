// ============================================================================
// @omega/organs · decompose-tree.mjs · GROUNDED ORGAN #9 — task-decomposition
// ============================================================================
//
// PRINCIPLE (hierarchical task-network planning — Sacerdoti 1975; Erol-Hendler-Nau 1994):
//   decomposition differentiates ONE goal into role-specialized parts — each a self-contained unit
//   performing its OWN function, yet a limb of the single whole. The whole is verified, not just the
//   parts (verify the composed parent, not only the leaves).
//   That is exactly a task-tree: ONE goal differentiates into role-specialized
//   subtasks (explore/implement/test/fix/package/review), each assigned by
//   APTITUDE (own-scope, (principle) — duties apportioned by intrinsic nature),
//   and "shreyan svadharmo vigunah" (3.35) — better one's OWN node done than
//   another's done well: a node must carry its OWN verifiable duty.
//
// HOLON (Koestler 1967, *The Ghost in the Machine*):
//   A holon is Janus-faced — simultaneously a self-contained WHOLE (it has its
//   own success criterion, can be checked in isolation: self-assertive tendency)
//   AND a PART of a larger whole (it depends on / feeds sibling nodes:
//   integrative tendency). The recursive VERIFIABLE NODE is the holon: every
//   subtask is itself a whole task with its own `verify`, and also a part of
//   the parent task's holarchy. Decomposition that forgets the whole-ness of a
//   node (no checkable criterion) loses the property that makes the tree sound.
//
// THE LAW (shared foundation): no organ may sit downstream of its own belief.
//   This organ PROPOSES structure but the structure's *soundness* is decided by
//   DETERMINISTIC code (validateTree/topoOrder), never by the model. And every
//   node carries a `verify` postcondition that is checked by a DECORRELATED
//   channel (verify-by-execution organ #1) — the decomposer does NOT get to
//   declare its own nodes done. The model differentiates; reality adjudicates.
//
// FORMAL THEOREM 1 — HTN expressivity (Erol, Hendler & Nau 1994):
//   A task decomposes into a NETWORK of subtasks plus ORDERING constraints
//   (a partial order / DAG). HTN planning with this decomposition operator is
//   provably STRICTLY MORE EXPRESSIVE than classical (flat) planning — there
//   are reachable goals expressible as a decomposition that no flat operator
//   sequence expresses. The tree is not a convenience; it is added power.
//   (Optimal substructure / divide-and-conquer: an optimal solution to the
//   whole is composed of optimal solutions to independent subproblems — Bellman
//   1957; Cormen et al. — which holds iff the subproblem boundary is a real cut,
//   i.e. the dependsOn DAG is well-formed.)
//
// FORMAL THEOREM 2 — topological order exists IFF acyclic (Kahn 1962):
//   A finite digraph admits a linear extension (a topological ordering) IF AND
//   ONLY IF it is a DAG. Kahn's algorithm is constructive: repeatedly emit a
//   node with in-degree 0; if it consumes ALL n nodes the graph is acyclic and
//   the emission order is a valid schedule; if it stalls with nodes remaining,
//   a CYCLE exists. This single theorem ties our two deterministic guarantees
//   together: `validateTree` (acyclicity) ⇔ `topoOrder` succeeds. A cyclic
//   "tree" is not schedulable and is rejected — fail-safe to mode:"single".
//
// FORMAL THEOREM 3 — the VERIFIABLE-NODE principle (Hoare 1969, axiomatic
//   semantics; Meyer 1992, design-by-contract):
//   Each node carries a `verify` = its Hoare POSTCONDITION Q: the falsifiable
//   predicate that must hold when the node is done. {P} node {Q}. A node with
//   no postcondition cannot be discharged — its truth would sit downstream of
//   its own belief. By giving every node a Q checkable in ISOLATION, the tree
//   composes with verify-by-execution (#1) / acceptance-gate (#2): the whole is
//   accepted only when every leaf postcondition is independently executed.
//   AND/OR goal trees (Nilsson 1971): an AND-decomposition is solved only when
//   ALL children are solved — strict conjunction, exactly verify ∧ verify ∧ …
//
// KEY PAPERS:
//   • Koestler, A. (1967). The Ghost in the Machine — the holon / holarchy
//     (Janus-faced part-whole; the recursive verifiable node).
//   • Erol, K., Hendler, J. & Nau, D. (1994). HTN Planning: Complexity and
//     Expressivity (AAAI) + Semantics for HTN Planning — decompose a task into
//     a network of subtasks with ordering; strictly more expressive than STRIPS.
//     (Lineage: Sacerdoti 1974, NOAH — the original procedural-net decomposer.)
//   • Kahn, A. B. (1962). Topological sorting of large networks, CACM 5(11) —
//     linearization exists iff DAG; the constructive in-degree algorithm.
//   • Hoare, C. A. R. (1969). An axiomatic basis for computer programming,
//     CACM 12(10) — pre/postconditions; the `verify` field is the postcondition.
//     (Meyer 1992, design-by-contract — each component a checkable contract.)
//   • Nilsson, N. (1971). Problem-Solving Methods in AI — AND/OR goal trees
//     (conjunctive solution of a decomposition).
//   • Bellman (1957) / Cormen–Leiserson–Rivest–Stein — optimal substructure;
//     divide-and-conquer correctness rests on a clean subproblem cut.
//
// DETERMINISTIC CORE (soundness lives here — NO model tokens):
//   validateTree  — well-formedness of the subtask DAG: unique ids · every
//                   dependsOn references a known id (no dangling) · ≥1 root
//                   (empty dependsOn) · acyclic · count ≤ maxNodes.
//   topoOrder     — Kahn's algorithm; returns the linear schedule ([] if cyclic).
//   Both are PURE functions of the data structure. They decide soundness; the
//   model never does. An invalid/empty/non-society proposal falls back to
//   mode:"single" (fail-safe — the decomposer never crashes the caller).
//
// ACTUATION (the ONLY non-deterministic part): one `provider.generate(...)`
//   call asks a model to PROPOSE the decomposition as JSON. The provider is
//   INJECTED by the caller — this organ NEVER constructs a provider (Gemini-only
//   constitution: the caller passes the Gemini provider; building an Anthropic
//   or any other provider here is forbidden). The proposal is then parsed,
//   validated, and ordered DETERMINISTICALLY before it is trusted.
//
// EXTRACTED FROM (proven implementation):
//   • packages/core/dist/tb-task-decomposition.js — decomposeTbTask: prompt a
//     capable model for {mode, subtasks:[{id, goal/objective, role, dependsOn,
//     verify/successCriterion}], rationale}; ≤6 subtasks, prefer 3–4; first
//     subtask(s) have empty dependsOn; fail-closed to mode:"single".
//   • examples/omega-tb-bridge.mjs ~666–730 — "decomposition-as-planning-
//     guidance" at attempt 0; the ordered subtasks become a RECOMMENDED PLAN.
//     (That wrapper built an Anthropic provider — this organ does NOT; provider
//     is a parameter.)
// ============================================================================

/** @typedef {'explore'|'implement'|'test'|'fix'|'package'|'review'} Role */
/**
 * @typedef {Object} Node
 * @property {string} id          unique node id
 * @property {string} goal        what this node must accomplish (HTN subtask)
 * @property {Role} role          the own-scope assigned to this node
 * @property {string[]} dependsOn ids of nodes that must finish first (DAG edges)
 * @property {string} verify      Hoare POSTCONDITION — falsifiable success check
 */

// ── Constants (deterministic — the fixed pivot) ─────────────────────────────
const VALID_ROLES = new Set(['explore', 'implement', 'test', 'fix', 'package', 'review']);
const DEFAULT_MAX_NODES = 6;

const isNonEmptyString = (x) => typeof x === 'string' && x.trim().length > 0;
const isValidRole = (x) => typeof x === 'string' && VALID_ROLES.has(x);

// ============================================================================
// DETERMINISTIC CORE #1 — validateTree (well-formedness of the subtask DAG)
// ============================================================================
/**
 * Pure structural validator. NO model tokens. Enforces the five invariants that
 * make a subtask set a well-formed, schedulable holarchy:
 *   (a) each node is shaped {id, goal, role, dependsOn[], verify}
 *   (b) ids are unique
 *   (c) role ∈ the six valid roles
 *   (d) every dependsOn id references a known node (no dangling edge)
 *   (e) at least one ROOT node has empty dependsOn (a place to start)
 *   (f) the dependsOn graph is ACYCLIC (Kahn — schedulable)
 *   (g) node count is in [1, maxNodes]
 *
 * @param {Node[]} subtasks
 * @param {{maxNodes?: number}} [opts]
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateTree(subtasks, opts = {}) {
  const maxNodes = Number.isInteger(opts.maxNodes) && opts.maxNodes > 0 ? opts.maxNodes : DEFAULT_MAX_NODES;
  const errors = [];

  if (!Array.isArray(subtasks)) {
    return { valid: false, errors: ['subtasks must be an array'] };
  }
  if (subtasks.length === 0) {
    return { valid: false, errors: ['subtasks must be non-empty'] };
  }
  if (subtasks.length > maxNodes) {
    errors.push(`too many nodes: ${subtasks.length} > maxNodes=${maxNodes}`);
  }

  // (a)(b)(c) shape + unique ids + valid role
  const ids = new Set();
  for (const s of subtasks) {
    if (typeof s !== 'object' || s === null || Array.isArray(s)) {
      errors.push('each subtask must be an object');
      continue;
    }
    if (!isNonEmptyString(s.id)) { errors.push('node missing non-empty id'); continue; }
    if (ids.has(s.id)) errors.push(`duplicate id: ${s.id}`);
    ids.add(s.id);
    if (!isNonEmptyString(s.goal)) errors.push(`node ${s.id}: missing non-empty goal`);
    if (!isValidRole(s.role)) errors.push(`node ${s.id}: invalid role "${s.role}"`);
    if (!Array.isArray(s.dependsOn)) errors.push(`node ${s.id}: dependsOn must be an array`);
    // verify is REQUIRED structurally — the holon must carry its postcondition.
    if (!isNonEmptyString(s.verify)) errors.push(`node ${s.id}: missing non-empty verify (Hoare postcondition)`);
  }

  // (d) no dangling dependsOn references
  for (const s of subtasks) {
    if (typeof s !== 'object' || s === null || !Array.isArray(s.dependsOn)) continue;
    for (const dep of s.dependsOn) {
      if (!ids.has(dep)) errors.push(`node ${s.id}: dependsOn references unknown id "${dep}"`);
      if (dep === s.id) errors.push(`node ${s.id}: self-dependency`);
    }
  }

  // (e) at least one root (empty dependsOn) — a place for the schedule to start
  const hasRoot = subtasks.some(
    (s) => s && Array.isArray(s.dependsOn) && s.dependsOn.length === 0,
  );
  if (!hasRoot) errors.push('no root node: every node has dependencies (cycle or no entry point)');

  // (f) acyclicity via Kahn — only meaningful if references resolve; topoOrder
  // returns [] on a cycle (or unresolved refs), so a short order ⇒ not a DAG.
  if (errors.length === 0) {
    const order = topoOrder(subtasks);
    if (order.length !== subtasks.length) {
      errors.push('cycle detected: dependsOn graph is not a DAG (no topological order)');
    }
  }

  return { valid: errors.length === 0, errors };
}

// ============================================================================
// DETERMINISTIC CORE #2 — topoOrder (Kahn 1962): topo-sort ⇔ acyclicity
// ============================================================================
/**
 * Kahn's algorithm. Returns a topological ordering of node ids (dependencies
 * before dependents). If the graph has a cycle OR a dangling reference, it
 * cannot consume all nodes and returns [] — the deterministic cycle-detector.
 * Deterministic tie-break: among in-degree-0 nodes, keep input order (stable).
 *
 * @param {Node[]} subtasks
 * @returns {string[]} ids in a valid execution order, or [] if not a DAG
 */
export function topoOrder(subtasks) {
  if (!Array.isArray(subtasks) || subtasks.length === 0) return [];

  const ids = subtasks.map((s) => (s && typeof s.id === 'string' ? s.id : null));
  if (ids.some((id) => id === null) || new Set(ids).size !== ids.length) return []; // bad/duplicate ids ⇒ not well-formed

  const idSet = new Set(ids);
  const indeg = new Map(ids.map((id) => [id, 0]));
  // adjacency: dep -> [dependents]
  const dependents = new Map(ids.map((id) => [id, []]));

  for (const s of subtasks) {
    const deps = Array.isArray(s.dependsOn) ? s.dependsOn : [];
    for (const dep of deps) {
      if (!idSet.has(dep)) return []; // dangling reference ⇒ unschedulable
      indeg.set(s.id, indeg.get(s.id) + 1);
      dependents.get(dep).push(s.id);
    }
  }

  // Seed the queue in INPUT order (stable, deterministic).
  const queue = ids.filter((id) => indeg.get(id) === 0);
  const order = [];
  while (queue.length > 0) {
    const id = queue.shift();
    order.push(id);
    for (const child of dependents.get(id)) {
      indeg.set(child, indeg.get(child) - 1);
      if (indeg.get(child) === 0) queue.push(child);
    }
  }

  // If we couldn't emit every node, a cycle remains (Kahn's cycle test).
  return order.length === subtasks.length ? order : [];
}

// ============================================================================
// ACTUATION — prompt + parse (the ONE model call lives in decomposeTree)
// ============================================================================
const SINGLE = { mode: 'single' };

const DECOMPOSITION_SYSTEM_PROMPT = `You are a task-decomposition planner for an autonomous agent society.
Given a task, decide if it is genuinely MULTI-STEP (needs a society of role-specialized
agents with ordered subtasks) or ATOMIC (one agent should just do it).

Bias STRONGLY toward "single". Only decompose when the task has MULTIPLE distinct
deliverables or an explicit explore→implement→test→fix→package→review pipeline. Over-
decomposing simple tasks adds coordination overhead and HURTS — do not do it.

When decomposing, return ONLY valid JSON in this exact shape:
{
  "mode": "society",
  "rationale": "<why this task needs multiple ordered agents>",
  "subtasks": [
    {
      "id": "n1",
      "goal": "<what this node must accomplish>",
      "role": "<explore|implement|test|fix|package|review>",
      "dependsOn": [],
      "verify": "<a FALSIFIABLE success check for THIS node — a command, a test, an observable postcondition>"
    }
  ]
}

When the task is atomic, return ONLY: {"mode":"single"}

Hard rules:
- "id" must be unique and short (e.g. "n1","n2",...).
- "dependsOn" lists ids that must finish before this node; the FIRST node(s) MUST have dependsOn: [].
- List nodes in dependency order (a node's dependencies appear before it).
- The dependsOn graph MUST be acyclic.
- Every node MUST carry a concrete "verify" (its checkable postcondition).
- At most {MAX_NODES} nodes; prefer 3-4 for typical multi-step tasks.`;

function extractText(response) {
  if (!response) return '';
  const content = response.content ?? response.text ?? response.output ?? '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
      .map((p) => p.text ?? '')
      .join(' ');
  }
  return '';
}

function buildPrompt({ task, brief, maxNodes }) {
  const parts = [`Task:\n${task}`];
  if (isNonEmptyString(brief)) parts.push(`Context / brief:\n${brief}`);
  parts.push('Decide: single or society? Respond with JSON only.');
  return parts.join('\n\n');
}

/**
 * Parse a model response into a normalized decomposition. Fail-closed: anything
 * malformed, abstaining, or non-"society" → {mode:"single"}. Accepts the source
 * organ's field aliases (objective→goal, successCriterion→verify) for robustness
 * but EMITS the canonical {goal, verify} shape.
 *
 * @param {string} text
 * @returns {{mode:'single'} | {mode:'society', subtasks:Node[], rationale:string}}
 */
export function parseDecomposition(text) {
  if (!isNonEmptyString(text)) return SINGLE;
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return SINGLE;

  let parsed;
  try { parsed = JSON.parse(match[0]); } catch { return SINGLE; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return SINGLE;
  if (parsed.mode === 'single') return SINGLE;
  if (parsed.mode !== 'society') return SINGLE;

  const raw = parsed.subtasks;
  if (!Array.isArray(raw) || raw.length === 0) return SINGLE;

  const subtasks = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return SINGLE;
    const id = isNonEmptyString(item.id) ? item.id.trim() : undefined;
    const goal = isNonEmptyString(item.goal) ? item.goal.trim()
      : isNonEmptyString(item.objective) ? item.objective.trim() : undefined; // alias
    const role = isValidRole(item.role) ? item.role : undefined;
    const dependsOn = Array.isArray(item.dependsOn)
      ? item.dependsOn.filter((d) => typeof d === 'string')
      : [];
    const verify = isNonEmptyString(item.verify) ? item.verify.trim()
      : isNonEmptyString(item.successCriterion) ? item.successCriterion.trim() // alias
      : `${id ?? 'node'} produces its declared deliverable`; // safe default postcondition
    if (id === undefined || goal === undefined || role === undefined) return SINGLE;
    subtasks.push({ id, goal, role, dependsOn, verify });
  }

  const rationale = isNonEmptyString(parsed.rationale)
    ? parsed.rationale.trim()
    : `Task decomposed into ${subtasks.length} role-specialized nodes.`;
  return { mode: 'society', subtasks, rationale };
}

// ============================================================================
// PUBLIC ENTRY — decomposeTree (one injected model call; deterministic structure)
// ============================================================================
/**
 * Decompose a complex task into a TREE of VERIFIABLE NODES, each with a role.
 *
 * Pipeline:
 *   1. ACTUATION (≤1 model call): provider.generate(...) proposes the JSON tree.
 *      provider is INJECTED (Gemini-only constitution — never constructed here).
 *      No provider → fail-safe to mode:"single" (no call made).
 *   2. PARSE: fail-closed normalization → {goal, verify} nodes (or single).
 *   3. VALIDATE (deterministic): validateTree — invalid ⇒ fail-safe to single.
 *   4. ORDER (deterministic): topoOrder — the schedule (Kahn).
 * A society with <2 valid nodes has no benefit ⇒ single.
 *
 * @param {Object} arg
 * @param {string} arg.task                  the task to decompose
 * @param {string} [arg.brief]               extra context (env snapshot, constraints)
 * @param {{generate:(req:any)=>Promise<any>}} [arg.provider]  INJECTED model (Gemini)
 * @param {string} [arg.model]               model id string → request agent.model
 * @param {number} [arg.maxNodes=6]
 * @returns {Promise<{mode:'single'} | {mode:'society', subtasks:Node[], order:string[], rationale:string}>}
 */
export async function decomposeTree({ task, brief, provider, model, maxNodes = DEFAULT_MAX_NODES } = {}) {
  if (!isNonEmptyString(task)) throw new TypeError('decomposeTree: task (non-empty string) required');
  const cap = Number.isInteger(maxNodes) && maxNodes > 0 ? maxNodes : DEFAULT_MAX_NODES;

  // No provider → fail-safe single (never construct one — Gemini-only).
  if (!provider || typeof provider.generate !== 'function') return SINGLE;

  const systemPrompt = DECOMPOSITION_SYSTEM_PROMPT.replace('{MAX_NODES}', String(cap));
  const request = {
    agent: {
      id: 'decompose-tree-planner',
      name: 'Task Decomposition Planner',
      instructions: systemPrompt,
      ...(isNonEmptyString(model) ? { model } : {}),
    },
    messages: [{ role: 'user', content: buildPrompt({ task, brief, maxNodes: cap }) }],
    tools: [],
    modalities: ['text'],
  };

  let text;
  try {
    const response = await provider.generate(request);
    text = extractText(response);
  } catch {
    return SINGLE; // model/transport error → fail-safe
  }

  const proposal = parseDecomposition(text);
  if (proposal.mode !== 'society') return SINGLE;

  // DETERMINISTIC adjudication — the model does NOT decide soundness.
  const { valid } = validateTree(proposal.subtasks, { maxNodes: cap });
  if (!valid) return SINGLE;                      // malformed tree → fail-safe
  if (proposal.subtasks.length < 2) return SINGLE; // 1-node "society" has no benefit

  const order = topoOrder(proposal.subtasks);
  if (order.length !== proposal.subtasks.length) return SINGLE; // belt-and-suspenders

  return { mode: 'society', subtasks: proposal.subtasks, order, rationale: proposal.rationale };
}

function fallbackNode(id, role, goal, verify, dependsOn = []) {
  return { id, role, goal, verify, dependsOn };
}

function containsAny(text, patterns) {
  return patterns.some((re) => re.test(text));
}

export function deterministicFallbackDecomposition({ benchmark, brief } = {}) {
  const bench = String(benchmark || '').toLowerCase();
  const text = String(brief || '').toLowerCase();

  if (bench === 'swe') {
    return {
      mode: 'society',
      rationale: 'SWE-bench is a repo repair pipeline: localize the bug, patch source, sanity-check the diff, then submit one minimal verified patch.',
      order: ['n1', 'n2', 'n3', 'n4'],
      subtasks: [
        fallbackNode('n1', 'explore', 'Inspect the issue statement and repository to identify the concrete failing behavior, relevant files, and smallest plausible fix site.', 'A specific file/function or code path is identified with evidence from list_dir/grep/read_file.'),
        fallbackNode('n2', 'implement', 'Write the minimal unified diff that changes only the source needed for the root cause.', 'A complete unified diff exists with valid a/ and b/ paths and @@ hunks.', ['n1']),
        fallbackNode('n3', 'test', 'Run check_patch_applies on the candidate patch and repair malformed hunks or wrong paths.', 'check_patch_applies returns applied:true, or the failure detail has been used to revise the patch.', ['n2']),
        fallbackNode('n4', 'review', 'Review the final patch against the original issue and submit exactly one best candidate via propose_solution.', 'The submitted patch is minimal, applies cleanly, and directly addresses the issue without test-only changes.', ['n2', 'n3']),
      ],
    };
  }

  if (bench === 'tb2') {
    return {
      mode: 'society',
      rationale: 'Terminal-Bench tasks require live environment work: inspect, modify the container, run a public smoke proof, then submit the same work container for the hidden oracle.',
      order: ['n1', 'n2', 'n3', 'n4'],
      subtasks: [
        fallbackNode('n1', 'explore', 'Use terminal_exec to inspect the task environment, current files, and the required output/behavior without reading oracle-only solution files.', 'The workdir, relevant files, and success criterion are stated from real terminal observations.'),
        fallbackNode('n2', 'implement', 'Create or edit the files/commands in the live work container needed to satisfy the task.', 'Concrete changes exist in the work container, not just prose or a done signal.', ['n1']),
        fallbackNode('n3', 'test', 'Run run_task_smoke against the same work container with a public task-local check. Do not read hidden tests or oracle-only files.', 'A public smoke proof passed in the live work container and queued the container as producer-verified.', ['n2']),
        fallbackNode('n4', 'fix', 'If the public smoke proof fails, diagnose its output, patch the live container, rerun the smoke proof, and submit the best working container/script/patch.', 'A candidate is proposed only after concrete live work and producer-side execution proof, with no refusal or done-only fallback.', ['n2', 'n3']),
      ],
    };
  }

  if (bench === 'arc') {
    return {
      mode: 'society',
      rationale: 'ARC tasks are a compact build-verify loop: inspect train pairs, implement a candidate, independently re-derive, then test and review before the execution oracle.',
      order: ['n1', 'n2', 'n3', 'n4', 'n5'],
      subtasks: [
        fallbackNode('n1', 'explore', 'Briefly analyze the train pairs for size changes, colors, connected components, symmetries, cropping, tiling, counting, and object movement; then write and run_python-test a first `def solve(grid)`. If it reproduces every train output, submit it immediately via propose_solution.', 'A concrete transformation hypothesis exists, and when a train-passing first solver is found it is submitted via propose_solution instead of waiting for later nodes.'),
        fallbackNode('n2', 'implement', 'Write a complete `def solve(grid)` for the hypothesized rule and test it with run_python against every train pair.', 'The candidate program reproduces all train outputs when possible, and is submitted via propose_solution.', ['n1']),
        fallbackNode('n3', 'fix', 'Independently derive a different candidate rule or repair the first one if a train pair fails.', 'A second or repaired `def solve(grid)` candidate is submitted via propose_solution.', ['n1']),
        fallbackNode('n4', 'test', 'Stress-test the candidates for overfitting, multiple test inputs, output shape, and color-map edge cases.', 'Specific failure modes are reported, or the strongest train-passing candidate is identified.', ['n2', 'n3']),
        fallbackNode('n5', 'review', 'Integrate the best candidate and submit the final `def solve(grid)` through propose_solution for execution-oracle grading.', 'One final candidate is queued for the oracle with no prose-only done claim.', ['n2', 'n3', 'n4']),
      ],
    };
  }

  if (bench === 'finance') {
    const needs = containsAny(text, [
      /\b(10-k|10-q|8-k|sec|edgar|filing|annual report|quarterly report)\b/,
      /\b(compare|versus|vs\.?|change|growth|ratio|margin|yield|revenue|ebitda|eps|cash flow|debt)\b/,
      /\b(calculate|compute|derive|table|spreadsheet|csv|json|html)\b/,
      /\b(multiple|two|three|several)\s+(companies|quarters|years|periods|filings|sources)\b/,
    ]);
    if (!needs) return null;
    return {
      mode: 'society',
      rationale: 'Finance tasks that cite filings or calculations need separate retrieval, extraction, computation, and numeric verification.',
      order: ['n1', 'n2', 'n3', 'n4'],
      subtasks: [
        fallbackNode('n1', 'explore', 'Identify the exact company, period, metric, and authoritative source(s) needed for the question.', 'The required entities, dates, metric definitions, and source documents are named.'),
        fallbackNode('n2', 'implement', 'Retrieve the relevant filings/pages/data and extract the raw numeric facts with units and dates.', 'Each raw number has a source, period, and unit; no hidden assumption is left implicit.', ['n1']),
        fallbackNode('n3', 'test', 'Compute the requested metric or comparison using run_python and check units/rounding.', 'The calculation is reproducible from the extracted raw facts.', ['n2']),
        fallbackNode('n4', 'review', 'Cross-check the answer against the question wording and submit the concise final numeric/text answer.', 'The final answer matches the requested format and cites the verified computation/source trail.', ['n2', 'n3']),
      ],
    };
  }

  if (bench === 'gaia') {
    const needs = containsAny(text, [
      /\b(who|what|when|where|which|how many)\b[\s\S]{80,}/,
      /\b(download|file|image|audio|video|pdf|csv|spreadsheet|table|dataset)\b/,
      /\b(compare|before|after|earliest|latest|first|last|sum|count|calculate|compute|convert)\b/,
      /\b(two|three|multiple|several)\s+(sources|documents|pages|files|people|events|items)\b/,
    ]);
    if (!needs) return null;
    return {
      mode: 'society',
      rationale: 'GAIA research tasks often need source discovery, evidence extraction, computation, and exact-answer verification.',
      order: ['n1', 'n2', 'n3', 'n4'],
      subtasks: [
        fallbackNode('n1', 'explore', 'Break down the question into entities, constraints, and likely source types; choose search/file tools accordingly.', 'A precise evidence plan exists with entities, constraints, and source targets.'),
        fallbackNode('n2', 'implement', 'Gather primary evidence from web/file/tool sources and extract the facts needed for the answer.', 'The necessary facts are extracted with source provenance or file locations.', ['n1']),
        fallbackNode('n3', 'test', 'Perform any counting, conversion, date comparison, or cross-source reconciliation in run_python or explicit reasoning.', 'The intermediate computation/check is reproducible and resolves conflicts.', ['n2']),
        fallbackNode('n4', 'review', 'Verify the exact answer format requested by the question and submit only the final answer via propose_solution.', 'The final answer is concise, format-compliant, and supported by the gathered evidence.', ['n2', 'n3']),
      ],
    };
  }

  return null;
}

export function decompositionSubgoals(decomp) {
  return (decomp && Array.isArray(decomp.subtasks) ? decomp.subtasks : [])
    .map((s) => typeof s === 'string' ? s : String((s && (s.goal || s.objective || s.id)) || ''))
    .filter(Boolean);
}

export const __internals = { VALID_ROLES, DEFAULT_MAX_NODES, parseDecomposition, extractText, buildPrompt, deterministicFallbackDecomposition };

// ============================================================================
// SELF-TEST — proves the principle WITHOUT a live model. Run: node decompose-tree.mjs
// ============================================================================
async function _selfTest() {
  const assert = (cond, msg) => {
    if (!cond) { console.error('FAIL:', msg); process.exitCode = 1; throw new Error(msg); }
    console.log('ok -', msg);
  };

  // A well-formed 4-node holarchy (explore → implement → test → package).
  const wellFormed = [
    { id: 'n1', goal: 'survey the repo + reproduce', role: 'explore', dependsOn: [], verify: 'failing test reproduced; root cause noted' },
    { id: 'n2', goal: 'implement the fix', role: 'implement', dependsOn: ['n1'], verify: 'patch applies; target module compiles' },
    { id: 'n3', goal: 'run the test suite', role: 'test', dependsOn: ['n2'], verify: 'pytest exits 0' },
    { id: 'n4', goal: 'package the artifact', role: 'package', dependsOn: ['n3'], verify: 'build produces a wheel; `pip install` succeeds' },
  ];

  // 1. Well-formed tree VALIDATES and topo-orders dependencies before dependents.
  {
    const v = validateTree(wellFormed);
    assert(v.valid === true, `well-formed tree validates (errors: ${JSON.stringify(v.errors)})`);
    const order = topoOrder(wellFormed);
    assert(order.length === 4, 'topoOrder returns all 4 ids');
    const pos = Object.fromEntries(order.map((id, i) => [id, i]));
    assert(pos.n1 < pos.n2 && pos.n2 < pos.n3 && pos.n3 < pos.n4, `dependencies precede dependents (order=${order.join('→')})`);
    assert(wellFormed.every((n) => isNonEmptyString(n.verify)), 'every node carries a verify postcondition (holon wholeness)');
  }

  // 2. THE PRINCIPLE — a CYCLE is rejected (no topological order exists; Kahn).
  {
    const cyclic = [
      { id: 'a', goal: 'A', role: 'implement', dependsOn: ['c'], verify: 'qa' },
      { id: 'b', goal: 'B', role: 'test', dependsOn: ['a'], verify: 'qb' },
      { id: 'c', goal: 'C', role: 'fix', dependsOn: ['b'], verify: 'qc' }, // a→b→c→a
    ];
    const v = validateTree(cyclic);
    assert(v.valid === false, 'cyclic tree is REJECTED');
    assert(v.errors.some((e) => /cycle|root/.test(e)), `error cites cycle/root (got ${JSON.stringify(v.errors)})`);
    assert(topoOrder(cyclic).length === 0, 'topoOrder([cycle]) === [] (no linearization)');
  }

  // 2b. A real ROOT + an INTERNAL cycle ⇒ drives the Kahn acyclicity branch in
  //     validateTree (the "root" rule does NOT fire here, so the topo-order
  //     check must be what rejects it — proving validateTree ⇔ topoOrder).
  {
    const rootedCycle = [
      { id: 'n1', goal: 'entry', role: 'explore', dependsOn: [], verify: 'q1' }, // a genuine root
      { id: 'n2', goal: 'B', role: 'implement', dependsOn: ['n3'], verify: 'q2' },
      { id: 'n3', goal: 'C', role: 'test', dependsOn: ['n2'], verify: 'q3' }, // n2↔n3 cycle
    ];
    const v = validateTree(rootedCycle);
    assert(v.valid === false, 'root + internal cycle is REJECTED');
    assert(v.errors.some((e) => /cycle/.test(e)) && !v.errors.some((e) => /root/.test(e)),
      `rejection is the Kahn acyclicity branch, NOT the root rule (got ${JSON.stringify(v.errors)})`);
    assert(topoOrder(rootedCycle).length !== rootedCycle.length, 'topoOrder cannot consume the internal cycle');
  }

  // 3. A DANGLING dependsOn (references an unknown id) is rejected.
  {
    const dangling = [
      { id: 'n1', goal: 'A', role: 'explore', dependsOn: [], verify: 'qa' },
      { id: 'n2', goal: 'B', role: 'implement', dependsOn: ['ghost'], verify: 'qb' }, // no node "ghost"
    ];
    const v = validateTree(dangling);
    assert(v.valid === false, 'dangling-dependency tree is REJECTED');
    assert(v.errors.some((e) => /unknown id|ghost/.test(e)), `error cites the dangling ref (got ${JSON.stringify(v.errors)})`);
    assert(topoOrder(dangling).length === 0, 'topoOrder([dangling]) === [] (unschedulable)');
  }

  // 4. NO ROOT (every node depends on another) is rejected — no entry point.
  {
    const rootless = [
      { id: 'x', goal: 'X', role: 'implement', dependsOn: ['y'], verify: 'qx' },
      { id: 'y', goal: 'Y', role: 'test', dependsOn: ['x'], verify: 'qy' }, // mutual ⇒ no empty-dependsOn node
    ];
    const v = validateTree(rootless);
    assert(v.valid === false, 'rootless tree is REJECTED (no node with empty dependsOn)');
    assert(v.errors.some((e) => /root|cycle/.test(e)), `error cites missing root (got ${JSON.stringify(v.errors)})`);
  }

  // 5. The maxNodes CAP is enforced (≤6 by default; here exceed a cap of 3).
  {
    const tooMany = [1, 2, 3, 4].map((i) => ({
      id: `n${i}`, goal: `g${i}`, role: 'implement', dependsOn: i === 1 ? [] : [`n${i - 1}`], verify: `q${i}`,
    }));
    const okUnderDefault = validateTree(tooMany); // 4 ≤ 6
    assert(okUnderDefault.valid === true, '4 nodes valid under default cap (6)');
    const v = validateTree(tooMany, { maxNodes: 3 });
    assert(v.valid === false, '4 nodes REJECTED under maxNodes=3');
    assert(v.errors.some((e) => /too many nodes/.test(e)), `error cites the cap (got ${JSON.stringify(v.errors)})`);
  }

  // 6. Unique-id invariant: duplicate ids are rejected.
  {
    const dup = [
      { id: 'n1', goal: 'A', role: 'explore', dependsOn: [], verify: 'qa' },
      { id: 'n1', goal: 'B', role: 'test', dependsOn: ['n1'], verify: 'qb' }, // duplicate id
    ];
    const v = validateTree(dup);
    assert(v.valid === false, 'duplicate-id tree is REJECTED');
    assert(v.errors.some((e) => /duplicate id/.test(e)), `error cites duplicate id (got ${JSON.stringify(v.errors)})`);
  }

  // 7. END-TO-END with a STUB provider (no live model): society happy-path.
  //    The stub satisfies the same .generate() interface a real provider does.
  {
    const stub = {
      generate: async () => ({
        content: JSON.stringify({
          mode: 'society',
          rationale: 'build then verify',
          subtasks: wellFormed.map((n) => ({ ...n })), // valid 4-node tree
        }),
      }),
    };
    const r = await decomposeTree({ task: 'build X then test then package', provider: stub, model: 'gemini-2.5-pro' });
    assert(r.mode === 'society', 'stub society proposal ⇒ mode:society');
    assert(Array.isArray(r.order) && r.order.length === 4, 'decomposeTree returns a topo order of all nodes');
    assert(r.subtasks.every((n) => isNonEmptyString(n.goal) && isValidRole(n.role) && Array.isArray(n.dependsOn) && isNonEmptyString(n.verify)),
      'every emitted node has {goal, role, dependsOn, verify}');
    const pos = Object.fromEntries(r.order.map((id, i) => [id, i]));
    assert(pos.n1 < pos.n4, 'emitted order respects dependencies');
  }

  // 8. END-TO-END fail-safe: garbage / non-society / no-provider ⇒ mode:single, NEVER throws.
  {
    const garbage = { generate: async () => ({ content: 'sorry, I cannot do JSON today' }) };
    const single = { generate: async () => ({ content: '{"mode":"single"}' }) };
    const thrower = { generate: async () => { throw new Error('rate limited'); } };
    const cyclicStub = {
      generate: async () => ({ content: JSON.stringify({
        mode: 'society', rationale: 'x',
        subtasks: [
          { id: 'a', goal: 'A', role: 'implement', dependsOn: ['b'], verify: 'q' },
          { id: 'b', goal: 'B', role: 'test', dependsOn: ['a'], verify: 'q' },
        ] }) }),
    };
    assert((await decomposeTree({ task: 't', provider: garbage })).mode === 'single', 'garbage response ⇒ single');
    assert((await decomposeTree({ task: 't', provider: single })).mode === 'single', 'explicit {mode:single} ⇒ single');
    assert((await decomposeTree({ task: 't', provider: thrower })).mode === 'single', 'provider throw ⇒ single (fail-safe, no crash)');
    assert((await decomposeTree({ task: 't', provider: cyclicStub })).mode === 'single', 'model proposes a CYCLE ⇒ deterministic validator rejects ⇒ single');
    assert((await decomposeTree({ task: 't' })).mode === 'single', 'no provider ⇒ single (never constructs one — Gemini-only)');
  }

  // 9. Deterministic fallback decompositions are valid, reusable benchmark bricks.
  {
    const arc = deterministicFallbackDecomposition({ benchmark: 'arc', brief: 'ARC task' });
    assert(arc && arc.mode === 'society' && arc.subtasks.length === 5, 'ARC deterministic fallback returns 5 verifiable nodes');
    assert(validateTree(arc.subtasks).valid === true, 'ARC deterministic fallback validates');

    const financeNoop = deterministicFallbackDecomposition({ benchmark: 'finance', brief: 'What is the ticker?' });
    assert(financeNoop === null, 'simple finance prompt does not force a society fallback');
    const finance = deterministicFallbackDecomposition({ benchmark: 'finance', brief: 'Compare revenue growth from 10-K filings and calculate the ratio.' });
    assert(finance && validateTree(finance.subtasks).valid === true, 'finance deterministic fallback gates on filing/calculation need');

    const gaia = deterministicFallbackDecomposition({ benchmark: 'gaia', brief: 'Who wrote the report after downloading the pdf and comparing two sources for the earliest date?' });
    assert(gaia && validateTree(gaia.subtasks).valid === true, 'GAIA deterministic fallback gates on research/computation need');
    assert(decompositionSubgoals(arc).length === 5, 'decompositionSubgoals extracts fallback goals');
  }

  console.log('\nALL DECOMPOSE-TREE SELF-TESTS PASSED');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  _selfTest().catch((e) => { console.error(e); process.exit(1); });
}
