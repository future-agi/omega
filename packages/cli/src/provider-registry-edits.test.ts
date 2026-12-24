import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addedProviderChoices } from "./chat/added-provider-model.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { tryRunFastChatTui } from "./chat/tui/fast-boot.js";
import { chatLaunchNotes } from "./chat-command/launch-notes.js";
import { shadowedProviderInUse } from "./connect/custom-provider-name.js";
import { resetModelRegistryCache } from "./connect/model-registry-overlay.js";
import { modelsRegistryCommand, providersRegistryCommand } from "./models-registry-command.js";
import { OmegaProviderStore } from "./providers/provider-store.js";

const OWN_URL = "http://127.0.0.1:18961/v1";
const PROJECT_URL = "http://127.0.0.1:18962/v1";

let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;
let store: OmegaProviderStore;
let asked: string[];
/** What each base URL lists; a number is an HTTP status. */
let servers: Record<string, readonly string[] | number>;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-registry-edits-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  env = { OMEGA_HOME: home, PATH: process.env.PATH ?? "" };
  store = new OmegaProviderStore({ env });
  asked = [];
  servers = { [OWN_URL]: ["own-model"], [PROJECT_URL]: ["project-model"] };
  resetModelRegistryCache();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  resetModelRegistryCache();
});

const fetchImpl = (async (url: string) => {
  asked.push(url);
  const answer = servers[url.replace(/\/models$/, "")];
  if (answer === undefined) throw new TypeError("fetch failed");
  if (typeof answer === "number") return new Response("{}", { status: answer });
  return new Response(JSON.stringify({ data: answer.map((id) => ({ id })) }), { status: 200 });
}) as typeof fetch;

async function run(args: readonly string[], extra: Record<string, unknown> = {}) {
  let out = "";
  let err = "";
  const command = args[0] === "validate" ? modelsRegistryCommand : providersRegistryCommand;
  const code = await command(args, {
    stdout: { write: (chunk: string) => (out += chunk) },
    stderr: { write: (chunk: string) => (err += chunk) },
    env,
    cwd: project,
    store,
    fetch: fetchImpl,
    ...extra,
  });
  return { code, out, err };
}

const add = (id: string, flags: readonly string[] = [], url = OWN_URL, extra = {}) =>
  run(["add", "--openai-compatible", url, "--id", id, ...flags], extra);
const ownPath = () => path.join(home, "models.json");
const projectPath = () => path.join(project, ".omega", "models.json");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
const inProject = (entry: object) =>
  writeFileSync(projectPath(), JSON.stringify({ providers: { acme: entry } }));

describe("the model chat starts on after a discover", () => {
  it("is the first chat model listed, and the receipt names it with the command that changes it", async () => {
    servers[OWN_URL] = ["text-embedding-3-small", "tts-1", "zeta-chat", "alpha-chat"];
    await add("acme");
    const { code, out } = await run(["discover", "acme"]);
    expect(code).toBe(0);
    expect(read(ownPath()).providers.acme.defaultModel).toBe("zeta-chat");
    expect(out).toContain(
      "  Default model: zeta-chat (picked from the list; change it: omega providers discover acme --default-model <id>)\n",
    );
    const json = JSON.parse((await run(["discover", "acme", "--json"])).out) as Record<string, any>;
    expect(json.modelRegistry.defaultModel).toBe("zeta-chat");
  });

  it("is the first listed when none can chat, as before, and one already set is kept", async () => {
    servers[OWN_URL] = ["tts-1", "whisper-1"];
    await add("voices");
    await run(["discover", "voices"]);
    expect(read(ownPath()).providers.voices.defaultModel).toBe("tts-1");
    servers[OWN_URL] = ["other", "mine"];
    await add("kept", ["--default-model", "mine"]);
    await run(["discover", "kept"]);
    expect(read(ownPath()).providers.kept.defaultModel).toBe("mine");
  });

  it("is the one --default-model names, also one the server does not list", async () => {
    servers[OWN_URL] = ["one", "two"];
    await add("acme");
    await run(["discover", "acme", "--default-model", "two"]);
    expect(read(ownPath()).providers.acme.defaultModel).toBe("two");
    const { out } = await run(["discover", "acme", "--default-model", "three"]);
    expect(out).toContain("  Default model: three, which this server does not list (change it: ");
  });
});

describe("omega providers discover --project and --global", () => {
  const ownEntry = async () => {
    await add("acme");
    inProject({ baseUrl: PROJECT_URL });
    resetModelRegistryCache();
  };

  it("asks your own entry with --global where the project's entry has the same id", async () => {
    await ownEntry();
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "registry-edits",
      env,
    });
    const { code, err } = await run(["discover", "acme", "--global"]);
    expect({ code, err, asked }).toEqual({ code: 0, err: "", asked: [`${OWN_URL}/models`] });
    expect(read(ownPath()).models.map((model: { id: string }) => model.id)).toEqual(["own-model"]);
  });

  it("asks the entry chat uses, as before, when the one named cannot be used, and says so", async () => {
    await ownEntry();
    const untrusted = await run(["discover", "acme", "--project"]);
    expect(untrusted.code).toBe(0);
    expect(asked).toEqual([`${OWN_URL}/models`]);
    expect(untrusted.err).toContain(
      "--project was left out: the entry is defined in this project's",
    );
    expect(untrusted.err).toContain("not trusted");

    rmSync(projectPath());
    resetModelRegistryCache();
    const missing = await run(["discover", "acme", "--project"]);
    expect(missing.code).toBe(0);
    expect(missing.err).toContain(`--project was left out: acme is not in ${projectPath()}`);
  });
});

describe("omega providers add", () => {
  it("says that the provider is saved when its server cannot be asked, and how to go on", async () => {
    servers[OWN_URL] = 401;
    const { code, err } = await add("acme", ["--discover"]);
    expect(code).toBe(1);
    expect(read(ownPath()).providers.acme.baseUrl).toBe(OWN_URL);
    expect(err).toContain(
      `acme is saved in ${ownPath()}. Once its server answers, list its models with: omega providers discover acme`,
    );
  });

  it("names the version when an address without one answers 404", async () => {
    servers["http://127.0.0.1:18961"] = 404;
    servers[OWN_URL] = 404;
    const bare = await add("bare", ["--discover"], "http://127.0.0.1:18961");
    expect(bare.err).toContain("need the version in the address: http://127.0.0.1:18961/v1");
    expect((await add("full", ["--discover"])).err).not.toContain("need the version");
  });

  it("refuses a text no request can carry as a key, without printing it, and takes any other", async () => {
    const withKey = (key: string, id: string) =>
      add(id, ["--key-stdin"], OWN_URL, { readStdin: async () => key });
    for (const text of ["fake-first\nfake-second", "fake-\u4e00"]) {
      const { code, err } = await withKey(text, "acme");
      expect(code).toBe(2);
      expect(err).toContain("is not one API key");
      expect(err).not.toContain("fake-");
    }
    expect((await store.list()).accounts).toEqual([]);
    expect((await withKey("fake key with spaces\n", "acme")).code).toBe(0);
  });
});

describe("omega providers remove", () => {
  it("removes the entry it removed before, and names the other file that lists the id", async () => {
    await add("acme");
    inProject({ baseUrl: PROJECT_URL });
    resetModelRegistryCache();
    const { code, err } = await run(["remove", "acme"]);
    expect(code).toBe(0);
    expect(read(ownPath()).providers?.acme).toBeUndefined();
    expect(read(projectPath()).providers.acme.baseUrl).toBe(PROJECT_URL);
    expect(err).toContain(
      `acme is also in ${projectPath()}, which was not changed (omega providers remove acme --project).`,
    );
  });
});

describe("a provider with another name of a built-in backend", () => {
  const NOTE = '"claude" is also a name of the built-in anthropic, and chat uses that one';

  it("is saved as before, with a note where it is added and checked", async () => {
    const added = await add("claude", ["--default-model", "m1"]);
    expect(added.code).toBe(0);
    expect(added.err).toContain(`${NOTE}, not your provider in ${ownPath()}.`);
    const checked = await run(["validate"]);
    expect(checked.code).toBe(0);
    expect(checked.out).toContain(NOTE);
    expect((await add("acme", ["--default-model", "m1"])).err).toBe("");
  });

  it("gets a line at a chat start that names it, which the fast first screen leaves to chatCommand", async () => {
    await add("claude", ["--default-model", "m1"]);
    const starts = [
      ["--backend", "claude"],
      ["--model", "claude:m1"],
      ["--model", "claude/m1"],
    ];
    for (const args of starts) {
      const notes = await chatLaunchNotes(args, env);
      expect(notes, args.join(" ")).toHaveLength(1);
      expect(notes[0], args.join(" ")).toContain(`omega chat: ${NOTE}`);
      const boot = { env, stdinIsTty: true, renderBoot: async () => 0 };
      expect(await tryRunFastChatTui(args, boot), args.join(" ")).toBe(false);
    }
    expect(shadowedProviderInUse("claude/m1", env)).toContain(NOTE);
    for (const args of [
      ["--backend", "anthropic"],
      ["--backend", "acme"],
      ["--help", "--backend", "claude"],
      [],
    ])
      expect(await chatLaunchNotes(args, env), args.join(" ")).toEqual([]);
  });

  it("is not offered for a model without a backend, since chat would use the built-in one", async () => {
    await add("claude", ["--default-model", "m1"]);
    expect(addedProviderChoices("m1", env)).toBeUndefined();
    await add("acme", ["--default-model", "m1"]);
    expect(addedProviderChoices("other", env)?.ids).toEqual(["acme"]);
  });

  it("says nothing when no such provider was added", async () => {
    expect(await chatLaunchNotes(["--backend", "claude"], env)).toEqual([]);
  });
});
