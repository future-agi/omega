// Directory trust, spend flags, full access, privacy and the sandbox switch, shown on
// chat/approvals-and-safety. Offline, on the echo backend. A project with an AGENTS.md is marked
// reduced, so the file stays out of the prompt, and a later --trust-directory trusted from a script is
// refused, because widening a recorded reduced needs a terminal; a new project marked trusted gets the
// file. Prints one line per launch, plus the refusal. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/trust.ts
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, omega, records, sandbox, type Sandbox } from "./chat-cli.ts";

type Rec = Record<string, any>;

const AGENTS_MD = "# Project rules\nUse pnpm, never npm.\n";

async function chat(box: Sandbox, args: string[], input: string) {
  const run = await omega(["chat", "--backend", "echo", "--json", ...args], { cwd: box.project, env: cleanEnv(box.home), input });
  return { run, all: records(run.stdout) };
}

function instructions(all: Rec[]): string {
  const source = all.find((r) => r.projectInstructions)?.projectInstructions.sources[0];
  return source.included ? `AGENTS.md in the prompt` : `AGENTS.md withheld: ${source.omittedReason}`;
}

export async function main() {
  const reduced = sandbox({ files: { "AGENTS.md": AGENTS_MD } });
  const trusted = sandbox({ files: { "AGENTS.md": AGENTS_MD } });
  const other = sandbox();
  try {
    // The reduced directory's two launches run in order; the rest are independent, so they overlap.
    const sequence = (async () => {
      const first = await chat(reduced, ["--trust-directory", "reduced"], "/instructions\n");
      const later = await chat(reduced, ["--trust-directory", "trusted"], "/instructions\n");
      return { first, later };
    })();
    const [{ first, later }, fresh, spend, full, privacyRun] = await Promise.all([
      sequence,
      chat(trusted, ["--trust-directory", "trusted"], "/instructions\n"),
      chat(other, ["--spend-max-usd", "5"], "hello\n"),
      chat(other, ["--dangerously-allow-all-tools"], "/mode\n"),
      chat(other, [], "/privacy\n/sandbox off\n")
    ]);
    const store = join(reduced.home, ".omega", "directory-trust", "decisions.json");
    const storeMode = existsSync(store) ? (statSync(store).mode & 0o777).toString(8) : "missing";
    const rawSaid = `${spend.run.stdout}\n${spend.run.stderr}`.split("\n").find((line) => line.trim() !== "") ?? "";
    let said = rawSaid;
    if (rawSaid.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(rawSaid) as { error?: string };
        if (typeof parsed.error === "string") said = parsed.error.split("\n")[0] ?? rawSaid;
      } catch { /* keep raw line */ }
    }
    // The refusal names the directory; the page shows it as <project>.
    const refused = later.run.stderr.split("\n").find((line) => line.includes("--trust-directory trusted: not recorded"))
      ?.replace(reduced.project, "<project>");
    const mode = full.all.find((r) => r.mode)?.mode;
    const privacy = privacyRun.all.find((r) => r.privacy)?.privacy;
    const sandboxOff = privacyRun.all.find((r) => r.sandbox)?.sandbox;
    const checks = privacy.networkChecks.map((c: Rec) => `${c.what} (opt out: ${c.optOut})`).join("; ");
    const lines = [
      "$ omega chat --backend echo --json --trust-directory reduced    # then /instructions",
      `  ${instructions(first.all)}`,
      "$ omega chat --backend echo --json --trust-directory trusted    # same directory, later, from a script",
      `  ${refused}`,
      `  ${instructions(later.all)}`,
      "$ omega chat --backend echo --json --trust-directory trusted    # another directory",
      `  ${instructions(fresh.all)}`,
      "$ omega chat --backend echo --json --spend-max-usd 5",
      `  exit ${spend.run.status}: ${said}`,
      "$ omega chat --backend echo --json --dangerously-allow-all-tools    # then /mode",
      `  ${mode.mode}: ${mode.description}`,
      "$ omega chat --backend echo --json    # then /privacy and /sandbox off",
      `  telemetry=${privacy.telemetry}  phoneHome=${privacy.phoneHome}  uploaded=${privacy.uploaded}`,
      `  network checks: ${checks}`,
      `  /sandbox off: applied=${sandboxOff.request.applied}, ${sandboxOff.request.reason}`
    ];
    for (const line of lines) console.log(line);
    return { lines, storeMode };
  } finally {
    reduced.dispose();
    trusted.dispose();
    other.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
