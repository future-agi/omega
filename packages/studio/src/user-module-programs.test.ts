import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { importUserModule, spawnUserShellCommand } from "./module-scope.js";

const NAME = "NoDefaultCurrentDirectoryInExePath";
const before = process.env[NAME];
const root = path.resolve(import.meta.dirname, "..");
afterEach(() => {
  if (before === undefined) delete process.env[NAME];
  else process.env[NAME] = before;
});

test("the user's module does not see what the command line set for its own helper programs", async () => {
  process.env[NAME] = "omega";
  await importUserModule("./src/boundary/fixtures/user-thread-factory.mjs", root);
  expect(process.env[NAME]).toBeUndefined();
});

test("the user's shell command does not see it either", async () => {
  process.env[NAME] = "omega";
  const child = spawnUserShellCommand(`node -p "process.env.${NAME} ?? 'not set'"`, root, {
    stdio: ["ignore", "pipe", "ignore"],
  });
  let said = "";
  child.stdout!.on("data", (chunk) => {
    said += String(chunk);
  });
  await new Promise((resolve) => child.once("close", resolve));
  expect(said.trim()).toBe("not set");
});

test("what the user set stays", async () => {
  process.env[NAME] = "1";
  await importUserModule("./src/boundary/fixtures/user-thread-factory.mjs", root);
  expect(process.env[NAME]).toBe("1");
});
