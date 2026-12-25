// Every field of the page that masks what is typed offers Show: it is KeyField, or the caller popover's own row, which has its own
// Show. A masked field written by hand elsewhere fails here, with its file's name, also
// one whose type is worked out (a button's, with "submit" in it, is no field's).
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const src = fileURLToPath(new URL("..", import.meta.url));

it("masks a key only in the field that can show it", () => {
  const masked = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (file) =>
      file.endsWith(".tsx") &&
      !file.endsWith(".test.tsx") &&
      /type=(?:"password"|\{(?![^}]*"submit"))/.test(readFileSync(`${src}/${file}`, "utf8")),
  );
  expect(masked.sort()).toEqual(["connection/CallerPopover.tsx", "connection/KeyField.tsx"]);
  for (const file of masked)
    expect(readFileSync(`${src}/${file}`, "utf8"), file).toMatch(/\{shown \? "Hide" : "Show"\}/);
});
