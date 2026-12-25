import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createTrajectDbBridge,
  defaultTrajectDbStorePath,
  readLocalTrajectories,
  type TrajectDbBridge,
  type TrajectDbRemoteTransport,
} from "./trajectdb-bridge.js";

const QUESTION = "print the list of ropes for my boat";
const ONE = "chat-11111111-2222-4333-8444-555555555555";
const OTHER = "chat-99999999-2222-4333-8444-555555555555";
let root: string;
let file: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-deleted-turns-"));
  file = path.join(root, "trajectories.jsonl");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const environment = () => ({ HOME: root, OMEGA_HOME: path.join(root, "home") });
function chat(
  options: {
    readonly folder?: string;
    readonly userId?: string;
    readonly storePath?: string;
    readonly url?: string;
    readonly transport?: TrajectDbRemoteTransport;
  } = {},
): TrajectDbBridge {
  const { folder = "project", ...rest } = options;
  return createTrajectDbBridge({
    workspaceRoot: path.join(root, folder),
    env: environment(),
    storePath: file,
    autoDetect: false,
    ...rest,
  });
}
const turn = (bridge: TrajectDbBridge, sessionId: string, name: string, folder = "project") =>
  bridge.recordTurn({
    workspace: path.join(root, folder),
    goal: `${QUESTION} ${name}`,
    model: "fixture",
    toolsUsed: ["shell"],
    status: "completed",
    sessionId,
  });
/** The names of the turns that a new question brings back, and those in the text for the model. */
async function recalled(bridge: TrajectDbBridge): Promise<string[]> {
  const { hits, hint } = await bridge.recallForPrompt(QUESTION);
  const names = hits.map(({ record }) => record.goal.replace(QUESTION, "").trim()).sort();
  for (const name of names) expect(hint).toContain(name);
  return names;
}

describe("the past turns of a deleted chat", () => {
  it("are not recalled, also by a chat that runs already; those of others and later ones are", async () => {
    const one = chat();
    const running = chat();
    await turn(one, ONE, "Marigold");
    await turn(one, OTHER, "Tulip");
    expect(await recalled(running)).toEqual(["Marigold", "Tulip"]);
    one.markChatDeleted!(ONE);
    expect(await recalled(one)).toEqual(["Tulip"]);
    expect(await recalled(running)).toEqual(["Tulip"]);
    expect(await recalled(chat())).toEqual(["Tulip"]);
    await turn(one, ONE, "Rose");
    expect(await recalled(running)).toEqual(["Rose", "Tulip"]);
    one.markChatDeleted!(ONE);
    expect(await recalled(running)).toEqual(["Tulip"]);
  });

  it("stay in the file, where /trajectdb shows them, and the line is no record", async () => {
    const one = chat();
    await turn(one, ONE, "Marigold");
    one.markChatDeleted!(ONE);
    expect(readLocalTrajectories(file)).toHaveLength(1);
    expect(await one.search(QUESTION)).toHaveLength(1);
    const line = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
    expect(Object.keys(line)).toEqual(["deletedChat"]);
    expect(JSON.stringify(line)).not.toContain("Marigold");
  });

  it("are left out also when a server still has them", async () => {
    const sent: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => true,
      ingest: async (_url, record) => void sent.push(record.goal),
      searchHybrid: async () =>
        readLocalTrajectories(file).map(({ id, goal }) => ({
          ...{ trace_id: id, preview: goal, rrf_score: 0.5 },
        })) as unknown as Awaited<ReturnType<TrajectDbRemoteTransport["searchHybrid"]>>,
    };
    const one = chat({ url: "http://127.0.0.1:1", transport });
    await one.probeAndConnect();
    await turn(one, ONE, "Marigold");
    await turn(one, OTHER, "Tulip");
    expect(sent).toHaveLength(2);
    expect(await recalled(one)).toEqual(["Marigold", "Tulip"]);
    one.markChatDeleted!(ONE);
    expect(await recalled(one)).toEqual(["Tulip"]);
  });

  it("are told by folder and user when a person chose the name of the chat", async () => {
    const ada = () => chat({ userId: "ada" });
    await turn(chat(), "main", "Marigold");
    await turn(chat({ folder: "elsewhere" }), "main", "Tulip", "elsewhere");
    await turn(ada(), "main", "Rose");
    expect(await recalled(chat())).toEqual(["Marigold", "Tulip"]);
    expect(await recalled(ada())).toEqual(["Rose"]);
    chat().markChatDeleted!("main");
    expect(await recalled(chat())).toEqual(["Tulip"]);
    expect(await recalled(ada())).toEqual(["Rose"]);
    await turn(chat(), "main", "Violet");
    ada().markChatDeleted!("main");
    expect(await recalled(ada())).toEqual([]);
    expect(await recalled(chat())).toEqual(["Tulip", "Violet"]);
  });

  it("are told by the user also when the name is of one chat only", async () => {
    const ada = () => chat({ userId: "ada" });
    await turn(chat(), ONE, "Marigold");
    await turn(ada(), ONE, "Rose");
    chat().markChatDeleted!(ONE);
    expect(await recalled(chat())).toEqual([]);
    expect(await recalled(ada())).toEqual(["Rose"]);
    await turn(chat(), ONE, "Violet");
    ada().markChatDeleted!(ONE);
    expect(await recalled(ada())).toEqual([]);
    expect(await recalled(chat())).toEqual(["Violet"]);
  });

  it("are not copied into the file that a chat with a memory of its own begins", async () => {
    const standard = defaultTrajectDbStorePath(environment());
    const one = chat({ storePath: standard });
    await turn(one, ONE, "Marigold");
    await turn(one, OTHER, "Tulip");
    one.markChatDeleted!(ONE);
    await turn(one, ONE, "Rose");
    const moved = chat({ storePath: path.join(root, "own", "trajectories.jsonl") });
    expect(await recalled(moved)).toEqual(["Rose", "Tulip"]);
    expect(readFileSync(moved.storePath, "utf8")).not.toContain("Marigold");
    expect(readFileSync(standard, "utf8")).toContain("Marigold");
  });

  it("are marked in every file that has them, also when the chat went on with a file of its own", async () => {
    const standard = defaultTrajectDbStorePath(environment());
    const own = path.join(root, "own", "trajectories.jsonl");
    await turn(chat({ storePath: standard }), ONE, "Marigold");
    const moved = chat({ storePath: own });
    await turn(moved, ONE, "Rose");
    expect(await recalled(moved)).toEqual(["Marigold", "Rose"]);
    moved.markChatDeleted!(ONE);
    expect(await recalled(moved)).toEqual([]);
    expect(await recalled(chat({ storePath: standard }))).toEqual([]);
  });

  it("are marked behind half a line that a stopped process left, and only when there are some", async () => {
    const one = chat();
    one.markChatDeleted!(ONE);
    expect(existsSync(file)).toBe(false);
    await turn(one, OTHER, "Tulip");
    const before = readFileSync(file, "utf8");
    one.markChatDeleted!(ONE);
    expect(readFileSync(file, "utf8")).toBe(before);
    await turn(one, ONE, "Marigold");
    appendFileSync(file, '{"id":"trj-half');
    one.markChatDeleted!(ONE);
    expect(await recalled(one)).toEqual(["Tulip"]);
  });
});
