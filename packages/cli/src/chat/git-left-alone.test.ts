/** Said once, when it holds, and never where git is in use. */
import { expect, it } from "vitest";
import { GIT_LEFT_ALONE, saysGitLeftAlone } from "./git-left-alone.js";

it("is said once, as soon as it is known, with the way out", () => {
  let isAlone = false;
  const says = saysGitLeftAlone("/shop", (folder) => folder === "/shop" && isAlone);
  expect(says()).toBeUndefined();
  isAlone = true;
  expect(says()).toBe(GIT_LEFT_ALONE);
  expect(says()).toBeUndefined();
  expect(GIT_LEFT_ALONE).toContain("/trust");
});

it("asks as soon as the chat begins, so that a long look has ended at the first message", async () => {
  const asked: string[] = [];
  saysGitLeftAlone("/shop", (folder) => asked.push(folder) === 0);
  await new Promise((resolve) => setImmediate(resolve));
  expect(asked).toEqual(["/shop"]);
});

it.skipIf(process.platform === "win32")("is never said on another system than Windows", () => {
  expect(saysGitLeftAlone(process.cwd())()).toBeUndefined();
});
