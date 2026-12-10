import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allFlags,
  renderCommandHelp,
  renderExample,
  renderOptionList,
  renderUsageLine,
  requiredFlags,
  type CliCommandUsage
} from "./cli-option-table.js";
import { DEPLOYMENT_CHECK_USAGE } from "./deployment-check-usage.js";
import { MEMORY_PUT_USAGE } from "./memory-put-usage.js";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { deploymentCommand } from "./deployment-command.js";

const SAMPLE: CliCommandUsage = {
  command: "omega demo",
  summary: "A demo.",
  options: [
    { flag: "--needed", value: "<v>", required: true, summary: "Required.", exampleValue: "1" },
    { flag: "--sometimes", value: "<v>", requiredWhen: "the moon is full", summary: "Conditional.", exampleValue: "2" },
    { flag: "--maybe", value: "<v>", summary: "Optional.", defaultValue: "x" },
    { flag: "--boolean", summary: "A switch." }
  ]
};

function capture(): { io: MemoryCommandIo; text: () => string } {
  const buf: string[] = [];
  return {
    io: { stdout: { write: (v: string) => void buf.push(v) }, stdin: process.stdin },
    text: () => buf.join("")
  };
}

describe("usage rendered from an option table", () => {
  it("puts required options bare in the synopsis and optional ones in brackets", () => {
    const line = renderUsageLine(SAMPLE);
    expect(line).toContain("omega demo --needed <v>");
    expect(line).toContain("[--maybe <v>]");
    expect(line).toContain("[--boolean]");
  });

  it("renders a RUNNABLE example: every required and conditionally required option, nothing optional", () => {
    const example = renderExample(SAMPLE);
    expect(example).toBe("omega demo --needed 1 --sometimes 2");
    expect(example).not.toContain("--maybe");
  });

  it("labels required and conditionally required options, defaults and aliases", () => {
    const list = renderOptionList(SAMPLE).join("\n");
    expect(list).toContain("(required) Required.");
    expect(list).toContain("(required when the moon is full)");
    expect(list).toContain("(default: x)");
  });

  it("reports every flag and every required flag for drift checks", () => {
    expect(allFlags(SAMPLE)).toEqual(["--needed", "--sometimes", "--maybe", "--boolean"]);
    expect(requiredFlags(SAMPLE)).toEqual(["--needed"]);
  });
});

describe("memory put help matches its contract (OMEGA-QA-005)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-memput-help-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("the usage line names --importance, which the parser requires", () => {
    expect(renderUsageLine(MEMORY_PUT_USAGE)).toContain("--importance <0..1>");
    expect(requiredFlags(MEMORY_PUT_USAGE)).toContain("--importance");
  });

  it("`memory --help` prints the option table, not a hand-written line that can drift", async () => {
    const out = capture();
    await memoryCommand(["--help"], out.io);
    expect(out.text()).toContain(renderCommandHelp(MEMORY_PUT_USAGE));
    expect(out.text()).toContain("--importance <0..1>");
  });

  it("THE HELP'S OWN EXAMPLE RUNS: parsed out of the printed help and executed verbatim", async () => {
    const help = capture();
    await memoryCommand(["--help"], help.io);
    const line = help
      .text()
      .split("\n")
      .find((row) => row.includes("Example: omega memory put"));
    expect(line, "the help must print a memory put example").toBeDefined();

    // Split the example the way a shell would, honouring the quoted content argument.
    const example = (line ?? "").slice((line ?? "").indexOf("omega memory put") + "omega ".length);
    const argv = (example.match(/"[^"]*"|\S+/g) ?? []).map((token) => token.replace(/^"|"$/g, ""));
    const run = capture();
    const store = path.join(dir, "memory.json");
    const code = await memoryCommand([...argv.slice(1), "--store", store], run.io);

    expect(code ?? 0).toBe(0);
    expect(run.text()).toContain("stored");
  });

  it("omitting a required flag still fails — the help was fixed, not the contract", async () => {
    const out = capture();
    await expect(
      memoryCommand(["put", "--content", "x", "--workspace-id", "w", "--store", path.join(dir, "m.json")], out.io)
    ).rejects.toThrow(/--importance/);
  });
});

describe("deployment check help documents every option the parser reads (OMEGA-QA-024)", () => {
  it("documents --adapter, the flag adapter readiness actually needs", () => {
    expect(allFlags(DEPLOYMENT_CHECK_USAGE)).toContain("--adapter");
    expect(allFlags(DEPLOYMENT_CHECK_USAGE)).toContain("--deployment-adapter");
    expect(allFlags(DEPLOYMENT_CHECK_USAGE)).toContain("--require-adapter-readiness");
  });

  it("`deployment --help` renders the table, so a flag cannot be undocumented", async () => {
    const buf: string[] = [];
    await deploymentCommand(["--help"], { stdout: { write: (chunk: string) => void buf.push(chunk) } });
    const text = buf.join("");
    for (const flag of allFlags(DEPLOYMENT_CHECK_USAGE)) {
      expect(text, `help must document ${flag}`).toContain(flag);
    }
  });

  it("every documented capability/credential/secret/rollback flag is still there", () => {
    const flags = allFlags(DEPLOYMENT_CHECK_USAGE);
    for (const flag of [
      "--required-capability",
      "--observed-capability",
      "--credential-ref",
      "--resolved-credential-ref",
      "--secret-ref",
      "--resolved-secret-ref",
      "--rollback-ref"
    ]) {
      expect(flags).toContain(flag);
    }
  });
});
