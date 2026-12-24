import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createProfile, setActiveProfile } from "../profiles.js";
import { readChatModelMemory, rememberEnvKey } from "../unnamed-model.js";
import { ChatApp } from "./App.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const made = mkdtempSync(path.join(tmpdir(), "omega-ipn-"));
  folders.push(made);
  return made;
}

const status: TuiStatus = {
  vendor: "openai",
  model: "gpt-4o",
  providerId: "gpt-4o",
  sandbox: false,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: true,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const controller: ChatTuiController = {
  start: async (handlers) => {
    handlers.onStatus({ busy: false, statusLabel: "ready", sessionReady: true });
  },
  submit: () => {},
  interrupt: () => {},
  resolveApproval: () => {},
  selectModel: () => {},
  switchModel: async () => ({
    ok: true,
    vendor: "openai",
    model: "gpt-4o",
    providerId: "gpt-4o",
    liveRebound: true,
  }),
  invalidateCredentials: async () => ({ invalidatedActive: true }),
  stop: () => {},
};

const KEY = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");
const packed = (text: string): string => text.replace(/[\s│┃|]/gu, "");
const settings = (home: string): string => path.join(home, "config.json");
const projectSettings = (project: string): string =>
  path.join(project, ".omega", "chat.config.json");
const defaultIn = (file: string): unknown => JSON.parse(readFileSync(file, "utf8")).backend;
const waits = { timeout: 10_000 };

/** A chat with the saved profile "work" and a key for openai in each of `keys`, after `submit`. */
async function chat(
  submit: string,
  keys: readonly ("base" | "work")[] = ["base", "work"],
  readFrom?: "base" | "work",
  agreed = false,
) {
  const base = folder();
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: base };
  createProfile({ name: "work", env });
  setActiveProfile(env, "work");
  const work = path.join(base, "profiles", "work");
  const homes = { base, work };
  const project = folder();
  mkdirSync(path.join(project, ".omega"));
  for (const file of [settings(base), projectSettings(project)])
    writeFileSync(file, JSON.stringify({ backend: "openai" }), { mode: 0o600 });
  const keyIn = async (home: "base" | "work") =>
    (await new OmegaConnectStore({ dir: homes[home] }).load()).credentials.openai?.secret.reveal();
  for (const home of keys) {
    await new OmegaConnectStore({ dir: homes[home] }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(KEY(home)),
    });
  }
  if (agreed) expect(rememberEnvKey(env, "OPENAI_API_KEY")).toBe(true);
  const inst = render(
    React.createElement(ChatApp, {
      controller: {
        ...controller,
        ...(readFrom === undefined ? {} : { keyHomeInUse: () => homes[readFrom] }),
      },
      initialStatus: status,
      workspaceRoot: project,
      env,
      fullscreen: true,
      initialSubmits: [{ text: submit }],
    }),
  );
  const seen = () => packed(inst.frames.join("\n"));
  const yes = async (question: string) => {
    await vi.waitFor(
      () => expect(packed(inst.lastFrame() ?? "")).toContain(packed(question)),
      waits,
    );
    // The question takes y only once it was on the screen long enough to read, and one that came too early asks again.
    await vi.waitFor(
      () => {
        if (!/Deletedfrom|Signedout|signedoutof/u.test(seen())) inst.stdin.write("y");
        expect(seen()).toMatch(/Deletedfrom|Signedout|signedoutof/u);
      },
      { timeout: 15_000, interval: 500 },
    );
  };
  return { inst, seen, yes, keyIn, project, env, ...homes };
}

// The screen is quick; on a busy machine the first load of what /logout needs is not.
describe("a chat with a profile saved by `omega profiles use`", { timeout: 60_000 }, () => {
  it("names the home of the profile at /login", async () => {
    const { inst, seen, work } = await chat("/login");
    await vi.waitFor(
      () =>
        expect(seen()).toContain(
          packed(`Keys are saved in the home ${work} of the profile "work".`),
        ),
      waits,
    );
    inst.unmount();
  });

  it("deletes the key of the profile at /logout, and says that the other home has one", async () => {
    const { inst, seen, yes, keyIn, base, work } = await chat("/logout openai");
    await yes(`This deletes from the home ${work} of the profile "work".`);
    await vi.waitFor(() => {
      expect(seen()).toContain(packed(`Deleted from the home ${work} of the profile "work".`));
      expect(seen()).toContain(packed(`A key for openai is still saved in the home ${base}`));
    }, waits);
    expect([await keyIn("base"), await keyIn("work")]).toEqual([KEY("base"), undefined]);
    inst.unmount();
  });

  it("leaves the default provider as it is at /logout while the other home still has a key for it", async () => {
    const { inst, seen, yes, keyIn, base, work, project } = await chat("/logout openai");
    await new OmegaConnectStore({ dir: work }).setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(KEY("other")),
    });
    await yes(`This deletes from the home ${work} of the profile "work".`);
    await vi.waitFor(() => expect(seen()).toContain(packed("Signed out")), waits);
    expect(await keyIn("work")).toBeUndefined();
    expect(defaultIn(settings(base))).toBe("openai");
    expect(defaultIn(projectSettings(project))).toBe("openai");
    inst.unmount();
  });

  it("never makes a provider the default at /logout that only the profile has a key for", async () => {
    const { inst, seen, yes, base, work } = await chat("/logout openai", ["work"]);
    await new OmegaConnectStore({ dir: work }).setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(KEY("other")),
    });
    await yes(`This deletes from the home ${work} of the profile "work".`);
    await vi.waitFor(() => expect(seen()).toContain(packed("Signed out")), waits);
    expect(defaultIn(settings(base))).toBeUndefined();
    inst.unmount();
  });

  it("deletes the key of the other home when the profile has none", async () => {
    const { inst, seen, yes, keyIn, base } = await chat("/logout openai", ["base"]);
    await yes(`This deletes from the home ${base}.`);
    await vi.waitFor(
      () => expect(seen()).toContain(packed(`Deleted from the home ${base}.`)),
      waits,
    );
    expect(await keyIn("base")).toBeUndefined();
    expect(defaultIn(settings(base))).toBeUndefined();
    inst.unmount();
  });

  it("deletes the key this chat uses, and keeps a newer one that another chat saved in the profile", async () => {
    const { inst, seen, yes, keyIn, base, work } = await chat(
      "/logout openai",
      ["base", "work"],
      "base",
    );
    await yes(`This deletes from the home ${base}.`);
    const newer = `This chat is signed out of the key it used. A newer sign-in for openai is saved in the home ${work} of the profile "work"; /model openai uses it.`;
    await vi.waitFor(() => expect(seen()).toContain(packed(newer)), waits);
    expect([await keyIn("base"), await keyIn("work")]).toEqual([undefined, KEY("work")]);
    inst.unmount();
  });

  it("keeps the newer key also when another chat already deleted the one this chat used", async () => {
    const { inst, seen, keyIn } = await chat("/logout openai", ["work"], "base");
    await vi.waitFor(
      () => expect(seen()).toContain(packed("A newer sign-in for openai is saved in")),
      waits,
    );
    expect(await keyIn("work")).toBe(KEY("work"));
    inst.unmount();
  });

  it("takes back the yes to a key variable at /logout, with and without a saved key", async () => {
    const taken = packed("Your yes to the key in OPENAI_API_KEY is taken back");
    for (const keys of [[], ["work"]] as const) {
      const { inst, seen, yes, env, work } = await chat("/logout openai", keys, undefined, true);
      if (keys.length > 0) await yes(`This deletes from the home ${work} of the profile "work".`);
      await vi.waitFor(() => expect(seen()).toContain(taken), waits);
      expect(readChatModelMemory(env).envKeys).toEqual([]);
      inst.unmount();
    }
  });

  it("deletes from both homes at /logout all", async () => {
    const { inst, seen, yes, keyIn, base, work } = await chat("/logout all");
    const both = `the home ${work} of the profile "work" and the home ${base}.`;
    await yes(`This deletes from ${both}`);
    await vi.waitFor(() => expect(seen()).toContain(packed(`Deleted from ${both}`)), waits);
    expect(seen()).toContain(packed("removed openai credential from disk"));
    expect([await keyIn("base"), await keyIn("work")]).toEqual([undefined, undefined]);
    expect(defaultIn(settings(base))).toBeUndefined();
    inst.unmount();
  });
});
