import { describe, expect, it } from "vitest";
import type { ChatCommandIo } from "./types.js";
import { createBesideAnswer } from "./utils.js";

function screen() {
  const written = { stdout: "", stderr: "" };
  const into = (name: keyof typeof written) => ({
    write: (text: string) => {
      written[name] += text;
      return true;
    },
  });
  const io = { stdout: into("stdout"), stderr: into("stderr") } as unknown as ChatCommandIo;
  return { io, written };
}

describe("what Omega says beside an answer", () => {
  it("waits for the end of the answer and stands on rows of its own", () => {
    const { io, written } = screen();
    const beside = createBesideAnswer(io, true);
    beside.say("  before\n");
    beside.begins();
    io.stdout?.write("omega\n  The answer");
    beside.say("  a helper is done");
    beside.say("  another one is done\n");
    io.stdout?.write(" has two parts.\n");
    beside.ended();
    beside.say("  after\n");
    expect(written).toEqual({
      stdout:
        "  before\nomega\n  The answer has two parts.\n  a helper is done\n  another one is done\n  after\n",
      stderr: "",
    });
  });

  it("says nothing twice when a pass ends without an answer", () => {
    const { io, written } = screen();
    const beside = createBesideAnswer(io, true);
    beside.begins();
    beside.say("  once\n");
    beside.ended();
    beside.ended();
    expect(written.stdout).toBe("  once\n");
  });

  it("says what still waits when Omega ends in the middle of an answer", () => {
    const { io, written } = screen();
    const before = process.listeners("exit");
    const added = () => process.listeners("exit").filter((it) => !before.includes(it));
    const beside = createBesideAnswer(io, true);
    beside.begins();
    beside.say("  work of a helper is not merged and stays in /tmp/work");
    beside.say("  another one is done\n");
    expect(added()).toHaveLength(1);
    added()[0]!(0);
    expect(written).toEqual({
      stdout: "",
      stderr: "  work of a helper is not merged and stays in /tmp/work\n  another one is done\n",
    });
    beside.ended();
    expect(added(), "none is left behind when the answer ended").toEqual([]);
    expect(written.stdout, "and nothing is said twice").toBe("");
  });

  it("leaves stdout to the answer where a script reads it", () => {
    const { io, written } = screen();
    const beside = createBesideAnswer(io, false);
    beside.begins();
    io.stdout?.write("The answer");
    beside.say("  a helper is done");
    io.stdout?.write(".\n");
    beside.ended();
    expect(written).toEqual({ stdout: "The answer.\n", stderr: "  a helper is done\n" });
  });
});
