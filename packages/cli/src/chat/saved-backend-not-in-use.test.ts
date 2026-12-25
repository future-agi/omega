/**
 * A saved backend that is gone, misspelt, or a project's provider that waits for the person's yes: nothing is sent, also
 * when the saved model starts with the id of another provider, and each command says what is missing and what repairs it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatUnknownBackendText } from "../chat-command/unknown-backend-refusal.js";
import { main as cliMain } from "../cli-main.js";
import { resetModelRegistryCache } from "../connect/model-registry-overlay.js";
import { collectDoctorChecks } from "../doctor/doctor-command.js";
import { resolveSocietyModel } from "../society-run-command.js";
import {
  cleanSessionSaveFixtures,
  runLineChat,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

// The first test loads the whole chat, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

let workspace: string;
let asked: string[];
let cwd: string;

const provider = (host: string, auth: Record<string, unknown>) => ({
  baseUrl: `https://${host}.test/v1`,
  auth,
  defaultModel: "large",
});

beforeEach(() => {
  workspace = sessionWorkspace();
  const home = process.env.OMEGA_HOME!;
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  writeFileSync(
    path.join(home, "models.json"),
    JSON.stringify({
      version: 1,
      providers: {
        gemma: provider("gemma", { none: true }),
        keyed: provider("keyed", { env: "KEYED_KEY" }),
        local: provider("local", { none: true }),
        claude: provider("claude", { env: "KEYED_KEY" }),
      },
      models: [{ id: "large", provider: "gemma" }],
    }),
  );
  // A project's provider that asks for a key waits for the person, whatever the folder's trust.
  writeFileSync(
    path.join(workspace, ".omega", "models.json"),
    JSON.stringify({
      version: 1,
      providers: { proj: provider("proj", { env: "PROJ_KEY" }) },
      models: [{ id: "large", provider: "proj" }],
    }),
  );
  resetModelRegistryCache();
  vi.stubEnv("PROJ_KEY", "placeholder");
  vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
  asked = [];
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    asked.push(new URL(url instanceof Request ? url.url : String(url)).host);
    return new Response("{}", { status: 400 });
  });
  cwd = process.cwd();
  process.chdir(workspace);
});

afterEach(async () => {
  process.chdir(cwd);
  process.exitCode = undefined;
  vi.restoreAllMocks();
  await cleanSessionSaveFixtures();
  vi.unstubAllGlobals();
  resetModelRegistryCache();
});

const save = (backend: string, model: string) =>
  writeFileSync(
    path.join(workspace, ".omega", "chat.config.json"),
    JSON.stringify({ backend, model }),
  );

const TRUST = "omega permissions trust-directory trusted";
const CASES = [
  ["removed", "gone-box", /"gone-box" \(the backend saved in \.omega\/chat\.config\.json\)/u],
  [
    "misspelt",
    "gemmma",
    /"gemmma" \(the backend saved in \.omega\/chat\.config\.json\).*Closest: gemma/u,
  ],
  ["waiting", "proj", /provider proj is not in use: .*omega permissions trust-directory trusted/u],
] as const;

describe.each(CASES)("a saved backend that is %s", (_kind, backend, missing) => {
  it.each(["gemma:7b", "gemma/7b", "large"])(
    "omega chat with %s starts nothing and exits 2",
    async (model) => {
      save(backend, model);
      const text = chatUnknownBackendText([], { env: process.env, workspace, isTty: false });
      expect(text).toMatch(missing);
      expect(text?.trimEnd()).not.toContain("\n");
      expect(await runLineChat(workspace, undefined, ["hey", "/exit"])).toEqual({
        code: 2,
        out: text,
      });
      for (const more of [[], ["--json"]]) {
        const { code, out } = await runLineChat(workspace, undefined, [], ["hey", ...more]);
        expect(code, more.join()).toBe(2);
        if (backend === "proj") expect(out).toContain("provider proj is not in use");
        if (backend === "proj" && more.length > 0) expect(out).toContain('"backend":"proj"');
      }
      expect(asked).toEqual([]);
    },
  );

  it("omega society run and omega runs search --ai say what repairs it, in one line", async () => {
    save(backend, "gemma:7b");
    const society = await resolveSocietyModel(undefined, process.env, workspace);
    expect(society).toMatchObject({ ok: false, message: expect.stringMatching(missing) });
    let text = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      text += String(chunk);
      return true;
    });
    await cliMain(["runs", "search", "failed", "--ai"]);
    expect(process.exitCode).toBe(2);
    expect(text).toMatch(missing);
    expect(text).toContain(backend === "proj" ? TRUST : "omega setup");
    expect(text.trimEnd()).not.toContain("\n");
    expect(asked).toEqual([]);
  });

  it("omega doctor does not call it ok", () => {
    save(backend, "gemma:7b");
    const { results } = collectDoctorChecks(process.env, workspace);
    for (const id of ["chat-backend", "backend-vendor"])
      expect(
        results.find((result) => result.id === id),
        id,
      ).toMatchObject({
        status: "warn",
        fixCommand: backend === "proj" ? TRUST : "omega setup",
      });
  });
});

it("omega doctor calls a provider the person added ok, as omega chat starts on it", () => {
  save("gemma", "gemma/7b");
  const { results } = collectDoctorChecks(process.env, workspace);
  for (const id of ["chat-backend", "backend-vendor"])
    expect(
      results.find((result) => result.id === id),
      id,
    ).toMatchObject({ status: "ok" });
});

it.each([
  ["local", "echo"],
  ["claude", "anthropic"],
])(
  "omega doctor says that a saved %s starts %s, not the provider added with that id",
  (id, own) => {
    save(id, "large");
    const { results } = collectDoctorChecks(process.env, workspace);
    const vendor = results.find((result) => result.id === "backend-vendor");
    expect(vendor).toMatchObject({ status: "warn" });
    expect(vendor?.measured).toContain(`also a name of Omega's own backend ${own}`);
    // The provider's own key plays no part in that chat.
    expect(JSON.stringify(results)).not.toContain("its key is not set");
  },
);

it("omega doctor does not call a provider ok whose key is not set", () => {
  save("keyed", "large");
  const chat = () =>
    collectDoctorChecks(process.env, workspace).results.filter(({ id }) =>
      ["chat-backend", "backend-vendor"].includes(id),
    );
  expect(chat().map(({ status }) => status)).toEqual(["warn", "warn"]);
  expect(chat()[0]?.measured).toContain("its key is not set");
  vi.stubEnv("KEYED_KEY", "placeholder");
  expect(chat().map(({ status }) => status)).toEqual(["ok", "ok"]);
});

it("at a terminal a chat on a waiting provider opens, where the person can answer", () => {
  save("proj", "large");
  expect(chatUnknownBackendText([], { env: process.env, workspace, isTty: true })).toBeUndefined();
});
