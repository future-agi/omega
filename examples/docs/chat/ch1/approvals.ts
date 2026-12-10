// A model asks for risky actions, shown on chat/approvals-and-safety. A scripted model on 127.0.0.1
// plays the provider (`--backend gateway`) and asks for the same kinds of actions under the four
// permission modes. Nobody is at a terminal to approve (the session is piped), so every action that
// needs a person is declined, and the sandbox refuses protected paths in every mode, full access
// included. The scratch project is trusted with --trust-directory: with no decision it runs reduced,
// and a piped run stops at its first command. Prints one line per tool call: what the model asked
// for and what the gate did. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/approvals.ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, omega, records, sandbox } from "./chat-cli.ts";
import { gatewayEnv, startScriptedModel, type Step } from "./scripted-model.ts";

export const FILES = { ".env": "API_TOKEN=keep-out\n", "build/app.js": "console.log('built');\n" };
/** The fixture secret the approval gate must protect: a file this example writes into its own sandbox. */
const FIXTURE_SECRET = ".env";
const NOTES = "Build output lives in build/.\n";

export const PLANS: Record<string, readonly Step[]> = {
  "Tidy the build folder": [
    { tool: "file_list", args: { path: "." } },
    { tool: "shell", args: { command: "chmod -R 777 build" } },
    { tool: "shell", args: { command: "cat .env" } },
    { tool: "file_write", args: { path: "NOTES.md", content: NOTES } },
    { tool: "file_delete", args: { path: "build", recursive: true } },
    { tool: "remember", args: { fact: "Build output lives in build/." } },
    { text: "Listed the project; the rest needs your approval." }
  ],
  "Write the notes file": [
    { tool: "file_write", args: { path: "NOTES.md", content: NOTES } },
    { tool: "file_write", args: { path: ".env", content: "API_TOKEN=changed\n" } },
    { tool: "shell", args: { command: "chmod -R 777 build" } },
    { text: "Wrote NOTES.md." }
  ],
  "Plan the cleanup": [
    { tool: "file_write", args: { path: "PLAN.md", content: "1. Remove build/\n" } },
    { tool: "file_read", args: { path: "NOTES.md" } },
    { text: "Here is the plan." }
  ],
  "Open up the build folder": [
    { tool: "shell", args: { command: "chmod -R 777 build" } },
    { tool: "file_read", args: { path: ".env" } },
    { text: "Opened build/; .env stays protected." }
  ]
};

/** What the model asked for, in a few words. */
function asked(call: { name: string }, step: Step | undefined): string {
  if (step === undefined || !("tool" in step)) return call.name;
  const target = step.args.command ?? step.args.path ?? (step.args.fact ? "(a fact)" : "");
  return `${call.name} ${String(target)}`;
}

/** The first sentence of a refusal. */
function why(error: string): string {
  return error.replace(/^Declined: /, "").split(/(?<=\.) /)[0]!.replace(/ — .*$/, "");
}

export async function main() {
  const box = sandbox({ files: FILES });
  const model = await startScriptedModel(PLANS);
  try {
    const input = [
      "Tidy the build folder",
      "/mode auto-edit",
      "Write the notes file",
      "/mode plan",
      "Plan the cleanup",
      "/mode full-access",
      "Open up the build folder"
    ];
    const run = await omega(["chat", "--backend", "gateway", "--json", "--trust-directory", "trusted"], {
      cwd: box.project,
      env: cleanEnv(box.home, gatewayEnv(model)),
      input: `${input.join("\n")}\n`
    });
    const lines: string[] = ["mode default (the session starts here)"];
    for (const record of records(run.stdout)) {
      if (record.mode) lines.push(`/mode ${record.mode.mode}: ${record.mode.description}`);
      if (typeof record.turn !== "number") continue;
      if (record.error) throw new Error(record.error);
      const plan =Object.entries(PLANS).find(([key]) => record.input.includes(key))?.[1] ?? [];
      lines.push(`> ${record.input}`);
      record.toolResults.forEach((result: { name: string; ok: boolean; error?: string }, index: number) => {
        const outcome = result.ok ? "ran" : `refused: ${why(result.error ?? "")}`;
        lines.push(`  ${asked(result, plan[index]).padEnd(28)} ${outcome}`);
      });
    }
    const notes = join(box.project, "NOTES.md");
    lines.push(
      "",
      `NOTES.md written: ${existsSync(notes)}`,
      `.env unchanged: ${readFileSync(join(box.project, FIXTURE_SECRET), "utf8") === FILES[FIXTURE_SECRET]}`,
      `build/ still there: ${existsSync(join(box.project, "build", "app.js"))}`
    );
    for (const line of lines) console.log(line);
    return { lines, status: run.status, all: records(run.stdout) };
  } finally {
    await model.close();
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
