// MemoryWriteGateOptions.extraDetectors: add a detector for a shape the built-ins do not know.
import {
  createMemoryScopeRef,
  createMemoryWriteGate,
  redactedPreviewOf,
  type GuardDetector,
  type GuardFinding
} from "@omega/memory";

const employeeId: GuardDetector = {
  id: "pii.acme-employee-id", // (1)
  class: "pii",
  scan(text) {
    const findings: GuardFinding[] = [];
    for (const match of text.matchAll(/\bEMP-\d{4}-[A-Z]\b/g)) {
      findings.push({
        detector: "pii.acme-employee-id",
        class: "pii",
        span: { start: match.index, end: match.index + match[0].length }, // (2)
        redactedPreview: redactedPreviewOf(match[0]) // (3)
      });
    }
    return findings;
  }
};

export async function main() {
  const gate = createMemoryWriteGate({ extraDetectors: [employeeId] });
  const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const result = gate.screen({
    scope,
    content: { text: "Approver is EMP-4417-Q.", data: { reviewer: "EMP-9001-B" } } // (4)
  });

  for (const finding of result.findings) {
    const where = finding.path ?? finding.field;
    console.log(`${finding.detector} in ${where}: ${finding.redactedPreview}`);
  }
  console.log(`blocked: ${result.blocked}, safe copy: ${JSON.stringify(result.content)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
