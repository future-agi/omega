import { describe, expect, it } from "vitest";
import { searchCommands } from "./command-search.js";
import type { TuiSlashCommandInfo } from "./slash.js";

const CMDS: TuiSlashCommandInfo[] = [
  { name: "/review", summary: "code-review a diff" },
  { name: "/resume", summary: "resume a session by number" },
  { name: "/model", summary: "switch model" },
  {
    name: "/memory",
    summary: "inspect governed memory",
    aliases: ["/remember"],
    usage: "/memory [query]",
    category: "memory",
    categoryLabel: "Memory and Attribution",
    examples: ["/memory"],
    safeNext: ["/learned --json"],
  },
  { name: "/forge", summary: "agent builds its own tools" }
];

describe("searchCommands", () => {
  it("ranks a name subsequence match above a summary match", () => {
    const r = searchCommands("rev", CMDS);
    expect(r[0]!.name).toBe("/review");
  });
  it("matches by summary text when the name doesn't match", () => {
    const r = searchCommands("governed", CMDS);
    expect(r.some((c) => c.name === "/memory")).toBe(true);
  });
  it("matches aliases and rich command metadata, not just names and summaries", () => {
    expect(searchCommands("remember", CMDS).map((c) => c.name)).toContain("/memory");
    expect(searchCommands("learned", CMDS).map((c) => c.name)).toContain("/memory");
    expect(searchCommands("attribution", CMDS).map((c) => c.name)).toContain("/memory");
  });
  it("fuzzy subsequence: 'mdl' finds /model", () => {
    const r = searchCommands("mdl", CMDS);
    expect(r.some((c) => c.name === "/model")).toBe(true);
  });
  it("empty query returns the head of the list", () => {
    expect(searchCommands("", CMDS, 3)).toHaveLength(3);
  });
  it("no match returns empty", () => {
    expect(searchCommands("zzzzz", CMDS)).toHaveLength(0);
  });
  it("never lists alias stubs; the canonical command still matches when the alias is typed", () => {
    const withStub: TuiSlashCommandInfo[] = [
      ...CMDS,
      { name: "/remember", summary: "alias for /memory: inspect governed memory", aliases: ["/memory"], isAlias: true }
    ];
    expect(searchCommands("", withStub, 10).map((c) => c.name)).not.toContain("/remember");
    const typed = searchCommands("remember", withStub).map((c) => c.name);
    expect(typed).toContain("/memory");
    expect(typed).not.toContain("/remember");
  });

  // TUI-B09 (X19, audit PWR-06: Ctrl-P search "perm" ranked /bug, /color and /effort). A match on the NAME
  // ranks first: exact, then prefix, then a word of the name, then an alias, then letters in order; the
  // summary and the other metadata come after every name match.
  it("ranks prefix, then name word, then alias, then fuzzy name, then summary, then metadata", () => {
    const cmds: TuiSlashCommandInfo[] = [
      { name: "/bug", summary: "record a local bug report", categoryLabel: "Settings and permissions" },
      { name: "/experimental", summary: "experimental features" },
      { name: "/fewer-permission-prompts", summary: "tune prompts" },
      { name: "/mode", summary: "what Omega can do without asking", aliases: ["/permission-mode"] },
      { name: "/approve", summary: "skip the permission prompt for one command" },
      { name: "/permissions", summary: "what Omega may do without asking" },
    ];
    expect(searchCommands("perm", cmds).map((c) => c.name)).toEqual([
      "/permissions",
      "/fewer-permission-prompts",
      "/mode",
      "/experimental",
      "/approve",
      "/bug",
    ]);
  });
  // TUI-B09 verify, LOW 3: a name whose letters match in order ranks as a name match even when its summary matches too,
  // so it stays above a shorter command that matches only in its summary.
  it("ranks a letters-in-order name match above a summary match, also when the summary matches as well", () => {
    const cmds: TuiSlashCommandInfo[] = [
      { name: "/env", summary: "show the cfg the environment sets" },
      { name: "/config", summary: "edit the cfg file" },
    ];
    expect(searchCommands("cfg", cmds).map((c) => c.name)).toEqual(["/config", "/env"]);
  });
  it("puts the exact name first and, within a tier, the shorter name", () => {
    const cmds: TuiSlashCommandInfo[] = [
      { name: "/task-tree", summary: "plan" },
      { name: "/tasks", summary: "list" },
      { name: "/task", summary: "one" },
      { name: "/cancel-task", summary: "stop" },
    ];
    expect(searchCommands("task", cmds).map((c) => c.name)).toEqual(["/task", "/tasks", "/task-tree", "/cancel-task"]);
  });
});
