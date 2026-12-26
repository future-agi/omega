import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

/** One key that is known by its shape, and one that is known only because a variable of the environment holds it. */
const KEYS = {
  shaped: ["sk", "proj", "lessonkey0123456789abcdefghijklmnop"].join("-"),
  plain: ["Qx7", "Vb2", "Nk9", "Tr4", "Wz6", "Hd3"].join(""),
};

const refusing = (message: string): ModelProvider => ({
  id: "fixture-refusing",
  supports: ["text"],
  generate: async (): Promise<ModelResponse> => {
    throw new Error(message);
  },
});

describe("the stored lesson of a failed turn", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-failed-lesson-"));
    vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
    vi.stubEnv("ACME_API_KEY", KEYS.plain);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  // The message was cut at 200 characters, and the store cuts it at 260.
  it.each([
    ["shaped", 100],
    ["shaped", 195],
    ["shaped", 250],
    ["plain", 100],
    ["plain", 195],
    ["plain", 250],
  ] as const)(
    "holds no part of a %s key that starts at character %i",
    async (kind, at) => {
      const key = KEYS[kind];
      const provider = refusing(
        `${"the provider said no; ".repeat(12).slice(0, at - 1)} ${key} is not valid`,
      );
      await chatCommand(["--model", provider.id, "--no-tui", "--json", "hello"], {
        provider,
        stdout: { write: () => true },
        workspace: root,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
      }).catch(() => undefined);
      const rows = readFileSync(path.join(root, ".omega", "trajectories.jsonl"), "utf8")
        .trim()
        .split("\n");
      const lessons = rows.flatMap((row) => (JSON.parse(row) as { lessons: string[] }).lessons);
      expect(lessons.join("\n")).toContain("the provider said no;");
      expect(lessons.join("\n")).not.toContain(key.slice(0, 3));
    },
    60_000,
  );
});
