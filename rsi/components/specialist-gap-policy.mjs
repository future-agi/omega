// specialist-gap-policy - deterministic task-need trigger for active specialist emergence.
//
// The request_specialist tool is still the execution path. This component only
// decides when a task's brief names a capability gap that the standing roster and
// current specialist archive do not cover, so emergence is scheduler-owned rather
// than left to a member noticing the tool in a prompt.
import { fileURLToPath } from "node:url";
import { safeRoleId } from "./role-emergence.mjs";

export const SPECIALIST_GAP_POLICY_PROTOCOL = "omega-specialist-gap-policy/v0";

const GAP_RULES = [
  {
    id: "qemu_kvm_ssh_virtualization",
    benchmarks: ["tb2"],
    capability: "QEMU KVM Alpine Linux SSH virtualization debugging",
    evidence: /\b(qemu|kvm|vm|virtual(?:ization| machine)|alpine|ssh|sshd|sshpass|boot|kernel|emulation)\b/i,
    reason: "virtual machine boot/network/SSH task needs a purpose-built environment specialist",
    preferredRoles: ["lead", "environment_operator", "dependency_mechanic", "test_runner"],
  },
  {
    id: "cross_arch_emulation",
    benchmarks: ["tb2"],
    capability: "cross-architecture emulator and toolchain debugging",
    evidence: /\b(mips|riscv|risc-v|arm|aarch64|pdp11|emulat|cross[- ]?compile|qemu-system)\b/i,
    reason: "architecture/emulation task needs a specialist beyond general terminal operation",
    preferredRoles: ["environment_operator", "dependency_mechanic", "toolsmith"],
  },
  {
    id: "repo_test_harness",
    benchmarks: ["swe"],
    capability: "repository-specific failing test harness diagnosis",
    evidence: /\b(fail_to_pass|pass_to_pass|pytest|jest|go test|cargo test|flaky|fixture|integration test|regression)\b/i,
    reason: "SWE task centers on a specific harness failure mode",
    preferredRoles: ["code_localizer", "test_runner", "patch_surgeon"],
  },
  {
    id: "document_table_extraction",
    benchmarks: ["gaia", "finance", "tb2"],
    capability: "structured document and table extraction",
    evidence: /\b(pdf|spreadsheet|xlsx|csv|html table|tabular|filing|10-k|10-q)\b/i,
    reason: "task needs a specialist extractor for structured/semi-structured evidence",
    preferredRoles: ["document_parser", "table_extractor", "evidence_librarian"],
  },
];

function textOf(value) {
  return String(value == null ? "" : value);
}

function tokens(value) {
  return new Set(textOf(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3));
}

export function specialistCoversCapability(specialist, capability) {
  const want = tokens(capability);
  if (!want.size || !specialist) return false;
  const have = tokens([
    specialist.name,
    specialist.cell,
    specialist.capability,
    specialist.capabilities,
    specialist.mandate,
  ].filter(Boolean).join(" "));
  let overlap = 0;
  for (const tok of want) if (have.has(tok)) overlap += 1;
  return overlap >= Math.min(3, want.size);
}

function coversCapability(capability, specialists = []) {
  for (const sp of Array.isArray(specialists) ? specialists : []) {
    if (specialistCoversCapability(sp, capability)) return true;
  }
  return false;
}

export function planSpecialistGap({
  task = null,
  benchmark = "",
  brief = "",
  specialists = [],
  env = {},
} = {}) {
  const bench = safeRoleId(benchmark || (task && task.benchmark) || "");
  const enabled = !/^(0|false|off|no)$/i.test(String(env && env.OMEGA_ORG_SPECIALIST_GAP_POLICY || "1"));
  const taskText = [task && task.id, task && task.name, task && task.objective, brief].filter(Boolean).join("\n");
  const base = {
    protocol: SPECIALIST_GAP_POLICY_PROTOCOL,
    enabled,
    benchmark: bench,
    taskId: textOf(task && (task.id || task.taskId || task.name) || ""),
    needsSpecialist: false,
    capability: "",
    reason: enabled ? "no uncovered specialist gap detected" : "disabled by OMEGA_ORG_SPECIALIST_GAP_POLICY",
    ruleId: "",
    preferredRoles: [],
    archivedCovered: false,
  };
  if (!enabled || !taskText.trim()) return base;

  for (const rule of GAP_RULES) {
    const benches = new Set(rule.benchmarks || []);
    if (benches.size && !benches.has(bench)) continue;
    if (!rule.evidence.test(taskText)) continue;
    const archivedCovered = coversCapability(rule.capability, specialists);
    return {
      ...base,
      needsSpecialist: !archivedCovered,
      capability: rule.capability,
      reason: archivedCovered ? "specialist archive already covers " + rule.id : rule.reason,
      ruleId: rule.id,
      preferredRoles: rule.preferredRoles.slice(),
      archivedCovered,
    };
  }
  return base;
}

export function renderSpecialistGapPrompt(plan) {
  if (!plan || !plan.enabled || !plan.needsSpecialist) return "";
  return [
    "SPECIALIST GAP (" + SPECIALIST_GAP_POLICY_PROTOCOL + ")",
    "Capability needed: " + plan.capability + ".",
    "Reason: " + plan.reason + ".",
    "The society should request a specialist for this gap before final certification; admission still requires execution-grounded evidence.",
  ].join("\n");
}

export function runSpecialistGapPolicySelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[specialist-gap-policy-selftest] FAIL " + name);
    }
  };
  const qemu = planSpecialistGap({
    task: { benchmark: "tb2", id: "qemu-alpine-ssh" },
    brief: "Start an Alpine VM in QEMU and verify SSH/sshpass works.",
  });
  ok("detects qemu ssh specialist gap", qemu.needsSpecialist && /QEMU KVM/.test(qemu.capability));
  const covered = planSpecialistGap({
    task: { benchmark: "tb2", id: "qemu-alpine-ssh" },
    brief: "Start an Alpine VM in QEMU and verify SSH works.",
    specialists: [{ capability: "QEMU KVM Alpine Linux SSH virtualization debugging" }],
  });
  ok("archive coverage suppresses duplicate spawn", covered.archivedCovered && !covered.needsSpecialist);
  const normal = planSpecialistGap({ task: { benchmark: "tb2", id: "hello-world" }, brief: "print hello world" });
  ok("ordinary task does not force specialist", !normal.needsSpecialist);
  ok("render is nonempty for active gap", /SPECIALIST GAP/.test(renderSpecialistGapPrompt(qemu)));
  console.log("[specialist-gap-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSpecialistGapPolicySelftest() ? 0 : 1;
}
