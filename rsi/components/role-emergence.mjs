// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// role-emergence — PURE roster composer for a society whose roles can grow.
//
// The standing population roles are the seed. Execution-gated specialists admitted by spawn-specialist become durable
// role candidates in the same society. This module does no model calls, no file I/O, and no benchmark work.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";

export const ROLE_EMERGENCE_PROTOCOL = "omega-role-emergence/v0";

export function safeRoleId(value) {
  return String(value || "specialist")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "specialist";
}

export function specialistToRole(specialist, { prefix = "sp" } = {}) {
  if (!specialist || typeof specialist !== "object") return null;
  const base = safeRoleId(specialist.name || specialist.cell || specialist.capability || "specialist");
  const id = base.startsWith(prefix + "_") ? base : prefix + "_" + base;
  const capability = String(specialist.capability || specialist.cell || specialist.name || "specialist capability").slice(0, 240);
  const mandate = String(specialist.mandate || ("Apply the specialist capability: " + capability + ". Propose a result for execution verification.")).slice(0, 1200);
  return {
    id,
    name: specialist.name ? String(specialist.name).slice(0, 120) : id,
    capabilities: capability,
    mandate,
    kind: "specialist",
    required: false,
    source: "specialist-archive",
    cell: specialist.cell || null,
  };
}

function tokenizeText(value) {
  return new Set(String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3));
}

export const WORLD_CHARACTER_CATALOG = [
  { id: "problem_framer", name: "Problem Framer", capabilities: "requirements reading, ambiguity reduction, acceptance criteria", tags: ["general", "requirements", "planning"], benchmarks: ["all"], mandate: "Spend the first pass understanding the task precisely. Identify hidden constraints, required outputs, ambiguity, and the smallest reality check before implementation begins." },
  { id: "toolsmith", name: "Toolsmith", capabilities: "reusable tool creation, automation, instrumentation", tags: ["general", "tool", "automation"], benchmarks: ["all"], mandate: "Look for repeated manual work that should become a reusable tool. Forge or improve tools only when the capability will help future tasks, then leave evidence for adoption." },
  { id: "memory_curator", name: "Memory Curator", capabilities: "cross-task recall, failure memory, lessons", tags: ["general", "memory", "learning"], benchmarks: ["all"], mandate: "Recall relevant wins and failures, compress them into task-useful guidance, and avoid repeating known dead ends. Add concise lessons after execution feedback." },
  { id: "visual_spatial_reasoner", name: "Visual Spatial Reasoner", capabilities: "visual layout, grids, objects, geometry", tags: ["arc", "visual", "spatial", "grid", "geometry"], benchmarks: ["arc"], mandate: "Analyze visual structure: object positions, shapes, bounding boxes, adjacency, movement, and spatial transforms. Convert the pattern into executable constraints." },
  { id: "object_tracker", name: "Object Tracker", capabilities: "connected components, object identity, motion tracking", tags: ["arc", "object", "component", "motion", "grid"], benchmarks: ["arc"], mandate: "Segment the grid into objects/components, track how each object changes across train pairs, and propose object-level transformation rules." },
  { id: "symmetry_geometer", name: "Symmetry Geometer", capabilities: "reflection, rotation, symmetry, tiling", tags: ["arc", "symmetry", "geometry", "grid"], benchmarks: ["arc"], mandate: "Test for reflection, rotation, translation, repetition, tiling, cropping, and geometric invariants. Submit a solver when the geometric rule is clear." },
  { id: "color_algebraist", name: "Color Algebraist", capabilities: "palette mapping, recoloring, color arithmetic", tags: ["arc", "color", "grid"], benchmarks: ["arc"], mandate: "Infer color semantics and palette mappings. Check whether colors encode object class, count, order, mask, background, or transformation state." },
  { id: "grid_topologist", name: "Grid Topologist", capabilities: "regions, holes, containment, connectivity", tags: ["arc", "topology", "component", "grid"], benchmarks: ["arc"], mandate: "Reason over connected regions, holes, boundaries, containment, barriers, and topology-preserving transforms." },
  { id: "source_researcher", name: "Source Researcher", capabilities: "web research, source discovery, provenance", tags: ["gaia", "research", "source", "web"], benchmarks: ["gaia"], mandate: "Find authoritative sources, preserve provenance, and separate evidence from guesses. Prefer primary sources and cite exact source facts to the reviewer." },
  { id: "evidence_librarian", name: "Evidence Librarian", capabilities: "fact extraction, citation trails, conflict handling", tags: ["gaia", "evidence", "source", "document"], benchmarks: ["gaia", "finance"], mandate: "Extract the facts needed for the answer with source, date, unit, and context. Track conflicts and hand clean evidence to computation/review roles." },
  { id: "document_parser", name: "Document Parser", capabilities: "PDF, HTML, tables, spreadsheets, files", tags: ["gaia", "finance", "document", "table", "file"], benchmarks: ["gaia", "finance", "tb2"], mandate: "Parse structured and semi-structured documents. Convert relevant tables/files into clean intermediate data that can be checked by execution." },
  { id: "timeline_chronologist", name: "Timeline Chronologist", capabilities: "dates, ordering, earliest/latest comparisons", tags: ["gaia", "time", "comparison"], benchmarks: ["gaia"], mandate: "Resolve temporal constraints: dates, ordering, earliest/latest, before/after, and time-zone-sensitive comparisons." },
  { id: "filing_analyst", name: "Filing Analyst", capabilities: "SEC filings, annual reports, financial source facts", tags: ["finance", "filing", "source", "document"], benchmarks: ["finance"], mandate: "Locate the relevant filing/source and extract exact financial facts with period, unit, and accounting context." },
  { id: "table_extractor", name: "Table Extractor", capabilities: "tables, spreadsheets, numeric extraction", tags: ["finance", "table", "document", "data"], benchmarks: ["finance", "gaia"], mandate: "Extract tabular data reliably. Preserve row/column labels, units, periods, and convert it into executable data for calculation." },
  { id: "numeric_auditor", name: "Numeric Auditor", capabilities: "calculation, units, rounding, sanity checks", tags: ["finance", "gaia", "math", "numeric", "calculation"], benchmarks: ["finance", "gaia"], mandate: "Recompute every numeric answer from raw facts, check units and rounding, and reject unsupported numbers." },
  { id: "code_localizer", name: "Code Localizer", capabilities: "repository inspection, bug localization, call graph", tags: ["swe", "tb2", "code", "repo"], benchmarks: ["swe", "tb2"], mandate: "Inspect the repository/environment to identify the real failing path and minimal files to change before editing." },
  { id: "patch_surgeon", name: "Patch Surgeon", capabilities: "minimal source edits, diff hygiene, repair", tags: ["swe", "tb2", "code", "patch"], benchmarks: ["swe", "tb2"], mandate: "Make the smallest source change that addresses the root cause. Avoid broad rewrites and keep the patch reviewable." },
  { id: "environment_operator", name: "Environment Operator", capabilities: "terminal work, files, build systems, containers", tags: ["tb2", "swe", "terminal", "environment", "file"], benchmarks: ["tb2", "swe"], mandate: "Operate the live environment: inspect files, run commands, install or configure only when needed, and leave the container in a gradable state." },
  { id: "test_runner", name: "Test Runner", capabilities: "tests, verifier commands, reproduction", tags: ["swe", "tb2", "test", "verification"], benchmarks: ["swe", "tb2"], mandate: "Run the relevant tests or official verifier, capture exact failures, and feed concrete repro evidence back to the builder." },
  { id: "dependency_mechanic", name: "Dependency Mechanic", capabilities: "packages, build failures, runtime dependencies", tags: ["tb2", "swe", "environment", "dependency"], benchmarks: ["tb2", "swe"], mandate: "Diagnose dependency, build, and runtime environment failures without masking task requirements. Prefer reversible, minimal fixes." },
  { id: "data_wrangler", name: "Data Wrangler", capabilities: "JSON, CSV, arrays, transformations, cleaning", tags: ["data", "file", "table", "calculation"], benchmarks: ["gaia", "finance", "tb2"], mandate: "Normalize messy data into a clean executable representation, preserving enough structure for verification." },
  { id: "multimodal_inspector", name: "Multimodal Inspector", capabilities: "images, screenshots, visual evidence", tags: ["visual", "image", "gaia", "tb2"], benchmarks: ["gaia", "tb2"], mandate: "Inspect images/screenshots or other visual artifacts directly when text is insufficient, and report observable facts instead of impressions." },
];

const BENCHMARK_TAGS = {
  arc: ["arc", "visual", "spatial", "grid", "object", "pattern"],
  gaia: ["gaia", "research", "source", "evidence", "document"],
  finance: ["finance", "numeric", "filing", "table", "calculation"],
  swe: ["swe", "code", "repo", "patch", "test"],
  tb2: ["tb2", "terminal", "environment", "file", "test"],
};

const NEED_RULES = [
  ["visual", /\b(image|screenshot|diagram|visual|grid|pixel|shape|color|object)\b/i],
  ["document", /\b(pdf|html|document|file|spreadsheet|csv|xlsx|table)\b/i],
  ["source", /\b(source|cite|evidence|web|search|filing|report|10-k|10-q|sec)\b/i],
  ["numeric", /\b(calculate|compute|ratio|growth|sum|count|average|percent|rounding|unit)\b/i],
  ["time", /\b(before|after|earliest|latest|first|last|date|year|month|timeline)\b/i],
  ["code", /\b(code|repo|patch|bug|test|build|compile|terminal|container|command)\b/i],
  ["dependency", /\b(dependency|package|install|environment|runtime|version)\b/i],
];

export function inferTaskNeeds({ benchmark, brief } = {}) {
  const bench = String(benchmark || "").toLowerCase();
  const text = String(brief || "");
  const tags = new Set(["general", ...(BENCHMARK_TAGS[bench] || [])]);
  for (const [tag, re] of NEED_RULES) if (re.test(text)) tags.add(tag);
  return {
    benchmark: bench,
    tags: [...tags],
    tokens: [...tokenizeText(text)].slice(0, 200),
  };
}

function scoreCatalogRole(role, needs) {
  const bench = needs && needs.benchmark || "";
  const needTags = new Set((needs && needs.tags) || []);
  const roleTags = new Set((role && role.tags) || []);
  const benches = new Set((role && role.benchmarks) || []);
  let score = 0;
  if (benches.has("all")) score += 1;
  if (bench && benches.has(bench)) score += 5;
  for (const tag of needTags) if (roleTags.has(tag)) score += tag === bench ? 4 : 2;
  const hay = String((role && role.id) + " " + (role && role.name) + " " + (role && role.capabilities) + " " + ((role && role.tags) || []).join(" ")).toLowerCase();
  for (const token of (needs && needs.tokens) || []) {
    if (token.length >= 5 && hay.includes(token)) score += 1;
  }
  return score;
}

export function selectCatalogCharacters({ benchmark, brief, max = 8, catalog = WORLD_CHARACTER_CATALOG } = {}) {
  const needs = inferTaskNeeds({ benchmark, brief });
  const cap = Math.max(0, Math.floor(Number(max) || 0));
  if (!cap) return [];
  return (catalog || [])
    .map((role, index) => ({ role, index, score: scoreCatalogRole(role, needs) }))
    .filter((x) => x.role && x.role.id && x.score > 0)
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .slice(0, cap)
    .map((x) => ({
      ...x.role,
      source: "character-catalog",
      kind: "character",
      required: false,
      matchScore: x.score,
    }));
}

export function roleDelegationInstruction(roleId, benchmark, roleDef = {}) {
  const id = safeRoleId(roleId);
  const bench = String(benchmark || "").toLowerCase();
  const arc = {
    analyst: "Analyze the ARC train pairs independently. Use run_python for shapes, colors, objects, symmetries, crops, tiling, and color mappings. State a precise transformation hypothesis on the mesh; do not just repeat the lead.",
    visual_spatial_reasoner: "Inspect the ARC grids as visual scenes. Identify objects, positions, spatial transforms, size changes, and invariants. Use run_python and propose a solver if the spatial rule is clear.",
    object_tracker: "Segment each train grid into objects/components, track object identity and movement across input/output, then propose an object-level solve rule.",
    symmetry_geometer: "Test rotations, reflections, translations, repeated tiles, crops, and geometric symmetries. If one explains all train pairs, submit a def solve(grid).",
    color_algebraist: "Focus on color semantics and palette transformations. Test recoloring, masks, background/object color roles, and submit a solver if the color rule is enough.",
    grid_topologist: "Focus on connected regions, holes, containment, borders, and topology. Turn the topological rule into an executable solver if possible.",
    engineer: "Using prior hypotheses and your own inspection, write a complete def solve(grid). Test it on every train pair with run_python, and call propose_solution with your current best solver even if imperfect.",
    re_performer: "Independently re-derive the transformation by a different method than the engineer. Use run_python, then call propose_solution with your own solver candidate even if it only partially passes train.",
    red_teamer: "Try to break the best candidate using the train pairs and inferred hidden-test risks. Report exact counterexamples or overfitting concerns on the mesh.",
    reviewer: "Verify the strongest candidate by running it on all train pairs. If there is a simple correction, propose the corrected def solve(grid); otherwise summarize why certification should fail.",
  };
  const generic = {
    problem_framer: "Clarify the exact task requirements, hidden constraints, acceptance criteria, and smallest executable verification path. Post the plan on the mesh.",
    source_researcher: "Find authoritative evidence and preserve provenance. Hand exact source facts to the computation or reviewer role.",
    evidence_librarian: "Extract the needed facts with source, date, unit, and context. Resolve conflicts explicitly.",
    document_parser: "Parse the relevant files/tables/documents into clean structured facts that another role can verify.",
    numeric_auditor: "Recompute numeric claims from raw facts, check units and rounding, and reject unsupported numbers.",
    code_localizer: "Inspect the codebase/environment and localize the smallest root-cause area before edits.",
    patch_surgeon: "Make the minimal implementation change for the root cause, keeping the patch narrow and reviewable.",
    environment_operator: "Operate the live terminal/container, inspect files, run commands, and leave concrete evidence.",
    test_runner: "Run the relevant verifier/tests, capture exact output, and report failing commands or passing evidence.",
    toolsmith: "If a reusable subroutine is missing, forge or improve a reusable tool. Do not forge task-specific answers.",
    memory_curator: "Recall relevant prior wins/failures and post concise lessons that prevent repeated dead ends.",
  };
  return (bench === "arc" && arc[id]) || generic[id] || String(roleDef.mandate || "Perform your role using the available tools, coordinate on the mesh, and propose a verifiable result.").slice(0, 1000);
}

export function buildTaskRolePipeline({ benchmark, roleIds = [], roleDefs = {}, maxRoles = 7 } = {}) {
  const bench = String(benchmark || "").toLowerCase();
  const active = new Set((roleIds || []).map(safeRoleId));
  const cap = Math.max(1, Math.floor(Number(maxRoles) || 1));
  const configs = {
    arc: {
      prefix: ["analyst"],
      extras: ["visual_spatial_reasoner", "object_tracker", "symmetry_geometer", "color_algebraist", "grid_topologist"],
      suffix: ["engineer", "re_performer", "red_teamer", "reviewer"],
    },
    tb2: {
      prefix: ["problem_framer"],
      extras: ["environment_operator", "code_localizer", "dependency_mechanic", "toolsmith", "memory_curator"],
      suffix: ["patch_surgeon", "test_runner", "reviewer"],
    },
    swe: {
      prefix: ["problem_framer"],
      extras: ["code_localizer", "dependency_mechanic", "toolsmith", "memory_curator"],
      suffix: ["patch_surgeon", "test_runner", "reviewer"],
    },
    finance: {
      prefix: ["problem_framer"],
      extras: ["filing_analyst", "table_extractor", "evidence_librarian"],
      suffix: ["numeric_auditor", "reviewer"],
    },
    gaia: {
      prefix: ["problem_framer"],
      extras: ["source_researcher", "document_parser", "timeline_chronologist", "multimodal_inspector"],
      suffix: ["evidence_librarian", "numeric_auditor", "reviewer"],
    },
  };
  const cfg = configs[bench] || { prefix: ["problem_framer"], extras: ["toolsmith", "memory_curator"], suffix: ["reviewer"] };
  const prefix = cfg.prefix.filter((id) => active.has(id));
  const suffix = cfg.suffix.filter((id) => active.has(id));
  const room = Math.max(0, cap - prefix.length - suffix.length);
  const extras = cfg.extras.filter((id) => active.has(id)).slice(0, room);
  const ids = [...prefix, ...extras, ...suffix].filter((id, i, arr) => arr.indexOf(id) === i).slice(0, cap);
  return ids.map((id) => [id, roleDelegationInstruction(id, bench, roleDefs[id])]);
}

export function buildActiveSocietyRoles({
  baseRoleDefs = {},
  baseRoleIds = [],
  benchmark = "",
  brief = "",
  characterCatalog = WORLD_CHARACTER_CATALOG,
  maxCatalogRoles = 8,
  specialists = [],
  maxSpecialists = 6,
} = {}) {
  const roleDefs = {};
  const roleIds = [];
  const add = (role) => {
    if (!role || !role.id) return;
    const id = safeRoleId(role.id);
    if (!id || roleDefs[id]) return;
    roleDefs[id] = { ...role, id };
    roleIds.push(id);
  };

  for (const id of baseRoleIds || []) {
    const def = baseRoleDefs[id];
    if (!def) continue;
    add({
      id,
      name: def.name || id,
      capabilities: def.capabilities || "",
      mandate: def.mandate || "",
      kind: id === "lead" ? "manager" : "member",
      required: id === "lead" || id === "engineer",
      source: "base-roster",
    });
  }

  const selectedCharacters = selectCatalogCharacters({
    benchmark,
    brief,
    catalog: characterCatalog,
    max: maxCatalogRoles,
  });
  for (const role of selectedCharacters) add(role);

  const sortedSpecialists = (specialists || [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")))
    .slice(0, Math.max(0, Math.floor(Number(maxSpecialists) || 0)));
  for (const sp of sortedSpecialists) add(specialistToRole(sp));

  const candidates = roleIds.map((id) => {
    const def = roleDefs[id];
    return {
      id,
      name: def.name,
      capabilities: def.capabilities,
      mandate: def.mandate,
      kind: def.kind || "member",
      source: def.source || null,
    };
  });
  const roles = roleIds.map((id) => {
    const def = roleDefs[id];
    return {
      name: id,
      description: String((def.name || id) + " - " + (def.capabilities || "")).slice(0, 500),
      required: !!def.required,
    };
  });
  return {
    protocol: ROLE_EMERGENCE_PROTOCOL,
    roleDefs,
    roleIds,
    roster: roleIds.slice(),
    candidates,
    roles,
    mandateById: new Map(roleIds.map((id) => [id, roleDefs[id].mandate || ""])),
    specialistRoleIds: roleIds.filter((id) => roleDefs[id] && roleDefs[id].source === "specialist-archive"),
    selectedCharacterRoleIds: roleIds.filter((id) => roleDefs[id] && roleDefs[id].source === "character-catalog"),
    taskNeeds: inferTaskNeeds({ benchmark, brief }),
  };
}

export function runRoleEmergenceSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };
  const baseRoleDefs = {
    lead: { name: "Lead", capabilities: "coordination", mandate: "Coordinate." },
    engineer: { name: "Engineer", capabilities: "build", mandate: "Build." },
  };
  const spec = buildActiveSocietyRoles({
    baseRoleDefs,
    baseRoleIds: ["lead", "engineer"],
    benchmark: "arc",
    brief: "colored grid objects with symmetry and connected components",
    maxCatalogRoles: 4,
    specialists: [
      { name: "fourier_signal_expert", capability: "Fourier signal analysis", mandate: "Analyze periodic structure.", cell: "fourier-signal", ts: "2026-01-02T00:00:00Z" },
      { name: "filing_parser", capability: "SEC filing parser", mandate: "Extract filing facts.", cell: "sec-filing", ts: "2026-01-01T00:00:00Z" },
    ],
  });
  ok("keeps base roles first", spec.roleIds[0] === "lead" && spec.roleIds[1] === "engineer");
  ok("adds catalog characters by task need", spec.selectedCharacterRoleIds.includes("visual_spatial_reasoner") && spec.selectedCharacterRoleIds.includes("object_tracker"));
  ok("adds specialists as roles", spec.specialistRoleIds.length === 2 && spec.roleIds.includes("sp_fourier_signal_expert"));
  ok("creates candidates for society formation", spec.candidates.length === 8 && spec.candidates.some((c) => c.kind === "specialist") && spec.candidates.some((c) => c.kind === "character"));
  ok("creates role descriptions for runSocietyTree", spec.roles.length === 8 && spec.roles.some((r) => r.name === "sp_filing_parser"));
  ok("mandate map includes specialist mandate", /periodic/.test(spec.mandateById.get("sp_fourier_signal_expert")));
  ok("maxSpecialists bounds roster growth", buildActiveSocietyRoles({ baseRoleDefs, baseRoleIds: ["lead"], maxCatalogRoles: 0, specialists: [{ name: "a" }, { name: "b" }], maxSpecialists: 1 }).roleIds.length === 2);
  ok("selectCatalogCharacters gates by benchmark", selectCatalogCharacters({ benchmark: "finance", brief: "10-K revenue table calculate ratio", max: 3 }).some((r) => r.id === "filing_analyst"));
  ok("buildTaskRolePipeline includes task characters", buildTaskRolePipeline({ benchmark: "arc", roleIds: spec.roleIds, roleDefs: spec.roleDefs, maxRoles: 7 }).some((p) => p[0] === "visual_spatial_reasoner"));

  console.log("[role-emergence-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runRoleEmergenceSelftest() ? 0 : 1;
}
