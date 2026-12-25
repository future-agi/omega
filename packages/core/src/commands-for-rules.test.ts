import { describe, expect, it } from "vitest";
import { commandsStartedBy, commandsWrittenIn } from "./index.js";

const start = (argv: readonly string[], more: { line?: string; stdin?: string } = {}) =>
  commandsStartedBy({ argv, cwd: "/", env: { NAME: "tool" }, ...more });

describe("the commands of a line", () => {
  it("are each command of it, also in a script", () => {
    expect(commandsWrittenIn("ls -l && env X=1 tool a; echo $(tool b)")).toEqual({
      commands: ["ls -l", "env X=1 tool a", "tool a", "tool b", "echo $(…)"],
      unread: false,
    });
    expect(commandsWrittenIn('bash -c "ls; tool a $X"').commands).toEqual(
      expect.arrayContaining(["ls", "tool a $X"]),
    );
  });

  it("are not known for certain where a part of it has no end, or it is too long", () => {
    expect(commandsWrittenIn("echo $((1 + (2)\nls").unread).toBe(true);
    expect(commandsWrittenIn("env ".repeat(4_000)).unread).toBe(true);
    expect(commandsWrittenIn("").commands).toEqual([]);
  });

  it("are those that it starts by what it sets, too", async () => {
    const line = "RUN=tool; $RUN a; $NAME b; bash <<'E'\ntool c\nE";
    const { commands, unread } = await start(["bash", "-lc", line], { line });
    expect(commands).toEqual(expect.arrayContaining(["tool a", "tool b", "tool c"]));
    expect(unread).toBe(false);
  });

  it("count with a variable that the line does not set both filled in and empty", async () => {
    const found = async (line: string) => (await start(["bash", "-lc", line], { line })).commands;
    for (const line of [
      "$X tool a",
      "to${X}ol a",
      "$constructor tool a",
      "tool a$X",
      "$NAME a",
      "${NAME}$X a",
      "$NAME tool a",
      "${X:-tool} a",
      '${X:-"tool"} a',
      "${X:-${Y:-tool}} a",
      ": ${X:=tool}; $X a",
      "${X:+tool} a",
      "${NAME:+tool} a",
      "$(true) tool a",
      "`true` tool a",
      '"$@" tool a',
      '"${X[@]}" tool a',
      "IFS=,; $X tool a",
      "f() { $1 tool a; }; f",
      'bash -c "$X tool a"',
      "bash <<E\n$X tool a\nE",
      "bash <<E\n${NAME} a\nE",
      "{ X=tool; $X a; }",
      "unset X; X=tool; $X a",
      "for i in 1 2; do X=tool; $X a; done",
      "f() { X=tool; $X a; }; f",
      "if other; then X=tool; else X=other; fi; $X a",
      "env $X tool a",
    ])
      expect(await found(line), line).toContain("tool a");
    // An empty word in quotes is the name of a program, and none has it.
    for (const line of ['"$X" tool a', '"$(true)" tool a', "echo $X tool a", "$X other a"])
      expect(await found(line), line).not.toContain("tool a");
  });

  it("have no empty folder in front of a path where the line gives it a value", async () => {
    const found = async (line: string) => (await start(["bash", "-lc", line], { line })).commands;
    for (const line of [
      'X=app; tool "$X/etc"',
      'other && X=app; tool "$X/etc"',
      'other && X=app && tool "$X/etc"',
      'if other; then X=app; else X=lib; fi; tool "$X/etc"',
      'X=$(other); tool "$X/etc"',
      'read -r X; tool "${X}/etc"',
      'X=$(other); tool "${X%/}/etc"',
      'tool "$(other)/etc"',
      'tool "$NAME/etc"',
      'tool "${X:?}/etc"',
      'for X in *; do tool "$X/etc"; done',
      'f() { tool "$1/etc"; }; f app',
    ])
      expect(await found(line), line).not.toContain("tool /etc");
    for (const line of ['tool "$X/etc"', "tool ${X}/etc", 'X=; tool "$X/etc"', "tool ${X:-}/etc"])
      expect(await found(line), line).toContain("tool /etc");
  });

  it("leave out the shell that only runs the line, and keep one that the call names", async () => {
    const ran = await start(["bash", "-lc", "tool a"], { line: "tool a" });
    expect(ran.commands).toEqual(["tool a"]);
    const named = await start(["bash", "-lc", "tool a"]);
    expect(named.commands).toEqual(["bash -lc tool a", "tool a"]);
    expect((await start(["bash"], { stdin: "tool a\n" })).commands).toContain("tool a");
  });
});
