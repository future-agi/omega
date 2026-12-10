// The smaller factories behind the toolkit: the governed floor with no tool-making tools, the file
// and terminal tools alone, the shell tools alone, and a subset chosen by name.
import {
  createBaselineBashTools,
  createCoreAgentToolkit,
  createCorePersonalTools,
  registerBaselineBashTools,
  registerCorePersonalTools,
  ToolRegistry,
  type ToolDefinition
} from "@omega/core";

const names = (tools: readonly ToolDefinition[]) => tools.map((tool) => tool.name).join(", ");

export function main() {
  const core = createCoreAgentToolkit({ // (1) every tool keeps an approval policy
    shellApproval: { mode: "always", reason: "A person reads every command line." }
  });
  const mode = (name: string) =>
    core.find((tool) => tool.name === name)?.annotations?.approval?.mode;
  const modes = `shell ${mode("shell")}, file_write ${mode("file_write")}`;
  console.log(`core: ${core.length} tools; ${modes}`);

  const files = createCorePersonalTools({ maxContentChars: 10_000 }); // (2)
  const shellTools = createBaselineBashTools({ allowNetwork: false }); // (3)
  console.log(`files and terminal: ${names(files)}`);
  console.log(`shell tools: ${names(shellTools)}`);

  const wanted = ["file_read", "grep", "find_files"];
  const readers = core.filter((tool) => wanted.includes(tool.name)); // (4)
  console.log(`selected: ${names(readers)}`);

  const registry = registerBaselineBashTools(registerCorePersonalTools(new ToolRegistry())); // (5)
  console.log(`registry: ${registry.list().length} tools`);
  return { core, files, shellTools, readers, registry };
}

if (process.argv[1] === import.meta.filename) main();
