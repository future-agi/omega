import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { settleProfileName } from "../../profile-name.js";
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

/** A chat started with `OMEGA_PROFILE=profile` and one stored key; every frame as one line of words. */
async function chat(profile: string | undefined, fullscreen: boolean, submit?: string) {
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: folder() };
  if (profile !== undefined) env.OMEGA_PROFILE = profile;
  await settleProfileName(["chat"], env, { write: () => true });
  const store = new OmegaConnectStore({ env });
  await store.setCredential({
    vendor: "openai",
    authMode: "apiKey",
    secret: new RedactedSecret(["sk", "ignored", "name", "1234567890abcdef"].join("-")),
  });
  const inst = render(
    React.createElement(ChatApp, {
      controller,
      initialStatus: status,
      workspaceRoot: folder(),
      env,
      fullscreen,
      ...(submit === undefined ? {} : { initialSubmits: [{ text: submit }] }),
    }),
  );
  // Line breaks and card borders fall inside the path on a narrow screen, so spaces are left out.
  const seen = () => inst.frames.join("\n").replace(/[\s│┃|]/gu, "");
  const last = () => (inst.lastFrame() ?? "").replace(/[\s│┃|]/gu, "");
  const home = env.OMEGA_HOME as string;
  return { inst, seen, last, home, store };
}

const packed = (text: string): string => text.replace(/\s/gu, "");
const waits = { timeout: 5_000 };
const BECAUSE = 'because the profile name "my.work" is not valid.';

describe("a chat that goes on without an invalid OMEGA_PROFILE", () => {
  it("says so on the full screen, where the line on stderr is not seen", async () => {
    const { inst, seen, home } = await chat("my.work", true);
    await vi.waitFor(() => {
      expect(seen()).toContain(packed('OMEGA_PROFILE "my.work" is not a valid profile name'));
      expect(seen()).toContain(packed(`with the home ${home}.`));
    }, waits);
    inst.unmount();
  });

  it("names the home at /login", async () => {
    const { inst, seen, home } = await chat("my.work", true, "/login");
    await vi.waitFor(
      () => expect(seen()).toContain(packed(`Keys are saved in the home ${home}, ${BECAUSE}`)),
      waits,
    );
    inst.unmount();
  });

  it("names the home in the question of /logout, before y, and in its answer", async () => {
    const { inst, last, seen, home, store } = await chat("my.work", true, "/logout");
    await vi.waitFor(() => {
      expect(last()).toContain("Confirmsign-out");
      expect(last()).toContain(packed(`This deletes from the home ${home}, ${BECAUSE}`));
    }, waits);
    expect((await store.load()).credentials.openai).toBeDefined();
    // The question takes y only once it was on the screen long enough to read, and one that came too early asks again.
    await vi.waitFor(
      () => {
        if (!seen().includes("Deletedfromthehome")) inst.stdin.write("y");
        expect(seen()).toContain(packed(`Deleted from the home ${home}, ${BECAUSE}`));
      },
      { timeout: 15_000, interval: 500 },
    );
    expect((await store.load()).credentials.openai).toBeUndefined();
    inst.unmount();
  }, 30_000);

  it.each([undefined, "work"])("says nothing of it with OMEGA_PROFILE %s", async (profile) => {
    const { inst, last, seen } = await chat(profile, true, "/logout");
    await vi.waitFor(() => expect(last()).toContain("Confirmsign-out"), waits);
    expect(seen()).not.toContain("notavalidprofilename");
    expect(seen()).not.toContain("Thisdeletesfrom");
    inst.unmount();
  });
});
