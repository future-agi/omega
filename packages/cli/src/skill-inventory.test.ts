import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT_CAPABILITIES_FILENAME, PROJECT_CAPABILITIES_PROTOCOL } from "./project-capabilities.js";
import { skillCommand } from "./skill-command.js";
import { collectSkillInventory, renderSkillInventory } from "./skill-inventory.js";

function capture(): { io: { stdout: { write(v: string): boolean }; stderr: { write(v: string): boolean } }; out: () => string; err: () => string } {
  const outBuf: string[] = [];
  const errBuf: string[] = [];
  return {
    io: {
      stdout: { write: (v: string) => (outBuf.push(v), true) },
      stderr: { write: (v: string) => (errBuf.push(v), true) }
    },
    out: () => outBuf.join(""),
    err: () => errBuf.join("")
  };
}

describe("omega skill list (OMEGA-QA-004)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-skill-inv-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("the subcommand EXISTS and exits 0 — it used to be an unknown-subcommand error", async () => {
    const io = capture();
    const code = await skillCommand(["list"], io.io);
    expect(code).toBe(0);
    expect(io.err()).not.toContain("Unknown skill subcommand");
    expect(io.out().length).toBeGreaterThan(0);
  });

  it("`skill --help` advertises list alongside verify", async () => {
    const io = capture();
    await skillCommand(["--help"], io.io);
    expect(io.out()).toContain("omega skill list");
    expect(io.out()).toContain("omega skill verify");
  });

  it("names every source it consulted, including the ones that are absent", async () => {
    const inventory = await collectSkillInventory({ cwd: dir });
    expect(inventory.skills).toEqual([]);
    expect(inventory.sources.map((source) => source.origin).sort()).toEqual([
      "capability-pack",
      "learned",
      "project"
    ]);
    for (const source of inventory.sources) {
      expect(source.present, `${source.origin} must be reported absent, not omitted`).toBe(false);
      expect(source.note, `${source.origin} must explain its absence`).toBeDefined();
    }
    const text = renderSkillInventory(inventory);
    expect(text).toContain("No skills are available");
    expect(text).toContain("Sources consulted:");
    expect(text).toContain("No stored skills recorded. `omega learning skill-list` reads the same store.");
  });

  it("lists the skills a project declares, with their origin and file", async () => {
    writeFileSync(
      path.join(dir, PROJECT_CAPABILITIES_FILENAME),
      JSON.stringify({
        protocol: PROJECT_CAPABILITIES_PROTOCOL,
        tools: [],
        skills: [
          { name: "support-triage", version: "0.0.1", description: "Triage support requests." },
          { name: "customer-escalation", version: "0.0.1", description: "Escalate." }
        ]
      })
    );
    const inventory = await collectSkillInventory({ cwd: dir });
    expect(inventory.skills.map((skill) => skill.name)).toEqual(["support-triage", "customer-escalation"]);
    expect(inventory.skills.every((skill) => skill.origin === "project")).toBe(true);
    expect(inventory.skills[0]?.source).toContain(PROJECT_CAPABILITIES_FILENAME);
    expect(renderSkillInventory(inventory)).toContain("support-triage@0.0.1");
  });

  it("reports a store it cannot read instead of pretending it was empty", async () => {
    mkdirSync(path.join(dir, ".omega"), { recursive: true });
    writeFileSync(path.join(dir, ".omega", "learning-skills.json"), "{not json");
    const inventory = await collectSkillInventory({ cwd: dir });
    const learned = inventory.sources.find((source) => source.origin === "learned");
    expect(learned?.present).toBe(true);
    expect(learned?.note).toContain("Could not be read");
  });

  it("--json carries the same inventory, with a count", async () => {
    writeFileSync(
      path.join(dir, PROJECT_CAPABILITIES_FILENAME),
      JSON.stringify({ protocol: PROJECT_CAPABILITIES_PROTOCOL, tools: [], skills: [{ name: "a", version: "1", description: "d" }] })
    );
    const io = capture();
    const code = await skillCommand(
      ["list", "--json", "--capabilities", path.join(dir, PROJECT_CAPABILITIES_FILENAME)],
      io.io
    );
    expect(code).toBe(0);
    const payload = JSON.parse(io.out()) as { count: number; skills: Array<{ name: string }> };
    expect(payload.count).toBe(1);
    expect(payload.skills[0]?.name).toBe("a");
  });

  it("an unknown subcommand still fails, and now points at both real ones", async () => {
    const io = capture();
    const code = await skillCommand(["nonsense"], io.io);
    expect(code).toBe(1);
    expect(io.err()).toContain("omega skill list");
    expect(io.err()).toContain("omega skill verify");
  });

  it("BUG-017: discovers SKILL.md skills under .omega/skills and .agents/skills", async () => {
    mkdirSync(path.join(dir, ".omega", "skills", "deploy-check"), { recursive: true });
    writeFileSync(
      path.join(dir, ".omega", "skills", "deploy-check", "SKILL.md"),
      "---\nname: deploy-check\ndescription: Verify deploy preconditions.\n---\n# Deploy Check\n",
      "utf8"
    );
    mkdirSync(path.join(dir, ".agents", "skills", "audit-helper"), { recursive: true });
    writeFileSync(
      path.join(dir, ".agents", "skills", "audit-helper", "SKILL.md"),
      "---\nname: audit-helper\ndescription: Audit repository invariants.\n---\n# Audit Helper\n",
      "utf8"
    );
    const inventory = await collectSkillInventory({ cwd: dir });
    expect(inventory.skills.map((skill) => skill.name).sort()).toEqual(["audit-helper", "deploy-check"]);
    expect(inventory.skills.every((skill) => skill.origin === "workspace")).toBe(true);
    const text = renderSkillInventory(inventory);
    expect(text).toContain("deploy-check");
    expect(text).toContain("audit-helper");
  });
});
