import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { blueprintCommand } from "./blueprint-command.js";

describe("blueprint CLI command", () => {
  it("generates, validates, and compiles an AgentBlueprint through the headless builder CLI", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-blueprint-command-"));
    try {
      const specPath = path.join(tmp, "omega.agent.json");
      const blueprintPath = path.join(tmp, "omega.blueprint.json");
      const compiledSpecPath = path.join(tmp, "compiled.agent.json");
      await writeFile(specPath, `${JSON.stringify(agentSpec(), null, 2)}\n`, "utf8");

      const generated = await runBlueprintCommandJson([
        "from-spec",
        "--spec",
        specPath,
        "--out",
        blueprintPath,
        "--id",
        "builder-cli-blueprint",
        "--json"
      ]);
      expect(generated).toMatchObject({
        action: "from-spec",
        path: blueprintPath,
        spec: specPath,
        out: blueprintPath,
        blueprintId: "builder-cli-blueprint",
        agentId: "support-operator",
        ok: true
      });

      const blueprint = JSON.parse(await readFile(blueprintPath, "utf8"));
      expect(blueprint).toMatchObject({
        id: "builder-cli-blueprint",
        metadata: {
          source: "agent-spec",
          agentId: "support-operator"
        }
      });
      expect(blueprint.nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "agent" }),
        expect.objectContaining({ kind: "eval" }),
        expect.objectContaining({ kind: "simulation" }),
        expect.objectContaining({ kind: "optimization" })
      ]));

      const validated = await runBlueprintCommandJson(["validate", blueprintPath, "--json"]);
      expect(validated).toMatchObject({
        action: "validate",
        path: blueprintPath,
        blueprintId: "builder-cli-blueprint",
        agentId: "support-operator",
        ok: true
      });

      const compiled = await runBlueprintCommandJson([
        "compile",
        blueprintPath,
        "--out",
        compiledSpecPath,
        "--json"
      ]);
      expect(compiled).toMatchObject({
        action: "compile",
        path: blueprintPath,
        out: compiledSpecPath,
        blueprintId: "builder-cli-blueprint",
        agentId: "support-operator",
        ok: true
      });
      const compiledSpec = JSON.parse(await readFile(compiledSpecPath, "utf8"));
      expect(compiledSpec).toMatchObject({
        id: "support-operator",
        name: "Support Operator",
        model: "futureagi-gateway/frontier-5.3",
        tools: ["search_docs"],
        skills: ["support-triage"]
      });
      expect(compiledSpec.metadata.omegaBlueprint.id).toBe("builder-cli-blueprint");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints blueprint help from the extracted command module", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(blueprintCommand(["help"])).resolves.toBe(0);
      expect(output()).toContain("omega blueprint");
      expect(output()).toContain("from-spec --spec omega.agent.json");
    } finally {
      restore();
    }
  });
});

async function runBlueprintCommandJson(args: string[]): Promise<any> {
  const { output, restore } = captureStdout();
  try {
    await expect(blueprintCommand(args)).resolves.toBe(0);
    return JSON.parse(output());
  } finally {
    restore();
  }
}

function captureStdout(): { output(): string; restore(): void } {
  let stdout = "";
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  return {
    output: () => stdout,
    restore: () => writeSpy.mockRestore()
  };
}

function agentSpec(): Record<string, unknown> {
  return {
    id: "support-operator",
    name: "Support Operator",
    instructions: "Resolve support issues with verified context and governed tools.",
    model: "futureagi-gateway/frontier-5.3",
    modalities: ["text", "image", "audio"],
    tools: ["search_docs"],
    skills: ["support-triage"],
    memory: {
      enabled: true,
      scopes: ["user", "agent", "workspace"],
      topK: 8,
      writeUserMessages: true,
      writeAssistantMessages: true
    },
    learning: {
      mode: "supervised",
      minConfidence: 0.78,
      promoteAfter: 3,
      scopes: ["agent", "workspace"],
      reviewRequiredFor: ["safety", "procedure"]
    }
  };
}
