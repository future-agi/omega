// Two people of one computer can each have a chat with `--user`. What one typed must never reach the other's chat, whatever their
// names look like. Synthetic names and text, temp folders, no network.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createTrajectDbBridge,
  defaultTrajectDbStorePath,
  trajectoryText,
  trajectoryUserId,
  type TrajectDbBridge,
} from "./trajectdb-bridge.js";

const QUESTION = "print the list of ropes for my boat";
const LONG = "team-".repeat(23);
const KEY = ["sk", "proj"].join("-");
const PAIRS = [
  ["ordinary", "dana", "lee"],
  ["alike in the first 119 signs", `${LONG}dept.anna`, `${LONG}dept.bert`],
  ["like a key", `${KEY}-dana1234567890abcdef12`, `${KEY}-lee1234567890abcdef1234`],
] as const;

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-user-names-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const env = () => ({ HOME: root, OMEGA_HOME: path.join(root, "home") });
const chat = (userId: string, more: { storePath?: string; said?: string[] } = {}) =>
  createTrajectDbBridge({
    ...{ workspaceRoot: path.join(root, "project"), env: env(), userId, autoDetect: false },
    ...(more.storePath !== undefined ? { storePath: more.storePath } : {}),
    notice: (line) => more.said?.push(line),
  });
const turn = (bridge: TrajectDbBridge, goal: string) =>
  bridge.recordTurn({
    ...{ workspace: path.join(root, "project"), goal: `${QUESTION} ${goal}`, model: "fixture" },
    ...{ toolsUsed: ["shell"], status: "completed", sessionId: "main" },
  });
const recalled = async (bridge: TrajectDbBridge) =>
  (await bridge.recallForPrompt(QUESTION)).hits.map(({ record }) => record.goal).join();
/** The row that an earlier version saved for this user. */
const earlierRow = (userId: string, goal: string) =>
  `${JSON.stringify({
    ...{ id: `trj-${goal}`, workspace: path.join(root, "project"), goal: `${QUESTION} ${goal}` },
    ...{ model: "fixture", toolsUsed: ["shell"], filesChanged: [], verifyVerdict: "unknown" },
    ...{ status: "completed", lessons: [], tokens: { input: 0, output: 0 }, costUsd: 0 },
    ...{ durationMs: 0, timestamp: "2026-01-02T03:04:05.000Z", sessionId: "main" },
    userId: trajectoryText(userId, "name"),
  })}\n`;

describe.each(PAIRS)("two people with names that are %s", (_kind, first, second) => {
  it.each(["own", "one"])("never get each other's past turns, with %s file", async (files) => {
    const more = files === "one" ? { storePath: path.join(root, "turns.jsonl") } : {};
    await turn(chat(first, more), "Marigold");
    await turn(chat(second, more), "Tulip");
    expect(await recalled(chat(first, more))).toBe(`${QUESTION} Marigold`);
    expect(await recalled(chat(second, more))).toBe(`${QUESTION} Tulip`);
    expect(trajectoryUserId(first)).not.toBe(trajectoryUserId(second));
  });
});

describe.each(PAIRS.slice(1))(
  "turns that an earlier version saved for names %s",
  (_k, first, second) => {
    it.each(["own", "one"])(
      "are recalled for nobody, with %s file, and one line says so",
      async (files) => {
        const shared = path.join(root, "turns.jsonl");
        const earlier = defaultTrajectDbStorePath(env(), trajectoryText(first, "name"));
        const file = files === "one" ? shared : earlier;
        const more = files === "one" ? { storePath: shared } : {};
        mkdirSync(path.dirname(file), { recursive: true });
        appendFileSync(file, earlierRow(first, "Marigold") + earlierRow(second, "Tulip"));
        const before = readFileSync(file, "utf8");
        for (const userId of [first, second]) {
          const said: string[] = [];
          const bridge = chat(userId, { ...more, said });
          expect(await recalled(bridge)).toBe("");
          expect(said).toEqual([
            expect.stringContaining(`2 past turns in ${file} have a shortened`),
          ]);
          await turn(bridge, "Rose");
          const later: string[] = [];
          const next = chat(userId, { ...more, said: later });
          expect(await recalled(next)).toBe(`${QUESTION} Rose`);
          expect(later).toEqual([]);
          expect(next.getStatus().legacyRecoveryNotice).toContain("No chat recalls them");
        }
        expect(readFileSync(file, "utf8").startsWith(before)).toBe(true);
      },
    );
  },
);

it("a user with an ordinary name keeps the turns of earlier versions, and hears nothing", async () => {
  const said: string[] = [];
  const file = defaultTrajectDbStorePath(env(), "dana");
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, earlierRow("dana", "Marigold"));
  expect(await recalled(chat("dana", { said }))).toBe(`${QUESTION} Marigold`);
  expect(said).toEqual([]);
});
