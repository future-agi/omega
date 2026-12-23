import { render } from "ink-testing-library";
import React from "react";
import { describe, expect, it } from "vitest";
import { redactToolLineText } from "../sensitive-text-redaction.js";
import { MessageLine } from "./components/MessageLine.js";
import { safeTuiHandlers } from "./error-safety.js";
import { safeTuiToolCallPreview } from "./live-controller.js";
import { plainTuiTheme } from "./theme.js";
import type { TuiEventHandlers, TuiTool } from "./types.js";

const VALUE = "Zq8vT2nLw5Rk9XbC4mHd";
const REST = "printf marker-one two";

function toolLine(detail: string): string {
  const seen: TuiTool[] = [];
  const handlers = {
    onTool: (tool: TuiTool) => {
      seen.push(tool);
    },
    onStreamDelta: () => undefined,
  } as unknown as TuiEventHandlers;
  safeTuiHandlers(handlers).onTool({ id: "t", name: "shell", state: "running", detail });
  return seen[0]?.detail ?? "";
}

describe("the line of a tool call", () => {
  it.each([
    `echo Bearer\n${REST}`,
    "grep -r bearer /etc/hosts",
    "docker login --password-stdin registry.example.test",
    `tool --no-token ${REST}`,
  ])("shows the whole command %j", (command) => {
    expect(toolLine(command)).toBe(command);
  });

  it.each([";", "&&", "|", "\n"])("ends a hidden value before %j", (separator) => {
    expect(toolLine(`API_KEY=${VALUE}${separator}${REST}`)).toBe(
      `API_KEY=[redacted]${separator}${REST}`,
    );
  });

  it.each([";", "&&", "|", ")", "`", ">"])("ends a hidden path before %j", (separator) => {
    expect(toolLine(`ls /home/someone${separator}${REST}`)).toBe(`ls ~${separator}${REST}`);
    expect(toolLine(`cat /Users/someone/.ssh/known${separator}${REST}`)).toBe(
      `cat [redacted-local-path]${separator}${REST}`,
    );
  });

  it("hides values and local paths", () => {
    expect(toolLine(`curl -H "Authorization: Bearer ${VALUE}" h.test`)).not.toContain(VALUE);
    expect(toolLine(`curl https://me:${VALUE}@h.test/a`)).not.toContain(VALUE);
    expect(toolLine("cat ~/.aws/credentials")).toBe("cat [redacted-local-path]/credentials");
    expect(toolLine("type C:\\Users\\someone\\a.txt")).toBe("type ~\\a.txt");
  });

  it("reads its own text again without a change", () => {
    for (const command of [
      `API_KEY=${VALUE}; ${REST}`,
      `curl -H "X: Bearer ${VALUE}" https://me:${VALUE}@h.test; ${REST}`,
      `cat /home/someone/.config/a/b; ${REST}`,
    ]) {
      const once = redactToolLineText(command);
      expect(redactToolLineText(once)).toBe(once);
    }
  });
});

describe("a command of more than one line, drawn", () => {
  const drawn = (command: string, columns: number): string => {
    const detail = toolLine(safeTuiToolCallPreview("shell", { command }));
    const message = {
      id: "m",
      role: "tool",
      text: "",
      tool: { id: "t", name: "shell", state: "running", detail },
    } as const;
    const view = render(<MessageLine theme={plainTuiTheme} message={message} columns={columns} />);
    const frame = (view.lastFrame() ?? "").replace(/[\s\u2500-\u257f]+/gu, " ");
    view.unmount();
    return frame;
  };

  it.each([40, 100])("shows each command at %i columns", (columns) => {
    expect(drawn("echo Bearer\nprintf -rf ./made-up", columns)).toContain(
      "echo Bearer \u23ce printf -rf ./made-up",
    );
    expect(drawn(`API_KEY=${VALUE}\nprintf two`, columns)).toContain(
      "API_KEY=[redacted] \u23ce printf two",
    );
    expect(drawn("tool --token\nprintf two", columns)).toContain("printf two");
  });

  it("keeps a command of one line as it was", () => {
    expect(drawn("ls  -la", 40)).toContain("ls -la");
    expect(drawn("ls -la\n", 40)).not.toContain("\u23ce");
  });
});
