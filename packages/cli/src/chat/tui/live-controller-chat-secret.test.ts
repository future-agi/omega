import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { expect, it, vi } from "vitest";
import { holdDirectoryTrustForSession } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";

it("a `/secret` value entered before the chat has a shell reaches the shell of the later start", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-chat-secret-"));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: root,
    OMEGA_HOME: path.join(root, "home"),
  } as NodeJS.ProcessEnv;
  holdDirectoryTrustForSession({ workspaceRoot: root, decision: "trusted", env });
  const said: string[] = [];
  const handlers = {
    onMessage: (message: { readonly text: string }) => said.push(message.text),
    onStatus: () => undefined,
    onModelOptions: () => undefined,
  };
  const controller = createLiveTuiController({
    args: ["--backend", "anthropic", "--lean"], // no key: this start is refused before it builds a shell
    workspaceRoot: root,
    io: { env, memory: new InMemoryMemoryStore(), workspace: root },
  });
  const secretLength = async (expected: string): Promise<void> => {
    said.length = 0;
    controller.runShell!("node -p process.env.MY_TOKEN.length");
    await vi.waitFor(
      () => expect(said.join("\n")).toMatch(new RegExp(`^.*\\b${expected}$`, "mu")),
      { timeout: 20_000 },
    );
  };
  try {
    await controller.start(
      new Proxy(handlers, {
        get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
      }) as never,
    );
    expect(controller.hasStartupFailure?.()).toBe(true);
    expect(controller.addChatSecret!("MY_TOKEN", "made-up-value-1234")).toBe("waiting");
    expect(await controller.retryStart!("echo")).toMatchObject({ ok: true });
    await secretLength("18");
    expect(controller.addChatSecret!("MY_TOKEN", "made-up")).toBe("given");
    await secretLength("7");
  } finally {
    await controller.shutdown?.();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}, 60_000);
