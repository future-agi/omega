import { InMemoryDurableRunStore } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";

const fs = vi.hoisted(() => ({ mkdir: vi.fn(), writeFile: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  mkdir: fs.mkdir,
  writeFile: fs.writeFile
}));
afterEach(() => vi.resetAllMocks());

function harness() {
  const chunks: string[] = [];
  const command = createSessionLifecycleSlashCommands<undefined>({
    io: { stdout: { write(value) { chunks.push(typeof value === "string" ? value : Buffer.from(value).toString("utf8")); return true; } } }, json: true,
    sessionStore: new InMemoryDurableRunStore(),
    agent: { id: "fixture", name: "fixture", instructions: "fixture", model: "echo", sandbox: { mode: "none" } },
    sessionId: "fixture", projectId: "fixture", workspaceRoot: "/fixture", sessionRecordId: "fixture",
    history: [{ role: "assistant", content: "fixture reply" }],
    afterArchive: async () => {}, afterDelete: async () => {}, afterResume: async () => {}
  }).find((candidate) => candidate.name === "/export")!;
  return { command, text: () => chunks.join("") };
}

it.each(["EACCES", "EPERM", "EROFS"])("CHAT-LINE-002 unwritable destination returns a local export receipt: %s", async (code) => {
  fs.mkdir.mockResolvedValue(undefined);
  fs.writeFile.mockRejectedValueOnce(Object.assign(new Error("fixture destination refused"), { code }));
  const h = harness();
  await expect(h.command.run("/export transcript.txt", undefined)).resolves.toBeUndefined();
  expect(JSON.parse(h.text())).toMatchObject({ export: { ok: false, writes: false, reason: code, path: "transcript.txt" } });
});

it("CHAT-LINE-002 unexpected export implementation errors are not swallowed", async () => {
  const error = new TypeError("fixture unexpected implementation failure");
  fs.mkdir.mockRejectedValueOnce(error);
  const h = harness();
  await expect(h.command.run("/export transcript.txt", undefined)).rejects.toBe(error);
  expect(h.text()).toBe("");
});
