// The transcripts on the diagnostics page: each case runs the built CLI in a fresh home and project
// directory, with no model credentials, and prints what the reader sees. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { readFileSync } from "node:fs";
import { CliSession } from "../omega-cli.ts";

/** Cookbook 16's MCP server: dependency-free JSON-RPC over stdio, three tools. */
const NOTES_SERVER = new URL("../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url);
/** The spec the page shows (agent.json beside this file): the echo model needs no key. */
const AGENT = readFileSync(new URL("./agent.json", import.meta.url), "utf8");
/** A key-shaped placeholder; nothing is sent anywhere. */
const PLACEHOLDER_KEY = "placeholder-not-a-key";

export const CASES = [
  "doctor",
  "doctor-mcp",
  "doctor-fix",
  "doctor-json",
  "auth-status",
  "models",
  "provider-check",
  "mcp-test",
  "permissions-audit",
  "trace"
] as const;

function connectAnthropic(cli: CliSession) {
  cli.run(["auth", "login", "--anthropic", "--api-key", "--key", PLACEHOLDER_KEY], { hidden: true });
}

export async function main(name = "doctor") {
  const cli = new CliSession();
  try {
    switch (name) {
      case "doctor":
        cli.run(["doctor"]);
        break;
      case "doctor-mcp":
        cli.run(["mcp", "add", "search", "no-such-mcp-server"]);
        cli.run(["mcp", "add", "files", "node", "<path to server.mjs>"]);
        cli.run(["doctor"], { only: /^\s{2}mcp$|MCP|problems found|all good|warning/ });
        break;
      case "doctor-fix":
        connectAnthropic(cli);
        cli.writeFile(".omega/chat.config.json", `${JSON.stringify({ backend: "echo" }, null, 2)}\n`);
        cli.run(["doctor"], { only: /chat default model|fixable issue|point the chat default|warning|problems/ });
        cli.run(["doctor", "--fix"], { only: /chat default model|fixed:|all good|warning|problems/ });
        cli.showFile(".omega/chat.config.json");
        break;
      case "doctor-json": {
        const run = cli.run(["doctor", "--json"], { hidden: true });
        const report = JSON.parse(run.stdout) as {
          protocol: string;
          ok: boolean;
          summary: Record<string, number>;
          checks: { id: string; status: string }[];
        };
        cli.note(
          [
            `protocol: ${report.protocol}`,
            `ok: ${report.ok}  summary: ${JSON.stringify(report.summary)}`,
            `checks: ${report.checks.map((check) => `${check.id}=${check.status}`).join(", ")}`,
            `exit status ${run.status}`
          ].join("\n")
        );
        break;
      }
      case "auth-status":
        connectAnthropic(cli);
        cli.run(["auth", "status"], { headLines: 6 });
        break;
      case "models":
        cli.run(["models", "--provider", "google", "--grep", "3.5-flash"]);
        break;
      case "provider-check":
        cli.run(["provider", "check", "google/gemini-3.5-flash"]);
        cli.run(["provider", "check", "google/gemini-3.5-flash"], { env: { GEMINI_API_KEY: PLACEHOLDER_KEY } });
        break;
      case "mcp-test":
        cli.writeFile("notes-server.mjs", readFileSync(NOTES_SERVER, "utf8"));
        cli.run(["mcp", "add", "notes", "node", "notes-server.mjs"]);
        cli.run(["mcp", "test", "notes"]);
        cli.run(["mcp", "add", "search", "no-such-mcp-server"]);
        cli.run(["mcp", "test", "search"]);
        break;
      case "permissions-audit":
        cli.run(["permissions", "list"]);
        cli.run(["audit", "logs", "list"]);
        break;
      case "trace": {
        cli.writeFile("agent.json", AGENT);
        const input = "What is the capital of Portugal?";
        cli.run(["run", "--spec", "agent.json", "--input", input], { env: { OMEGA_TRACE_FILE: "run-trace.json" } });
        const events = JSON.parse(readFileSync(`${cli.project}/run-trace.json`, "utf8")) as { kind: string }[];
        cli.note(`run-trace.json: ${events.length} events\n${events.map((event) => `  ${event.kind}`).join("\n")}`);
        break;
      }
      default:
        throw new RangeError(`Unknown case ${name}. Cases: ${CASES.join(", ")}.`);
    }
    // Latencies differ on every run.
    const transcript = cli.transcript.replace(/\((?:connected )?\d+ms\)/g, (match) => match.replace(/\d+ms/, "<n>ms"));
    return { transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main(process.argv[2])).transcript);
