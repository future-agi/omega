import { describe, expect, it } from "vitest";
import { resolveSlashArgEnter, resolveSlashMenuEnter } from "./slash-menu-enter.js";

const connect = { name: "/connect", aliases: [] as readonly string[] };

describe("slash menu Enter (OMEGA-QA-041)", () => {
  it("runs the token the user typed instead of the fuzzy neighbour the menu highlighted", () => {
    // `/connectors` ranks `/connect` first; Enter used to overwrite the composer with `/connect `.
    expect(resolveSlashMenuEnter({
      typed: "/connectors",
      picked: connect,
      fromEnter: true,
      navigated: false
    })).toEqual({ kind: "run", text: "/connectors" });

    expect(resolveSlashMenuEnter({
      typed: "/retry-start",
      picked: { name: "/retry" },
      fromEnter: true,
      navigated: false
    })).toEqual({ kind: "run", text: "/retry-start" });
  });

  it("runs an exactly typed command, normalized to the registered spelling", () => {
    expect(resolveSlashMenuEnter({ typed: "/connect", picked: connect, fromEnter: true, navigated: false }))
      .toEqual({ kind: "run", text: "/connect" });
    expect(resolveSlashMenuEnter({ typed: "  /CONNECT  ", picked: connect, fromEnter: true, navigated: false }))
      .toEqual({ kind: "run", text: "/connect" });
  });

  it("runs an alias the user typed in their own wording", () => {
    expect(resolveSlashMenuEnter({
      typed: "/reset",
      picked: { name: "/new", aliases: ["/reset"] },
      fromEnter: true,
      navigated: false
    })).toEqual({ kind: "run", text: "/reset" });
  });

  it("completes a half-typed name — Enter's long-standing affordance, and not what broke", () => {
    // `/mo` is on its way to `/model`; `/connectors` is a finished word that merely shares a prefix.
    expect(resolveSlashMenuEnter({
      typed: "/mo", picked: { name: "/model" }, fromEnter: true, navigated: false
    })).toEqual({ kind: "complete", name: "/model" });
    expect(resolveSlashMenuEnter({ typed: "/conn", picked: connect, fromEnter: true, navigated: false }))
      .toEqual({ kind: "complete", name: "/connect" });
    // A prefix of an ALIAS counts too.
    expect(resolveSlashMenuEnter({
      typed: "/res", picked: { name: "/new", aliases: ["/reset"] }, fromEnter: true, navigated: false
    })).toEqual({ kind: "complete", name: "/new" });
    // But a token LONGER than the command is not a half-typed name.
    expect(resolveSlashMenuEnter({
      typed: "/retry-start", picked: { name: "/retry" }, fromEnter: true, navigated: false
    })).toEqual({ kind: "run", text: "/retry-start" });
  });

  it("completes to the highlighted row once the user has moved the highlight", () => {
    expect(resolveSlashMenuEnter({ typed: "/conn", picked: connect, fromEnter: true, navigated: true }))
      .toEqual({ kind: "complete", name: "/connect" });
  });

  it("completes on Tab and on a 1-9 quick-pick, which are explicit picks rather than Enter", () => {
    expect(resolveSlashMenuEnter({ typed: "/conn", picked: connect, fromEnter: false, navigated: false }))
      .toEqual({ kind: "complete", name: "/connect" });
    expect(resolveSlashMenuEnter({ typed: "/connectors", picked: connect, fromEnter: false, navigated: false }))
      .toEqual({ kind: "complete", name: "/connect" });
  });

  it("completes rather than submitting nothing when Enter arrives on an empty composer", () => {
    expect(resolveSlashMenuEnter({ typed: "   ", picked: connect, fromEnter: true, navigated: false }))
      .toEqual({ kind: "complete", name: "/connect" });
  });
});

describe("F15 — a command typed in full runs, even when it prefixes the highlighted row", () => {
  const known = new Set(["/stop", "/cancel", "/cancel-task", "/todo", "/todos"]);
  it("runs the typed alias/stub instead of completing to the longer neighbour", () => {
    expect(resolveSlashMenuEnter({ typed: "/cancel", picked: { name: "/cancel-task" }, fromEnter: true, navigated: false, knownTokens: known }))
      .toEqual({ kind: "run", text: "/cancel" });
    expect(resolveSlashMenuEnter({ typed: "/todo", picked: { name: "/todos" }, fromEnter: true, navigated: false, knownTokens: known }))
      .toEqual({ kind: "run", text: "/todo" });
  });
  it("still completes a half-typed name, and still honours an explicit pick", () => {
    expect(resolveSlashMenuEnter({ typed: "/canc", picked: { name: "/cancel-task" }, fromEnter: true, navigated: false, knownTokens: known }))
      .toEqual({ kind: "complete", name: "/cancel-task" });
    expect(resolveSlashMenuEnter({ typed: "/cancel", picked: { name: "/cancel-task" }, fromEnter: true, navigated: true, knownTokens: known }))
      .toEqual({ kind: "complete", name: "/cancel-task" });
  });
});

describe("value picker Enter (resolveSlashArgEnter)", () => {
  const base = { command: "/effort", picked: "low", navigated: false } as const;
  it("an untouched Enter runs the bare command — never the highlighted row 0", () => {
    expect(resolveSlashArgEnter({ ...base, partial: "", via: "enter" })).toEqual({ kind: "run", text: "/effort" });
  });
  it("an exact value runs; a strict prefix fills and waits", () => {
    expect(resolveSlashArgEnter({ ...base, partial: "LOW", via: "enter" })).toEqual({ kind: "run", text: "/effort low" });
    expect(resolveSlashArgEnter({ ...base, partial: "lo", via: "enter" })).toEqual({ kind: "fill", text: "/effort low" });
  });
  it("a chosen value runs (↑↓ then Enter, or a digit); Tab only fills", () => {
    expect(resolveSlashArgEnter({ ...base, partial: "", via: "enter", navigated: true })).toEqual({ kind: "run", text: "/effort low" });
    expect(resolveSlashArgEnter({ ...base, partial: "", via: "digit" })).toEqual({ kind: "run", text: "/effort low" });
    expect(resolveSlashArgEnter({ ...base, partial: "", via: "tab" })).toEqual({ kind: "fill", text: "/effort low" });
  });
});
