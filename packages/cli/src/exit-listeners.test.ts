import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { chatCommand } from "./chat-command.js";
import { prepareChatTuiLaunch } from "./chat/tui/entry.js";
import {
  keepProgramWarnings,
  makeRoomForExitListeners,
  programWarnings,
  tellInChat,
} from "./exit-listeners.js";

const before = process.getMaxListeners();
const added: (() => void)[] = [];
afterEach(() => {
  for (const one of added.splice(0)) process.removeListener("exit", one);
  process.setMaxListeners(before);
});

/** What Node says when `count` more things wait for the end of the program. */
async function warnings(count: number): Promise<readonly string[]> {
  const told: string[] = [];
  const hear = (warning: Error): void => void told.push(warning.name);
  process.on("warning", hear);
  for (let i = 0; i < count; i += 1) {
    const one = (): void => undefined;
    added.push(one);
    process.once("exit", one);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.removeListener("warning", hear);
  return told;
}

it("a chat with much to clear away at its end gets no warning on its screen, a leak still does", async () => {
  process.setMaxListeners(10);
  makeRoomForExitListeners();
  expect(await warnings(20)).toEqual([]);
  expect(await warnings(60)).toEqual(["MaxListenersExceededWarning"]);
});

it("never makes the room smaller", () => {
  for (const most of [0, 200]) {
    process.setMaxListeners(most);
    makeRoomForExitListeners();
    expect(process.getMaxListeners()).toBe(most);
  }
});

it("a chat has it however it is started: by the command, or by the plain start of the full screen", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-room-"));
  const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega"), CI: "true" };
  const silent = { write: () => true };
  try {
    process.setMaxListeners(10);
    await chatCommand(["--help"], { workspace, env, stdout: silent, stderr: silent });
    expect(process.getMaxListeners()).toBeGreaterThan(20);
    process.setMaxListeners(10);
    const launch = await prepareChatTuiLaunch(
      ["--demo", "--workspace", workspace],
      { env, workspace },
      { skipOsc11Probe: true },
    );
    launch.disposeRejectionHandler();
    expect(process.getMaxListeners()).toBeGreaterThan(20);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("a chat keeps the warnings of the program, and Node prints none of them any more", async () => {
  const printer = function onWarning(): void {};
  const other = (): void => {};
  process.on("warning", printer);
  process.on("warning", other);
  try {
    keepProgramWarnings();
    expect(process.listeners("warning").filter(({ name }) => name === "onWarning")).toEqual([]);
    expect(process.listeners("warning")).toContain(other);
    for (const _ of [1, 2]) process.emitWarning("the first\nof its kind", { code: "OMEGA_TEST" });
    process.emitWarning("no code");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(programWarnings()).toEqual([
      { code: "OMEGA_TEST", text: "OMEGA_TEST: the first of its kind" },
      { text: "Warning: no code" },
    ]);
  } finally {
    process.removeListener("warning", printer);
    process.removeListener("warning", other);
  }
});

/** What a program of its own prints that keeps the warnings and gives these. */
function printed(
  emit: string,
  env: Readonly<Record<string, string>> = {},
  flags: readonly string[] = [],
): string {
  const file = new URL("./exit-listeners.ts", import.meta.url).href;
  const code = `import { keepProgramWarnings } from ${JSON.stringify(file)}; keepProgramWarnings(); ${emit}`;
  const { stdout, stderr } = spawnSync(
    process.execPath,
    [...flags, "--import", "tsx", "--input-type=module", "-e", code],
    { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "", ...env }, timeout: 30_000 },
  );
  return `${stdout}${stderr}`;
}
const WARNS = 'process.emitWarning("a small thing", { code: "OMEGA_TEST" });';

it("in a program of its own nothing is printed, but what a person must know at once, in plain words", () => {
  expect(printed(WARNS)).toBe("");
  const said = printed(
    `${WARNS} process.emitWarning("Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections insecure"); process.emitWarning("The store is empty.", { code: "OMEGA_MEMORY_EMPTY_SEALED_STORE" });`,
  );
  expect(said).toContain("Certificates are not checked, because NODE_TLS_REJECT_UNAUTHORIZED is 0");
  expect(said).toContain("The store is empty.\n");
  expect(said).not.toMatch(/\(node:|a small thing|OMEGA_|trace-warnings/u);
}, 60_000);

it("it is told once, also behind very many others", () => {
  const said = printed(
    `for (let i = 0; i < 80; i += 1) process.emitWarning("a small thing " + i, { code: "OMEGA_TEST" }); for (const _ of [1, 2]) process.emitWarning("The store is empty.", { code: "OMEGA_MEMORY_EMPTY_SEALED_STORE" });`,
  );
  expect(said).toBe("The store is empty.\n");
}, 60_000);

it("who asked Node for the warnings gets them as Node gives them", () => {
  expect(printed(WARNS, {}, ["--trace-warnings"])).toContain("a small thing");
  const folder = mkdtempSync(path.join(tmpdir(), "omega-warnings-"));
  try {
    const file = path.join(folder, "warnings.txt");
    expect(printed(WARNS, { NODE_REDIRECT_WARNINGS: file })).toBe("");
    expect(readFileSync(file, "utf8")).toContain("a small thing");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);

it("the full screen gets such a row into its chat, also when it came before the chat stood", async () => {
  const rows: string[] = [];
  keepProgramWarnings(true);
  const warn = async (text: string): Promise<void> => {
    process.emitWarning(text, { code: "OMEGA_SANDBOX_STORE_UNLISTED" });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await warn("The first is not held.");
  expect(rows).toEqual([]);
  tellInChat((row) => void rows.push(row));
  expect(rows).toEqual(["The first is not held."]);
  await warn("The second is not held.");
  expect(rows).toEqual(["The first is not held.", "The second is not held."]);
});
