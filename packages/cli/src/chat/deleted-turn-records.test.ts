/** Notes of past turns name a user by this key. It is on disk, so a note that is there already must name the same user after a change. */
import { expect, it } from "vitest";
import { userKey } from "./deleted-turn-records.js";

it.each([
  [undefined, "1d8fc6ceb1f94c6326d6d5483d258fcb2e179e9869325b245d105c2219bf69fd"],
  ["dana", "501e1a816f4352c9f9f9dcf43577c8d0ed0e3c4f3e67c9ccb94449f5dec8e9e7"],
  ['d"a', "f4a4c3e5c84685094b04a02e39f1b329739c3670ed6bd0158cbb63d76113483c"],
])("the user %s keeps the key", (user, key) => {
  expect(userKey(user)).toBe(key);
});
