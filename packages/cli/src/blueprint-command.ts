import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseAgentSpec, type JsonObject } from "@omega/core";
import {
  compileAgentBlueprint,
  createAgentBlueprintFromSpec,
  parseAgentBlueprint,
  summarizeAgentBlueprintBuild,
  type AgentBlueprintCompileResult
} from "@omega/core/builder";

export async function blueprintCommand(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  // Answer help before any subcommand reads its file argument: `blueprint validate --help` used to
  // open a file named "--help" and die with ENOENT (F-102).
  const subcommandHelp = commandArgs.some((arg) => arg === "--help" || arg === "-h") || commandArgs[0] === "help";
  if (!command || isHelpWord(command) || subcommandHelp) {
    printBlueprintHelp();
    return 0;
  }

  if (command === "from-spec") {
    await blueprintFromSpec(commandArgs);
    return 0;
  }
  if (command === "validate") {
    return blueprintValidate(commandArgs);
  }
  if (command === "compile") {
    return blueprintCompile(commandArgs);
  }

  throw new Error(`Unknown blueprint command: ${command}`);
}

async function blueprintFromSpec(args: string[]): Promise<void> {
  const specPath = valueAfter(args, "--spec") ?? args[0] ?? "omega.agent.json";
  const outputPath = valueAfter(args, "--out");
  const agent = parseAgentSpec(await readJsonInput(specPath, "omega blueprint"));
  const blueprintId = valueAfter(args, "--id");
  const blueprintName = valueAfter(args, "--name");
  const blueprint = createAgentBlueprintFromSpec(agent, {
    ...(blueprintId !== undefined ? { id: blueprintId } : {}),
    ...(blueprintName !== undefined ? { name: blueprintName } : {}),
    includeDefaultReleaseGates: !hasFlag(args, "--no-gates"),
    includeDeployment: !hasFlag(args, "--no-deploy")
  });
  const result = compileAgentBlueprint(blueprint);
  if (!outputPath) {
    if (hasFlag(args, "--json")) {
      writeJson({
        spec: specPath,
        blueprint,
        build: summarizeAgentBlueprintBuild(result),
        issues: result.issues
      });
    } else {
      writeJson(blueprint);
    }
    return;
  }
  await writeJsonFile(outputPath, blueprint);
  printBlueprintResult({
    action: "from-spec",
    path: outputPath ?? specPath,
    result,
    json: hasFlag(args, "--json"),
    extra: { spec: specPath, ...(outputPath !== undefined ? { out: outputPath } : {}) }
  });
}

async function blueprintValidate(args: string[]): Promise<number> {
  const blueprintPath = valueAfter(args, "--blueprint") ?? args[0];
  if (!blueprintPath) {
    throw new Error("Usage: omega blueprint validate <omega.blueprint.json>");
  }
  const parsed = parseAgentBlueprint(await readJsonInput(blueprintPath, "omega blueprint"));
  const result = compileAgentBlueprint(parsed);
  printBlueprintResult({
    action: "validate",
    path: blueprintPath,
    result,
    json: hasFlag(args, "--json")
  });
  return result.issues.some((issue) => issue.severity === "error") ? 1 : 0;
}

async function blueprintCompile(args: string[]): Promise<number> {
  const blueprintPath = valueAfter(args, "--blueprint") ?? args[0];
  if (!blueprintPath) {
    throw new Error("Usage: omega blueprint compile <omega.blueprint.json> --out omega.agent.json");
  }
  const outputPath = valueAfter(args, "--out");
  const parsed = parseAgentBlueprint(await readJsonInput(blueprintPath, "omega blueprint"));
  const result = compileAgentBlueprint(parsed);
  if (result.agent && outputPath) {
    await writeJsonFile(outputPath, result.agent);
  }
  if (!outputPath && result.agent && !hasFlag(args, "--json")) {
    writeJson(result.agent);
    return result.issues.some((issue) => issue.severity === "error") ? 1 : 0;
  }
  printBlueprintResult({
    action: "compile",
    path: blueprintPath,
    result,
    json: hasFlag(args, "--json"),
    extra: outputPath !== undefined ? { out: outputPath } : {}
  });
  return result.agent && !result.issues.some((issue) => issue.severity === "error") ? 0 : 1;
}

function printBlueprintResult(input: {
  readonly action: "from-spec" | "validate" | "compile";
  readonly path: string;
  readonly result: AgentBlueprintCompileResult;
  readonly json: boolean;
  readonly extra?: JsonObject;
}): void {
  const summary = summarizeAgentBlueprintBuild(input.result);
  if (input.json) {
    writeJson({
      action: input.action,
      path: input.path,
      ...(input.extra ?? {}),
      ...summary,
      issues: input.result.issues
    });
    return;
  }

  const errors = input.result.issues.filter((issue) => issue.severity === "error");
  const warnings = input.result.issues.filter((issue) => issue.severity === "warning");
  const infos = input.result.issues.filter((issue) => issue.severity === "info");
  const lines = [
    `Blueprint: ${input.result.blueprint.id}`,
    `Action: ${input.action}`,
    `Path: ${input.path}`,
    `Compile: ${summary.ok ? "ready" : "blocked"}`,
    `Agent: ${input.result.agent?.id ?? "not compiled"}`,
    `Modules: ${input.result.modules.length}`,
    `Release gates: ${input.result.releaseGates.length}`,
    `Issues: ${errors.length} error(s), ${warnings.length} warning(s), ${infos.length} info`,
    ...(input.extra?.out ? [`Output: ${input.action === "compile" && input.result.agent === undefined ? "not written" : String(input.extra.out)}`] : []),
    "",
    ...input.result.releaseGates.map((gate) => `- gate ${gate.kind}:${gate.id} ${gate.required ? "required" : "optional"}`),
    ...(input.result.issues.length ? ["", ...input.result.issues.map((issue) => `- ${issue.severity} ${issue.path}: ${issue.message}`)] : [])
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printBlueprintHelp(): void {
  process.stdout.write(`omega blueprint

Commands:
  from-spec --spec omega.agent.json --out omega.blueprint.json
      Generate a portable AgentBlueprint graph from an AgentSpec.
  validate <omega.blueprint.json> [--json]
      Parse, validate, and summarize a builder blueprint. Exits 1 on an error, such as
      a block guardrail node with a builtin but no working check: builtin "pattern"
      with no string pattern, a builtin Omega does not know, or a pattern that does
      not compile.
  compile <omega.blueprint.json> --out omega.agent.json [--json]
      Compile a builder blueprint into the portable runtime AgentSpec. On an error it
      writes no spec, prints the errors and exits 1.

Options:
  --no-gates    Omit default eval/simulation/optimization release gates for from-spec.
  --no-deploy   Omit deployment node for from-spec.
`);
}

function isHelpWord(arg: string): boolean {
  return arg === "help" || arg === "--help" || arg === "-h";
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const outputDir = path.dirname(outputPath);
  const tempPath = path.join(outputDir, `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(outputDir, { recursive: true });
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
