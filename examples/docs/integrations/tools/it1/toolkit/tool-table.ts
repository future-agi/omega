// The built-in toolkit page's tool table: every tool createFullAccessAgentToolkit() returns, with
// its risk, whether it is read-only, and its approval mode under each profile. Printed from the
// tools themselves, so the table cannot drift from the code.
import { createFullAccessAgentToolkit } from "@omega/core";

export function main() {
  const fullAccess = createFullAccessAgentToolkit(); // (1)
  const governed = createFullAccessAgentToolkit({ fullAccess: false }); // (2)
  const lines = [
    `${"tool".padEnd(20)} ${"risk".padEnd(7)} ${"read-only".padEnd(10)} full access  governed`
  ];
  for (const tool of fullAccess.tools) {
    const { risk, readOnly, approval } = tool.annotations ?? {};
    const governedMode = governed.registry.get(tool.name)?.annotations?.approval?.mode;
    lines.push(
      `${tool.name.padEnd(20)} ${String(risk).padEnd(7)} ${(readOnly ? "yes" : "no").padEnd(10)} ` +
        `${String(approval?.mode).padEnd(12)} ${governedMode}`
    );
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
