import { describe, expect, it } from "vitest";
import { parseScheduleCommand } from "../scheduler.js";
import { resolveTuiSlash } from "./slash.js";

describe("receipt-flag-only lines run the native command", () => {
  it("/credits, /billing and /subscribe --json open their own view instead of an unknown backend command", () => {
    expect(resolveTuiSlash("/credits --json")).toEqual({ kind: "credits" });
    expect(resolveTuiSlash("/billing --json")).toEqual({ kind: "credits" });
    expect(resolveTuiSlash("/subscribe --json")).toEqual({ kind: "subscribe" });
  });
});

describe("no-argument commands refuse unknown arguments", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["/stop zzbogus", "/stop"],
    ["/cancel zzbogus", "/cancel"],
    ["/ps zzbogus", "/ps"],
    ["/processes zzbogus", "/processes"],
    ["/skills zzbogus", "/skills"],
    ["/overview zzbogus", "/overview"],
    ["/keys zzbogus", "/keys"],
    ["/diff zzbogus", "/diff"],
  ];
  for (const [line, command] of cases) {
    it(`${line} answers with the usage line`, () => {
      const action = resolveTuiSlash(line);
      expect(action).toMatchObject({ kind: "usage", command });
      expect(action.kind === "usage" ? action.text : "").toContain('"zzbogus"');
    });
  }

  it("keeps the bare and --json forms working", () => {
    expect(resolveTuiSlash("/stop")).toEqual({ kind: "interrupt" });
    expect(resolveTuiSlash("/stop --json")).toEqual({ kind: "interrupt" });
    expect(resolveTuiSlash("/exit")).toEqual({ kind: "exit" });
    // `/exit`, `/quit` and `/q` leave whatever follows them (as on the start-up screen, exit-epilogue.ts asksToLeave).
    for (const line of ["/exit zzbogus", "/quit zzbogus", "/q now"])
      expect(resolveTuiSlash(line), line).toEqual({ kind: "exit" });
    expect(resolveTuiSlash("/ps --json")).toEqual({ kind: "processes" });
    expect(resolveTuiSlash("/skills")).toEqual({ kind: "skills" });
    expect(resolveTuiSlash("/overview")).toEqual({ kind: "overview" });
    expect(resolveTuiSlash("/keys")).toEqual({ kind: "keys" });
    expect(resolveTuiSlash("/diff --staged")).toEqual({ kind: "diff", argv: ["--staged"] });
    expect(resolveTuiSlash("/diff --base main")).toEqual({
      kind: "diff",
      argv: ["--base", "main"],
    });
  });
});

describe("/workflow with an unknown word", () => {
  it("answers with the route usage, not the backend recipe values", () => {
    const action = resolveTuiSlash("/workflow bogus");
    expect(action).toMatchObject({ kind: "usage", command: "/workflow" });
    expect(action.kind === "usage" ? action.text : "").toContain(
      "elastic|auto|direct|organism|society",
    );
  });

  it("still passes recipe subcommands through to the backend", () => {
    expect(resolveTuiSlash("/workflow list")).toEqual({
      kind: "passthrough",
      text: "/workflow list",
    });
    expect(resolveTuiSlash("/workflow m1 --json")).toEqual({
      kind: "passthrough",
      text: "/workflow m1 --json",
    });
    expect(resolveTuiSlash("/route last --json")).toEqual({
      kind: "passthrough",
      text: "/route last --json",
    });
  });
});

describe("/workflow-mode stays the backend /route alias", () => {
  it("passes route receipt selectors through", () => {
    expect(resolveTuiSlash("/workflow-mode last")).toEqual({
      kind: "passthrough",
      text: "/workflow-mode last",
    });
    expect(resolveTuiSlash("/workflow-mode last --json")).toEqual({
      kind: "passthrough",
      text: "/workflow-mode last --json",
    });
  });
});

describe("/skills lifecycle subcommands", () => {
  it("passes lifecycle verbs through to the backend /skills", () => {
    expect(resolveTuiSlash("/skills add x")).toEqual({
      kind: "passthrough",
      text: "/skills add x",
    });
    expect(resolveTuiSlash("/skills verify --json")).toEqual({
      kind: "passthrough",
      text: "/skills verify --json",
    });
    expect(resolveTuiSlash("/forged remove x")).toEqual({
      kind: "passthrough",
      text: "/skills remove x",
    });
  });

  it("lists the subcommands in the usage line for unknown words", () => {
    const action = resolveTuiSlash("/skills zzbogus");
    expect(action.kind === "usage" ? action.text : "").toContain("add|");
  });
});

describe("/schedule keeps the prompt as typed", () => {
  it("keeps --json words and spacing inside the scheduled prompt", () => {
    const action = resolveTuiSlash("/schedule in 1m report the --json output  and   spaces");
    expect(action.kind).toBe("schedule");
    if (action.kind !== "schedule") return;
    const cmd = parseScheduleCommand(action.argv, 0, action.rawArgs);
    expect(cmd).toMatchObject({ kind: "create", prompt: "report the --json output  and   spaces" });
  });

  it("keeps list and cancel working with a receipt flag", () => {
    const list = resolveTuiSlash("/schedule list --json");
    const cancel = resolveTuiSlash("/schedule cancel sch_1 --json");
    if (list.kind !== "schedule" || cancel.kind !== "schedule")
      throw new Error("not a schedule action");
    expect(parseScheduleCommand(list.argv, 0, list.rawArgs)).toEqual({ kind: "list" });
    expect(parseScheduleCommand(cancel.argv, 0, cancel.rawArgs)).toEqual({
      kind: "cancel",
      id: "sch_1",
    });
  });

  it("reads the prompt after 'then' from the raw text", () => {
    const action = resolveTuiSlash("/schedule when test -f x then say  --json  done");
    if (action.kind !== "schedule") throw new Error("not a schedule action");
    expect(parseScheduleCommand(action.argv, 0, action.rawArgs)).toMatchObject({
      kind: "create",
      prompt: "say  --json  done",
    });
  });

  it("keeps --json in the command a 'when' task waits on", () => {
    const action = resolveTuiSlash("/schedule when gh pr view 1 --json state then report it");
    if (action.kind !== "schedule") throw new Error("not a schedule action");
    expect(parseScheduleCommand(action.argv, 0, action.rawArgs)).toMatchObject({
      kind: "create",
      prompt: "report it",
      trigger: {
        kind: "monitor",
        check: { kind: "command", command: "gh pr view 1 --json state" },
      },
    });
  });
});
