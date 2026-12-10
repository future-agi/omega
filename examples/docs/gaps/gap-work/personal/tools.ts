// How-to "Run a personal agent": the built-in personal tools (files and a terminal) inside a local
// sandbox, with a permission prompt for every call that needs one. Here the person approves the
// file write and refuses the terminal command.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  builtInPersonalToolManifest,
  createCorePersonalTools,
  createToolPermissionPrompt,
  runAgent
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const workspace = mkdtempSync(join(tmpdir(), "personal-"));
  const result = await runAgent(
    {
      name: "Personal assistant",
      instructions: "Keep notes in the workspace. Ask before you change anything.",
      model,
      tools: createCorePersonalTools(),
      sandbox: { mode: "local", root: workspace }
    },
    "Save 'call the courier at 3pm' to notes.txt, then show me the disk usage.",
    {
      approveTool: (request) => {
        const prompt = createToolPermissionPrompt(request.toolName, request.arguments);
        const approved = request.toolName !== "terminal_exec";
        console.log(`asked: ${prompt.title} (${prompt.risk}): ${prompt.reason} -> ${approved}`);
        return { approved };
      }
    }
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "ran" : "refused"}`);
  }
  console.log(`notes.txt: ${readFileSync(join(workspace, "notes.txt"), "utf8")}`);

  const tools = builtInPersonalToolManifest().tools as { id: string; status: string }[];
  console.log(`built-in groups: ${tools.map((group) => `${group.id}=${group.status}`).join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
