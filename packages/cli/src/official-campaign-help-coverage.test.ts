import { beforeAll, describe, expect, it, vi } from "vitest";
import { commandGroups, missingFromReference, parseFamilyHelp, type HelpSurface } from "./family-help-coverage.js";
import { reviewedNestedHelpSurfaces } from "./reviewed-nested-help.js";
import { benchOfficialCampaignHelp } from "./bench-official-campaign-help.js";
import { completeReference } from "./complete-reference.test-helper.js";

/** Covers the real nested surface the generic parent-help discovery cannot see (GATE-RW-214).
 * No fixture rewrites HOME, invokes a benchmark, or constructs expected help from the reference.
 * A separate built acceptance installs process/file/network guards before importing the CLI. */
describe("official-campaign nested help coverage", () => {
  let cli: typeof import("./cli-main.js");
  let wrapper: typeof import("./bench-official-campaign-command.js");
  let reference: string;
  let parentHelp: string;
  let surfaces: readonly HelpSurface[];
  const home = process.env.HOME;

  async function printed(run: () => Promise<unknown>): Promise<string> {
    let output = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    });
    try { await run(); } finally { write.mockRestore(); }
    return output;
  }

  beforeAll(async () => {
    cli = await import("./cli-main.js");
    wrapper = await import("./bench-official-campaign-command.js");
    reference = completeReference();
    parentHelp = await printed(() => cli.bench(["--help"]));
    surfaces = [{ words: ["bench"], help: parentHelp }, ...reviewedNestedHelpSurfaces("bench")];
  }, 60_000);

  it("keeps the current reference complete for the real nested help", () => {
    expect(missingFromReference(surfaces, reference)).toEqual([]);
    expect(reviewedNestedHelpSurfaces("bench")).toEqual([
      { words: ["bench", "official-campaign"], help: benchOfficialCampaignHelp() }
    ]);
    expect(reviewedNestedHelpSurfaces("account")).toEqual([]);
  });

  it.each(["plan", "run", "unlock"])("detects an independently removed %s reference entry", (command) => {
    const invocation = `omega bench official-campaign ${command}`;
    const lines = reference.split("\n");
    const matches = lines.filter(line => line.trimStart().startsWith(`${invocation} `));
    expect(matches).toHaveLength(1);
    const missing = lines.filter(line => !matches.includes(line)).join("\n");
    // Preserved causal baseline: the generic parent traversal never opens this bare group.
    expect(commandGroups(parseFamilyHelp(parentHelp, ["bench"]))).not.toContain("official-campaign");
    expect(missingFromReference([{ words: ["bench"], help: parentHelp }], missing)).toEqual([]);
    // This assertion failed before the explicit reviewed surface was included.
    expect(missingFromReference(surfaces, missing)).toEqual([invocation]);
  });

  for (const flag of ["--help", "-h"]) {
    it.each([
      ["run", "--execute", "--omega-codex-oauth", "--plan", "unread-plan.json"],
      ["plan", "--out", "unwritten-plan.json"],
      ["unlock", "--state", "untouched-state.json", "--force"]
    ])(`${flag} returns actual wrapper help before effects for %j`, async (...args) => {
      const effects = { credentials: 0, campaign: 0, executor: 0 };
      const deny = (key: keyof typeof effects): never => { effects[key]++; throw new Error(`Unexpected ${key}`); };
      let output = "";
      const code = await wrapper.benchOfficialCampaignCommand([...args, flag], {
        env: {},
        stdout: text => { output += text; },
        stderr: text => { throw new Error(text); },
        store: { load: async () => deny("credentials") },
        runCampaignCommand: async () => deny("campaign"),
        createHarborExecutor: () => deny("executor")
      });
      expect(code).toBe(0);
      expect(output).toBe(benchOfficialCampaignHelp());
      expect(effects).toEqual({ credentials: 0, campaign: 0, executor: 0 });
      expect(await printed(() => cli.bench(["official-campaign", ...args, flag]))).toBe(output);
      expect(process.env.HOME).toBe(home);
    });
  }
});
