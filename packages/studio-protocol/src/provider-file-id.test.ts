// refuseProviderFileId and every request parser that calls it first: a request that carries a providerFileId (or provider_file_id)
// on any object at any depth is refused with 400 provider_file_id_not_allowed and a fixed message; the same request with base64
// data or a url in the part is accepted by the parser as before.
import { findProviderFileReference } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  parseStudioChatEditRequest, parseStudioChatRetryRequest, parseStudioChatSendRequest, parseStudioContinueRequest, parseStudioCronCreate,
  parseStudioCronUpdate, parseStudioDatasetRow, parseStudioDatasetRowRequest, parseStudioDatasetRowUpdate, parseStudioEntryRunRequest,
  parseStudioExperimentCreate, parseStudioForkRequest, parseStudioInterruptResolveRequest, parseStudioInterruptsResolveRequest,
  parseStudioResumeRequest, parseStudioRunCommandRequest, parseStudioRunRequest, parseStudioThreadImportRequest, parseStudioThreadStateUpdate, refuseProviderFileId,
  StudioProtocolError
} from "./index.js";

const MESSAGE = "Content parts from a request cannot carry providerFileId.";
const SECRET = "file_secret_123";

function thrown(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  return undefined;
}
function expectRefused(run: () => unknown): void {
  const error = thrown(run);
  expect(error).toBeInstanceOf(StudioProtocolError);
  const refused = error as StudioProtocolError;
  expect(refused.code).toBe("provider_file_id_not_allowed");
  expect(refused.status).toBe(400);
  expect(refused.message).toBe(MESSAGE);
  expect(refused.message).not.toContain(SECRET);
  expect(JSON.stringify(refused.details ?? null)).not.toContain(SECRET);
}

describe("refuseProviderFileId", () => {
  it("refuses either spelling at any depth, in objects and arrays", () => {
    const values: unknown[] = [
      { providerFileId: SECRET },
      { provider_file_id: SECRET },
      { a: { b: { c: [{ d: { providerFileId: SECRET } }] } } },
      [[{ provider_file_id: SECRET }]],
      [{ type: "image", providerFileId: SECRET }],
      { providerFileId: "" },
      { providerFileId: 0 },
      { providerFileId: null }
    ];
    for (const value of values) expectRefused(() => refuseProviderFileId(value));
  });

  it("refuses with status 400, the code and a fixed message that never echoes the id", () => {
    const error = thrown(() => refuseProviderFileId({ deep: [{ providerFileId: SECRET }] })) as StudioProtocolError;
    expect(error.status).toBe(400);
    expect(error.code).toBe("provider_file_id_not_allowed");
    expect(error.message).toBe(MESSAGE);
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(String(error.stack)).not.toContain(SECRET);
  });

  it("passes values without the key, with an undefined value, and primitives", () => {
    const values: unknown[] = [
      undefined, null, 1, "providerFileId", true, {}, [], { a: [1, { b: "x" }] },
      { providerFileId: undefined }, { nested: { provider_file_id: undefined } },
      { type: "image", mimeType: "image/png", data: "AAAA" }, { type: "image", url: "https://example.com/a.png" },
      { text: "providerFileId" }, { providerFileIds: ["a"] }
    ];
    for (const value of values) expect(thrown(() => refuseProviderFileId(value))).toBeUndefined();
  });

  it("terminates on a cycle and still finds the key", () => {
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    expect(thrown(() => refuseProviderFileId(loop))).toBeUndefined();
    const tainted: Record<string, unknown> = { child: { providerFileId: SECRET } };
    (tainted.child as Record<string, unknown>).back = tainted;
    expectRefused(() => refuseProviderFileId(tainted));
  });

  it("refuses a very deep value without a stack overflow", () => {
    let value: Record<string, unknown> = { providerFileId: SECRET };
    for (let i = 0; i < 20000; i++) value = { next: value };
    expectRefused(() => refuseProviderFileId(value));
  });

  it("agrees with findProviderFileReference from core on a table of values", () => {
    const getter = {}; Object.defineProperty(getter, "providerFileId", { get: () => SECRET, enumerable: false });
    const proto = Object.create({ providerFileId: SECRET }) as object;
    const cyclic: Record<string, unknown> = { a: 1 }; cyclic.me = cyclic;
    const table: unknown[] = [
      undefined, null, 0, "x", {}, [], { providerFileId: SECRET }, { provider_file_id: SECRET }, { providerFileId: undefined },
      { a: { providerFileId: undefined, provider_file_id: SECRET } }, [{ x: [{ provider_file_id: "f" }] }], [[1, 2, [{ ok: true }]]],
      { providerFileId: null }, { providerFileId: "" }, { data: "AAAA", mimeType: "image/png" }, getter, proto, cyclic,
      { list: [undefined, null, { deep: { deeper: { providerFileId: "f" } } }] }, { "a/b": { providerFileId: "f" } }
    ];
    for (const value of table) {
      const found = findProviderFileReference(value) !== undefined;
      expect(thrown(() => refuseProviderFileId(value)) !== undefined, `table entry ${table.indexOf(value)}`).toBe(found);
    }
  });
});

const png = { type: "image", mimeType: "image/png", data: "AAAA" };
const link = { type: "image", mimeType: "image/png", url: "https://example.com/a.png" };
const named = { type: "image", mimeType: "image/png", providerFileId: SECRET };
const snake = { type: "image", mimeType: "image/png", provider_file_id: SECRET };

const checkpoint = (state: unknown) => ({
  id: "cp-1", phase: "after_superstep", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: ["route"], scheduledNodeIds: [],
  matchedEdgeIds: [], nextNodeIds: ["final"], state
});
const importBody = (part: unknown) => ({
  entryId: "router", source: { url: "https://agents.example.com", threadId: "thread-remote" },
  runs: [{ runId: "run-1", checkpoints: [checkpoint({ messages: [{ role: "user", content: [part] }] })] }]
});

interface Path { readonly name: string; readonly parse: (value: unknown) => unknown; readonly make: (part: unknown) => unknown }
const paths: readonly Path[] = [
  { name: "run request input", parse: parseStudioRunRequest, make: (part) => ({ input: [part] }) },
  { name: "run request history in input", parse: parseStudioRunRequest, make: (part) => ({ input: { history: [{ role: "user", content: [part] }] } }) },
  { name: "run request tool result in input", parse: parseStudioRunRequest, make: (part) => ({ input: { messages: [{ role: "tool", toolCallId: "c1", content: [part] }] } }) },
  { name: "run request metadata", parse: parseStudioRunRequest, make: (part) => ({ input: "hi", metadata: { attachment: part } }) },
  { name: "resume request input", parse: parseStudioResumeRequest, make: (part) => ({ checkpointId: "cp", input: [part] }) },
  { name: "resume request command.resume value", parse: parseStudioResumeRequest, make: (part) => ({ checkpointId: "cp", command: { resume: { attachment: part } } }) },
  { name: "resume request metadata", parse: parseStudioResumeRequest, make: (part) => ({ checkpointId: "cp", metadata: { a: [part] } }) },
  { name: "continue request answer", parse: parseStudioContinueRequest, make: (part) => ({ checkpointId: "cp", answer: { interruptId: "i1", value: { files: [part] } } }) },
  { name: "entry run request input", parse: parseStudioEntryRunRequest, make: (part) => ({ entry: "greet", input: [part] }) },
  { name: "entry run request metadata", parse: parseStudioEntryRunRequest, make: (part) => ({ entry: "greet", input: "hi", metadata: { m: part } }) },
  { name: "cron create input", parse: parseStudioCronCreate, make: (part) => ({ schedule: "@hourly", entry: "greet", input: [part] }) },
  { name: "cron create metadata", parse: parseStudioCronCreate, make: (part) => ({ schedule: "@hourly", entry: "greet", input: "hi", metadata: { m: part } }) },
  { name: "cron update input", parse: parseStudioCronUpdate, make: (part) => ({ input: [part] }) },
  { name: "cron update metadata", parse: parseStudioCronUpdate, make: (part) => ({ metadata: { m: part } }) },
  { name: "interrupt resolve answer", parse: parseStudioInterruptResolveRequest, make: (part) => ({ decision: "approve", answer: { f: part } }) },
  { name: "interrupt resolve update", parse: parseStudioInterruptResolveRequest, make: (part) => ({ decision: "approve", update: { f: [part] } }) },
  {
    name: "interrupts resolve batch", parse: parseStudioInterruptsResolveRequest,
    make: (part) => ({ resolutions: [{ interruptId: "i1", decision: "approve" }, { interruptId: "i2", decision: "approve", answer: { f: part } }] })
  },
  { name: "dataset row input", parse: parseStudioDatasetRowRequest, make: (part) => ({ input: [part] }) },
  { name: "dataset row output", parse: parseStudioDatasetRowRequest, make: (part) => ({ input: "q", output: { f: part } }) },
  { name: "dataset step row edited input", parse: parseStudioDatasetRowRequest, make: (part) => ({ step: { runId: "r", nodeId: "n" }, edited: { input: [part] } }) },
  { name: "dataset row update input", parse: parseStudioDatasetRowUpdate, make: (part) => ({ input: [part] }) },
  { name: "dataset row update output", parse: parseStudioDatasetRowUpdate, make: (part) => ({ output: [part] }) },
  { name: "stored dataset row", parse: (value) => parseStudioDatasetRow(value, 1, "cases"), make: (part) => ({ id: "row-1", input: [part] }) },
  { name: "fork request patch", parse: parseStudioForkRequest, make: (part) => ({ checkpointId: "cp", patch: { state: [{ channel: "messages", update: { content: [part] } }] } }) },
  { name: "thread state update values", parse: parseStudioThreadStateUpdate, make: (part) => ({ values: { messages: [{ content: [part] }] } }) },
  { name: "experiment create", parse: parseStudioExperimentCreate, make: (part) => ({ dataset: "cases", entry: "router", name: "n", evaluators: [{ f: part }] }) },
  { name: "thread import checkpoint state", parse: parseStudioThreadImportRequest, make: importBody },
  { name: "chat send", parse: parseStudioChatSendRequest, make: (part) => ({ message: "hi", images: [part] }) },
  { name: "chat edit", parse: parseStudioChatEditRequest, make: (part) => ({ message: "hi", extra: part }) },
  { name: "chat retry", parse: parseStudioChatRetryRequest, make: (part) => ({ extra: part }) }
];

// Where a part with data or a url passes the parser, the request is also valid in shape, so the refusal alone separates the cases.
const cleanPasses: ReadonlySet<string> = new Set([
  "run request input", "run request history in input", "run request tool result in input", "run request metadata", "resume request input",
  "resume request command.resume value", "resume request metadata", "continue request answer", "entry run request input",
  "entry run request metadata", "cron create input", "cron create metadata", "cron update input", "cron update metadata",
  "interrupt resolve answer", "interrupt resolve update", "interrupts resolve batch", "dataset row input", "dataset row output",
  "dataset step row edited input", "dataset row update input", "dataset row update output", "stored dataset row", "fork request patch",
  "thread state update values", "thread import checkpoint state"
]);

describe("request parsers refuse a providerFileId", () => {
  for (const path of paths) {
    describe(path.name, () => {
      it("refuses providerFileId with 400 provider_file_id_not_allowed", () => {
        expectRefused(() => path.parse(path.make(named)));
      });
      it("refuses provider_file_id with 400 provider_file_id_not_allowed", () => {
        expectRefused(() => path.parse(path.make(snake)));
      });
      it("refuses before any other check: a malformed request that carries one gets the same refusal", () => {
        expectRefused(() => path.parse({ unknownField: [named], nested: { deep: [snake] } }));
      });
      if (cleanPasses.has(path.name)) {
        it("accepts the same request with base64 data or a url as before", () => {
          expect(thrown(() => path.parse(path.make(png)))).toBeUndefined();
          expect(thrown(() => path.parse(path.make(link)))).toBeUndefined();
        });
      } else {
        it("does not refuse the same request with base64 data or a url", () => {
          for (const part of [png, link]) {
            const error = thrown(() => path.parse(path.make(part)));
            if (error instanceof StudioProtocolError) expect(error.code).not.toBe("provider_file_id_not_allowed");
          }
        });
      }
    });
  }

  it("cron create is refused whether the part is in the run body or the schedule fields", () => {
    expectRefused(() => parseStudioCronCreate({ schedule: "@hourly", entry: "greet", input: "hi", timezone: { providerFileId: SECRET } }));
  });

  it("an undefined providerFileId on a part is not a reference", () => {
    const error = thrown(() => parseStudioRunRequest({ input: [{ type: "image", mimeType: "image/png", data: "AAAA", providerFileId: undefined }] }));
    if (error instanceof StudioProtocolError) expect(error.code).not.toBe("provider_file_id_not_allowed");
    expect(thrown(() => parseStudioChatRetryRequest({ extra: { providerFileId: undefined } }))).toBeInstanceOf(StudioProtocolError);
    expect((thrown(() => parseStudioChatRetryRequest({ extra: { providerFileId: undefined } })) as StudioProtocolError).code).not.toBe("provider_file_id_not_allowed");
  });
});

// A run request whose `command` carries a providerFileId is refused before the command's own shape checks, so the answer is the
// same whatever the command's shape or the thread's state.
describe("parseStudioRunCommandRequest refuses a providerFileId", () => {
  const commands: Array<[string, (part: unknown) => unknown]> = [
    ["resume", (part) => ({ command: { resume: { attachment: part } } })],
    ["update object", (part) => ({ command: { update: { messages: [{ content: [part] }] } } })],
    ["update pairs", (part) => ({ command: { update: [["messages", [part]]] } })],
    ["goto Send args", (part) => ({ command: { goto: { node: "answer", input: { files: [part] } } } })],
    ["goto list of Send", (part) => ({ command: { goto: ["a", { node: "b", input: part }] } })],
    ["resume beside goto", (part) => ({ command: { resume: part, goto: "answer" } })],
    ["a command of the wrong shape", (part) => ({ command: { resume: null, goto: "", extra: part } })],
    ["an empty update beside a bad goto", (part) => ({ command: { update: {}, goto: [part] } })],
    ["a command that is not an object", (part) => ({ command: [part] })]
  ];
  describe.each(commands)("%s", (_name, make) => {
    it("refuses providerFileId and provider_file_id with 400 provider_file_id_not_allowed", () => {
      expectRefused(() => parseStudioRunCommandRequest(make(named)));
      expectRefused(() => parseStudioRunCommandRequest(make(snake)));
    });
  });
  it("refuses before the check that the command is the only field", () => {
    expectRefused(() => parseStudioRunCommandRequest({ command: { resume: named }, input: "x", metadata: { a: 1 } }));
  });
  it("accepts the same commands with base64 data or a url, and answers a request without a command with undefined", () => {
    for (const part of [png, link]) {
      expect(thrown(() => parseStudioRunCommandRequest({ command: { resume: { attachment: part } } }))).toBeUndefined();
      expect(thrown(() => parseStudioRunCommandRequest({ command: { goto: { node: "answer", input: [part] } } }))).toBeUndefined();
    }
    expect(parseStudioRunCommandRequest({ input: [named] })).toBeUndefined();
  });
});
