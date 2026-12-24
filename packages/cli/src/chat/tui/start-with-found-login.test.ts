import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { startableLogins, startWithFoundLogin } from "./start-with-found-login.js";

const codex = "codex" as const;
const claude = "claude-code" as const;
const dirs: string[] = [];
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** An environment on a machine whose managed settings hold `auth`. */
function managedEnv(auth: Record<string, unknown> | undefined): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-start-login-"));
  dirs.push(dir);
  const file = path.join(dir, "managed.json");
  writeFileSync(file, JSON.stringify(auth === undefined ? {} : { auth }));
  setManagedSettingsSystemPathForTests(file);
  return { HOME: dir };
}

function host(
  over: {
    reuse?: { ok: boolean; vendor?: string; reason?: string };
    complete?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const said: string[] = [];
  const loginReuse = vi.fn(async () => over.reuse ?? { ok: true, vendor: "openai" });
  const completeOnboarding = vi.fn(() =>
    over.complete === false
      ? { ok: false as const, reason: "the provider said no" }
      : {
          ok: true as const,
          backend: "openai",
          model: "m",
          completedAt: "2026-01-01T00:00:00.000Z",
        },
  );
  return {
    said,
    loginReuse,
    completeOnboarding,
    onStarted: vi.fn(),
    onFailed: vi.fn(),
    controller: { loginReuse, completeOnboarding },
    env: over.env ?? managedEnv(undefined),
    say: (text: string) => {
      said.push(text);
    },
  };
}

describe("starting with a sign-in found on this machine", () => {
  it("uses only the chosen sign-in and says which one", async () => {
    const h = host();
    await startWithFoundLogin("codex", h);
    expect(h.loginReuse).toHaveBeenCalledTimes(1);
    expect(h.loginReuse).toHaveBeenCalledWith(["codex"]);
    expect(h.completeOnboarding).toHaveBeenCalledWith("openai");
    expect(h.onStarted).toHaveBeenCalledTimes(1);
    expect(h.onFailed).not.toHaveBeenCalled();
    expect(h.said).toEqual([
      "starting with your ChatGPT sign-in from Codex…",
      "✓ setup complete — using your ChatGPT sign-in from Codex.",
    ]);
  });

  it("gives the reason and the other ways to connect when it cannot be used", async () => {
    const expired = host({ reuse: { ok: false, reason: "the saved login has expired" } });
    await startWithFoundLogin("claude-code", expired);
    expect(expired.said.at(-1)).toBe(
      "the saved login has expired. Pick another way to connect below.",
    );
    expect(expired.onFailed).toHaveBeenCalledTimes(1);
    expect(expired.completeOnboarding).not.toHaveBeenCalled();

    const refused = host({ complete: false });
    await startWithFoundLogin("codex", refused);
    expect(refused.said.at(-1)).toContain("the provider said no.");
    expect(refused.onStarted).not.toHaveBeenCalled();
    expect(refused.onFailed).toHaveBeenCalledTimes(1);
  });

  it("neither offers nor reads a sign-in that managed settings refuse", async () => {
    const h = host({ env: managedEnv({ allowedProviders: ["anthropic"] }) });
    expect(startableLogins([codex, claude], h.controller, h.env)).toEqual([claude]);
    await startWithFoundLogin("codex", h);
    expect(h.loginReuse).not.toHaveBeenCalled();
    expect(h.said.join("\n")).toContain("Login blocked by managed settings:");
    expect(
      startableLogins([claude], h.controller, managedEnv({ forceLoginMethod: "api-key" })),
    ).toEqual([]);
  });

  it("offers none in a chat that signs nothing in", () => {
    const { controller } = host();
    expect(
      startableLogins(
        [codex],
        { ...controller, signInRefusal: "the demo signs nothing in" },
        managedEnv(undefined),
      ),
    ).toEqual([]);
    expect(startableLogins([codex], {}, managedEnv(undefined))).toEqual([]);
  });
});
