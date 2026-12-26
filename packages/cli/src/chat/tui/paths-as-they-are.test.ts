/** A path stands on the screen as it is; what leaves the screen for a log, a report or another computer has home folders masked. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  localDiagnosticsPath,
  recordDiagnosticEvent,
  redactSensitiveText,
  setLocalDiagnosticsConsent,
} from "../local-diagnostics.js";
import { scriptApprovalSubject } from "../orchestration-script-remote-approval.js";
import { orchestrationScriptRunTitle } from "../orchestration-script-studio-recorder.js";
import { clampRunActivityText } from "../run-activity-ledger.js";
import { redactForShare } from "../share-surface.js";
import { answerLinks } from "./answer-links.js";
import { ChatApp } from "./App.js";
import { TuiCrashBoundary } from "./components/TuiCrashBoundary.js";
import {
  safeReportText,
  safeTuiDetailText,
  safeTuiErrorDetail,
  safeTuiHandlers,
  safeTuiText,
} from "./error-safety.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { safeTuiLifecycleErrorDetail } from "./live-controller.js";
import { createMockTuiController } from "./mock-controller.js";
import { deriveTaskHeading } from "./terminal-title.js";
import {
  buildTranscriptEntries,
  resolveCodeBlockCopyTarget,
  resolveCopyTarget,
} from "./transcript-source.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus, TuiTool } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);
const STATUS: TuiStatus = {
  model: "stub-model",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const SERVER = "/home/operator/app/config.yml";
const ANNA = "/Users/ana/Documents/plan.md";
const WINDOWS = "C:\\Users\\ana\\Documents\\plan.md";
const ANSWER = [
  `On the server run \`cat ${SERVER}\`, the plan is in ${ANNA} or ${WINDOWS}.`,
  "",
  "```sh",
  `scp ${ANNA} deploy@example.com:${SERVER}`,
  "```",
].join("\n");

/** What the screen gets of `message` and `tool`. */
function onScreen(message: TuiMessage, tool: TuiTool): { message?: TuiMessage; tool?: TuiTool } {
  const got: { message?: TuiMessage; tool?: TuiTool } = {};
  const none = (): void => undefined;
  const handlers = new Proxy(
    {
      onMessage: (next: TuiMessage) => void (got.message = next),
      onTool: (next: TuiTool) => void (got.tool = next),
    } as unknown as TuiEventHandlers,
    { get: (target, key) => Reflect.get(target, key) ?? none },
  );
  const safe = safeTuiHandlers(handlers);
  safe.onMessage(message);
  safe.onTool(tool);
  return got;
}

describe("on the screen a path stands as it is", () => {
  it("in an answer, in code and in a command", () => {
    expect(safeTuiText(ANSWER)).toBe(ANSWER);
    expect(safeTuiText(JSON.stringify({ command: `cat ${SERVER}`, file: WINDOWS }))).toBe(
      JSON.stringify({ command: `cat ${SERVER}`, file: WINDOWS }),
    );
  });

  it("in the list of steps, with what a step wrote and why it did not run", () => {
    const command = "curl -X POST http://localhost:8080/deploy?to=/home/operator/app";
    const shown = onScreen(
      { id: "a1", role: "assistant", text: ANSWER },
      {
        id: "t1",
        name: "shell_exec",
        state: "failed",
        detail: command,
        whole: command,
        output: `cat: ${SERVER}: No such file or directory`,
      },
    );
    expect(shown.message?.text).toBe(ANSWER);
    expect(shown.tool).toMatchObject({
      detail: command,
      whole: command,
      output: `cat: ${SERVER}: No such file or directory`,
    });
    expect(safeTuiDetailText(`Not run: ${command}`)).toBe(`Not run: ${command}`);
    expect(safeTuiErrorDetail(new Error(`no such file: ${SERVER}`))).toBe(
      `Error: no such file: ${SERVER}`,
    );
  });

  it("in what is copied and among the links", () => {
    const messages: TuiMessage[] = [{ id: "a1", role: "assistant", text: safeTuiText(ANSWER) }];
    const { entries } = buildTranscriptEntries(messages, undefined);
    const copied = resolveCopyTarget(entries);
    expect(copied.ok && copied.entry.rawText).toBe(ANSWER);
    const block = resolveCodeBlockCopyTarget(entries);
    expect(block.kind === "copy" && block.block.code).toContain(SERVER);
    const link = "https://example.com/deploy?to=/home/operator/app";
    expect(answerLinks(safeTuiText(`See ${link} now`))[0]?.href).toBe(link);
  });

  it("also below the folders of keys and of Omega itself, but never a key", () => {
    for (const file of [
      "/home/operator/.ssh/id_rsa",
      "/Users/ana/.aws/credentials",
      "/home/operator/config/app.yml",
      "~/.omega/models.json",
    ])
      expect(safeTuiText(`cat ${file}`)).toBe(`cat ${file}`);
    expect(safeTuiText(`password=hunter22secret99 cat ${SERVER}`)).toBe(
      `password=[redacted] cat ${SERVER}`,
    );
  });
});

describe("what leaves the screen has its paths masked", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "omega-paths-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));
  const KEYS = "/home/operator/.ssh/id_rsa ~/.omega/models.json /Users/ana/.aws/credentials";
  const said = `cat ${SERVER} ${ANNA} ${WINDOWS} ${KEYS}`;
  const homes = "cat ~/app/config.yml ~/Documents/plan.md ~\\Documents\\plan.md";
  /** What a report has: `~` for the home of a person. */
  const masked = `${homes} ~/.ssh/id_rsa ~/.omega/models.json ~/.aws/credentials`;
  /** What the texts of the screen have when they leave it: a mark for the folders of keys as well. */
  const mark = "[redacted-local-path]";
  const marked = `${homes} ${mark} ${mark} ${mark}/credentials`;

  it.each([
    ["a report", redactSensitiveText],
    [
      "the feedback of /bug, from its record of steps",
      (text: string) => clampRunActivityText(text),
    ],
    ["a shared page", redactForShare],
  ])("%s", (_name, out) => expect(out(said)).toBe(masked));

  it("a log, and another computer", () => expect(safeReportText(said)).toBe(marked));

  it("a voice service that reads an answer aloud", async () => {
    const sent: string[] = [];
    const base = createMockTuiController({ schedule: () => {} });
    const controller = {
      ...base,
      start: async (handlers: TuiEventHandlers) => {
        await base.start(handlers);
        handlers.onMessage({ id: "a-final-1", role: "assistant", text: said });
      },
    };
    const speechFetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(String(init?.body));
      return new Response("no voice here", { status: 500 });
    }) as typeof fetch;
    const env = {
      OMEGA_SPEECH_BASE_URL: "http://127.0.0.1:9/v1",
      OMEGA_SPEECH_API_KEY: "fake-key",
    };
    const screen = render(
      createElement(ChatApp, {
        controller,
        initialStatus: STATUS,
        columns: 200,
        speechArgs: ["--speech-output"],
        speechFetch,
        env,
      }),
    );
    try {
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 5_000 });
      expect(sent[0]).toContain("/app/config.yml");
      expect(sent[0]).toContain(mark);
      expect(sent.join("\n")).not.toMatch(/operator|\bana\b|id_rsa/u);
      // The person has the paths on the screen.
      expect(screen.lastFrame()).toContain(SERVER);
    } finally {
      screen.unmount();
    }
  });

  it("the local diagnostics on the disk", () => {
    const env = { OMEGA_HOME: folder, HOME: folder };
    setLocalDiagnosticsConsent({ workspaceRoot: folder, enabled: true, env } as never);
    recordDiagnosticEvent({
      workspaceRoot: folder,
      kind: "error",
      summary: said,
      detail: said,
      env,
    } as never);
    const kept = readFileSync(localDiagnosticsPath(folder), "utf8");
    expect(kept).toContain("~/app/config.yml");
    expect(kept).toContain("~/.ssh/id_rsa");
    expect(kept).not.toMatch(/operator|\bana\b/u);
  });

  it("the record of a failed turn, and the report of a crash", () => {
    const error = new Error(said);
    expect(safeTuiLifecycleErrorDetail(error)).toBe(`Error: ${marked}`);
    const told: string[] = [];
    const boundary = new TuiCrashBoundary({
      onCrash: (detail: string) => void told.push(detail),
    } as never);
    boundary.componentDidCatch(error);
    expect(told).toEqual([`Error: ${marked}`]);
    expect(TuiCrashBoundary.getDerivedStateFromError(error).detail).toBe(`Error: ${said}`);
  });

  it("the title of a run, of the window, and a script that is to be allowed from another computer", () => {
    expect(orchestrationScriptRunTitle(`// reads ${SERVER}\nreturn 1;`)).toBe(
      "reads ~/app/config.yml",
    );
    expect(deriveTaskHeading(`please read ${SERVER} now`) ?? "").not.toContain("operator");
    expect(scriptApprovalSubject(`return "${SERVER}";`)).toMatchObject({
      textWithheld: "unmaskable",
    });
  });

  it("also inside a list or an object", () => {
    expect(safeReportText(JSON.stringify({ file: WINDOWS, all: [SERVER] }))).toBe(
      JSON.stringify({ file: "~\\Documents\\plan.md", all: ["~/app/config.yml"] }),
    );
  });
});
