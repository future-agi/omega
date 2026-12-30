/** A reply that a crash cuts off goes on behind its last part: two real processes, one home, one platform. */
import { type ChildProcess, fork } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** One process of the bot: it begins the message, answers with its own words, and says when the delivery is over. */
const bot = `
const [home, port, words] = process.argv.slice(2);
const { createFsGatewayDedupeStore } = await import("./fs-stores.js");
const { createGatewayRunner } = await import("./runner.js");
const { deliverStreaming } = await import("./delivery.js");
const runner = createGatewayRunner({
  brain: { queuesTurns: words.startsWith("+"), runTurn: async ({ onProgress, onStart }) => {
    if (onStart?.() === false) return ""; // as the brain of omega gateway does
    process.send({ ran: words });
    if (words.startsWith("~")) { onProgress?.("so far"); await new Promise((done) => setTimeout(done, 100)); }
    return ["one", "two", "three"].map((part) => (words + " " + part).padEnd(200, ".")).join("\\n");
  } },
  authorize: () => true,
  dedupeStore: createFsGatewayDedupeStore({ OMEGA_HOME: home }),
});
const call = async (body) => {
  const response = await fetch("http://127.0.0.1:" + port, { method: "POST", body: JSON.stringify(body) });
  return await response.json();
};
const adapter = {
  platform: "demo", maxMessageLength: 250, ...(words.startsWith("~") ? { edit: (_chat, id, text) => call({ edit: id, text }) } : {}),
  send: (_chat, text) => call({ text }),
};
const event = { source: { platform: "demo", chatId: "c", userId: "u", chatType: "dm" }, text: "hi", messageId: "m1" };
const held = { handle: (one, opts) => runner.handle(one, { ...opts, confirms: true }) };
const result = await deliverStreaming({ adapter, runner: held, event });
if (result.delivered !== false && result.running !== true) runner.finish(event);
process.send({ over: { status: result.status, delivered: result.delivered } }, () => process.exit(0));
`;

let home: string;
let server: Server;
let children: ChildProcess[];
/** What the platform took, in order; and where it goes silent: after taking the message with this text, it never answers. */
let taken: string[];
let silentAt: string | undefined;
let onSilence: () => void;

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-reply-restart-"));
  const code = path.join(home, "runtime");
  mkdirSync(path.join(code, "format"), { recursive: true });
  writeFileSync(path.join(code, "package.json"), '{"type":"module"}');
  const here = path.dirname(new URL(import.meta.url).pathname);
  for (const folder of ["", "format"])
    for (const name of readdirSync(path.join(here, folder)).filter((one) =>
      /(?<!\.test|\.d)\.ts$/u.test(one),
    ))
      writeFileSync(
        path.join(code, folder, name.replace(/\.ts$/u, ".js")),
        transpileModule(readFileSync(path.join(here, folder, name), "utf8"), {
          compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
        }).outputText,
      );
  writeFileSync(path.join(code, "bot.mjs"), bot);
  [children, taken, silentAt, onSilence] = [[], [], undefined, () => undefined];
  let id = 0;
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (piece: Buffer) => (body += piece.toString()));
    request.on("end", () => {
      const { text, edit } = JSON.parse(body) as { text: string; edit?: string };
      taken.push(`${edit === undefined ? "" : "edit "}${text.replace(/\.+$/u, "")}`);
      if (silentAt !== undefined && text.startsWith(silentAt)) return onSilence();
      response.end(JSON.stringify({ success: true, messageId: edit ?? String((id += 1)) }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(home, { recursive: true, force: true });
});

function start(words: string) {
  const child = fork(
    path.join(home, "runtime", "bot.mjs"),
    [home, String((server.address() as AddressInfo).port), words],
    { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  children.push(child);
  const said: Record<string, unknown>[] = [];
  let trouble = "";
  child.stderr?.on("data", (piece: Buffer) => (trouble += piece.toString()));
  child.on("message", (message) => said.push(message as Record<string, unknown>));
  return {
    child,
    said,
    ended: new Promise<void>((done, fail) =>
      child.once("exit", (code, signal) =>
        code === 0 || signal === "SIGKILL" ? done() : fail(new Error(trouble)),
      ),
    ),
  };
}
/** Runs a first process until the platform has taken the message with `text`, and kills it before the answer. */
async function killAt(text: string, words = "first"): Promise<void> {
  silentAt = text;
  const reached = new Promise<void>((done) => (onSilence = done));
  const { child, ended } = start(words);
  await reached;
  child.kill("SIGKILL");
  await ended;
  silentAt = undefined;
}
const kept = () =>
  JSON.parse(readFileSync(path.join(home, "gateway-replies.json"), "utf8")) as { rows: unknown[] };

describe("a reply that a crash cut off", () => {
  it("goes on with the parts that are left, in the words of the first answer", async () => {
    await killAt("first two");
    expect(taken).toEqual(["first one", "first two"]);
    const { said, ended } = start("second");
    await ended;
    expect(taken.slice(2)).toEqual([
      "first three",
      expect.stringMatching(/^⚠️ Part 2 of 3 of my answer may not have arrived.*not sent again/u),
    ]);
    expect(said).toEqual([{ over: { status: "ok", delivered: true } }]); // no second turn
    expect(kept().rows).toEqual([]);
  }, 30_000);

  it("goes on in the same way with a brain that keeps its own queue, as omega gateway has", async () => {
    await killAt("+first two", "+first");
    const { said, ended } = start("+second");
    await ended;
    expect(taken.slice(2)).toEqual(["+first three", expect.stringMatching(/^⚠️ Part 2 of 3/u)]);
    expect(said).toEqual([{ over: { status: "ok", delivered: true } }]);
  }, 30_000);

  it("is over once delivered: a third process sends nothing", async () => {
    await killAt("first one");
    await start("second").ended;
    const before = [...taken];
    expect(before.filter((text) => text === "first one")).toHaveLength(1);
    const { said, ended } = start("third");
    await ended;
    expect(taken).toEqual(before);
    expect(said).toEqual([{ over: { status: "duplicate" } }]);
  }, 30_000);

  it("takes the place of the message that showed it while it was written", async () => {
    await killAt("~first one", "~first");
    expect(taken).toEqual(["so far", "edit ~first one"]);
    await start("~second").ended;
    // The same edit twice is one edit, so it is made again instead of being told as missing.
    expect(taken.slice(2)).toEqual(["edit ~first one", "~first two", "~first three"]);
  }, 30_000);

  it("stands on disk for its owner only", async () => {
    await killAt("first two");
    expect(statSync(path.join(home, "gateway-replies.json")).mode & 0o777).toBe(0o600);
    expect(kept().rows).toHaveLength(1);
  }, 30_000);
});
