// SubagentSessionToolOptions: profiles, supervisor and approval. The four session tools, the
// approval each one asks for, and a lead that starts a session in your own supervisor.
import { rmSync } from "node:fs";
import {
  createShellSubagentProfile,
  createSubagentSessionTools,
  runAgent,
  SubagentSupervisor
} from "@omega/core";
import { scriptedLead } from "../lead.ts";
import { node, workspace } from "../workspace.ts";

export async function main() {
  const { root } = workspace();
  const reviewer = createShellSubagentProfile({ id: "reviewer", ...node("console.log('ok')") });
  const supervisor = new SubagentSupervisor({ supervisorId: "lead-sessions" }); // (1)
  const tools = createSubagentSessionTools({
    profiles: [reviewer], // (2)
    supervisor,
    approval: { mode: "never" } // (3)
  });
  const gated = createSubagentSessionTools({ profiles: [reviewer] });

  const lead = scriptedLead([
    { name: "subagent_session_start", arguments: { profileId: "reviewer", task: "Review PR 512" } }
  ]);
  const run = await runAgent(
    {
      name: "Lead",
      instructions: "Start reviews.",
      model: lead.id,
      tools,
      sandbox: { mode: "local", root, inheritEnv: false }
    },
    "Review PR 512",
    { providers: [lead] }
  );
  const [session] = await supervisor.list();
  const finished = await supervisor.wait(session!.id);
  supervisor.dispose();
  rmSync(root, { recursive: true, force: true });
  return {
    tools: tools.map((tool) => tool.name),
    defaultApproval: gated.map((tool) => `${tool.name}: ${tool.annotations?.approval?.mode}`),
    started: (run.toolResults[0]?.content as { status: string }).status,
    inYourSupervisor: `${finished.profileId} ${finished.status}`
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
