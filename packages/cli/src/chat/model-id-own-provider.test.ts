/**
 * `omega chat --model <id>` while no provider is named or saved, with providers of the person's own in models.json or
 * providers.json: the real start, up to where the request goes.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { resetModelRegistryCache } from "../connect/model-registry-overlay.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";

const FAKE = ["stand", "in", "key"].join("-");
let root: string;
let home: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-model-id-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  vi.stubEnv("OMEGA_HOME", home);
  resetModelRegistryCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelRegistryCache();
  rmSync(root, { recursive: true, force: true });
});

type Listed = Readonly<Record<string, readonly string[]>>;
const own = (): string => "OWN_KEY";
const FILES = {
  "models.json": (listed: Listed, keyOf: (id: string) => string = own) => ({
    version: 1,
    providers: Object.fromEntries(
      Object.keys(listed).map((id) => [
        id,
        { baseUrl: `https://${id}.test/v1`, auth: { env: keyOf(id) } },
      ]),
    ),
    models: Object.entries(listed).flatMap(([provider, ids]) =>
      ids.map((id) => ({ id, provider })),
    ),
  }),
  "providers.json": (listed: Listed, keyOf: (id: string) => string = own) => ({
    providers: Object.entries(listed).map(([id, models]) => ({
      id,
      label: id,
      kind: "openai-compatible",
      baseUrl: `https://${id}.test/v1`,
      apiKeyEnv: keyOf(id),
      defaultModel: models[0],
      models,
    })),
  }),
};

/** Starts a chat on `model` and sends one message: where it went and what the start said, or the card of the refusal. */
async function start(model: string, more: NodeJS.ProcessEnv = {}, flags: readonly string[] = []) {
  let sent: string | undefined;
  const fetchStub = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent = `${new URL(String(url)).host} ${body.model}`;
    const message = { role: "assistant", content: "ok" };
    return Response.json({ choices: [{ index: 0, finish_reason: "stop", message }] });
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const env = { OMEGA_HOME: home, HOME: root, OWN_KEY: FAKE, ...more };
  const io = { env, workspace: project, fetch: fetchStub, isTty: false };
  const started = await resolveChatStartupRuntime(["--model", model, ...flags], io);
  if (!started.ok) {
    const { summary, fixes } = started.actionable;
    return { summary, card: fixes.map(({ label, text }) => `${label}: ${text}`) };
  }
  await started.runtime.provider.generate({
    agent: { id: "a", name: "a", instructions: "", model: "m" },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
  } as unknown as ModelRequest);
  return { sent, said: started.runtime.payerLine };
}

/** What the line chat prints for a start on `small` and one message, without a full screen. */
async function lineChat(more: NodeJS.ProcessEnv = {}): Promise<string> {
  let printed = "";
  const stdin = (async function* () {
    yield "hello\n";
    yield "/exit\n";
  })();
  await chatCommand(["--no-tui", "--model", "small"], {
    env: { OMEGA_HOME: home, HOME: root, OWN_KEY: FAKE, OMEGA_TELEMETRY: "0", ...more },
    workspace: project,
    isTty: false,
    stdin: stdin as never,
    stdout: { write: (text) => ((printed += text), true) },
  });
  return printed;
}

/** The person said no to the key in this variable, as the question at a start saves it. */
const decline = (variable: string) =>
  writeFileSync(
    path.join(home, "chat-model-choice.json"),
    JSON.stringify({ envKeys: [], refusedEnvKeys: [variable] }),
  );

describe.each(["models.json", "providers.json"] as const)("your own providers in %s", (file) => {
  const save = (listed: Listed, keyOf?: (id: string) => string) => {
    writeFileSync(path.join(home, file), JSON.stringify(FILES[file](listed, keyOf)));
    resetModelRegistryCache();
  };

  it("gets an id that only it lists, also one that is not its default, and the start says so", async () => {
    save({ mine: ["first", "small"] });
    for (const model of ["first", "small"])
      expect(await start(model)).toEqual({
        sent: `mine.test ${model}`,
        said: `mine answers and is paid with the key in OWN_KEY: no other provider set up here lists ${model}. To use another one, start with --backend <provider>.`,
      });
  });

  it("is not chosen when another one lists the id too: both are named and nothing is sent", async () => {
    // `first` is the default of one of them, `small` of none, `other` only of the second.
    save({ mine: ["first", "small"], second: ["other", "first", "small"] });
    for (const model of ["first", "small"])
      expect(await start(model)).toEqual({
        summary: `--model ${model} names no backend, and none is selected`,
        card: [`next: start again with --backend mine --model ${model}`, "listed by: mine, second"],
      });
    expect((await start("SMALL")).card?.at(-1)).toBe("listed by: mine, second");
    expect((await start("other")).sent).toBe("second.test other");
    const fix =
      "  Fix: /exit, then start again with --backend mine --model small\n  Listed by: mine, second\n";
    // Once at the start, and once for the message that was not sent.
    expect((await lineChat()).split(fix)).toHaveLength(3);
  });

  it("is not chosen for an id that OpenAI lists too while a key for it is there", async () => {
    save({ mine: ["gpt-4o"] });
    expect((await start("gpt-4o", { OPENAI_API_KEY: FAKE })).card?.at(-1)).toBe("listed by: mine");
    expect((await start("gpt-4o")).sent).toBe("mine.test gpt-4o");
  });

  it("whose key you said no to is named and not asked, until you name it yourself", async () => {
    save({ mine: ["small", "gpt-4.1"] });
    decline("OWN_KEY");
    for (const model of ["small", "gpt-4.1"])
      expect(await start(model)).toEqual({
        summary: `--model ${model} names no backend, and none is selected`,
        card: [
          `next: start again with --backend mine --model ${model}`,
          "listed by: mine",
          "key: mine uses the key in OWN_KEY, which you said no to before",
        ],
      });
    expect(await lineChat()).toContain(
      "  Listed by: mine\n  Key: mine uses the key in OWN_KEY, which you said no to before\n",
    );
    expect((await start("small", {}, ["--backend", "mine"])).sent).toBe("mine.test small");
  });

  it("does not stand in the way of another one when you said no to its key", async () => {
    save({ mine: ["small"], second: ["small"] }, (id) => (id === "mine" ? "OTHER_KEY" : "OWN_KEY"));
    decline("OTHER_KEY");
    expect((await start("small", { OTHER_KEY: FAKE })).sent).toBe("second.test small");
    // Two more to choose from: the command names one whose key may be used.
    save({ mine: ["small"], second: ["small"], third: ["small"] }, (id) =>
      id === "mine" ? "OTHER_KEY" : "OWN_KEY",
    );
    expect((await start("small", { OTHER_KEY: FAKE })).card).toEqual([
      "next: start again with --backend second --model small",
      "listed by: second, third, mine",
    ]);
  });

  it("without its key is named and not asked", async () => {
    save({ mine: ["small"] });
    expect(await start("small", { OWN_KEY: "" })).toEqual({
      summary: "--model small names no backend, and none is selected",
      card: ["next: start again with --backend mine --model small", "listed by: mine"],
    });
  });
});

it("a key you said no to does not pay in a header of your own provider either", async () => {
  const save = (headers: object) => {
    const mine = { baseUrl: "https://mine.test/v1", auth: { none: true }, headers };
    const models = [{ id: "small", provider: "mine" }];
    const file = { version: 1, providers: { mine }, models };
    writeFileSync(path.join(home, "models.json"), JSON.stringify(file));
    resetModelRegistryCache();
  };
  decline("OWN_KEY");
  save({ "x-api-key": { env: "OWN_KEY" } });
  expect((await start("small")).card?.at(-1)).toBe(
    "key: mine uses the key in OWN_KEY, which you said no to before",
  );
  save({ "x-api-key": { env: "OTHER_KEY" } });
  expect(await start("small", { OTHER_KEY: FAKE })).toEqual({
    sent: "mine.test small",
    said: "mine answers and gets OTHER_KEY in a header: no other provider set up here lists small. To use another one, start with --backend <provider>.",
  });
});

it("a provider whose name has a space is named, and in a command that a shell takes", async () => {
  const listed = { "my proxy": ["small"], other: ["small"] };
  writeFileSync(path.join(home, "providers.json"), JSON.stringify(FILES["providers.json"](listed)));
  expect(await start("small")).toEqual({
    summary: "--model small names no backend, and none is selected",
    card: [
      "next: start again with --backend 'my proxy' --model small",
      "listed by: my proxy, other",
    ],
  });
});
