import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const startedWith = async (value: string | undefined) => {
  vi.stubEnv("OMEGA_CHAT_AUTO_MODEL", value);
  vi.resetModules();
  return import("./auto-model-carried.js");
};

describe("automatic model choice across /cd and /restart", () => {
  it("goes on, and keeps to a provider only when the person named one at the launch", async () => {
    const pinned = await startedWith("pinned");
    expect([pinned.autoModelCarried(), pinned.autoModelPin("groq")]).toEqual([true, "groq"]);
    const free = await startedWith("free");
    expect([free.autoModelCarried(), free.autoModelPin("groq")]).toEqual([true, undefined]);
  });

  it("is off in every other start", async () => {
    const plain = await startedWith(undefined);
    expect([plain.autoModelCarried(), plain.autoModelPin("groq")]).toEqual([false, "groq"]);
    expect(plain.withAutoModelCarried({ A: "1" }, undefined)).toEqual({ A: "1" });
  });

  it("is read once, and nothing the chat runs inherits it", async () => {
    await startedWith("free");
    expect(process.env.OMEGA_CHAT_AUTO_MODEL).toBeUndefined();
  });
});
