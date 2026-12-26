import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assessModelSwitchCost, modelSwitchedLine, parseTuiModelPickerQuery, saveKeptModel, startTuiModelSwitch, typedModelName } from "./model-switch-action.js";
import type { UsageVolume } from "../model-cost.js";

describe("startTuiModelSwitch", () => {
  it("prefers the live cross-vendor controller switch", async () => {
    const switchModel = vi.fn(async () => ({
      ok: true as const,
      vendor: "openai",
      model: "gpt-4o",
      providerId: "gpt-4o",
    }));
    const selectModel = vi.fn();
    const dispatchSlash = vi.fn();

    const action = startTuiModelSwitch({ switchModel, selectModel, dispatchSlash }, "openai", "gpt-4o");

    expect(action.kind).toBe("controller-switch");
    if (action.kind === "controller-switch") {
      await expect(action.result).resolves.toMatchObject({ ok: true, providerId: "gpt-4o" });
    }
    expect(switchModel).toHaveBeenCalledWith("openai", "gpt-4o");
    expect(selectModel).not.toHaveBeenCalled();
    expect(dispatchSlash).not.toHaveBeenCalled();
  });

  it("falls back to backend /model only when no cross-vendor switch exists", () => {
    expect(startTuiModelSwitch({ dispatchSlash: vi.fn() }, "anthropic", "claude-sonnet-4-6")).toEqual({
      kind: "backend-slash",
      line: "/model claude-sonnet-4-6",
    });
  });

  it("falls back to selectModel for old vendor-only controllers", () => {
    const selectModel = vi.fn();

    expect(startTuiModelSwitch({ selectModel }, "anthropic")).toEqual({ kind: "select-model" });
    expect(selectModel).toHaveBeenCalledWith("anthropic");
  });

  it("lead ruling 266: hands the controller the name typed, and only then", async () => {
    const switchModel = vi.fn(async () => ({ ok: true as const, vendor: "anthropic", model: "claude-fable-5-2", providerId: "claude-fable-5-2" }));
    const action = startTuiModelSwitch({ switchModel }, "anthropic", "claude-fable-5-2", {}, "fable");
    if (action.kind === "controller-switch") await action.result;
    expect(switchModel).toHaveBeenCalledWith("anthropic", "claude-fable-5-2", "fable");
    startTuiModelSwitch({ switchModel }, "anthropic", "claude-fable-5-2");
    expect(switchModel).toHaveBeenLastCalledWith("anthropic", "claude-fable-5-2");
  });
});

describe("parseTuiModelPickerQuery", () => {
  it("removes the session-only flag while preserving a qualified model target", () => {
    expect(parseTuiModelPickerQuery("openai gpt-4o --session")).toEqual({ target: "openai gpt-4o", sessionOnly: true });
  });

  it("leaves an ordinary model query project-scoped", () => {
    expect(parseTuiModelPickerQuery("gpt-4o")).toEqual({ target: "gpt-4o", sessionOnly: false });
    expect(parseTuiModelPickerQuery("--session")).toEqual({ sessionOnly: true });
  });
});

describe("typedModelName", () => {
  it("is the model name typed when the switch goes to another id", () => {
    expect(typedModelName("fable", "claude-fable-5-2")).toBe("fable");
    expect(typedModelName("  FABLE ", "claude-fable-5-2")).toBe("FABLE");
    expect(typedModelName("GPT-5.5-MINI", "gpt-5.5-mini")).toBe("GPT-5.5-MINI");
  });

  it("is undefined for a name that is the id, a backend's default, or nothing typed", () => {
    expect(typedModelName("anthropic claude-next-preview", "claude-next-preview")).toBeUndefined();
    expect(typedModelName("claude-opus-4-8", "claude-opus-4-8")).toBeUndefined();
    expect(typedModelName("anthropic", undefined)).toBeUndefined();
    expect(typedModelName(undefined, "claude-opus-4-8")).toBeUndefined();
  });
});

describe("startTuiModelSwitch — durable project model choice (W1-06)", () => {
  const okSwitch = vi.fn(async () => ({
    ok: true as const,
    vendor: "openai",
    model: "gpt-4o",
    providerId: "gpt-4o",
  }));

  it("persists a successful switch to the project chat config and marks the outcome saved", async () => {
    const persisted: Array<readonly [string, string, string]> = [];
    const action = startTuiModelSwitch({ switchModel: okSwitch }, "openai", "gpt-4o", {
      workspaceRoot: "/ws/project",
      persistModelChoice: (root, backend, model) => { persisted.push([root, backend, model]); },
    });

    expect(action.kind).toBe("controller-switch");
    if (action.kind === "controller-switch") {
      await expect(action.result).resolves.toMatchObject({ ok: true, savedForProject: true });
    }
    expect(persisted).toEqual([["/ws/project", "openai", "gpt-4o"]]);
  });

  it("never persists a failed switch", async () => {
    const persistModelChoice = vi.fn();
    const action = startTuiModelSwitch(
      { switchModel: async () => ({ ok: false as const, reason: "not configured" }) },
      "openai",
      "gpt-4o",
      { workspaceRoot: "/ws/project", persistModelChoice },
    );

    if (action.kind === "controller-switch") {
      await expect(action.result).resolves.toEqual({ ok: false, reason: "not configured" });
    }
    expect(persistModelChoice).not.toHaveBeenCalled();
  });

  it("without a workspaceRoot the switch stays session-only (no save, no saved claim)", async () => {
    const persistModelChoice = vi.fn();
    const action = startTuiModelSwitch({ switchModel: okSwitch }, "openai", "gpt-4o", { persistModelChoice });

    if (action.kind === "controller-switch") {
      const outcome = await action.result;
      expect(outcome.ok).toBe(true);
      expect(outcome.savedForProject).toBeUndefined();
      expect(outcome.scope).toBe("session");
    }
    expect(persistModelChoice).not.toHaveBeenCalled();
  });

  it("honors an explicit session-only switch even when a workspace is available", async () => {
    const persistModelChoice = vi.fn();
    const action = startTuiModelSwitch({ switchModel: okSwitch }, "openai", "gpt-4o", {
      workspaceRoot: "/ws/project",
      sessionOnly: true,
      persistModelChoice,
    });

    if (action.kind === "controller-switch") {
      await expect(action.result).resolves.toMatchObject({ ok: true, scope: "session" });
    }
    expect(persistModelChoice).not.toHaveBeenCalled();
  });

  it.each([["local", "echo"], ["claude", "anthropic"]])("a switch to a provider added as %s is not saved, because that saved id starts %s", async (vendor, own) => {
    const persistModelChoice = vi.fn();
    const switchModel = async () => ({ ok: true as const, vendor, model: "m1", providerId: vendor });
    const action = startTuiModelSwitch({ switchModel }, vendor, "m1", { workspaceRoot: "/ws/project", persistModelChoice });
    if (action.kind !== "controller-switch") throw new Error(action.kind);
    const outcome = await action.result;
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(modelSwitchedLine(outcome, "openai")).toBe(`✓ model → ${vendor}/m1 (until you close this chat: "${vendor}" is also a name of Omega's own backend ${own})`);
    expect(persistModelChoice).not.toHaveBeenCalled();
  });

  it("after a refused start the result names what the session runs on, not what was picked", async () => {
    const saved: string[] = [];
    const action = startTuiModelSwitch(
      { switchModel: okSwitch, hasStartupFailure: () => true, retryStart: async () => ({ ok: true, vendor: "ollama", model: "installed" }) },
      "ollama",
      undefined,
      { workspaceRoot: "/ws/project", persistModelChoice: (_root, backend, model) => { saved.push(backend, model); } },
    );
    if (action.kind !== "controller-switch") throw new Error(action.kind);
    expect(await action.result).toMatchObject({ ok: true, vendor: "ollama", model: "installed" });
    expect(saved).toEqual(["ollama", "installed"]);
  });

  it("a persistence failure is fail-soft: the switch succeeds but never claims it saved", async () => {
    const action = startTuiModelSwitch({ switchModel: okSwitch }, "openai", "gpt-4o", {
      workspaceRoot: "/ws/project",
      persistModelChoice: () => { throw new Error("disk full"); },
    });

    if (action.kind === "controller-switch") {
      const outcome = await action.result;
      expect(outcome.ok).toBe(true);
      expect(outcome.savedForProject).toBeUndefined();
    }
  });
});

describe("assessModelSwitchCost — expensive-pick confirm (W3-10)", () => {
  // 100M tokens over 7 days at list prices: flash (0.8*1.50 + 0.2*9) ≈ $42.86/day, Claude Fable 5
  // (0.8*10 + 0.2*50) ≈ $257.14/day.
  const volume: UsageVolume = { totalTokens: 100_000_000 };
  const candidates = ["gemini-3.5-flash", "claude-fable-5"];

  it("stays silent with no metered volume (never quotes list prices)", () => {
    expect(assessModelSwitchCost({ targetModelId: "claude-fable-5" })).toEqual({ expensive: false });
    expect(assessModelSwitchCost({ targetModelId: "claude-fable-5", volume: {} })).toEqual({ expensive: false });
  });

  it("stays silent for an unpriced target even with volume", () => {
    expect(assessModelSwitchCost({ targetModelId: "gemini-3.5-pro", volume })).toEqual({ expensive: false });
  });

  it("flags an expensive pick and quotes your own $/day with a N× comparison", () => {
    const a = assessModelSwitchCost({
      targetModelId: "claude-fable-5",
      currentModelId: "gemini-3.5-flash",
      volume,
      candidates
    });
    expect(a.expensive).toBe(true);
    expect(a.target?.label).toBe("≈ $257.14/day");
    expect(a.current?.label).toBe("≈ $42.86/day");
    expect(a.prompt).toContain("switch to claude-fable-5? ≈ $257.14/day at your last-7-day volume");
    expect(a.prompt).toContain("× gemini-3.5-flash at ≈ $42.86/day");
  });

  it("attaches a did-you-mean cheaper suggestion when one clears the margin", () => {
    const a = assessModelSwitchCost({
      targetModelId: "claude-fable-5",
      currentModelId: "gemini-3.5-flash",
      volume,
      candidates
    });
    expect(a.cheaper?.modelId).toBe("gemini-3.5-flash");
    expect(a.suggestion).toContain("cheaper: gemini-3.5-flash ≈ $42.86/day — saves");
    expect(a.suggestion).toContain("at your volume");
  });

  it("does NOT flag a cheap-to-cheap switch (no nag when both cost pennies)", () => {
    // 10,000 tokens a week: fable ≈ $0.03/day, under both the $10 absolute and the $1 relative floor.
    const small: UsageVolume = { totalTokens: 10_000 };
    const a = assessModelSwitchCost({
      targetModelId: "claude-fable-5",
      currentModelId: "gemini-3.5-flash",
      volume: small,
      candidates
    });
    expect(a.expensive).toBe(false);
  });

  it("flags on the absolute threshold even without a current model", () => {
    const a = assessModelSwitchCost({ targetModelId: "claude-fable-5", volume, candidates });
    expect(a.expensive).toBe(true);
    expect(a.prompt).toBe("switch to claude-fable-5? ≈ $257.14/day at your last-7-day volume");
  });
});

describe("modelSwitchedLine", () => {
  const line = (vendor: string, model: string, from: string | undefined, savedForProject = false) =>
    modelSwitchedLine({ ok: true, vendor, model, providerId: model, savedForProject }, from);

  it("names the provider when the chat moved to another one", () => {
    expect(line("openai", "gpt-4o", "openrouter", true)).toBe("✓ model → openai/gpt-4o (saved for this project)");
    expect(line("anthropic", "claude-opus-4-8", undefined)).toBe("✓ model → anthropic/claude-opus-4-8");
    expect(line("my-server", "stub-large", "gateway")).toBe("✓ model → my-server/stub-large");
  });

  it("names the person's own provider by its id when the catalog uses that name for another one", () => {
    for (const id of ["local", "offline", "omega", "claude"]) {
      expect(line(id, "house-model", "openrouter")).toBe(`✓ model → ${id}/house-model`);
    }
  });

  it("names it for a maker/model name too, and not for another model of the same provider", () => {
    expect(line("openrouter", "openai/gpt-4o", "openrouter")).toBe("✓ model → openrouter/openai/gpt-4o");
    expect(line("openai", "gpt-5.5", "openai", true)).toBe("✓ model → gpt-5.5 (saved for this project)");
    expect(line("echo", "echo", "openai")).toBe("✓ model → echo");
  });
});

describe("saveKeptModel", () => {
  const switchModel = vi.fn(async () => ({ ok: true as const, vendor: "openai", model: "gpt-4o", providerId: "gpt-4o" }));
  const inUse = { vendor: "openai", providerId: "gpt-4o" };
  const saved = (...args: [Parameters<typeof saveKeptModel>[0], Parameters<typeof saveKeptModel>[1], string]) => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-kept-model-"));
    const file = path.join(root, ".omega", "chat.config.json");
    try {
      const result = saveKeptModel(...args, "gpt-4o", root);
      const written = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { backend?: string; model?: string }) : undefined;
      return { result, ...(written !== undefined ? { backend: written.backend, model: written.model } : {}) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("saves the model in use without a switch, and turns automatic model choice off as a pick does", () => {
    const setAutoModel = vi.fn();
    expect(saved({ switchModel, setAutoModel }, inUse, "openai")).toEqual({ result: true, backend: "openai", model: "gpt-4o" });
    expect(setAutoModel).not.toHaveBeenCalled();
    expect(saved({ switchModel, setAutoModel }, { ...inUse, autoModel: true }, "openai").result).toBe(true);
    expect(setAutoModel).toHaveBeenCalledWith(false);
    expect(switchModel).not.toHaveBeenCalled();
  });

  it("writes nothing in a demo, with no model connected, or for another provider's row", () => {
    expect(saved({ switchModel, signInRefusal: "demo" }, inUse, "openai")).toEqual({ result: false });
    expect(saved({}, inUse, "openai")).toEqual({ result: false });
    expect(saved({ switchModel }, { ...inUse, keylessFallback: true }, "openai")).toEqual({ result: false });
    expect(saved({ switchModel }, inUse, "openrouter")).toEqual({ result: false });
  });
});
