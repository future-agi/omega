// A failure can occur before or after deletions commit; the notice must not infer a deletion count from an error.
// Keep the failure notice and hourly retry visible. Only fixed storage reasons may appear in the output.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import * as print from "./dev-print.js";

// Read from the module, so this file compiles (the cli build includes tests) before the line function exists.
const retentionFailureLine = (print as unknown as Record<string, ((error: unknown) => string) | undefined>).retentionFailureLine;
const line = (reason: string) => `Studio could not finish retention (${reason}); Studio tries again at its next hourly pass`;

it("reports failure and hourly retry without claiming whether the pass deleted runs", () => {
  expect(retentionFailureLine?.(new Error("database is locked")))
    .toBe("Studio could not finish retention (database is locked); Studio tries again at its next hourly pass");
  expect(retentionFailureLine?.("disk I/O error"))
    .toBe("Studio could not finish retention (disk I/O error); Studio tries again at its next hourly pass");
  for (const reason of ["database is locked", "disk I/O error"]) {
    for (const error of [reason, new Error(reason)]) {
      expect(retentionFailureLine?.(error)).toBe(line(reason));
      expect(retentionFailureLine?.(error)).not.toMatch(/deleted|no runs|0 runs/);
    }
  }
});

it("keeps periodic and continuation failures wired to the CLI notice without adding a deletion count", () => {
  const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  expect(source("./dev-start.ts")).toContain("onRetentionFailure: (error: unknown) => options.print!(retentionFailureLine(error))");
  expect(source("../../../studio/src/http/server.ts"))
    .toContain("options.onRetentionFailure === undefined ? {} : { onFailure: options.onRetentionFailure }");
});

it("shows any other failure as a storage error and never echoes its text", () => {
  const inputs: unknown[] = [
    new Error("SQLITE_IOERR: cannot write /Users/someone/project/.omega/studio/studio.sqlite-wal"),
    new Error("token=sk-live-1234567890abcdef"), "OPENAI_API_KEY=sk-proj-abcdefghijklmnop", "line one\nline two\u001b[31m",
    new Error(""), 42, null, undefined, { message: "database is locked" }, ["disk I/O error"]
  ];
  for (const input of inputs) {
    const said = retentionFailureLine?.(input);
    expect(said, String(input)).toBe(line("storage error"));
    if (input instanceof Error && input.message !== "") expect(said).not.toContain(input.message);
  }
  for (const reason of ["database is locked", "disk I/O error", "storage error"]) expect(line(reason).endsWith(".")).toBe(false);
});

it("the diagnostics page cites the start line that says where runs are kept, and its lock key matches that line", () => {
  const root = (relative: string) => fileURLToPath(new URL(`../../../../${relative}`, import.meta.url));
  const source = readFileSync(root("packages/cli/src/dev/dev-print.ts"), "utf8").split("\n");
  const at = source.indexOf("  print(`Runs are kept in ${storePath} (this machine only)`);") + 1, cited = `packages/cli/src/dev/dev-print.ts:${at}`;
  expect(at, "the start line is in dev-print.ts").toBeGreaterThan(0);
  expect(readFileSync(root("docs/public-docs/help/troubleshooting/diagnostics.md"), "utf8")).toContain(`\`${cited}\``);
  const file = JSON.parse(readFileSync(root("docs/citations.lock/docs/public-docs/help/troubleshooting/diagnostics.md.json"), "utf8")) as { docs: Record<string, Record<string, unknown>> };
  const lock = file.docs["docs/public-docs/help/troubleshooting/diagnostics.md"]!;
  expect(Object.keys(lock).filter((key) => key.startsWith("packages/cli/src/dev/dev-print.ts:"))).toEqual([cited]);
  expect(JSON.stringify(lock[cited])).toContain("print(`Runs are kept in ${storePath} (this machine only)`);");
});
