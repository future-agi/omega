// A refused message says why, and the words stay: a read of the conversation, which follows every refusal, used to wipe
// them within a few milliseconds. And a first message that is refused leaves at most one empty conversation.
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  StudioClientError,
  type StudioChatView,
  type StudioInfo,
  type StudioRunView,
  type StudioThread,
} from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { usePresets, type PresetControls } from "../presets/usePresets.js";
import { BUSY_COPY, useChat, type ChatControls } from "./useChat.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);

const info = {
  protocol: "studio-protocol/1.0",
  supported: ["1.0"],
  server: { name: "omega dev", version: "test" },
  project: { name: "p", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 },
} as StudioInfo;
const viewOf = (threadId: string): StudioChatView => ({
  protocol: "studio-chat/1",
  threadId,
  entryId: "e",
  leaf: null,
  transcript: [],
  transcriptHash: "sha256:0",
  navigation: [],
  activeRunId: null,
});
const run = { id: "run_next", status: "queued", threadId: "A", entryId: "e" } as StudioRunView;
const refused = (status: number, code: string, words: string) =>
  new StudioClientError(status, code as never, words);

function mount(first: string | undefined) {
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  const answers = vi.spyOn(connection.api, "info").mockResolvedValue(info);
  const read = vi.spyOn(connection.api, "chat").mockImplementation(async (id) => viewOf(id));
  vi.spyOn(connection.api, "streamRun").mockReturnValue({
    done: new Promise<void>(() => undefined),
    lastEventId: () => undefined,
    close: () => undefined,
  });
  vi.spyOn(connection.api, "listThreads").mockResolvedValue({
    threads: [],
    total: 3,
    nextOffset: null,
  });
  const names = new Map<string, string>([["A", "Chat 3"]]);
  let made = 0;
  const createThread = vi.spyOn(connection.api, "createThread").mockImplementation(async (body) => {
    const id = `new_${String((made += 1))}`;
    names.set(id, body?.name ?? id);
    return { id, entryId: "e", name: names.get(id) } as StudioThread;
  });
  const send = vi.spyOn(connection.api, "sendChatMessage").mockResolvedValue(run);
  const edit = vi.spyOn(connection.api, "editChatMessage").mockResolvedValue(run);
  const presets = vi.spyOn(connection.api, "presets").mockResolvedValue({
    entryId: "e",
    defaultPresetId: "desk",
    options: { agents: [] },
    presets: [
      { id: "desk", name: "Weekend desk", activeVersion: 1, latestVersion: 1, versions: [] },
    ],
  } as never);
  vi.spyOn(connection.api, "getThread").mockImplementation(
    async (id) => ({ id, name: names.get(id) ?? "Chat 4" }) as StudioThread,
  );
  const rename = vi.spyOn(connection.api, "updateThread").mockImplementation(async (id, body) => {
    if (body.name !== undefined) names.set(id, body.name);
    return { id, name: names.get(id) } as StudioThread;
  });
  let threadId = first,
    agents: PresetControls | undefined,
    controls: ChatControls | undefined;
  const open = vi.fn();
  const Probe = ({ id }: { readonly id: string | undefined }): ReactElement | null => {
    agents = usePresets("e");
    controls = useChat("e", id, undefined, open);
    return null;
  };
  const host = new ActionHost(() => (
    <ConnectionProvider connection={connection}>
      <Probe id={threadId} />
    </ConnectionProvider>
  ));
  return {
    connection,
    answers,
    read,
    createThread,
    send,
    edit,
    presets,
    names,
    rename,
    agents: () => agents!,
    open,
    controls: () => controls!,
    settle: () => host.settle(),
    show: async (next: string) => {
      threadId = next;
      host.render();
      await host.settle();
    },
    unmount: () => host.unmount(),
  };
}

beforeEach(() => {
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    localStorage: { getItem: () => null, setItem: () => undefined },
  });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the words of a refusal over the read after it, until the next message goes", async () => {
  const chat = mount("A");
  await chat.settle();
  chat.send.mockRejectedValueOnce(
    refused(400, "invalid_request", "message is longer than 32000 characters"),
  );
  const reads = chat.read.mock.calls.length;
  expect(await chat.controls().send("long")).toBe(false);
  await chat.settle();
  expect(chat.read.mock.calls.length).toBeGreaterThan(reads);
  expect(chat.controls().problem).toBe("message is longer than 32000 characters");
  expect(await chat.controls().send("short")).toBe(true);
  await chat.settle();
  expect(chat.controls().problem).toBeUndefined();
  chat.unmount();
});

it("does so for an edit, and forgets it in another conversation", async () => {
  const chat = mount("A");
  await chat.settle();
  chat.edit.mockRejectedValueOnce(refused(500, "internal", "the store is full"));
  expect(await chat.controls().edit("turn_1", "again")).toBe(false);
  await chat.settle();
  expect(chat.controls().problem).toBe("the store is full");
  await chat.show("B");
  expect(chat.controls().problem).toBeUndefined();
  chat.unmount();
});

it.each([
  ["an open chat", "A"],
  ["a new one", undefined],
])("says in %s that omega dev isn't answering, until it does", async (_what, thread) => {
  const chat = mount(thread);
  await chat.settle();
  const gone = new TypeError("Failed to fetch");
  for (const call of [chat.answers, chat.read, chat.createThread, chat.send])
    call.mockRejectedValue(gone);
  expect(await chat.controls().send("Where is order 7?")).toBe(false);
  await chat.settle();
  const words = "omega dev isn't answering. Your text is kept: send it again when it is back.";
  expect(chat.controls().problem).toBe(words);
  expect((await chat.connection.probe()).kind).toBe("unreachable");
  await chat.settle();
  expect(chat.controls().problem).toBe(words);
  chat.answers.mockResolvedValue(info);
  chat.read.mockImplementation(async (id) => viewOf(id));
  expect((await chat.connection.probe()).kind).toBe("ready");
  await chat.settle();
  expect(chat.controls().problem).toBeUndefined();
  chat.unmount();
});

it("does not keep that another answer is being written, which the read shows", async () => {
  const chat = mount("A");
  await chat.settle();
  chat.send.mockRejectedValueOnce(refused(409, "thread_busy", "busy"));
  await chat.controls().send("one");
  await chat.settle();
  expect(chat.controls().problem).not.toBe(BUSY_COPY);
  chat.unmount();
});

it("sends the next try of a first message into the conversation made for it", async () => {
  const chat = mount(undefined);
  await chat.settle();
  chat.send
    .mockRejectedValueOnce(refused(400, "invalid_request", "no"))
    .mockRejectedValueOnce(refused(400, "invalid_request", "no"));
  await chat.controls().send("one");
  await chat.settle();
  await chat.controls().send("two");
  await chat.settle();
  expect(await chat.controls().send("three")).toBe(true);
  await chat.settle();
  expect(chat.createThread).toHaveBeenCalledTimes(1);
  expect(chat.send.mock.calls.map(([thread]) => thread)).toEqual(["new_1", "new_1", "new_1"]);
  expect(chat.open).toHaveBeenCalledWith("new_1", "run_next");
  // The one after a sent message starts anew, and so does one whose conversation was deleted.
  chat.send.mockRejectedValueOnce(refused(404, "not_found", "gone"));
  await chat.controls().send("four");
  await chat.settle();
  await chat.controls().send("five");
  expect(chat.createThread).toHaveBeenCalledTimes(3);
  chat.unmount();
});

it("names a saved agent that was deleted meanwhile, and shows what goes next", async () => {
  const chat = mount("A");
  await chat.settle();
  expect(chat.agents().chosen?.name).toBe("Weekend desk");
  chat.presets.mockResolvedValue({
    entryId: "e",
    defaultPresetId: null,
    options: { agents: [] },
    presets: [],
  } as never);
  chat.send.mockRejectedValueOnce(
    new StudioClientError(404, "preset_not_found" as never, 'No preset has the id "desk"', {
      presetId: "desk",
    }),
  );
  expect(await chat.controls().send("Can I send back R-2004?")).toBe(false);
  await chat.settle();
  expect(chat.controls().problem).toBe(
    "Weekend desk was deleted. Choose another agent, or send again with the one shown.",
  );
  expect(chat.agents().chosen).toBeNull();
  expect(await chat.controls().send("Can I send back R-2004?")).toBe(true);
  await chat.settle();
  expect(chat.controls().problem).toBeUndefined();
  chat.unmount();
});

it("goes by its first message, unless someone named it", async () => {
  const fresh = mount(undefined);
  await fresh.settle();
  await fresh.controls().send("Which orders are over 50 euros?");
  await fresh.settle();
  expect(fresh.createThread).toHaveBeenCalledWith({
    entryId: "e",
    name: "Which orders are over 50 euros?",
  });
  expect(fresh.rename).not.toHaveBeenCalled();
  fresh.unmount();
  for (const [name, renamed] of [
    ["Chat 3", true],
    ["Refunds", false],
  ] as const) {
    const chat = mount("A");
    chat.names.set("A", name);
    await chat.settle();
    await chat.controls().send("Are dogs allowed?");
    await chat.settle();
    expect(chat.rename.mock.calls).toEqual(renamed ? [["A", { name: "Are dogs allowed?" }]] : []);
    chat.unmount();
  }
});

it.each([
  ["is named by the message that went", undefined, [["new_1", { name: "two" }]]],
  ["keeps the name someone gave it meanwhile", "Refunds", []],
])("a chat made for a refused first message %s", async (_what, given, renamed) => {
  for (const reopened of [false, true]) {
    const chat = mount(undefined);
    await chat.settle();
    chat.send.mockRejectedValueOnce(refused(400, "invalid_request", "no"));
    expect(await chat.controls().send("one")).toBe(false);
    await chat.settle();
    if (given !== undefined) chat.names.set("new_1", given);
    if (reopened) await chat.show("new_1");
    expect(await chat.controls().send("two")).toBe(true);
    await chat.settle();
    expect(chat.send.mock.calls.at(-1)![0]).toBe("new_1");
    expect(chat.rename.mock.calls).toEqual(renamed);
    chat.unmount();
  }
});

it.each([
  ["Refunds", []],
  ["one", []],
  ["Chat 3", [["A", { name: "Are dogs allowed?" }]]],
])(
  "after a refused first message, another empty chat called %s goes by the same rule",
  async (name, renamed) => {
    const chat = mount(undefined);
    await chat.settle();
    chat.send.mockRejectedValueOnce(refused(400, "invalid_request", "no"));
    expect(await chat.controls().send("one")).toBe(false);
    await chat.settle();
    chat.names.set("A", name);
    await chat.show("A");
    expect(await chat.controls().send("Are dogs allowed?")).toBe(true);
    await chat.settle();
    expect(chat.send.mock.calls.at(-1)![0]).toBe("A");
    expect(chat.rename.mock.calls).toEqual(renamed);
    chat.unmount();
  },
);
