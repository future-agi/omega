// component-wiring-qc - join organ inventory, coverage, and activation evidence.
//
// This is read-only proof plumbing. It does not bless benchmark quality; it only
// answers whether each catalog organ is present, exported, covered, and runtime
// active in the current evidence set.

import { fileURLToPath } from "node:url";
import { csvEscape } from "./proof-csv.mjs";

export const COMPONENT_WIRING_QC_PROTOCOL = "omega-component-wiring-qc/v0";

export const COMPONENT_WIRING_QC_COLUMNS = [
  "organ_id",
  "layer",
  "component_path",
  "cataloged",
  "component_file",
  "public_export",
  "selftest_entrypoint",
  "proof_matrix_row",
  "coverage_status",
  "activation_status",
  "activation_signal",
  "activation_latest_ts",
  "activation_task_key",
  "wiring_status",
  "runtime_status",
  "proof_status",
  "gap_or_next_probe",
];

const PASS_COVERAGE = new Set([
  "PASS_COMPONENT",
  "PASS_RUNTIME",
  "PASS_RUNTIME_WITH_GAP",
  "PASS_COMPONENT_WITH_RUNTIME_GAP",
  "RUNTIME_ONLY_WITH_GAP",
]);

export function parseCsv(text = "") {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const input = String(text || "");
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (quoted) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((value) => value.length)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((value) => value.length)) rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] || ""])));
}

export { csvEscape };

export function rowsToCsv(rows = [], columns = COMPONENT_WIRING_QC_COLUMNS) {
  return [
    columns.map(csvEscape).join(","),
    ...rows.map((row) => columns.map((column) => csvEscape(row[column])).join(",")),
  ].join("\n") + "\n";
}

export function organComponentPath(organ = {}) {
  return String(organ.component || "").startsWith("runtime/")
    ? "rsi/" + organ.component
    : "rsi/components/" + organ.component;
}

export function organExportSpec(organ = {}) {
  return String(organ.component || "").startsWith("runtime/")
    ? "./" + organ.component
    : "./components/" + organ.component;
}

export function hasSelftestEntrypoint(source = "") {
  const text = String(source || "");
  return /process\.argv/.test(text) && (/--selftest|selftest|ALL PASS|FAILURE\(S\)|self-test/i.test(text));
}

function yesNo(value) {
  return value ? "yes" : "no";
}

function classifyProof({ wiringOk, activationStatus, coverageStatus, gap = "" }) {
  if (!wiringOk) return "WIRING_FAIL";
  if (activationStatus !== "RUNTIME_ACTIVE") return "NO_RUNTIME_SIGNAL";
  if (!PASS_COVERAGE.has(coverageStatus)) return "COVERAGE_GAP";
  if (/WITH_.*GAP|RUNTIME_ONLY_WITH_GAP/.test(coverageStatus) || /pending|not(?: yet)? proven|gap|needs/i.test(gap)) {
    return "ACTIVE_WITH_GAP";
  }
  return "ACTIVE_PROVEN";
}

export function buildComponentWiringQcRows({
  organs = [],
  coverageRows = [],
  activationRows = [],
  indexText = "",
  existsPath = () => false,
  readText = () => "",
} = {}) {
  const coverageById = new Map((coverageRows || []).map((row) => [row.organ_id, row]));
  const activationById = new Map((activationRows || []).map((row) => [row.organ_id, row]));
  return (organs || []).map((organ) => {
    const componentPath = organComponentPath(organ);
    const coverage = coverageById.get(organ.id) || {};
    const activation = activationById.get(organ.id) || {};
    const fileExists = existsPath(componentPath);
    const source = fileExists ? readText(componentPath) : "";
    const exported = String(indexText || "").includes(organExportSpec(organ));
    const layerOk = !coverage.layer || coverage.layer === organ.layer;
    const pathOk = !coverage.component_path || coverage.component_path === componentPath;
    const coveragePresent = !!coverage.organ_id;
    const coverageKnown = !coverage.coverage_status || PASS_COVERAGE.has(coverage.coverage_status);
    const wiringOk = !!organ.id && fileExists && exported && coveragePresent && layerOk && pathOk && coverageKnown;
    const activationStatus = activation.activation_status || "NO_RUNTIME_SIGNAL";
    const proofStatus = classifyProof({
      wiringOk,
      activationStatus,
      coverageStatus: coverage.coverage_status || "",
      gap: coverage.gap_or_next_probe || "",
    });

    return {
      organ_id: organ.id || "",
      layer: organ.layer || "",
      component_path: componentPath,
      cataloged: "yes",
      component_file: yesNo(fileExists),
      public_export: yesNo(exported),
      selftest_entrypoint: yesNo(hasSelftestEntrypoint(source)),
      proof_matrix_row: coverage.proof_matrix_row || "",
      coverage_status: coverage.coverage_status || "NO_COVERAGE_ROW",
      activation_status: activationStatus,
      activation_signal: activation.signal || "",
      activation_latest_ts: activation.latest_ts || "",
      activation_task_key: activation.task_key || "",
      wiring_status: wiringOk ? "PASS" : "FAIL",
      runtime_status: activationStatus === "RUNTIME_ACTIVE" ? "ACTIVE" : "NO_RUNTIME_SIGNAL",
      proof_status: proofStatus,
      gap_or_next_probe: coverage.gap_or_next_probe || "Missing coverage row or runtime proof",
    };
  });
}

export function componentWiringQcSummary(rows = []) {
  const total = rows.length;
  const wiringPass = rows.filter((row) => row.wiring_status === "PASS").length;
  const runtimeActive = rows.filter((row) => row.runtime_status === "ACTIVE").length;
  const activeProven = rows.filter((row) => row.proof_status === "ACTIVE_PROVEN").length;
  const activeWithGap = rows.filter((row) => row.proof_status === "ACTIVE_WITH_GAP").length;
  const failures = rows.filter((row) => row.wiring_status !== "PASS").map((row) => row.organ_id);
  const runtimeGaps = rows.filter((row) => row.runtime_status !== "ACTIVE").map((row) => row.organ_id);
  return { total, wiringPass, runtimeActive, activeProven, activeWithGap, failures, runtimeGaps };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[component-wiring-qc-selftest] FAIL " + name);
    }
  };

  const organs = [
    { id: "alpha", layer: "memory", component: "alpha.mjs" },
    { id: "beta", layer: "tools", component: "runtime/beta.mjs" },
    { id: "gamma", layer: "society", component: "gamma.mjs" },
  ];
  const coverageRows = [
    { organ_id: "alpha", layer: "memory", component_path: "rsi/components/alpha.mjs", proof_matrix_row: "alpha-row", coverage_status: "PASS_RUNTIME", gap_or_next_probe: "none" },
    { organ_id: "beta", layer: "tools", component_path: "rsi/runtime/beta.mjs", proof_matrix_row: "beta-row", coverage_status: "PASS_RUNTIME_WITH_GAP", gap_or_next_probe: "live utility pending" },
    { organ_id: "gamma", layer: "society", component_path: "rsi/components/gamma.mjs", proof_matrix_row: "gamma-row", coverage_status: "PASS_COMPONENT_WITH_RUNTIME_GAP", gap_or_next_probe: "not yet proven in solve quality" },
  ];
  const activationRows = [
    { organ_id: "alpha", activation_status: "RUNTIME_ACTIVE", signal: "audit:alpha", latest_ts: "2026-01-01T00:00:00.000Z", task_key: "tb2:x" },
    { organ_id: "gamma", activation_status: "RUNTIME_ACTIVE", signal: "audit:gamma", latest_ts: "2026-01-01T00:00:00.100Z", task_key: "tb2:y" },
  ];
  const files = new Map([
    ["rsi/components/alpha.mjs", "if (process.argv.includes('--selftest')) console.log('ok');"],
    ["rsi/runtime/beta.mjs", "export const beta = true;"],
    ["rsi/components/gamma.mjs", "if (process.argv.includes('--selftest')) console.log('ok');"],
  ]);
  const rows = buildComponentWiringQcRows({
    organs,
    coverageRows,
    activationRows,
    indexText: 'export * from "./components/alpha.mjs";\nexport * from "./runtime/beta.mjs";\nexport * from "./components/gamma.mjs";',
    existsPath: (path) => files.has(path),
    readText: (path) => files.get(path) || "",
  });
  const summary = componentWiringQcSummary(rows);
  ok("alpha fully proven", rows[0].wiring_status === "PASS" && rows[0].proof_status === "ACTIVE_PROVEN");
  ok("beta wiring pass but no runtime signal", rows[1].wiring_status === "PASS" && rows[1].proof_status === "NO_RUNTIME_SIGNAL");
  ok("gamma active with component/runtime gap", rows[2].wiring_status === "PASS" && rows[2].proof_status === "ACTIVE_WITH_GAP");
  ok("summary counts active", summary.total === 3 && summary.runtimeActive === 2 && summary.wiringPass === 3 && summary.activeWithGap === 1);
  ok("csv roundtrip preserves organ id", parseCsv(rowsToCsv(rows))[0].organ_id === "alpha");

  console.log("[component-wiring-qc-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
