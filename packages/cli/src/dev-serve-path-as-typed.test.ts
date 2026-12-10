import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseStudioDevArgs } from "./dev/dev-command.js";
import { parseServeArgs } from "./serve-command.js";

describe("omega dev and omega serve missing path and removed directory errors", () => {
  let tmp = "";
  let savedCwd = "";

  beforeEach(() => {
    savedCwd = process.cwd();
    tmp = mkdtempSync(path.join(tmpdir(), "omega-dev-serve-path-"));
  });

  afterEach(() => {
    if (savedCwd !== "") {
      process.chdir(savedCwd);
    }
    if (tmp !== "") {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("names a missing dev --project path as typed without an absolute path", () => {
    const message = expectErrorMessage(() => parseStudioDevArgs(["--project", "missing-proj"], tmp));
    expect(message).toBe("Project was not found: missing-proj");
    expect(message).toContain("missing-proj");
    expect(message).not.toContain(tmp);
    expect(message).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("names a missing dev --workflow path as typed without an absolute path", () => {
    const message = expectErrorMessage(() => parseStudioDevArgs(["--workflow", "flows/missing.ts"], tmp));
    expect(message).toBe("Workflow module was not found: flows/missing.ts");
    expect(message).toContain("flows/missing.ts");
    expect(message).not.toContain(tmp);
    expect(message).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("names a missing serve --project path as typed without an absolute path", () => {
    const message = expectErrorMessage(() => parseServeArgs(["--project", "missing-proj"], tmp));
    expect(message).toBe("Project was not found: missing-proj");
    expect(message).toContain("missing-proj");
    expect(message).not.toContain(tmp);
    expect(message).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("names the current directory when --project is omitted and cwd is absent", () => {
    const absentCwd = path.join(tmp, "absent-dir");

    const devMessage = expectErrorMessage(() => parseStudioDevArgs([], absentCwd));
    expect(devMessage).toBe("Project was not found: the current directory");
    expect(devMessage).not.toContain(tmp);
    expect(devMessage).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);

    const serveMessage = expectErrorMessage(() => parseServeArgs([], absentCwd));
    expect(serveMessage).toBe("Project was not found: the current directory");
    expect(serveMessage).not.toContain(tmp);
    expect(serveMessage).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("reports a removed working directory in plain words without uv_cwd or ENOENT", () => {
    const removed = mkdtempSync(path.join(tmpdir(), "omega-removed-cwd-"));
    let devError: unknown;
    let serveError: unknown;
    try {
      process.chdir(removed);
      rmSync(removed, { recursive: true, force: true });
      try {
        parseStudioDevArgs([]);
      } catch (error) {
        devError = error;
      }
      try {
        parseServeArgs([]);
      } catch (error) {
        serveError = error;
      }
    } finally {
      process.chdir(savedCwd);
      rmSync(removed, { recursive: true, force: true });
    }

    expect(devError).toBeInstanceOf(Error);
    const devMessage = (devError as Error).message;
    expect(devMessage).toContain("The current directory was removed");
    expect(devMessage).not.toContain("uv_cwd");
    expect(devMessage).not.toContain("ENOENT");

    expect(serveError).toBeInstanceOf(Error);
    const serveMessage = (serveError as Error).message;
    expect(serveMessage).toContain("The current directory was removed");
    expect(serveMessage).not.toContain("uv_cwd");
    expect(serveMessage).not.toContain("ENOENT");
  });

  it("resolves existing project and workflow paths from the given cwd", () => {
    const workflowFile = path.join(tmp, "flow.mjs");
    writeFileSync(workflowFile, "export const workflow = {};\n", "utf8");

    expect(parseStudioDevArgs(["--project", "."], tmp, {}).projectPath).toBe(path.resolve(tmp, "."));
    expect(parseStudioDevArgs(["--workflow", "flow.mjs"], tmp, {}).workflowPath).toBe(path.resolve(tmp, "flow.mjs"));
    expect(parseServeArgs(["--project", "."], tmp, {}).projectPath).toBe(path.resolve(tmp, "."));
  });
});

function expectErrorMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error("Expected call to throw.");
}
