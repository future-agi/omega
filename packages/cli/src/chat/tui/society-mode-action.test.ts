import { describe, expect, it } from "vitest";
import { societyFanOutPlan } from "../../society/engagement-gate.js";
import { chosenRoutes } from "../agents-in-status.js";
import {
  renderSocietyConfigInspect,
  renderSocietyConfigSetReceipt,
  renderSocietyModeSetReceipt,
} from "./society-mode-action.js";

describe("society mode action receipts", () => {
  it("says in plain words who works from now on, and how to change it", () => {
    expect(renderSocietyModeSetReceipt("off")).toContain("Omega still starts helpers when you ask for them.");
    expect(renderSocietyModeSetReceipt("auto")).toContain("Omega decides for each message");
    for (const mode of ["on", "off", "auto", "elastic"] as const) {
      const text = renderSocietyModeSetReceipt(mode);
      expect(text).toContain("change it: /society-mode on, off, auto or elastic");
      expect(text).not.toMatch(/society mode|organism|fork-join|lane/u);
    }
  });

  it.each([
    ["on", { societyModeOn: true }],
    ["elastic", { societyModeOn: true, societyElasticMode: true }],
  ] as const)("says after %s what the gate then does with a message", (mode, routing) => {
    const teamOf = (text: string) => societyFanOutPlan({ text, operatorRequested: true });
    const said = [renderSocietyModeSetReceipt(mode), String(chosenRoutes(routing).teams)];
    expect(teamOf("compare Postgres, MySQL and SQLite for a small shop").engage).toBe(true);
    for (const text of said) expect(text).toContain("questions and research that can be split");
    expect(teamOf("fix the login bug in src/app.ts and run the tests").members).toBe(1);
    for (const text of said) expect(text).toMatch(/changes? (?:to )?files/u);
    expect(teamOf("hi").members).toBe(1);
    for (const text of said) expect(text).toContain("small talk");
    for (const text of said) expect(text).not.toMatch(/each message|every message/u);
  });

  it("says of member copies what the gate then does: a change goes to the team, small talk does not", () => {
    const withCopies = { operatorRequested: true, memberCopies: true };
    const change = "fix the login bug in src/app.ts and run the tests";
    expect(societyFanOutPlan({ text: change, ...withCopies }).engage).toBe(true);
    expect(societyFanOutPlan({ text: "hi", ...withCopies }).engage).toBe(false);
    const { teams } = chosenRoutes({ societyModeOn: true, memberCopies: true });
    expect(teams).toMatch(/^one agent for small talk; a team for .* changes to files and commands/u);
    // With elastic the controller hands no copies over, so a change stays with one agent.
    expect(chosenRoutes({ societyElasticMode: true, memberCopies: true }).teams).toMatch(
      /^one agent for small talk, changes to files and commands;/u,
    );
  });

  it("renders society config with full-organism route commands", () => {
    const text = renderSocietyConfigInspect({
      mode: "ELASTIC",
      depth: 2,
      maxAgents: 6,
      addressee: "researcher",
    });

    expect(text).toContain("routing: ELASTIC adaptive fork-join lane | talking to researcher");
    expect(text).toContain("depth: 2 recursion levels");
    expect(text).toContain("agents: up to 6");
    expect(text).toContain("full organism routes: /workflow elastic | /workflow society");
    expect(text).toContain("task distribution: /task-tree run <task> --route elastic | /task-tree drive --route elastic");
  });

  it("renders depth and agent setting receipts with inspection commands", () => {
    expect(renderSocietyConfigSetReceipt({ field: "depth", value: 3 })).toContain("society depth -> 3 recursion levels");
    expect(renderSocietyConfigSetReceipt({ field: "agents", value: 8 })).toContain("society agent budget -> up to 8 agents");
    expect(renderSocietyConfigSetReceipt({ field: "agents", value: 8 })).toContain("/workflow elastic");
  });
});
