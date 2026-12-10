import { describe, expect, it } from "vitest";
import {
  buildSlashCommandPreview,
  slashCommandOpensArgumentComposer,
  summarizeSlashCommandUsageArguments,
} from "./slash-command-preview.js";

describe("slash command preview", () => {
  it("turns rich command metadata into an operator-readable preview", () => {
    expect(buildSlashCommandPreview({
      name: "/model",
      summary: "switch the model",
      aliases: ["/modelswitch"],
      usage: "/model [model]",
      acceptsArgs: true,
      effectLabel: "instant — nothing sent to the AI",
      safetyLabel: "No model turn",
      examples: ["/model gpt-5"],
      safeNext: ["/models --json"],
    })).toEqual({
      name: "/model",
      summary: "switch the model",
      badges: [
        { label: "Start" },
        { label: "instant — nothing sent to the AI" },
        { label: "No model turn" },
        { label: "args" },
      ],
      coach: {
        goal: "Start: good first commands and session overview",
        action: "select /model, then fill optional model",
        usage: "/model [model]",
        example: "/model gpt-5",
        next: "/models --json",
        safety: "No model turn",
      },
      rows: [
        { label: "for", value: "Start: good first commands and session overview" },
        { label: "press", value: "choose it; keep typing the values it asks for" },
        { label: "type", value: "/model [model]" },
        { label: "does", value: "instant — nothing sent to the AI" },
        { label: "safe", value: "No model turn" },
        { label: "args", value: "optional model" },
        { label: "also", value: "/modelswitch" },
        { label: "try", value: "/model gpt-5" },
        { label: "next", value: "/models --json" },
      ],
    });
  });

  it("keeps commands friendly even when catalog metadata is sparse", () => {
    expect(buildSlashCommandPreview({
      name: "/unknown",
      summary: "extension command",
    }).rows).toEqual([
      { label: "for", value: "Command: run a focused Omega control or workflow action" },
      { label: "press", value: "run it now when the typed command is exact" },
      { label: "type", value: "/unknown" },
      { label: "try", value: "/unknown" },
    ]);
  });

  it("adds a safe next action for sparse categorized commands", () => {
    expect(buildSlashCommandPreview({
      name: "/color",
      summary: "prompt color posture",
      category: "operator",
    }).rows).toEqual([
      { label: "for", value: "operator: control permissions, sandbox, health, keymaps, and display posture" },
      { label: "press", value: "run it now when the typed command is exact" },
      { label: "type", value: "/color" },
      { label: "try", value: "/color" },
      { label: "next", value: "/permissions --json | /doctor --json" },
    ]);
  });

  it("pulls Omega flow guidance into previews for important slash routes", () => {
    expect(buildSlashCommandPreview({
      name: "/workflow",
      summary: "choose route",
    })).toEqual({
      name: "/workflow",
      summary: "choose route",
      badges: [{ label: "Route" }],
      coach: {
        goal: "Route: direct answer, full Omega task tree, fixed society, or elastic society execution",
        action: "select /workflow to run it now",
        usage: "/workflow",
        example: "/workflow elastic",
        next: "/task-tree --json",
      },
      rows: [
        { label: "for", value: "Route: direct answer, full Omega task tree, fixed society, or elastic society execution" },
        { label: "press", value: "run it now when the typed command is exact" },
        { label: "type", value: "/workflow" },
        { label: "try", value: "/workflow elastic | /workflow organism" },
        { label: "next", value: "/task-tree --json | /route last --json" },
      ],
    });
  });
});

describe("summarizeSlashCommandUsageArguments", () => {
  it("summarizes optional single-value arguments", () => {
    expect(summarizeSlashCommandUsageArguments("/model [name] [--json]", "/model")).toBe(
      "optional name; optional --json",
    );
  });

  it("puts required work arguments before optional route choices", () => {
    expect(summarizeSlashCommandUsageArguments("/background [researcher|coder] <task> [--json]", "/background")).toBe(
      "required task; optional researcher/coder; optional --json",
    );
  });

  it("handles nested option groups from real command usage without splitting inside brackets", () => {
    expect(summarizeSlashCommandUsageArguments(
      "/review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]",
      "/review",
    )).toBe("optional --uncommitted/--staged/--base ref/--commit ref/scope");
  });

  it("caps very long argument forms", () => {
    expect(summarizeSlashCommandUsageArguments(
      "/tools [query] [--mcp|--builtin] [--source builtin|mcp] [--risk <tier>] [--read-only|--readonly|--writes|--acts] [--json]",
      "/tools",
      3,
    )).toBe("optional query; optional --mcp/--builtin; optional --source builtin/mcp; +3 more");
  });
});

describe("slashCommandOpensArgumentComposer", () => {
  it("treats explicit acceptsArgs and usage-only argument syntax as composer-fill commands", () => {
    expect(slashCommandOpensArgumentComposer({ name: "/model", usage: "/model [model]", acceptsArgs: true })).toBe(true);
    expect(slashCommandOpensArgumentComposer({
      name: "/review",
      usage: "/review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]",
    })).toBe(true);
    expect(slashCommandOpensArgumentComposer({ name: "/home", usage: "/home" })).toBe(false);
    expect(slashCommandOpensArgumentComposer({ name: "/onboard", usage: "/onboard | /getstarted" })).toBe(false);
  });
});
