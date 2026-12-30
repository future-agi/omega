import { describe, expect, it } from "vitest";
import { societyFanOutPlan } from "../../society/engagement-gate.js";
import { chosenRoutes } from "../agents-in-status.js";
import {
  LargeTeamYes,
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

describe("a team of more agents than start without a question", () => {
  it("needs the same command a second time, and says where the agents stop", () => {
    const yes = new LargeTeamYes();
    expect(yes.question(10)).toBeUndefined();
    const asked = yes.question(50);
    expect(asked).toContain("Up to 50 agents");
    expect(asked).toContain("50,000,000 tokens");
    expect(asked).toContain("Nothing has changed yet.");
    expect(asked).toContain("type the same command again: /society-config agents 50");
    expect(yes.question(50)).toBeUndefined();
  });

  it("names the limit of the chat where there is one", () => {
    expect(new LargeTeamYes().question(50, 5)).toContain("They all stop at your limit of $5.00.");
  });

  it("is asked once: a yes covers fewer agents, and not more", () => {
    const yes = new LargeTeamYes();
    yes.question(50);
    yes.question(50);
    expect(yes.question(5)).toBeUndefined();
    expect(yes.question(40)).toBeUndefined();
    expect(yes.question(51)).toContain("Up to 51 agents");
  });

  it("takes no yes from a command with another number, or from one that came in between", () => {
    const yes = new LargeTeamYes();
    yes.question(50);
    expect(yes.question(60)).toContain("Up to 60 agents");
    expect(yes.question(50)).toContain("Up to 50 agents");
    yes.question(8);
    expect(yes.question(50)).toContain("Up to 50 agents");
  });

  it("is not asked about the number the chat was started with", () => {
    expect(new LargeTeamYes(30).question(30)).toBeUndefined();
  });
});
