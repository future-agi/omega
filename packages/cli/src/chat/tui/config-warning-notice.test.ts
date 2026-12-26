import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatChatConfigDiagnostics,
  loadChatConfigWithDiagnostics,
  type ChatConfigDiagnostic,
} from "../config.js";
import type { ChatStartupRuntimeResolution } from "../startup-runtime.js";
import { redactVisibleCredentialAndPathText } from "../sensitive-text-redaction.js";
import { configWarningNotice, createConfigWarningPrinter } from "./config-warning-notice.js";
import type { TuiEventHandlers } from "./types.js";

const warning = (message: string): ChatConfigDiagnostic => ({
  code: "safety-floor",
  source: "project",
  message,
});

describe("the config warnings of the full-screen chat", () => {
  it("a start that is tried again repeats them only when they changed", () => {
    const said: string[] = [];
    const print = createConfigWarningPrinter();
    const start = (ok: boolean, ...messages: string[]): void => {
      const found = { configDiagnostics: messages.map(warning) };
      print(
        {
          onMessage: (message: { text: string }) => said.push(message.text),
        } as unknown as TuiEventHandlers,
        (ok
          ? { ok, runtime: found }
          : { ok, context: found }) as unknown as ChatStartupRuntimeResolution,
      );
    };
    start(false, "a");
    start(false, "a");
    expect(said).toEqual(["⚠ config warning: a"]);
    start(false, "b");
    start(true);
    start(true, "b");
    expect(said).toEqual(["⚠ config warning: a", "⚠ config warning: b", "⚠ config warning: b"]);
  });

  it("names the file to edit so that the screen's redaction leaves it readable", () => {
    const notice = configWarningNotice([
      warning("Ignored for safety. Add them to ~/.omega/config.json to trust them."),
    ])!;
    expect(notice).toBe(
      "⚠ config warning: Ignored for safety. Add them to your user chat config to trust them.",
    );
    expect(redactVisibleCredentialAndPathText(notice)).toBe(notice);
  });

  it("the date that Omega wrote itself is no warning, a setting that is not used is one", () => {
    const start = (setup: object): readonly ChatConfigDiagnostic[] => {
      const root = mkdtempSync(path.join(os.tmpdir(), "omega-config-warning-"));
      try {
        mkdirSync(path.join(root, ".omega"));
        writeFileSync(path.join(root, ".omega", "chat.config.json"), JSON.stringify({ setup }));
        const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
        return loadChatConfigWithDiagnostics(root, env, { migrate: false }).diagnostics;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const date = start({ completedAt: "2026-12-26T10:00:00.000Z" });
    expect(date).toHaveLength(1);
    expect(configWarningNotice(date)).toBeUndefined();
    expect(formatChatConfigDiagnostics(date, { json: false })).toBe("");
    expect(formatChatConfigDiagnostics(date, { json: true })).toContain("setup.completedAt");

    const more = start({
      completedAt: "2026-12-26T10:00:00.000Z",
      projectInstructions: "Answer in French",
    });
    expect(configWarningNotice(more)).toContain("setup.completedAt, setup.projectInstructions not");
    expect(formatChatConfigDiagnostics(more, { json: false })).toContain("projectInstructions");
  });
});
