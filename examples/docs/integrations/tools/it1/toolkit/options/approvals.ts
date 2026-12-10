// FullAccessToolkitOptions: the six approval options replace the approval policy of the tools
// that change things, but only when `fullAccess` is false.
import { createFullAccessAgentToolkit, type ToolApprovalPolicy } from "@omega/core";

const always: ToolApprovalPolicy = { mode: "always", reason: "A person checks every one." };

export function main() {
  const approvals = {
    terminalApproval: always, // (1) terminal_exec
    shellApproval: always, // shell
    fileWriteApproval: always, // file_write and file_move
    fileDeleteApproval: always, // file_delete
    editApproval: always, // edit_file
    networkApproval: { mode: "never", reason: "Reaches public http and https addresses only." } as const // fetch_url
  };
  const governed = createFullAccessAgentToolkit({ ...approvals, fullAccess: false }); // (2) approve
  const fullAccess = createFullAccessAgentToolkit(approvals); // (3)

  const mode = (kit: typeof governed, name: string) =>
    kit.registry.get(name)?.annotations?.approval?.mode;
  const names = ["terminal_exec", "shell", "file_move", "file_delete", "edit_file", "fetch_url"];
  for (const name of names) {
    const modes = `governed: ${mode(governed, name)}, full access: ${mode(fullAccess, name)}`;
    console.log(`${name.padEnd(14)} ${modes}`);
  }
  return { governed, fullAccess };
}

if (process.argv[1] === import.meta.filename) main();
