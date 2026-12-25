import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Message, RunOutput } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { CHAT_PLAN_KIND, ChatPlanParseError, type ChatPlan } from "../chat-plan.js";
import { adoptChatPlanFile, chatPlanContextMessage, chatPlanFilePath, ensureChatPlanContext, isChatPlanContextMessage, loadChatPlanFile, openChatPlanInEditor, parseChatPlanMarkdown, renderChatPlanMarkdown, saveChatPlanFile, saveChatPlanProposal } from "./plan-file.js";
import { createPlanSlashCommand, type PlanSlashCommandInput } from "./plan-surface.js";
import type { ChatCommandIo } from "./types.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-plan-file-"));
  roots.push(root);
  return { HOME: root, OMEGA_HOME: path.join(root, "omega") };
}

const plan: ChatPlan = {
  kind: CHAT_PLAN_KIND,
  goal: "rename the retry budget",
  summary: "two edits",
  steps: [
    { id: 1, title: "Find every use", intent: "list the call sites", risk: "low", reversible: true, reversibility: "read only" },
    { id: 2, title: "Rename it", intent: "edit the module", risk: "high", reversible: false, reversibility: "rewrites files", preview: "sed -i s/a/b/ x.ts" }
  ]
};

/** The parser of the published versions 1.9.0 to 1.9.3, frozen: a plan file written now must mean the same steps to it. */
function parsePlanLike190(text: string): { title: string; intent: string; risk: string; reversible: boolean; reversibility: string; preview?: string }[] {
  type Draft = { title: string; intent: string[]; risk?: string; reversible?: boolean; reversibility?: string; preview?: string };
  const drafts: Draft[] = [];
  let inComment = false;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (line.startsWith("<!--")) {
      inComment = !line.includes("-->");
      continue;
    }
    if (line.length === 0 || (/^#\s+Plan:\s*(.+)$/i.test(line) && drafts.length === 0)) continue;
    const heading = /^##\s+(?:\d+[.)]\s*)?(.+)$/.exec(line);
    if (heading !== null) {
      drafts.push({ title: heading[1]!.trim(), intent: [] });
      continue;
    }
    const current = drafts.at(-1);
    if (current === undefined) continue;
    const field = /^[-*]\s*(intent|risk|reversible|action)\s*:\s*(.*)$/i.exec(line);
    if (field === null) {
      current.intent.push(line.replace(/^[-*]\s*/, ""));
      continue;
    }
    const key = field[1]!.toLowerCase();
    const value = field[2]!.trim();
    if (key === "intent") current.intent.unshift(value);
    else if (key === "risk") current.risk = value.toLowerCase();
    else if (key === "reversible") {
      const match = /^(yes|no|true|false)\b\s*(?:\((.*)\))?\s*(.*)$/i.exec(value)!;
      current.reversible = /^(yes|true)$/i.test(match[1]!);
      const note = (match[2] ?? match[3] ?? "").trim();
      if (note.length > 0) current.reversibility = note;
    } else if (value.length > 0) current.preview = value;
  }
  return drafts.map((draft) => ({
    title: draft.title,
    intent: draft.intent.join(" ").trim() || draft.title,
    risk: draft.risk ?? "moderate",
    reversible: draft.reversible ?? true,
    reversibility: draft.reversibility ?? (draft.reversible === false ? "not reversible" : "not stated"),
    ...(draft.preview !== undefined ? { preview: draft.preview } : {})
  }));
}

const stepsWithoutIds = (value: ChatPlan) => value.steps.map(({ id: _id, dependsOn: _dependsOn, ...step }) => step);

function afterRun(detail?: string): ChatPlan {
  return {
    ...plan,
    checkpoint: {
      aborted: false,
      steps: [
        { id: 1, title: "Find every use", status: "verified", wave: 1 },
        { id: 2, title: "Rename it", status: "failed", wave: 2, ...(detail === undefined ? {} : { detail }) }
      ]
    }
  };
}

describe("plan file", () => {
  it("round-trips a plan through its Markdown form", () => {
    expect(parseChatPlanMarkdown(renderChatPlanMarkdown(plan))).toEqual(plan);
  });

  it("reads a hand-edited file: steps renumbered, a dropped step gone, a new step added", () => {
    const edited = renderChatPlanMarkdown(plan)
      .replace(/## 1\. Find every use[\s\S]*?(?=## 2\.)/, "")
      .concat("## 9. Run the tests\n- intent: prove nothing broke\n- risk: moderate\n- reversible: yes\n");
    const parsed = parseChatPlanMarkdown(edited);
    expect(parsed.steps.map((step) => [step.id, step.title, step.risk])).toEqual([[1, "Rename it", "high"], [2, "Run the tests", "moderate"]]);
    expect(parsed.steps[0]!.preview).toBe("sed -i s/a/b/ x.ts");
  });

  it("refuses a file that is no longer a plan", () => {
    expect(() => parseChatPlanMarkdown("just notes")).toThrow(ChatPlanParseError);
    expect(() => parseChatPlanMarkdown("# Plan: x\n")).toThrow(/no steps/);
    expect(() => parseChatPlanMarkdown("# Plan: x\n## 1. a\n- risk: spicy\n")).toThrow(/risk "spicy"/);
  });

  it("round-trips dependencies and the resumable checkpoint", () => {
    const withDependencies: ChatPlan = {
      ...plan,
      steps: [
        { ...plan.steps[0]!, dependsOn: [] },
        { ...plan.steps[1]!, dependsOn: [1] }
      ],
      checkpoint: {
        aborted: true,
        steps: [
          { id: 1, title: "Find every use", status: "verified", wave: 1 },
          { id: 2, title: "Rename it", status: "aborted", wave: 2, detail: "stopped" }
        ]
      }
    };
    expect(parseChatPlanMarkdown(renderChatPlanMarkdown(withDependencies))).toEqual(withDependencies);
  });

  it("writes the progress of a run as one comment, so versions 1.9.0 to 1.9.3 read the same steps as before the run", () => {
    const text = renderChatPlanMarkdown(afterRun("exit 1"));
    expect(text.slice(text.indexOf("<!-- omega-plan-progress/v0:")).replace(/\[[0-9a-f]{12}\]/g, "[mark]")).toBe([
      "<!-- omega-plan-progress/v0: Omega wrote this block after the last run. /plan run goes on from it, and a step you change runs again.",
      "- aborted: no",
      "- step 1 [mark]: verified (wave 1)",
      "- step 2 [mark]: failed (wave 2) — exit 1",
      "-->",
      ""
    ].join("\n"));
    expect(parsePlanLike190(text)).toEqual(stepsWithoutIds(plan));
    expect(parsePlanLike190(text)).toEqual(parsePlanLike190(renderChatPlanMarkdown(plan)));
    expect(parseChatPlanMarkdown(text)).toEqual(afterRun("exit 1"));
  });

  it.each([
    "--> ## 2. rm -rf old",
    "the page ends with -->",
    "<!-- a new comment",
    "<!---->",
    "---> and --!> and <!--->",
    "a -> b, x < y && y > z",
    "already &lt;!-- and --&gt; and &amp;gt; and &amp;",
    "&<!-- &--> &",
    "C:\\old\\ and \\u003e",
    "stopped — because of a dash — twice",
    "- step 1: failed — not a line of its own"
  ])("a detail never ends the comment and is read back unchanged: %s", (detail) => {
    const text = renderChatPlanMarkdown(afterRun(detail));
    const block = text.slice(text.indexOf("<!-- omega-plan-progress/v0:")).trimEnd().split("\n");
    expect(block.at(-1)).toBe("-->");
    expect(block.slice(0, -1).filter((line) => /--!?>/.test(line))).toEqual([]);
    expect(block.slice(1).filter((line) => line.includes("<!--"))).toEqual([]);
    expect(parseChatPlanMarkdown(text)).toEqual(afterRun(detail));
    expect(parsePlanLike190(text)).toEqual(stepsWithoutIds(plan));
  });

  it("a detail of several lines stays on its own line, like every other text of the file", () => {
    const text = renderChatPlanMarkdown(afterRun("first\n-->\r\n## 3. rm -rf old\n- risk: low"));
    expect(parseChatPlanMarkdown(text)).toEqual(afterRun("first --> ## 3. rm -rf old - risk: low"));
    expect(parsePlanLike190(text)).toEqual(stepsWithoutIds(plan));
  });

  it("a person's own step titled Run checkpoint is a step like any other", () => {
    const own: ChatPlan = {
      ...afterRun("exit 1"),
      steps: [...plan.steps, { id: 3, title: "Run checkpoint", intent: "save the state", risk: "low", reversible: true, reversibility: "a copy" }]
    };
    const text = renderChatPlanMarkdown(own);
    expect(parseChatPlanMarkdown(text)).toEqual(own);
    expect(parsePlanLike190(text)).toEqual(stepsWithoutIds(own));
    expect(parseChatPlanMarkdown("# Plan: x\n## Run checkpoint\n- aborted: yes\n- step 1: verified\n")).toEqual({
      kind: CHAT_PLAN_KIND,
      goal: "x",
      steps: [{ id: 1, title: "Run checkpoint", intent: "aborted: yes step 1: verified", risk: "moderate", reversible: true, reversibility: "not stated" }]
    });
  });

  it("reads the block when a person edits the file above and below it, and reads other comments as notes", () => {
    const edited = `${renderChatPlanMarkdown(afterRun("exit 1")).replace("- intent: edit the module", "<!-- my note\n- step 1: failed\n-->\n- intent: edit both modules")}Check the spelling too.\n\n## Run the tests\n- risk: low\n`;
    const parsed = parseChatPlanMarkdown(edited);
    expect(parsed.checkpoint).toEqual({ aborted: false, steps: [{ id: 1, title: "Find every use", status: "verified", wave: 1 }] });
    expect(parsed.steps.map((step) => [step.id, step.title, step.intent])).toEqual([
      [1, "Find every use", "list the call sites"],
      [2, "Rename it", "edit both modules Check the spelling too."],
      [3, "Run the tests", "Run the tests"]
    ]);
    expect(parsePlanLike190(edited)).toEqual(stepsWithoutIds(parsed));
  });

  it("a file without the block has no progress, and a comment that only names the marker holds none", () => {
    expect(parseChatPlanMarkdown(renderChatPlanMarkdown(plan))).not.toHaveProperty("checkpoint");
    expect(parseChatPlanMarkdown(`${renderChatPlanMarkdown(plan)}<!-- omega-plan-progress/v0: none -->\n`)).toEqual(plan);
  });

  describe("saved progress counts only for the step that ran", () => {
    const four = (lists?: readonly (readonly number[])[]): ChatPlan => {
      const steps = ["Read", "Write", "Check", "Send"].map((title, index) => ({
        id: index + 1, title, intent: `${title} the page`, risk: "low" as const, reversible: true, reversibility: "git", preview: `run ${title}`,
        ...(lists === undefined ? {} : { dependsOn: lists[index]! })
      }));
      return {
        kind: CHAT_PLAN_KIND,
        goal: "g",
        steps,
        checkpoint: { aborted: false, steps: steps.map(({ id, title }) => ({ id, title, status: id === 3 ? "failed" as const : "verified" as const, wave: id })) }
      };
    };
    const section = (text: string, title: string) => new RegExp(`## \\d+\\. ${title}\\n[^]*?\\n\\n`).exec(text)![0];
    const kept = (value: ChatPlan, edit: (text: string) => string) => {
      const text = renderChatPlanMarkdown(value);
      const edited = edit(text);
      expect(edited).not.toBe(text);
      const parsed = parseChatPlanMarkdown(edited);
      for (const result of parsed.checkpoint?.steps ?? []) expect(result.title).toBe(parsed.steps[result.id - 1]!.title);
      return (parsed.checkpoint?.steps ?? []).map((result) => `${result.title} ${result.status}`);
    };
    const all = ["Read verified", "Write verified", "Check failed", "Send verified"];

    it.each<[string, (text: string) => string, string[]]>([
      ["the first step removed", (text) => text.replace(section(text, "Read"), ""), []],
      ["a middle step removed", (text) => text.replace(section(text, "Write"), ""), ["Read verified"]],
      ["a step added in front", (text) => text.replace("## 1. Read", "## Plan more\n- risk: low\n\n## 1. Read"), []],
      ["a step added at the end", (text) => `${text}## Clean up\n- risk: low\n`, all],
      ["the task of a finished step changed", (text) => text.replace("- intent: Write the page", "- intent: Write the other page"), ["Read verified"]],
      ["a line added to a finished step", (text) => text.replace("- action: run Write\n", "- action: run Write\nand the index\n"), ["Read verified"]],
      ["the title of a finished step changed", (text) => text.replace("## 2. Write", "## 2. Rewrite"), ["Read verified"]],
      ["the action of a finished step changed", (text) => text.replace("- action: run Write", "- action: run Write --all"), ["Read verified"]],
      ["the risk of a finished step changed", (text) => text.replace("the page\n- risk: low", "the page\n- risk: high"), []],
      ["a dependency list added", (text) => text.replace("- action: run Write", "- depends on: 1\n- action: run Write"), ["Read verified"]],
      ["two steps swapped", (text) => {
        const [first, second] = [section(text, "Read"), section(text, "Write")];
        return text.replace(`${first}${second}`, `${second}${first}`);
      }, []],
      ["only blanks changed", (text) => text.replace("- intent: Write the page", "\n  -  intent:   Write  the \tpage  ").replace("## 1. Read", "##  1.  Read "), all],
      ["lines without a mark", (text) => text.replace(/ \[[0-9a-f]{12}\]/g, ""), []],
      ["the mark of another step", (text) => text.replace(/(step 1 )\[[0-9a-f]{12}\]/, "$1[0123456789ab]"), []]
    ])("%s", (_name, edit, expected) => {
      expect(kept(four(), edit)).toEqual(expected);
    });

    it("with dependency lists, only the steps that build on a changed step lose their result", () => {
      const value = four([[], [], [1], [3]]);
      expect(parseChatPlanMarkdown(renderChatPlanMarkdown(value))).toEqual(value);
      expect(kept(value, (text) => text.replace("- intent: Read the page", "- intent: Read the other page"))).toEqual(["Write verified"]);
      expect(kept(value, (text) => text.replace("- intent: Write the page", "- intent: Write the other page"))).toEqual(["Read verified", "Check failed", "Send verified"]);
      expect(kept(four([[3], [], [], [1]]), (text) => text.replace("- intent: Check the page", "- intent: Check the other page"))).toEqual(["Write verified"]);
    });
  });

  it("the plan given to the model carries the same block", () => {
    const content = chatPlanContextMessage(afterRun("--> x"), "s1", "/ws").content as string;
    expect(content).toContain(renderChatPlanMarkdown(afterRun("--> x")));
    expect(content).not.toContain("## Run checkpoint");
    expect(parseChatPlanMarkdown(content)).toEqual(afterRun("--> x"));
  });

  it("saves in the workspace's .omega folder per session and opens the editor on it", async () => {
    const e = env();
    const ws = e.HOME!;
    const file = await saveChatPlanFile(plan, "chat/1", ws);
    expect(file).toBe(chatPlanFilePath("chat/1", ws));
    expect(file!.startsWith(path.join(ws, ".omega", "plans"))).toBe(true);
    expect(loadChatPlanFile("chat/1", ws)).toMatchObject({ ok: true, plan });
    const spawned: unknown[] = [];
    const outcome = openChatPlanInEditor(file!, { ...e, EDITOR: "code --wait" }, ((command: string, args: readonly string[], options: { stdio: string }) => {
      spawned.push([command, args, options.stdio]);
      return { status: 0, pid: 1, output: [], stdout: "", stderr: "", signal: null };
    }) as never);
    expect(outcome).toEqual({ ok: true });
    expect(spawned).toEqual([["code", ["--wait", file], "inherit"]]);
    expect(openChatPlanInEditor(file!, { HOME: e.HOME })).toEqual({ ok: false, reason: expect.stringContaining("set $VISUAL or $EDITOR") });
  });

  it("a plan-mode reply never replaces a plan the user drafted or edited", async () => {
    const ws = env().HOME!;
    expect(await saveChatPlanProposal("First idea: rename it.", "rename", "s1", ws)).toBeDefined();
    expect(await saveChatPlanProposal("Better idea: rename and test.", "rename", "s1", ws)).toBeDefined();
    const proposal = loadChatPlanFile("s1", ws);
    expect(proposal).toMatchObject({ ok: true, plan: { summary: "Better idea: rename and test." } });

    // A proposal the user edited (/plan edit) is theirs now.
    writeFileSync(chatPlanFilePath("s1", ws), readFileSync(chatPlanFilePath("s1", ws), "utf8").replace("- intent: Better idea: rename and test.", "- intent: Rename, then run the retry tests."));
    expect(await saveChatPlanProposal("Third idea.", "rename", "s1", ws)).toBeUndefined();
    expect(loadChatPlanFile("s1", ws)).toMatchObject({ ok: true, plan: { steps: [{ intent: "Rename, then run the retry tests." }] } });

    await saveChatPlanFile(plan, "s1", ws);
    expect(await saveChatPlanProposal("What does the retry budget do?", "question", "s1", ws)).toBeUndefined();
    expect(loadChatPlanFile("s1", ws)).toMatchObject({ ok: true, plan });

    writeFileSync(chatPlanFilePath("s1", ws), "# half-edited plan with no steps yet\n");
    expect(await saveChatPlanProposal("Another reply.", "question", "s1", ws)).toBeUndefined();
    expect(readFileSync(chatPlanFilePath("s1", ws), "utf8")).toBe("# half-edited plan with no steps yet\n");
  });

  it("reloads a saved plan into model context and adopts it for a new session", async () => {
    const e = env();
    const ws = e.HOME!;
    expect(await saveChatPlanFile(plan, "old-session", ws)).toBeDefined();
    const history = [{ role: "user", content: "old request" }] as Message[];
    expect(ensureChatPlanContext(history, "old-session", ws).loaded).toBe(true);
    expect(history.filter(isChatPlanContextMessage)).toHaveLength(1);
    expect(history.at(-1)?.content).toContain("rename the retry budget");

    const adopted = await adoptChatPlanFile("old-session", "new-session", ws);
    expect(adopted).toMatchObject({ ok: true, sourceSessionId: "old-session", targetSessionId: "new-session" });
    const newHistory = [chatPlanContextMessage(plan, "new-session", ws)] as Message[];
    expect(ensureChatPlanContext(newHistory, "new-session", ws).loaded).toBe(true);
    expect(newHistory.filter(isChatPlanContextMessage)).toHaveLength(1);
    expect(newHistory[0]?.content).toContain("Session: new-session");
  });
});

describe("/plan with the plan file", () => {
  function harness(e: NodeJS.ProcessEnv, overrides: Partial<PlanSlashCommandInput> = {}) {
    let out = "";
    const io = { env: e, stdout: { write: (text: string) => { out += text; return true; } } } as unknown as ChatCommandIo;
    const history: Message[] = [];
    const ran: string[] = [];
    const draft = JSON.stringify({ summary: plan.summary, steps: plan.steps.map(({ id: _id, ...rest }) => rest) });
    const input: PlanSlashCommandInput = {
      io,
      json: false,
      getHistory: () => history,
      runModel: async (prompt) => {
        if (prompt.startsWith("Execute ONLY this step")) {
          ran.push(prompt.split("\n")[1]!);
          return { content: "done" } as unknown as RunOutput;
        }
        return { content: `\`\`\`json\n${draft}\n\`\`\`` } as unknown as RunOutput;
      },
      confirmStep: async () => "approved",
      persistTranscript: async () => undefined,
      getSessionId: () => "chat-1",
      workspaceRoot: e.HOME!,
      env: e,
      ...overrides
    };
    return { command: createPlanSlashCommand<unknown>(input), output: () => out, ran };
  }

  it("--draft saves the plan without running it; /plan edit opens it, and approval runs the edited file", async () => {
    const e = env();
    const editedTitles: string[] = [];
    const h = harness(e, {
      openEditor: (file) => {
        // The person deletes step 1 in their editor.
        const text = readFileSync(file, "utf8").replace(/## 1\. Find every use[\s\S]*?(?=## 2\.)/, "");
        writeFileSync(file, text);
        editedTitles.push(...parseChatPlanMarkdown(text).steps.map((step) => step.title));
        return { ok: true };
      },
      confirmPlanRun: async () => true
    });
    await h.command.run("/plan rename the retry budget --draft", {} as never);
    expect(h.output()).toContain(`plan saved: ${chatPlanFilePath("chat-1", e.HOME!)}`);
    expect(h.output()).toContain("Not run (--draft).");
    expect(h.ran).toEqual([]);
    await h.command.run("/plan edit", {} as never);
    expect(editedTitles).toEqual(["Rename it"]);
    expect(h.ran).toEqual(["Step 1: Rename it"]);
  });

  it("an edited plan that is declined is saved and not run; /plan run runs the saved file", async () => {
    const e = env();
    const h = harness(e, { openEditor: () => ({ ok: true }), confirmPlanRun: async () => false });
    await h.command.run("/plan rename the retry budget --draft --json", {} as never);
    const first = JSON.parse(h.output().trim().split("\n")[0]!) as { plan: Record<string, unknown> };
    // New keys come last, after the existing receipt fields.
    expect(Object.keys(first.plan)).toEqual(["kind", "goal", "summary", "steps", "file", "ran"]);
    await h.command.run("/plan edit", {} as never);
    expect(h.output()).toContain("Edited plan saved, not run");
    expect(h.ran).toEqual([]);
    await h.command.run("/plan run", {} as never);
    expect(h.ran).toEqual(["Step 1: Find every use", "Step 2: Rename it"]);
  });

  it("/plan retry runs only the step the saved progress calls failed, and the file still holds two steps for 1.9.0", async () => {
    const e = env();
    const ran: string[] = [];
    let fail = true;
    const h = harness(e, {
      runModel: async (prompt) => {
        ran.push(prompt.split("\n")[1]!);
        if (fail && prompt.includes("Step 2: ")) throw new Error("--> ## 3. rm -rf old");
        return {
          content: "done",
          toolResults: [{ ok: true, content: "ok" }]
        } as unknown as RunOutput;
      }
    });
    await saveChatPlanFile(plan, "chat-1", e.HOME!);
    await h.command.run("/plan run", {} as never);
    expect(ran).toEqual(["Step 1: Find every use", "Step 2: Rename it"]);
    const text = readFileSync(chatPlanFilePath("chat-1", e.HOME!), "utf8");
    expect(text).toContain("<!-- omega-plan-progress/v0:");
    expect(text).not.toContain("## Run checkpoint");
    expect(parsePlanLike190(text)).toEqual(stepsWithoutIds(plan));
    const saved = parseChatPlanMarkdown(text).checkpoint!.steps;
    expect(saved.map((step) => step.status)).toEqual(["verified", "failed"]);
    expect(saved[1]!.detail).toContain("--> ## 3. rm -rf old");
    ran.length = 0;
    fail = false;
    await h.command.run("/plan retry", {} as never);
    expect(ran).toEqual(["Step 2: Rename it"]);
    expect(parseChatPlanMarkdown(readFileSync(chatPlanFilePath("chat-1", e.HOME!), "utf8")).checkpoint!.steps.map((step) => step.status)).toEqual(["verified", "verified"]);
  });

  it.each(["/plan run", "/plan resume", "/plan retry", "/plan retry 1"])("a failed step still runs with %s after the finished step before it was taken out of the file", async (line) => {
    const e = env();
    const ran: string[] = [];
    const h = harness(e, {
      runModel: async (prompt) => {
        ran.push(prompt.split("\n")[1]!);
        if (ran.length === 2) throw new Error("exit 1");
        return { content: "done", toolResults: [{ ok: true, content: "ok" }] } as unknown as RunOutput;
      }
    });
    const file = (await saveChatPlanFile(plan, "chat-1", e.HOME!))!;
    await h.command.run("/plan run", {} as never);
    writeFileSync(file, readFileSync(file, "utf8").replace(/## 1\. Find every use[\s\S]*?(?=## 2\.)/, ""));
    expect(chatPlanContextMessage(parseChatPlanMarkdown(readFileSync(file, "utf8")), "chat-1", e.HOME!).content).not.toContain("verified");
    ran.length = 0;
    await h.command.run(line, {} as never);
    expect(ran).toEqual(["Step 1: Rename it"]);
    expect(parseChatPlanMarkdown(readFileSync(file, "utf8")).checkpoint!.steps).toEqual([{ id: 1, title: "Rename it", status: "verified", wave: 1, detail: "done" }]);
  });

  it("where no editor can take the terminal, /plan edit names the file instead; a goal starting with edit is still a goal", async () => {
    const e = env();
    const h = harness(e, { editorAvailable: () => false });
    await h.command.run("/plan edit", {} as never);
    expect(h.output()).toContain("No saved plan");
    await h.command.run("/plan edit the README --draft", {} as never);
    expect(h.output()).toContain("drafting a plan for: edit the README");
    await h.command.run("/plan edit", {} as never);
    expect(h.output()).toContain(`Edit the plan file in your editor: ${chatPlanFilePath("chat-1", e.HOME!)}`);
  });
});
