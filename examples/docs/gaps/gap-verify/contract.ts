// Verification options, the task's own checks: what the contract parser keeps, the check the module
// composes, where `/app` paths land, how a commit command becomes a final-state check, and the four
// acceptance cases.
import {
  composeCheck,
  composeProperty,
  decideAcceptance,
  failClosedResult,
  mapLogicalWorkspacePath,
  mapLogicalWorkspacePathsInCommand,
  parseContract,
  specRunFinalStateCheck
} from "@omega/core";

export const TASK =
  "Write /app/out.txt, at most 64 bytes. Run `cat /app/out.txt`; it must print ok. " +
  'Then run git commit -m "ship"';

export async function main() {
  const proposed = JSON.stringify({ // (1)
    deliverables: ["/app/out.txt", "/app/extra.log"],
    statedCheck: { command: "cat /app/out.txt", expected: { kind: "equals_text", text: "ok" } },
    properties: [{ kind: "runs", command: 'git commit -m "ship"' }],
    sizeLimits: [{ path: "/app/out.txt", maxBytes: 64 }]
  });
  const contract = parseContract(proposed, TASK)!;
  const lines = [
    `deliverables: ${contract.deliverables.join(", ")}`,
    `stated check: ${contract.statedCheck?.command} -> ` +
      JSON.stringify(contract.statedCheck?.expected),
    `properties:   ${contract.properties.map((p) => p.kind).join(", ")}`,
    `size limits:  ${contract.sizeLimits.map((l) => `${l.path} <= ${l.maxBytes}`).join(", ")}`
  ];

  const command = composeCheck(contract.statedCheck!, "/work", false, "/work"); // (2)
  lines.push(`composed:     ${command.split(" echo ")[0]} ...`);
  lines.push(`mapped:       ${mapLogicalWorkspacePath("/app/out.txt", "/work")}; ` +
    `${mapLogicalWorkspacePathsInCommand("cat /app/out.txt", "/work")}`); // (3)
  const commit = { kind: "runs", command: 'git commit -m "ship"' } as const;
  const finalState = specRunFinalStateCheck(commit); // (4)
  lines.push(`final state:  ${finalState?.command} -> ${JSON.stringify(finalState?.expected)}`);
  const shape = { kind: "json", path: "/app/out.json", requiredKeys: ["total"] } as const;
  const property = composeProperty(shape, "/work", false, "/work"); // (5)
  lines.push(`property:     Python heredoc ${property.includes("$PYINT - <<'OMEGA_PY'")}, ` +
    `spec in OMEGA_PROP ${property.includes("OMEGA_PROP=")}, ` +
    `no Python gives ${property.includes("OMEGA_V_INSUFFICIENT") ? "insufficient" : "?"}`);

  for (const bits of [ // (6)
    { passed: true, strongVerified: true, strongChecksExpected: true },
    { passed: true, strongVerified: false, strongChecksExpected: false },
    { passed: true, strongVerified: false, strongChecksExpected: true },
    { passed: false, strongVerified: false, strongChecksExpected: true }
  ]) {
    const decision = decideAcceptance(bits);
    lines.push(`accept ${String(decision.accept).padEnd(5)} ${decision.kind.padEnd(14)} ` +
      `fail-closed passed=${failClosedResult(bits).passed}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
