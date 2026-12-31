// Omega Studio fixture entry `support-tools` (one file per entry in the Studio fixture project).
//
//   input -> assist (agent: its function model saves the customer's note with `write_file`, a destructive tool,
//            then says what happened) -> export (tool step: `export_report`, read-only, reports progress three
//            times) -> sync (tool step: `sync_crm`, writes; fails when the input sets `failSync`) -> final
//
// `app` is a function of Studio's runtime hooks: Studio calls it once, so `write_file` asks the person using
// Studio before it runs (approve, edit the arguments, or reject). The file lands in the outbox directory
// (OMEGA_STUDIO_FIXTURE_OUT, else a temp directory), and every write appends one line to `writes.log` there, so a
// test can count writes. The model is a function model from @omega/core/testing: deterministic, keyless, and it
// never leaves the machine; traces stay in memory. It streams its reply word by word, paced so a page can watch it
// arrive, and reports token usage on its first call only (the Calls tab then shows tokens, and "unavailable"). The
// agent's instructions carry PROMPT_MARKER, a string that appears in no input or output: only a kept prompt holds it.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, reportToolProgress, tool, toolStep,
  type ToolApprovalHandler
} from "@omega/core";
import { functionModel } from "@omega/core/testing";

export const OUTBOX_ENV = "OMEGA_STUDIO_FIXTURE_OUT";
export const WRITES_LOG = "writes.log";
export const WRITE_CALL_ID = "call_write_file_1";
export const PROGRESS_STEPS = 3;
export const SYNC_FAILURE = "The CRM is unreachable (scripted failure).";
/** `write_file`'s content limit: `maxLength`, a keyword the runtime enforces on an approver's edit. */
export const CONTENT_MAX = 2000;
/** In the agent's instructions only: Studio stores it only when it keeps prompts (the local content lane). */
export const PROMPT_MARKER = "desk-policy-marker-7d1c";
/** What the first model call reports; the second reports no usage. */
export const FIRST_CALL_USAGE = { inputTokens: 32, outputTokens: 9 } as const;
/** The pause before each streamed word of a reply. */
export const STREAM_PAUSE_MS = 60;
const PROGRESS_PAUSE_MS = 120;
const MODEL_ID = "support-tools-function-deterministic";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Where `write_file` writes (and counts its writes). */
export function outboxDir(): string {
  return process.env[OUTBOX_ENV] ?? path.join(tmpdir(), "omega-studio-support-tools");
}

/**
 * Deterministic: with no tool result yet, it calls `write_file` with the input's file name and note; once the call
 * came back (written, or refused), it says so, without reporting usage.
 */
const scripted = functionModel({
  id: MODEL_ID,
  stream: true,
  respond: (request) => {
    const result = [...request.messages].reverse().find((message) => message.role === "tool");
    if (result !== undefined) {
      // Without the note of an edited call: it is long, and each word of a reply has its pause.
      const text = (typeof result.content === "string" ? result.content : JSON.stringify(result.content)).replace(/"note":"[^"]*",/, "");
      return { content: `The write_file call came back: ${text.slice(0, 200)} I told the support desk what happened.` };
    }
    const user = [...request.messages].reverse().find((message) => message.role === "user");
    const asked = parseInput(typeof user?.content === "string" ? user.content : "");
    return {
      content: "",
      toolCalls: [{ id: WRITE_CALL_ID, name: "write_file", arguments: { path: asked.file, content: asked.note } }],
      usage: FIRST_CALL_USAGE
    };
  }
});

/**
 * The same model, its streamed words paced (still deterministic: the words and their order never change). It answers
 * here and bills no provider, and says so (`billing: "free"`, as core's offline echo does), so Studio prices its calls
 * at $0.00.
 */
const model = {
  id: scripted.id,
  billing: "free" as const,
  supports: scripted.supports,
  generate: scripted.generate,
  stream: async function* paced(request: Parameters<NonNullable<typeof scripted.stream>>[0]) {
    for await (const event of scripted.stream!(request)) {
      if (event.kind === "model.stream.delta") await sleep(STREAM_PAUSE_MS);
      yield event;
    }
  }
};

function parseInput(text: string): { readonly file: string; readonly note: string } {
  try {
    const value = JSON.parse(text) as { file?: unknown; note?: unknown };
    return { file: typeof value.file === "string" ? value.file : "note.txt", note: typeof value.note === "string" ? value.note : text };
  } catch { return { file: "note.txt", note: text }; }
}

/** Writes one text file into the outbox (never outside it) and appends the write to writes.log. */
export const writeFile = tool({
  name: "write_file",
  description: "Write a text file into the support desk's outbox.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", title: "File name", minLength: 1 },
      content: { type: "string", title: "Content", maxLength: CONTENT_MAX }
    },
    required: ["path", "content"],
    additionalProperties: false
  },
  annotations: { destructive: true, readOnly: false },
  execute: async (args: { path: string; content: string }) => {
    const dir = outboxDir();
    mkdirSync(dir, { recursive: true });
    const name = path.basename(args.path);
    writeFileSync(path.join(dir, name), args.content);
    appendFileSync(path.join(dir, WRITES_LOG), `${name}\n`);
    return { wrote: name, bytes: Buffer.byteLength(args.content) };
  }
});

/** Read-only; reports its progress while it works. */
export const exportReport = tool({
  name: "export_report",
  description: "Export the support report for a file.",
  inputSchema: { type: "object", properties: { file: {} } },
  annotations: { readOnly: true },
  execute: async (args: { file?: unknown }) => {
    for (let page = 1; page <= PROGRESS_STEPS; page += 1) {
      await sleep(PROGRESS_PAUSE_MS);
      reportToolProgress({ page, of: PROGRESS_STEPS });
    }
    return { file: typeof args.file === "string" ? args.file : null, pages: PROGRESS_STEPS };
  }
});

/** Writes to the (pretend) CRM; fails when asked to. */
export const syncCrm = tool({
  name: "sync_crm",
  description: "Sync the ticket to the CRM.",
  inputSchema: { type: "object", properties: { fail: {} } },
  annotations: { readOnly: false },
  execute: async (args: { fail?: unknown }) => {
    if (args.fail === true) throw new Error(SYNC_FAILURE);
    return { synced: true };
  }
});

export const assistant = agent({
  id: "support-assistant",
  name: "Support assistant",
  model: MODEL_ID,
  instructions: `Save the customer's note to the outbox with write_file, then say what happened. Desk policy ${PROMPT_MARKER}: ` +
    "never promise a refund.",
  memory: false,
  tools: [writeFile]
});

export const workflow = defineWorkflow({
  id: "support-tools",
  name: "Support tools",
  steps: [
    inputStep("input"),
    agentStep("assist", assistant),
    toolStep("export", exportReport, { arguments: { file: "{{input.file}}" } }),
    toolStep("sync", syncCrm, { arguments: { fail: "{{input.failSync}}" } }),
    outputStep("final")
  ]
});

/** Studio calls this with its runtime hooks, so a destructive call asks the person using Studio before it runs. */
export function app(studio?: { readonly approveTool?: ToolApprovalHandler }) {
  return createOmega({
    providers: [model],
    trace: new InMemoryTraceSink(),
    ...(studio?.approveTool === undefined ? {} : { approveTool: studio.approveTool })
  });
}
