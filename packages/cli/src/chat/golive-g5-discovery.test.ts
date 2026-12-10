import { afterEach, expect, it, vi } from "vitest";
import { createScheduleSlashCommand } from "./schedule-surface.js";

const originalColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
afterEach(() => {
  vi.unstubAllEnvs();
  if (originalColumns !== undefined) Object.defineProperty(process.stdout, "columns", originalColumns);
  else Reflect.deleteProperty(process.stdout, "columns");
});

for (const columns of [50, 60, 80]) {
  for (const color of [false, true]) {
    it(`CHAT-LINE-006 human availability stays truthful at ${columns} columns color=${color}`, async () => {
      Object.defineProperty(process.stdout, "columns", { configurable: true, value: columns });
      vi.stubEnv("NO_COLOR", color ? undefined : "1");
      vi.stubEnv("FORCE_COLOR", color ? "1" : undefined);
      const chunks: string[] = [];
      const command = createScheduleSlashCommand<undefined>({
        io: { isTty: true, color, stdout: { write(value) { chunks.push(typeof value === "string" ? value : Buffer.from(value).toString("utf8")); return true; } } },
        json: false, workspaceRoot: "/fixture"
      });
      await command.run("/schedule", undefined);
      const text = chunks.join("");
      expect(text).toContain("line mode supports in / at / every / on-event.");
      expect(text).toContain("monitor triggers (when-file / when / when-url) need the interactive terminal");
      expect(text).toContain("Nothing was scheduled by this command.");
      expect(text).toContain("/schedule in 5m <prompt>");
      expect(text).toContain("/tasks --json");
      // Semantic/color coverage only: this command does not own a width-aware layout.
    });
  }
}
