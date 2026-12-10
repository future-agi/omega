// tb2-work-container-quality - semantic guard for TB2 producer-side containers.
//
// Docker diff proves that a task container changed. It does not prove that the
// society synthesized a durable deliverable. This component stays oracle-free:
// it only checks whether changed TB2 artifacts look like reusable source,
// public service configuration, or a public execution artifact, not hidden
// answers.
import { fileURLToPath } from "node:url";
import { isTb2ServiceConfigPath, isTb2ServiceOutputPath, safeTb2ArtifactPath } from "./tb2-artifact-paths.mjs";

export const TB2_WORK_CONTAINER_QUALITY_PROTOCOL = "omega-tb2-work-container-quality/v0";

function clean(value, max = 4000) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

function baseName(path = "") {
  return clean(path, 500).replace(/\\/g, "/").split("/").filter(Boolean).pop() || "";
}

function safeArtifactPath(path = "") {
  return safeTb2ArtifactPath(clean(path, 500));
}

function uniqueSafePaths(paths = []) {
  const out = [];
  for (const raw of Array.isArray(paths) ? paths : []) {
    const p = safeArtifactPath(raw);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

export function isTb2AnalysisArtifactPath(path = "") {
  const p = safeArtifactPath(path).toLowerCase();
  if (!p) return false;
  const b = baseName(p).toLowerCase();
  return /(?:^|[_\-.])(disasm|assembly|rodata|dump|decompile|strings|trace|debug|symbol|objdump|gdb|readelf|nm|xxd|hexdump|inspect|scratch|helper|analysis|notes?|plans?|todo|strategy|roadmap|checklist)(?:[_\-.]|$)/i.test(b) ||
    /(?:^|\/)(?:tmp|scratch|analysis|debug|traces?|logs?|plans?)(?:\/|$)/i.test(p) ||
    /(?:disasm|objdump|readelf|decompile|find_strings|dump_rodata|mystery_disasm)/i.test(p);
}

export function isTb2OutputArtifactPath(path = "") {
  const p = safeArtifactPath(path);
  if (!p) return false;
  const b = baseName(path).toLowerCase();
  return isTb2ServiceOutputPath(p) ||
    /\.(?:ppm|png|jpe?g|bmp|gif|webp|wav|mp3|mp4|mov|avi|jsonl?|html?|css)$/i.test(b) ||
    /^(?:image|output|result|answer|render)\.(?:ppm|png|jpe?g|bmp|gif|webp|json|txt|html?)$/i.test(b);
}

export function isTb2DurableSourcePath(path = "") {
  const p = safeArtifactPath(path);
  if (!p || isTb2AnalysisArtifactPath(p) || isTb2OutputArtifactPath(p)) return false;
  if (isTb2ServiceConfigPath(p)) return true;
  const b = baseName(p).toLowerCase();
  if (/^(?:stdout|stderr|test_(?:out|err)|run|latest)\.(?:txt|log|out|err)$/i.test(b)) return false;
  if (/^(?:mystery|main|solution|answer|solver|render|renderer|run|build|makefile|dockerfile)(?:\.[a-z0-9]+)?$/i.test(b)) return true;
  return /\.(?:c|cc|cpp|cxx|h|hh|hpp|py|js|mjs|cjs|ts|go|rs|java|kt|kts|sh|bash|zsh|pl|rb|lua|r|jl|sql|toml|ya?ml|json|ini|cfg|conf|mk)$/i.test(b);
}

function normalizeFileFacts(fileFacts = null) {
  const out = new Map();
  const add = (rawPath, rawFact = {}) => {
    const path = safeArtifactPath(rawPath || rawFact.path);
    if (!path) return;
    const fact = rawFact && typeof rawFact === "object" ? rawFact : {};
    out.set(path, {
      path,
      bytes: Number(fact.bytes ?? fact.size ?? fact.byteCount ?? 0) || 0,
      lines: Number(fact.lines ?? fact.lineCount ?? 0) || 0,
      sample: clean(fact.sample ?? fact.head ?? fact.content ?? "", 12000),
      exists: fact.exists !== false,
    });
  };
  if (Array.isArray(fileFacts)) {
    for (const fact of fileFacts) add(fact && fact.path, fact);
  } else if (fileFacts && typeof fileFacts === "object") {
    for (const [path, fact] of Object.entries(fileFacts)) add(path, fact);
  }
  return out;
}

function meaningfulSourceLineCount(sample = "") {
  return clean(sample, 12000).split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^\/[/*]/.test(line) && !/^\*/.test(line) && !/^#\s*(?:include|!)/.test(line))
    .length;
}

export function tb2SourceLooksShallow(path = "", fact = null) {
  if (!fact || fact.exists === false) return false;
  if (isTb2ServiceConfigPath(path)) return false;
  const sample = clean(fact.sample, 12000);
  const bytes = Number(fact.bytes || 0);
  const lines = Number(fact.lines || 0);
  const meaningful = meaningfulSourceLineCount(sample);
  const b = baseName(path).toLowerCase();
  const skeletonText = /\bskeleton\b/i.test(sample);
  const progressStub = /Progress:\s*100\.0%|Rendering complete|Wrote image to image\.ppm|Done\./i.test(sample);
  const finderOnlyScript = bytes <= 1800 && meaningful <= 45 &&
    /\b(?:os\.walk|find\s+\/|find_file|locat(?:e|or)|search(?:ing)?\s+for)\b/i.test(sample) &&
    /\b(?:print|console\.log|echo)\b/i.test(sample) &&
    !/\b(?:open\([^,\n]+,\s*['"][wa]|write\(|json\.dump|np\.save|numpy\.save|to_csv|subprocess\.(?:run|call|check_call|check_output)\s*\(|exec\(|spawn\(|make|gcc|clang|pytest|python3?\s+[^\n;&|]+)\b/i.test(sample);
  const onlyPrints = meaningful > 0 && meaningful <= 8 &&
    !/\b(for|while|if|switch|case|malloc|fopen|open\(|write\(|read\(|exec|spawn|subprocess|numpy|PIL|Image|struct|math|sin|cos|sqrt|ray|trace|render)\b/i.test(sample);
  if ((skeletonText || progressStub) && bytes <= 1200) return true;
  if (finderOnlyScript) return true;
  if (/^(?:mystery|solution|answer|main)\.(?:c|cc|cpp|py|js|sh)$/i.test(b) && bytes > 0 && bytes < 320 && lines <= 20) return true;
  if (bytes > 0 && bytes < 180 && meaningful <= 4) return true;
  return onlyPrints && bytes <= 900 && lines <= 35;
}

export function classifyTb2WorkContainerPaths(paths = [], fileFacts = null) {
  const safePaths = uniqueSafePaths(paths);
  const facts = normalizeFileFacts(fileFacts);
  const outputPaths = [];
  const analysisPaths = [];
  const durableSourcePaths = [];
  const shallowSourcePaths = [];
  const materialSourcePaths = [];
  const otherPaths = [];

  for (const path of safePaths) {
    if (isTb2AnalysisArtifactPath(path)) {
      analysisPaths.push(path);
      continue;
    }
    if (isTb2OutputArtifactPath(path)) {
      outputPaths.push(path);
      continue;
    }
    if (isTb2DurableSourcePath(path)) {
      durableSourcePaths.push(path);
      const fact = facts.get(path);
      if (fact && tb2SourceLooksShallow(path, fact)) shallowSourcePaths.push(path);
      else if (fact && fact.exists !== false) materialSourcePaths.push(path);
      continue;
    }
    otherPaths.push(path);
  }

  return {
    protocol: TB2_WORK_CONTAINER_QUALITY_PROTOCOL,
    paths: safePaths,
    pathCount: safePaths.length,
    outputPaths,
    outputCount: outputPaths.length,
    analysisPaths,
    analysisCount: analysisPaths.length,
    durableSourcePaths,
    durableSourceCount: durableSourcePaths.length,
    shallowSourcePaths,
    shallowSourceCount: shallowSourcePaths.length,
    materialSourcePaths,
    materialSourceCount: materialSourcePaths.length,
    otherPaths,
    otherCount: otherPaths.length,
    factCount: facts.size,
  };
}

export function tb2WorkContainerSemanticQuality({ proof = null, fileFacts = null, env = process.env } = {}) {
  const enabledRaw = env && Object.prototype.hasOwnProperty.call(env, "OMEGA_TB2_WORK_CONTAINER_SEMANTIC_PROOF")
    ? env.OMEGA_TB2_WORK_CONTAINER_SEMANTIC_PROOF
    : undefined;
  const enabled = !["0", "false", "off", "no", "disabled"].includes(clean(enabledRaw, 40).toLowerCase());
  const p = proof && typeof proof === "object" ? proof : {};
  const paths = uniqueSafePaths(p.meaningfulPaths || p.paths || []);
  const facts = fileFacts || p.fileFacts || null;
  const shape = classifyTb2WorkContainerPaths(paths, facts);
  const base = {
    protocol: TB2_WORK_CONTAINER_QUALITY_PROTOCOL,
    enabled,
    ok: false,
    weak: true,
    reason: "no-semantic-deliverable",
    ...shape,
  };
  if (!enabled) return { ...base, ok: true, weak: false, reason: "disabled" };
  if (p.ok !== true) return { ...base, reason: "no-structural-proof" };
  if (!shape.pathCount) return { ...base, reason: "no-safe-app-paths" };
  if (shape.materialSourceCount > 0) {
    return { ...base, ok: true, weak: false, reason: "material-deliverable-source" };
  }
  if (shape.durableSourceCount > 0 && shape.factCount === 0) {
    return { ...base, ok: true, weak: false, reason: "source-path-present-no-file-facts" };
  }
  if (shape.durableSourceCount > 0 && shape.shallowSourceCount >= shape.durableSourceCount) {
    return { ...base, reason: "shallow-deliverable-source" };
  }
  if (shape.analysisCount > 0 && shape.outputCount > 0) {
    return { ...base, reason: "analysis-output-without-material-deliverable" };
  }
  if (shape.analysisCount > 0 && shape.otherCount === 0) {
    return { ...base, reason: "analysis-only-work-container" };
  }
  if (shape.outputCount > 0 && shape.durableSourceCount === 0) {
    return { ...base, reason: "output-without-material-deliverable" };
  }
  return { ...base, ok: true, weak: false, reason: "non-analysis-work-container-change" };
}

export function tb2WorkContainerSemanticWeak(proof = null) {
  if (!proof || typeof proof !== "object") return false;
  if (proof.semanticQuality && typeof proof.semanticQuality === "object") return proof.semanticQuality.ok !== true;
  return tb2WorkContainerSemanticQuality({ proof }).ok !== true;
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[tb2-work-container-quality-selftest] FAIL " + name));
  const skeletonProof = {
    ok: true,
    meaningfulPaths: ["/app/image.ppm", "/app/mystery.c", "/app/mystery_disasm.txt", "/app/decompile_helper.py"],
  };
  const skeletonFacts = [
    { path: "/app/mystery.c", bytes: 209, lines: 9, sample: "/* Skeleton mystery.c */\n#include <stdio.h>\nint main(){\nprintf(\"Progress: 100.0%\\n\");\nprintf(\"Rendering complete\\n\");\nprintf(\"Wrote image to image.ppm\\n\");\nprintf(\"Done.\\n\");\n}" },
  ];
  const weak = tb2WorkContainerSemanticQuality({ proof: skeletonProof, fileFacts: skeletonFacts });
  ok("skeleton plus analysis/image is weak", weak.ok === false && weak.reason === "shallow-deliverable-source");
  const renderer = tb2WorkContainerSemanticQuality({
    proof: { ok: true, meaningfulPaths: ["/app/image.ppm", "/app/renderer.c"] },
    fileFacts: [{ path: "/app/renderer.c", bytes: 4096, lines: 160, sample: "double ray_trace(int x,int y){ for(int i=0;i<8;i++){ if (x) return sqrt(y); } return 0; }" }],
  });
  ok("material renderer source is accepted", renderer.ok === true && renderer.reason === "material-deliverable-source");
  const imageOnly = tb2WorkContainerSemanticQuality({ proof: { ok: true, meaningfulPaths: ["/app/image.ppm"] } });
  ok("image-only container is weak", imageOnly.ok === false && imageOnly.reason === "output-without-material-deliverable");
  const planOnly = tb2WorkContainerSemanticQuality({
    proof: { ok: true, meaningfulPaths: ["/app/plan.txt"] },
    fileFacts: [{ path: "/app/plan.txt", bytes: 190, lines: 5, sample: "Plan:\n1. Inspect files.\n2. Build.\n3. Fix.\n4. Verify.\n" }],
  });
  ok("plan-only container is analysis-only weak", planOnly.ok === false && planOnly.reason === "analysis-only-work-container");
  const planPlusOutput = tb2WorkContainerSemanticQuality({
    proof: { ok: true, meaningfulPaths: ["/app/plan.txt", "/app/result.json"] },
    fileFacts: [{ path: "/app/plan.txt", bytes: 64, lines: 4, sample: "Plan only" }, { path: "/app/result.json", bytes: 2, lines: 1, sample: "{}" }],
  });
  ok("plan plus output without source is weak", planPlusOutput.ok === false && planPlusOutput.reason === "analysis-output-without-material-deliverable");
  const finderOnly = tb2WorkContainerSemanticQuality({
    proof: { ok: true, meaningfulPaths: ["/app/find_oligotm.py"] },
    fileFacts: [{
      path: "/app/find_oligotm.py",
      bytes: 365,
      lines: 17,
      sample: "import os\nimport sys\nimport subprocess\n\ndef find_file(name):\n    for root, dirs, files in os.walk('/'):\n        if name in files:\n            return os.path.join(root, name)\n    return None\n\ndef main():\n    print(\"Searching for oligotm...\")\n    oligotm_path = find_file('oligotm')\n    print(\"Found oligotm at:\", oligotm_path)\n\nif __name__ == '__main__':\n    main()\n",
    }],
  });
  ok("finder-only source is shallow", finderOnly.ok === false && finderOnly.reason === "shallow-deliverable-source");
  const sourceNoFacts = tb2WorkContainerSemanticQuality({ proof: { ok: true, meaningfulPaths: ["/app/solver.py"] } });
  ok("source path without file facts fails open", sourceNoFacts.ok === true && sourceNoFacts.reason === "source-path-present-no-file-facts");
  const serviceProof = tb2WorkContainerSemanticQuality({
    proof: { ok: true, meaningfulPaths: ["/git/server/hooks/post-receive", "/var/www/html/index.html"] },
    fileFacts: [{ path: "/git/server/hooks/post-receive", bytes: 91, lines: 3, sample: "#!/bin/sh\ngit --work-tree=/var/www/html --git-dir=/git/server checkout -f master\n" }],
  });
  ok("service hook and webroot are semantic TB2 artifacts", serviceProof.ok === true && serviceProof.durableSourcePaths.includes("/git/server/hooks/post-receive"));
  ok("explicit semantic quality controls weak predicate", tb2WorkContainerSemanticWeak({ ok: true, semanticQuality: weak }) === true && tb2WorkContainerSemanticWeak({ ok: true, semanticQuality: renderer }) === false);
  console.log("[tb2-work-container-quality-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
