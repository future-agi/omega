import type { ModelStreamEvent } from "@omega/core";
import { describe, expect, it } from "vitest";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { handleStreamRender, renderToolResultCard } from "./stream-records.js";

function callCard(name: string, args: Record<string, string>): string {
  let out = "";
  const stdout = {
    write: (text: string) => {
      out += text;
      return true;
    },
  };
  const event = {
    kind: "model.stream.tool_call",
    toolCall: { id: "c1", name, arguments: args },
  } as unknown as ModelStreamEvent;
  handleStreamRender(event, { stdout } as never, () => undefined);
  return out;
}

const VALUE = "Zq8vT2nLw5Rk9XbC4mHd";
const REST = "printf marker-one two";

describe("known values on the tool cards of line mode", () => {
  it.each(["Fix1Val2", "Fix1Val2Sav3", "Fix7Val8Saved9b"])(
    "hides the saved value %s on every card",
    (saved) => {
      registerHeldSecretValues([saved]);
      expect(callCard("shell", { command: `echo ${saved} && ls` })).toContain(
        "$ echo [redacted] && ls",
      );
      expect(callCard("grep", { pattern: saved })).toContain('grep "[redacted]"');
      const ran = {
        id: "c1",
        name: "shell",
        ok: true,
        content: { exitCode: 0, stdout: `a\nit is ${saved}\n`, stderr: saved },
      };
      const card = renderToolResultCard(ran as never);
      expect(card).toContain("out: it is [redacted]");
      expect(card).toContain("err: [redacted]");
      const failed = {
        id: "c1",
        name: "fetch",
        ok: false,
        content: null,
        error: `refused ${saved}`,
      };
      expect(renderToolResultCard(failed as never)).toContain("fetch failed: refused [redacted]");
    },
  );

  it("hides a saved value before a long line is cut", () => {
    const saved = "Fix2Val4Sav6";
    registerHeldSecretValues([saved]);
    for (let words = 60; words <= 100; words += 1) {
      const card = callCard("shell", {
        command: `${"x".repeat(words)} ${saved} ${"y".repeat(60)}`,
      });
      expect(card).not.toContain(saved.slice(0, 3));
    }
  });

  it("keeps ordinary text, and the marks and emoji in it", () => {
    expect(
      callCard("shell", { command: "echo caf\u00e9 \u{1f469}\u200d\u{1f4bb} done" }),
    ).toContain("$ echo caf\u00e9 \u{1f469}\u200d\u{1f4bb} done");
  });
});

describe("the tool cards of line mode", () => {
  it("hide a credential and show the command after it", () => {
    const card = callCard("shell", { command: `curl -H "X: Bearer ${VALUE}" h; ${REST}` });
    expect(card).toContain(`Bearer [redacted]" h; ${REST}`);
    expect(callCard("shell", { command: `API_KEY=${VALUE}; ${REST}` })).toContain(
      `API_KEY=[redacted]; ${REST}`,
    );
    expect(callCard("shell", { command: "grep -r bearer /etc/hosts" })).toContain(
      "grep -r bearer /etc/hosts",
    );
  });

  it("hide a credential in what the tool printed", () => {
    const ran = {
      id: "c1",
      name: "shell",
      ok: true,
      content: { exitCode: 0, stdout: `API_KEY=${VALUE}\n`, stderr: "" },
    };
    expect(renderToolResultCard(ran as never)).toContain("API_KEY=[redacted]");
  });
});
