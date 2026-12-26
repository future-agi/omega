import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ChatCommandIo } from "../chat/types.js";
import { maybeShowUpdateNotice } from "./update-command.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-check-start-"));
  writeFileSync(path.join(root, "node"), "", { mode: 0o600 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const NPM = { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.0" } as const;
it.each([
  ["the folder is not there", "missing", undefined, "ENOENT"],
  ["the program is not there", "", "no-node", "ENOENT"],
  ["the program may not be run", "", "node", "EACCES"],
])("a chat goes on when its update check cannot start: %s", async (_why, folder, program, code) => {
  const env = { OMEGA_HOME: path.join(root, "home") };
  let child: ChildProcess | undefined;
  maybeShowUpdateNotice(
    { env, stdout: { write: () => true } } as ChatCommandIo,
    path.join(root, folder),
    env,
    {
      interactive: true,
      // Only a checkout's check runs in the folder of the chat.
      detectMethod: () => (folder === "" ? NPM : { kind: "git-checkout", root }),
      spawn: (command, args, options) =>
        (child = spawn(program === undefined ? command : path.join(root, program), [...args], {
          ...options,
          stdio: "ignore",
        })),
    },
  );
  // Node ends a process whose child reports an error that nobody listens for.
  expect(child?.listenerCount("error")).toBe(1);
  const [error] = await once(child!, "error");
  expect(error).toMatchObject({ code });
});
