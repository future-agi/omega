/**
 * core's file_write on a hosted sandbox, against the fake Daytona and fake E2B servers: what the model is told, and
 * every request each write sends. file_write reads the old file before writing, to tell the model what the write
 * replaced. A hosted read resolves the path with one exec, then downloads the file; for a missing file, a second
 * exec checks whether the path exists, and the read throws "No such file in the workspace" with no download.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCorePersonalTools, runAgent, type JsonObject, type Sandbox } from "@omega/core";
import { scriptedModel, type ScriptedReply, type ScriptedTurn } from "@omega/core/testing";
import { createDaytonaSandbox, createE2BSandbox } from "./index.js";
import { startFakeDaytona, type FakeDaytona } from "./fake-daytona.fixture.js";
import { startFakeE2B, type FakeE2B } from "./fake-e2b.fixture.js";

let daytona: FakeDaytona;
let e2b: FakeE2B;
beforeAll(async () => {
  daytona = await startFakeDaytona();
  e2b = await startFakeE2B();
});
afterAll(async () => {
  await daytona.close();
  await e2b.close();
});

const NOTES = "existing notes\n";
const CONTENT = "replacement\n";
const bytes = Buffer.byteLength(CONTENT);
/** The tool messages the model is sent: nothing replaced by the create, the old notes by the overwrite. */
const SENT = [
  { path: "new.md", bytes, evidence: { path: "new.md" } },
  { path: "NOTES.md", bytes, replaced: true, previousBytes: Buffer.byteLength(NOTES), evidence: { path: "NOTES.md" } }
];
// Before the write: an exec resolves the path, then a second exec finds nothing there (create), or the file is
// downloaded (overwrite). The write: an exec creates and resolves the parent directory, then the upload.
const CREATE = ["exec", "exec", "exec", "write"];
const OVERWRITE = ["exec", "read", "exec", "write"];

interface Request {
  readonly method: string;
  readonly path: string;
}

/** A request to a hosted sandbox as `exec`, `read` or `write`; anything else as its method and path. */
function kind({ method, path }: Request): string {
  if (method === "POST" && /\/process\/execute$|\/process\.Process\/Start$/u.test(path)) return "exec";
  if (method === "GET" && /\/files\/download$|\/envd\/[^/]+\/files$/u.test(path)) return "read";
  if (method === "POST" && /\/files\/upload-v2$|\/envd\/[^/]+\/files$/u.test(path)) return "write";
  return `${method} ${path}`;
}

/**
 * One agent run: file_write creates new.md, then overwrites NOTES.md, one call per model turn. Returns the tool
 * messages the model was sent and the kinds of the requests each call sent.
 */
async function createThenOverwrite(sandbox: Sandbox, requests: readonly Request[]) {
  // The request count when each model call starts: the requests between two calls are the tool call's.
  const marks: number[] = [];
  const turn = (reply: ScriptedReply | string): ScriptedTurn => () => {
    marks.push(requests.length);
    return reply;
  };
  const writeCall = (id: string, path: string): ScriptedReply => ({
    content: "",
    toolCalls: [{ id, name: "file_write", arguments: { path, content: CONTENT } }]
  });
  const model = scriptedModel({
    turns: [turn(writeCall("create-1", "new.md")), turn(writeCall("overwrite-1", "NOTES.md")), turn("Both files are written.")]
  });
  const result = await runAgent(
    {
      name: "Hosted writer",
      instructions: "Write the files.",
      model: model.id,
      tools: createCorePersonalTools().filter((tool) => tool.name === "file_write")
    },
    "Write the files.",
    {
      providers: [model],
      sandboxFactory: () => sandbox,
      approveTool: async () => ({ approved: true, reason: "test approves every call" })
    }
  );
  expect(result.toolResults.map((call) => call.ok)).toEqual([true, true]);
  const sent = (model.requests.at(-1)?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => JSON.parse(String(message.content)) as JsonObject);
  return {
    sent,
    create: requests.slice(marks[0], marks[1]).map(kind),
    overwrite: requests.slice(marks[1], marks[2]).map(kind)
  };
}

describe("file_write on a hosted sandbox", () => {
  it("Daytona: a create's read ends at the missing-file check; the model is told what an overwrite replaced", async () => {
    const sandbox = await createDaytonaSandbox({ apiKey: daytona.apiKey, apiUrl: daytona.url, files: { "NOTES.md": NOTES } });
    try {
      const { sent, create, overwrite } = await createThenOverwrite(sandbox, daytona.requests);
      expect(sent).toEqual(SENT);
      expect(create).toEqual(CREATE);
      expect(overwrite).toEqual(OVERWRITE);
      expect(new TextDecoder().decode(await sandbox.readFileBytes!("NOTES.md"))).toBe(CONTENT);
    } finally {
      await sandbox.dispose?.();
    }
  });

  it("E2B: the same requests and the same tool messages", async () => {
    const sandbox = await createE2BSandbox({
      apiKey: e2b.apiKey,
      apiUrl: e2b.url,
      envdUrl: (id) => `${e2b.url}/envd/${id}`,
      files: { "NOTES.md": NOTES }
    });
    try {
      const { sent, create, overwrite } = await createThenOverwrite(sandbox, e2b.requests);
      expect(sent).toEqual(SENT);
      expect(create).toEqual(CREATE);
      expect(overwrite).toEqual(OVERWRITE);
      expect(new TextDecoder().decode(await sandbox.readFileBytes!("NOTES.md"))).toBe(CONTENT);
    } finally {
      await sandbox.dispose?.();
    }
  });
});
