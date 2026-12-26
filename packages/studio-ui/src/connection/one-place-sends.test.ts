// The page sends with a person's key in one place, StudioConnection.sendAs: there a request of somebody who is no longer signed in is
// dropped. A second place would not know. Everything in the page's source that can reach a network is listed here with its reason.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../", import.meta.url));
const SENDS =
  /\bfetch\(|\bnew (?:EventSource|XMLHttpRequest|WebSocket|WebTransport|StudioClient)\b|\bsendBeacon\b/gu;
/** How often each file sends, and why it may. Only the first one uses the key of the person who is signed in. */
const ALLOWED: Readonly<Record<string, readonly [count: number, why: string]>> = {
  "connection/connection.ts": [2, "the one place, and the client that it gives out"],
  "connection/link-offer.ts": [2, "asks whose the key of a link is, before anybody uses it"],
  "connection/server-kind.ts": [1, "the public health answer, without a key"],
  "app/lazy-part.tsx": [1, "the page itself, without a key"],
  "app/chunk-reimport.ts": [1, "a file of the page, without a key"],
  "threads/ImportThread.tsx": [1, "another deployment, with the key typed for it"],
};

const files = (folder: string): string[] =>
  readdirSync(path.join(SRC, folder), { withFileTypes: true }).flatMap((entry) => {
    const name = path.posix.join(folder, entry.name);
    if (entry.isDirectory()) return name === "testing" ? [] : files(name);
    return /\.tsx?$/u.test(entry.name) && !/\.test[.-]/u.test(entry.name) ? [name] : [];
  });
/** Words in comments and in code that the page only shows (a snippet to copy) send nothing. */
const code = (text: string) =>
  text.replace(/`(?:[^`\\]|\\.)*`/gsu, "``").replace(/\/\*.*?\*\/|\/\/[^\n]*/gsu, "");

it("sends with a person's key in one place alone", () => {
  const found = Object.fromEntries(
    files("")
      .map((name) => [
        name,
        [...code(readFileSync(path.join(SRC, name), "utf8")).matchAll(SENDS)].length,
      ])
      .filter(([, count]) => count !== 0),
  );
  expect(found).toEqual(
    Object.fromEntries(Object.entries(ALLOWED).map(([name, [count]]) => [name, count])),
  );
});
