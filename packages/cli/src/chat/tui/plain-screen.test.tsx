// The default view speaks to a person: this file draws every card and notice kind Omega writes itself and looks for words of
// the code, the planner and support. `/verbose` still shows them.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "ink-testing-library";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { declinedWriteRefusalReason, declineReasonForModel } from "@omega/core";
import { approvalDeclineReason, sandboxPolicyRefusalReason } from "../approval-decline-copy.js";
import { renderToolResultCard } from "../stream-records.js";
import { formatInterruptSalvageNote } from "../background-abort.js";
import { formatDreamReadyNotice } from "../living-memory-bridge.js";
import { PLAN_MODE_REFUSAL_PREFIX } from "../operator-state.js";
import { approvalHeadline } from "./components/approval-card-text.js";
import { MessageLine } from "./components/MessageLine.js";
import { safeTuiError } from "./error-safety.js";
import { runningToolsPhrase } from "./live-activity.js";
import { formatSocietyRunTruthLine } from "./society-narration.js";
import { StreamingAssistant } from "./components/StreamingAssistant.js";
import { defaultTuiTheme } from "./theme.js";
import { oldFailure, saidFailure, screenNotice , drawsNothing, neededAtStart } from "./plain-screen.js";
import { wordsNotForThePerson } from "./plain-screen-words.test-helper.js";
import { formatTodoLine, todoModelFromSocietyTree } from "./todo-feed.js";
import { buildTranscriptEntries, pagerLines } from "./transcript-source.js";
import { salientToolCallDetail } from "./tool-call-detail.js";
import { previewToolResult } from "./tool-output-preview.js";
import { deriveToolResultState } from "./tool-result-status.js";
import { summarizeToolResult } from "./tool-result-summary.js";
import { formatWorkedSeparator } from "./turn-summary.js";
import { formatTuiStartupException, formatTuiTurnError } from "./turn-error-copy.js";
import { exactAnswerWithheldError, formatTuiTurnFailure } from "./turn-failure-disposition.js";
import type { TuiMessage } from "./types.js";

const VERBOSE_ROWS = 1000;
function screenOf(message: TuiMessage, verbose = false): string {
  const app = render(
    <MessageLine
      theme={defaultTuiTheme}
      message={message}
      columns={100}
      {...(verbose ? { outputMax: VERBOSE_ROWS } : {})}
    />,
  );
  const frame = app.lastFrame() ?? "";
  app.unmount();
  return frame;
}
const notice = (text: string, id = "sys-1"): TuiMessage => ({ id, role: "system", text });

/** A card built the way the live controller builds it. */
function card(
  name: string,
  content: unknown,
  options: { readonly args?: object; readonly error?: string } = {},
): TuiMessage {
  const ok = options.error === undefined;
  const result = {
    id: name,
    name,
    ok,
    content,
    ...(ok ? {} : { error: options.error }),
  } as Parameters<typeof previewToolResult>[0];
  const summary = ok ? summarizeToolResult(name, content, true) : undefined;
  const detail = salientToolCallDetail(name, options.args ?? {});
  return {
    id: `card-${name}`,
    role: "tool",
    text: detail,
    tool: {
      name,
      state: deriveToolResultState(result),
      detail,
      elapsedMs: 1500,
      ...(summary !== undefined ? { summary } : {}),
      ...previewToolResult(result, summary),
    },
  };
}

const NOTE_FOR_THE_MODEL =
  "Use society_status for society/tool posture, then ground completion claims in workflow_status and task-tree receipts.";
const LANES = {
  background: { available: true },
  society: { available: true },
  direct: { available: true },
};
const STATUS_RECEIPT = {
  ok: true,
  protocol: "omega-chat-status-tool/v0",
  taskDistribution: {
    threeLaneBreakdown: true,
    lanes: { background: true, society: true, direct: true },
  },
  latestWorkflow: {
    present: true,
    organismEvidence: { routes: "missing" },
    taskTree: { preflightAudit: { nextActions: ["Call run_task_tree first."] } },
  },
  organism: { fullCapabilityVisible: true, threeLaneToolsReady: true },
  lanes: LANES,
  nextActions: [
    NOTE_FOR_THE_MODEL,
    "do not claim full Omega organism lane coverage until direct lane evidence is present",
  ],
};
const STATUS_TOOLS = [
  "society",
  "workflow",
  "organism",
  "memory",
  "tooling",
  "framework",
  "harness",
  "component",
  "realtime",
  "safety",
].map((name) => `${name}_status`);

const SEARCH_RECEIPT = {
  ok: true,
  query: "agents",
  count: 2,
  results: [
    {
      name: "run_task_tree_society",
      score: 5,
      description: "Run a society over one task-tree node.",
    },
    { name: "organism_status", score: 4, description: "Inspect organism posture." },
  ],
};

const RUN = "omega-chat-task-tree-run/v0",
  DRIVE = "omega-chat-task-tree-drive/v0",
  STEP = "omega-chat-task-society/v0";
const drive = (stopReason: string, more: object = {}) => ({
  ok: stopReason !== "step_failed",
  protocol: DRIVE,
  stopReason,
  executes: true,
  ...more,
});
const plan = (stopReason: string, more: object = {}) => ({
  ok: true,
  protocol: RUN,
  stopReason,
  executes: true,
  ...more,
});
const PLAN_CARDS: readonly TuiMessage[] = [
  card("run_task_tree", plan("single_path", { executes: false }), {
    args: { task: "tidy two files" },
  }),
  ...["waiting_or_running", "merge_pending", "complete", "blocked", "idle", "step_limit"].flatMap(
    (stop) => [
      card(
        "run_task_tree",
        plan(`drive_${stop}`, { drive: drive(stop, { complete: stop === "complete" }) }),
        { args: { task: "tidy two files" } },
      ),
      card("drive_task_tree", drive(stop, { complete: stop === "complete" }), {
        args: { route: "auto", waitMs: 300, maxSteps: 1 },
      }),
    ],
  ),
  card(
    "drive_task_tree",
    { ...drive("step_failed"), reason: "tool_budget_exhausted" },
    { args: { route: "auto" } },
  ),
  card("run_task_tree_society", {
    ok: true,
    protocol: STEP,
    executes: true,
    node: { id: "task-tree:society:compare" },
  }),
  card(
    "plan_task_tree",
    { ok: true, protocol: "omega-chat-task-plan/v0", nodes: [] },
    { args: { task: "tidy two files" } },
  ),
  card("inspect_task_tree", {
    ok: false,
    error: "inspect_task_tree could not find a latest task-tree receipt.",
  }),
  card("task_tree_receipts", {
    ok: true,
    protocol: "omega-chat-task-receipts/v0",
    receipts: [],
    items: [{ id: "task-tree:1" }],
  }),
  card(
    "start_background_task",
    { ok: true, id: "bg-1", status: "running" },
    { args: { agent: "researcher", task: "look at a.txt" } },
  ),
  card("inspect_background_tasks", { ok: true, protocol: "omega-chat-background/v0", tasks: [] }),
];

const OWN_CARDS: readonly TuiMessage[] = [
  ...STATUS_TOOLS.map((name) => card(name, STATUS_RECEIPT)),
  card("tool_search", SEARCH_RECEIPT, { args: { query: "agents" } }),
  ...PLAN_CARDS,
];

const WRONG_CALL =
  "Invalid input for run_task_tree: input.full_organism is not an allowed property. Fix the arguments and call the tool again.";
const COMMAND = "this high-risk command (writes_workspace_file)";
/** The refusals of a command as the program writes them for the model. */
const REFUSALS: readonly string[] = [
  ...(["denied", "interrupted", "timed_out", undefined] as const).map((cause) =>
    declineReasonForModel(
      approvalDeclineReason(
        COMMAND,
        cause,
        "Declined: high-risk command not confirmed (writes_workspace_file).",
      ),
      ["/work/a.txt"],
      "/work",
    ),
  ),
  approvalDeclineReason("this low-risk command (unconfined_shell)", "denied", ""),
  declinedWriteRefusalReason(["/work/a.txt"], "/work"),
  sandboxPolicyRefusalReason(
    "Sandbox anti-leak policy forbids command referencing protected path: .git",
  ),
];
const FAILED_CARDS: readonly TuiMessage[] = [
  card("run_task_tree", undefined, { error: WRONG_CALL, args: { task: "tidy two files" } }),
  card("edit_file", undefined, {
    error:
      "Invalid input for edit_file: input.old_string is not an allowed property. Fix the arguments and call the tool again.",
    args: { path: "a.txt" },
  }),
  card("file_read", undefined, {
    error: "No such file or directory: nope.txt",
    args: { path: "nope.txt" },
  }),
  card("edit_file", undefined, {
    error: declineReasonForModel(
      approvalDeclineReason("the edit to a.txt", "denied", ""),
      ["/work/a.txt"],
      "/work",
    ),
  }),
  ...REFUSALS.map((error) => card("shell", undefined, { error })),
  card("edit_file", undefined, { error: `${PLAN_MODE_REFUSAL_PREFIX} is on` }),
  card("edit_file", undefined, { error: "Tool call skipped: no calls left." }),
  card("shell", undefined, { error: "Sandbox command is denied by policy: rm" }),
];

const provider = (status: number, message: string) =>
  Object.assign(new Error(`Model provider claude-opus-5-6 failed: ${status} ${message}`), {
    status,
  });
const NOTICES: readonly TuiMessage[] = [
  ...[
    provider(401, "OAuth access token has been revoked."),
    provider(403, "forbidden"),
    provider(404, "model not found: x"),
    provider(400, "bad request"),
    provider(402, "insufficient credits"),
    provider(429, "rate limited"),
    provider(503, "overloaded"),
    new Error("fetch failed: ECONNREFUSED"),
    new Error("operation not permitted by the sandbox"),
    new Error("prompt is too long"),
    new Error(
      "Adversarial verification rejected the final solution after 2 repair retries: no test was run",
    ),
  ].map((error) => notice(formatTuiTurnError(error))),
  notice(formatTuiTurnFailure(exactAnswerWithheldError({}))),
  notice(
    "The unfinished reply was taken back (nonterminal_verifier_response).",
    "stream-withdrawn-1",
  ),
  ...[
    "EACCES: permission denied",
    "ENOSPC: no space left on device",
    "ENOENT: no such file",
    "something else",
  ].map((text) => notice(formatTuiStartupException(new Error(text)))),
  notice(safeTuiError("TUI-PAGER-001", "Opening the transcript")),
  notice(safeTuiError("TUI-PROVIDER-001", "Model switch", new Error("no key"))),
  notice(
    formatInterruptSalvageNote({
      keptToolResults: 2,
      discardedInFlightCalls: 1,
      discardedCompletedCalls: 2,
    }),
  ),
  notice(
    formatSocietyRunTruthLine({
      planned: true,
      agentsStarted: 0,
      agentsFinished: 0,
      agentsFailed: 0,
      meshMessages: 0,
      rollups: 0,
    }),
  ),
  notice(formatWorkedSeparator({ elapsedMs: 34_000, tools: 1, agents: 0 }) ?? "", "worked-1"),
];

const wordsOn = (messages: readonly TuiMessage[]): readonly string[] =>
  messages.flatMap((message) => {
    const found = wordsNotForThePerson(screenOf(message));
    return found.length === 0
      ? []
      : [`${message.tool?.name ?? message.text.split("\n", 1)[0]}: ${found.join(", ")}`];
  });

describe("the default view holds no words for the model, the planner or support", () => {
  it("a call of one of Omega's own tools is one line without a box", () => {
    expect(wordsOn(OWN_CARDS)).toEqual([]);
    for (const message of OWN_CARDS)
      expect(screenOf(message).trim().split("\n"), message.tool?.name).toHaveLength(1);
    expect(screenOf(card("society_status", STATUS_RECEIPT)).trim()).toBe("✓ Agent status  (1.5s)");
    expect(
      screenOf(card("tool_search", SEARCH_RECEIPT, { args: { query: "agents" } })).trim(),
    ).toBe("✓ Tool search · agents · 2 matches  (1.5s)");
    expect(
      screenOf(
        card(
          "run_task_tree",
          plan("drive_waiting_or_running", { drive: drive("waiting_or_running") }),
          { args: { task: "tidy two files" } },
        ),
      ).trim(),
    ).toBe("✓ Plan tasks · tidy two files · still working  (1.5s)");
  });

  it("a failed call says what happened to the person, not to the model", () => {
    expect(wordsOn(FAILED_CARDS)).toEqual([]);
    expect(screenOf(FAILED_CARDS[0]!).trim().replace(/\s+/gu, " ")).toBe(
      "✗ Plan tasks · tidy two files · did not run, Omega filled in the request wrongly (1.5s)",
    );
    expect(screenOf(FAILED_CARDS[2]!).trim()).toBe(
      "✗ Read · nope.txt · No such file or directory: nope.txt  (1.5s)",
    );
    // The person's own no: what happened and how to allow it, without what the model may not try instead.
    expect(
      screenOf(FAILED_CARDS[3]!)
        .replace(/[│╭╮╰╯─\s]+/gu, " ")
        .trim(),
    ).toMatch(
      /^✗ Edit \(1\.5s\) Not run: you said no\. Nothing was changed\. If you want it after all, say so in your next message\.$/u,
    );
  });

  it("a refused call in the line chat, too", () => {
    const rows = REFUSALS.map((error) =>
      renderToolResultCard({ id: "1", name: "shell", ok: false, content: null, error } as never, {
        person: true,
      }),
    );
    expect(rows.flatMap((row) => wordsNotForThePerson(row))).toEqual([]);
    expect(rows.map((row) => row.trim().slice("↳ Shell failed: ".length))).toEqual([
      "you declined it, so it did not run",
      "its question got no answer, so it did not run",
      "its question got no answer, so it did not run",
      "Declined: high-risk command not confirmed.",
      "you declined it, so it did not run",
      "it could make a change that was not allowed, so it did not run",
      "Protected path: .git",
    ]);
  });

  it("a notice or error card keeps the cause and the next step only", () => {
    expect(wordsOn(NOTICES)).toEqual([]);
    expect(
      screenOf(NOTICES[0]!)
        .trim()
        .split("\n")
        .map((line) => line.trim().replace(/^▕ */u, ""))
        .filter((line) => !/^(?:▄+|▀+)$/u.test(line)),
    ).toEqual([
      "✗ Stopped  The service did not accept your key or sign-in",
      "Type /login to sign in again or choose an API key.",
    ]);
  });

  it("a failure says what happened, what to do now and the one key for it, and never twice", () => {
    const said = (text: string, more: Partial<TuiMessage> = {}) => {
      const message = { id: "sys-1", role: "system", text, ...more } as TuiMessage;
      return saidFailure(message, screenNotice(message, false));
    };
    expect(said("Message failed: the AI provider is rate-limiting or overloaded right now.\nFix: wait a minute, then /retry, or switch models with /model.\n[TUI-TURN-001]\nYour message is back in the box.")).toEqual({
      what: "The service is busy or away right now.",
      now: ["Wait a minute, or choose another model with /model.", "Your message is back in the box, Enter sends it again."],
      more: [],
    });
    expect(said("Message failed: your provider account is out of credit.\nFix: add credit with your provider, or switch providers with /login.\nProvider: You exceeded your current quota.\n[TUI-TURN-001]")).toEqual({
      what: "Your account at the service has no credit left.",
      now: ["Add credit with your provider, or switch providers with /login."],
      more: ["It says: You exceeded your current quota."],
    });
    expect(said("Your OpenAI limit is used up until 23:42. Send your message again at 23:42. Your message is back in the box.", { failed: "OpenAI limit used up" })).toEqual({
      what: "Your OpenAI limit is used up until 23:42.",
      now: ["Send your message again at 23:42.", "Your message is back in the box."], // Enter would fail again
      more: [],
    });
    expect(said("✗ OpenAI is not connected yet.\n   Connect it here.\n   [TUI-STARTUP-001]", { id: "sys-start-fix-1" })?.what).toBe("OpenAI is not connected yet.");
    expect(said(formatTuiStartupException(new Error("ENOSPC: no space left on device, write")))).toEqual({
      what: "The chat did not start: there is no free disk space left to write the session store.",
      now: ["Free some disk space, then start omega again."],
      more: ["details: Error: ENOSPC: no space left on device, write"],
    });
    expect(said("Message failed.\nUse /model to choose another model.\n[TUI-TURN-001]")).toEqual({ what: "Message failed.", now: ["Use /model to choose another model."], more: [] });
    // What a command printed, and every other notice, is no failure of the chat.
    expect(said("✗ npm test failed\n  2 of 14", { id: "cmd-1" })).toBeUndefined();
    expect(said("Saved.")).toBeUndefined();
  });

  it("a message that failed in a chat opened again shows no page of a server and keeps what was done", () => {
    const old = (error: string, text: string) => oldFailure({ text, failedTurn: { error } as NonNullable<TuiMessage["failedTurn"]> });
    const page = "Model provider gateway failed: 503 <html><body>\n\n<h1>503</h1></body></html>";
    expect(old(page, `Turn failed: ${page}\n\nDone before it failed: src/cart.js`)).toEqual({
      failure: { what: "The service was busy or away.", now: [], more: [] },
      rest: "Done before it failed: src/cart.js",
    });
    expect(old("x", "Turn failed: the provider's limit was reached (429): You have reached your limit. Try again in 2 hours.")).toEqual({
      failure: { what: "The provider's limit was reached (429): You have reached your limit.", now: ["Try again in 2 hours."], more: [] },
      rest: "",
    });
    expect(oldFailure({ text: "Turn failed: said by the model" })).toBeUndefined();
  });

  it("the plan's steps and the question before a plan are in plain words", () => {
    expect(wordsNotForThePerson(approvalHeadline("orchestration"))).toEqual([]);
    const node = (id: string, title: string, childIds: string[] = []) =>
      [id, { id, title, childIds, agents: [], status: "running" }] as const;
    const tree = {
      rootId: "root",
      nodes: new Map([
        node("root", "goal", ["a", "b"]),
        node("a", "Map capability stack"),
        node("b", "Map runtime organs"),
      ]),
    };
    const line = formatTodoLine(todoModelFromSocietyTree(tree as never)!);
    expect(wordsNotForThePerson(line)).toEqual([]);
    expect(line).toContain("List what Omega can use here");
  });

  it("the running line names what is done", () => {
    const names = [...STATUS_TOOLS, "tool_search", "run_task_tree", "inspect_background_tasks"];
    expect(
      names.flatMap((name) =>
        wordsNotForThePerson(runningToolsPhrase([{ id: "1", name, state: "running" }]) ?? ""),
      ),
    ).toEqual([]);
    expect(runningToolsPhrase([{ id: "1", name: "society_status", state: "running" }])).toBe(
      "checking its own state",
    );
  });

  it("the rows drawn while a turn runs", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText=""
        tools={[
          { id: "1", name: "drive_task_tree", state: "running", detail: "route=auto waitMs=300" },
        ]}
        settledRun={[
          { name: "task_tree_receipts", state: "ok", detail: "", summary: "node result recorded" },
        ]}
      />,
    );
    const frame = lastFrame() ?? "";
    unmount();
    expect(wordsNotForThePerson(frame)).toEqual([]);
    expect(frame).toContain("Continue plan");
    expect(frame).toContain("✓ Check plan · one step finished");
  });

  it("names a remembered fact without its field name", () => {
    expect(salientToolCallDetail("remember", { fact: "the build uses pnpm" })).toBe(
      "the build uses pnpm",
    );
  });

  it("the notices written in the chat's own files hold none either", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const found: string[] = [];
    const texts = (node: ts.Node, out: string[]): string[] => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      )
        out.push(node.text);
      ts.forEachChild(node, (child) => {
        texts(child, out);
      });
      return out;
    };
    let notices = 0;
    for (const file of readdirSync(here).filter(
      (name) => /\.tsx?$/u.test(name) && !name.includes(".test"),
    )) {
      const source = readFileSync(path.join(here, file), "utf8");
      if (!source.includes('"system"')) continue;
      const visit = (node: ts.Node): void => {
        if (ts.isObjectLiteralExpression(node)) {
          const own = (key: string) =>
            node.properties.find(
              (item): item is ts.PropertyAssignment =>
                ts.isPropertyAssignment(item) && item.name.getText() === key,
            )?.initializer;
          const text = own("text");
          if (
            text !== undefined &&
            [own("role"), own("type")].some((value) => value?.getText() === '"system"') &&
            !node.getText().includes("verboseOnly")
          ) {
            notices += 1;
            const words = wordsNotForThePerson(
              texts(text, [])
                .join(" ")
                .replace(/\[TUI-[A-Z]+-\d{3}\]/gu, ""),
            ); // drawing leaves the code out
            if (words.length > 0) found.push(`${file}: ${words.join(", ")}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(
        ts.createSourceFile(
          file,
          source,
          ts.ScriptTarget.Latest,
          true,
          file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        ),
      );
    }
    expect(notices).toBeGreaterThan(500);
    expect(found).toEqual([]);
  });
});

describe("signs in front of a row", () => {
  it("go in the default view; the words, /verbose and what a command printed stay", () => {
    const row = notice("⚠ The last test run failed: npm test\n  ↪ Your words went to Omega.", "verify-1");
    expect(screenOf(row).split("\n").map((line) => line.trim()).filter((line) => line !== "")).toEqual([
      "The last test run failed: npm test",
      "Your words went to Omega.",
    ]);
    expect(screenOf(row, true)).toContain("⚠ The last test run failed: npm test");
    expect(screenOf(notice("⚠ from the command", "sh-1"))).toContain("⚠ from the command");
    expect(screenOf(notice("✗ npm test failed", "sys-2"))).toContain("✗ npm test failed");
  });
});

describe("rows nobody asked for", () => {
  const unasked: readonly TuiMessage[] = [
    notice("Tool ran · result received", "evidence-3"),
    notice("Displayed code is a suggestion. No applied edits recorded.", "evidence-4"),
    notice("Files written and checked: /w/greet.js", "completion-file-check-1-a"),
    notice("File check could not complete: /w/greet.test.js", "completion-file-check-1-b"),
    notice(formatDreamReadyNotice(5), "dream-ready-1-a"),
  ];
  it("neededAtStart keeps only actionable trust/warning lines and hides routine API key lines", () => {
    expect(neededAtStart("As last time, it edits files without asking, and asks before most commands that change or send something.")).toBeUndefined();
    expect(neededAtStart("It asks before it does more than read here. /trust changes that.")).toBe(
      "It asks before it does more than read here. /trust changes that.",
    );
    expect(neededAtStart("It edits files without asking. Commands can also change files outside this folder.")).toBe(
      "Commands can also change files outside this folder.",
    );
    expect(drawsNothing(notice("Using Anthropic (Opus 5.6) with the key in ANTHROPIC_API_KEY.", "sys-payer"))).toBe(true);
    expect(drawsNothing(notice("OpenAI answers and is paid with the key in OPENAI_API_KEY, not with your ChatGPT sign-in.", "sys-payer"))).toBe(false);
  });

  it("the lines of a start that the one safety line stands for", () => {
    const details = [
      notice("⚠ FULL-ACCESS mode: every tool call is auto-approved", "full-access-1"),
      notice("omega chat: this directory is running REDUCED (directory trust)", "reduced-trust-1"),
      notice("AGENTS.md not loaded (directory not trusted) · /trust", "trust-withheld-1"),
      notice(
        "Sandbox: restricted on this host (no user namespaces): the shell tool",
        "sys-network-none",
      ),
    ];
    for (const message of details) {
      expect(screenOf(message)).toBe("");
      expect(screenOf(message, true)).toContain(message.text.slice(0, 30));
    }
    const project =
      "Sandbox: restricted on this host (no mechanism): this project's shell commands are refused.";
    expect(screenOf(notice(project, "sys-network-none")).replace(/\s+/gu, " ")).toContain(
      "this project's shell commands",
    );
  });

  it("take no space in the default view; /verbose shows them, and the pager with r", () => {
    for (const message of unasked) {
      expect(screenOf(message)).toBe("");
      expect(screenOf(message, true)).toContain(message.text.slice(0, 40));
      const { entries } = buildTranscriptEntries([message], undefined);
      const pager = (raw: boolean): string =>
        pagerLines(entries, raw)
          .map((line) => line.text)
          .join("\n");
      expect(pager(false)).toBe("");
      expect(pager(true)).toContain(message.text);
    }
  });

  it("a file that is missing is said in both views", () => {
    const failed = notice(
      "File check failed (missing or empty): /w/b.ts",
      "completion-file-check-1-c",
    );
    expect(screenOf(failed)).toContain("File check failed (missing or empty): /w/b.ts");
    expect(screenOf(failed, true)).toContain("File check failed (missing or empty): /w/b.ts");
  });

  it("the /links row", () => {
    const answer: TuiMessage = { id: "a1", role: "assistant", text: "It is in app/greet.js." };
    expect(screenOf(answer)).not.toContain("/links");
    expect(screenOf(answer, true)).toContain("/links · open or copy references");
  });

  it("a name in brackets stays in the sentence about a refusal", () => {
    const refusal = "Declined: the operator did not confirm the edit to report (old_copy).md.";
    expect(screenOf(card("edit_file", null, { error: refusal }))).toContain("report (old_copy).md");
  });
});

describe("/verbose keeps everything technical", () => {
  it("status, plan and search cards", () => {
    expect(screenOf(card("society_status", STATUS_RECEIPT), true)).toContain("three-lane");
    const waiting = screenOf(
      card(
        "run_task_tree",
        plan("drive_waiting_or_running", { drive: drive("waiting_or_running") }),
      ),
      true,
    );
    expect(waiting).toContain("Stop: drive_waiting_or_running");
    const search = screenOf(card("tool_search", SEARCH_RECEIPT), true);
    expect(search).toContain("run_task_tree_society");
    expect(search).toContain("organism_status");
  });

  it("codes, the diagnosis row and the reason of a failed call", () => {
    const failed = screenOf(NOTICES[0]!, true);
    expect(failed).toContain("Diagnosis: route=claude-opus-5-6");
    expect(failed).toContain("[TUI-TURN-001]");
    // Arguments the runtime refused did not run: their own code, not the failure code (turn-error-copy.ts).
    expect(screenOf(FAILED_CARDS[0]!, true)).toContain("[TUI-TOOL-010]");
  });

  it("the pager (Ctrl-T) keeps the whole text of a failure in every view", () => {
    const { entries } = buildTranscriptEntries([NOTICES[0]!], undefined);
    const text = pagerLines(entries, false)
      .map((line) => line.text)
      .join("\n");
    expect(text).toContain("Diagnosis: route=claude-opus-5-6");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it("the worked line says how to leave the detailed view, not how to enter it", () => {
    expect(screenOf(NOTICES.at(-1)!)).toContain("/verbose for the receipt");
    expect(screenOf(NOTICES.at(-1)!, true)).toContain("/verbose hides the details");
  });

  it("the output of a person's own command is never changed", () => {
    expect(screenOf(notice("found\n[TUI-TURN-001]", "sh-1"))).toContain("[TUI-TURN-001]");
    expect(screenOf(notice("found\n[TUI-TURN-001]", "cmd-1"))).toContain("[TUI-TURN-001]");
    expect(screenOf(notice("/x failed. [TUI-COMMAND-001]", "cmd-err-1"))).not.toContain("[TUI-");
  });
});
