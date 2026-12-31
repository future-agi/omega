/**
 * A host can keep the long outputs of a session out of the project: `toolOutputDir` of its sandbox names a folder of its own.
 * A `LocalSandbox` writes only below its root, so there the save was refused and the whole output was lost.
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCoreAgentToolkit } from "./baseline-bash-tools.js";
import { COMMAND_OUTPUT_SPILL_MAX_FILES, spillCommandOutput } from "./command-output-spill.js";
import { LocalSandbox, type LocalSandboxPolicy } from "./sandbox.js";
import type { JsonObject, Sandbox, ToolExecutionContext } from "./types.js";

class SessionSandbox extends LocalSandbox {
  constructor(
    root: string,
    readonly toolOutputDir: string,
    policy: Partial<LocalSandboxPolicy> = {},
  ) {
    super({ mode: "local", root, ...policy });
  }
}

let base: string, root: string, session: string;
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "omega-spill-session-"));
  root = path.join(base, "project");
  session = path.join(base, "state of ana", "session-1");
  mkdirSync(root);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const call = async (sandbox: Sandbox, name: string, input: JsonObject): Promise<JsonObject> =>
  (await createCoreAgentToolkit()
    .find((tool) => tool.name === name)
    ?.execute(input, { sandbox } as ToolExecutionContext)) as JsonObject;
const numbers = Array.from({ length: 9_000 }, (_, index) => `${index + 1}\n`).join("");
const savedIn = (folder: string): string[] =>
  readdirSync(folder).filter((name) => name.endsWith(".txt"));

it("saves the whole output in the session's folder, leaves the project alone, and both ways to read on work", async () => {
  const sandbox = new SessionSandbox(root, session, { extraReadOnlyPaths: [session] });
  const result = await call(sandbox, "shell", { command: "seq 1 9000" });
  const file = String((result["evidence"] as JsonObject)["stdoutFile"]);

  expect(path.dirname(file)).toBe(session);
  expect(readFileSync(file, "utf8")).toBe(numbers);
  expect(statSync(file).mode & 0o077).toBe(0);
  expect(readdirSync(root)).toEqual([]);

  const notice = String(result["stdout"]).split("]\n")[0] ?? "";
  const [, asked = ""] = /Continue with file_read (\{.*?\}), or/u.exec(notice) ?? [];
  const { offset } = JSON.parse(asked) as { offset: number };
  expect(
    String((await call(sandbox, "file_read", JSON.parse(asked) as JsonObject))["content"]).split(
      "\n",
    )[0],
  ).toBe(String(offset));
  const [, page = ""] = /`(sed -n [^`]+)`/u.exec(notice) ?? [];
  expect(String((await call(sandbox, "shell", { command: page }))["stdout"]).split("\n")[0]).toBe(
    String(offset),
  );
});

it("names only the shell when the file tools do not reach the folder", async () => {
  const stdout = String(
    (await call(new SessionSandbox(root, session), "shell", { command: "seq 1 9000" }))["stdout"],
  );
  expect(stdout).toContain(`Full output saved to ${session}`);
  expect(stdout).toContain("Continue in the shell with `sed -n");
  expect(stdout.split("]\n")[0]).not.toContain("file_read");
});

const options = {
  tool: "shell",
  stream: "stdout",
  budget: 1_000,
  readToolName: "file_read",
  readLimitBytes: 1e6,
} as const;

it("keeps the folder bounded there too", async () => {
  const sandbox = new SessionSandbox(root, session);
  for (let index = 0; index < COMMAND_OUTPUT_SPILL_MAX_FILES + 3; index += 1)
    await spillCommandOutput(sandbox, numbers, options);
  expect(savedIn(session)).toHaveLength(COMMAND_OUTPUT_SPILL_MAX_FILES);
});

it("a sandbox that may not write, or that runs elsewhere, gets no file on this host", async () => {
  const denied = new SessionSandbox(root, session);
  denied.writeFile = async () => {
    throw Object.assign(new Error("workspace:write is not granted to this agent"), {
      code: "syscall_denied",
    });
  };
  const remote = Object.assign(new SessionSandbox(root, session), {
    shellExecutionTarget: "sandbox",
  });
  for (const sandbox of [denied, remote]) {
    const { text, savedTo } = await spillCommandOutput(sandbox, numbers, options);
    expect(savedTo).toBeUndefined();
    expect(text).toContain("Saving the full output failed");
  }
  expect(readdirSync(base)).toEqual(["project"]);
});

it("a folder inside the project that is a link out of it is refused, as before", async () => {
  mkdirSync(path.join(base, "elsewhere"));
  symlinkSync(path.join(base, "elsewhere"), path.join(root, "out"));
  const { savedTo } = await spillCommandOutput(
    new SessionSandbox(root, path.join(root, "out")),
    numbers,
    options,
  );
  expect(savedTo).toBeUndefined();
  expect(readdirSync(path.join(base, "elsewhere"))).toEqual([]);
});
