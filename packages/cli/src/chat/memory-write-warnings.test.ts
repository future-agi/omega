import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "@omega/memory";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, type AgentSpec } from "@omega/core";
import {
  memoryWriteFailureNotice,
  memoryWriteWarnings,
  routeMemoryWarnings,
} from "./memory-write-warnings.js";

const event = (kind: string, data: Record<string, string>) => ({ kind, data });

describe("memory write warnings", () => {
  it("names the session and project writes that failed, not housekeeping", () => {
    expect(
      memoryWriteWarnings([
        event("memory.write.failed", { scope: "session", error: "EACCES" }),
        event("memory.write.failed", { scope: "workspace", error: "lock timeout" }),
        event("memory.write.failed", { operation: "sweep", error: "x" }),
      ]),
    ).toEqual({
      session: "not saved to session memory: write failed",
      project: "not saved to project memory: the project is busy",
    });
    expect(memoryWriteWarnings([event("memory.write.failed", { operation: "sweep" })])).toEqual({});
    expect(memoryWriteFailureNotice({})).toBeUndefined();
    expect(
      memoryWriteFailureNotice({ session: "not saved to session memory: write failed" }),
    ).toContain("not saved to session memory: write failed");
  });

  it("guesses at an unreadable file only for a write that failed for no reason it names", () => {
    const UNREADABLE = "The memory file may be unreadable or not a memory store";
    expect(memoryWriteFailureNotice({ session: "not saved to session memory: write failed" })).toBe(
      `⚠ not saved to session memory: write failed. ${UNREADABLE}; chat goes on without saving to it.`,
    );
    for (const reason of [
      "the project is busy",
      "its folder is not writable",
      "the memory file is held until you trust the folder",
    ]) {
      expect(memoryWriteFailureNotice({ project: `not saved to project memory: ${reason}` })).toBe(
        `⚠ not saved to project memory: ${reason}. Chat goes on without saving to it.`,
      );
    }
    expect(
      memoryWriteFailureNotice({
        session: "not saved to session memory: write failed",
        project: "not saved to project memory: the project is busy",
      }),
    ).toContain(UNREADABLE);
  });
});

describe("memory store warnings while the TUI owns the screen", () => {
  it("become notices; other warnings, and memory warnings nobody can show, still print", () => {
    const printed = vi.fn();
    const proc = { emitWarning: printed } as unknown as NodeJS.Process;
    const notices: string[] = [];
    let showing = true;
    const restore = routeMemoryWarnings((text) => {
      if (!showing) return false;
      notices.push(text);
      return true;
    }, proc);

    proc.emitWarning("A sealed memory store file is empty.", {
      type: "OmegaMemoryWarning",
      code: "OMEGA_MEMORY_EMPTY_SEALED_STORE",
    });
    expect(notices).toEqual(["⚠ memory: A sealed memory store file is empty."]);
    expect(printed).not.toHaveBeenCalled();

    proc.emitWarning("something else", "DeprecationWarning");
    showing = false;
    proc.emitWarning("A sealed memory store file is empty.", { type: "OmegaMemoryWarning" });
    expect(printed).toHaveBeenCalledTimes(2);

    restore();
    expect(proc.emitWarning).toBe(printed);
  });

  it("go to the newest live route, and routes removed in any order leave the original in place", () => {
    const printed = vi.fn();
    const proc = { emitWarning: printed } as unknown as NodeJS.Process;
    const first: string[] = [];
    const second: string[] = [];
    let secondLive = true;
    const restoreFirst = routeMemoryWarnings((text) => (first.push(text), true), proc);
    const restoreSecond = routeMemoryWarnings((text) => {
      if (!secondLive) return false;
      second.push(text);
      return true;
    }, proc);
    const warn = () => proc.emitWarning("empty", { type: "OmegaMemoryWarning" });

    warn();
    expect(second).toHaveLength(1);
    expect(first).toHaveLength(0);
    secondLive = false;
    warn();
    expect(first).toHaveLength(1);

    restoreFirst();
    warn();
    expect(printed).toHaveBeenCalledTimes(1);
    expect(proc.emitWarning).not.toBe(printed);
    restoreSecond();
    restoreSecond();
    expect(proc.emitWarning).toBe(printed);
  });
});

describe("a chat memory file that cannot be used", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      chmodSync(root, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function turnOver(prepare: (file: string) => void) {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-memory-file-"));
    roots.push(dir);
    const file = path.join(dir, "chat-memory.json");
    prepare(file);
    const trace = new InMemoryTraceSink();
    const agent: AgentSpec = {
      id: "chat",
      name: "Chat",
      instructions: "Answer.",
      model: "scripted",
      memory: {
        enabled: true,
        scopes: ["session"],
        writeUserMessages: true,
        writeAssistantMessages: true,
      },
    };
    const providers = new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      async generate() {
        return { content: "Done." };
      },
    });
    await new OmegaRuntime({
      memory: new FileMemoryStore(file),
      providers,
      trace,
      contextCapture: "off",
      autoTracing: false,
    }).run(agent, { input: "hello" });
    return memoryWriteFailureNotice(memoryWriteWarnings(trace.events));
  }

  it("gives a notice when the file holds no memory store", async () => {
    expect(await turnOver((file) => writeFileSync(file, "[]"))).toContain(
      "not saved to session memory",
    );
  });

  it.skipIf(process.getuid?.() === 0)("gives a notice when the file cannot be read", async () => {
    expect(
      await turnOver((file) => {
        writeFileSync(file, "{}");
        chmodSync(file, 0o000);
      }),
    ).toContain("not saved to session memory");
  });
});
