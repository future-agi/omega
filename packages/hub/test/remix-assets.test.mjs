// `omega hub new --from` remixes (W5-B06-2, W5-B06-3): copied images keep their bytes, and an entry
// whose files live in a `source` folder is refused before anything is written.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { remixFiles } from "../src/index.mjs";
import { REPO_ROOT, addEntry, tempRepo } from "./helpers.mjs";

const TODAY = "2026-10-08";

// A 1x1 PNG and a 1x1 baseline JPEG, both decodable.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAASABIAAD/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwAGBgYGBgYKBgYKDgoKCg4SDg4ODhIXEhISEhIXHBcXFxcXFxwcHBwcHBwcIiIiIiIiJycnJycsLCwsLCwsLCws/9sAQwEHBwcLCgsTCgoTLh8aHy4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4u/90ABAAB/9oADAMBAAIRAxEAPwDTooor9JOQ/9k=",
  "base64"
);

/** What `omega hub new` and the registry remix do with the files: write each `content` as it is. */
function write(dir, files) {
  for (const file of files) {
    mkdirSync(path.dirname(path.join(dir, file.rel)), { recursive: true });
    writeFileSync(path.join(dir, file.rel), file.content);
  }
}

test("the image fixtures start with the PNG and JPEG signatures", () => {
  assert.equal(PNG.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(JPEG.subarray(0, 3).toString("hex"), "ffd8ff");
  assert.equal(JPEG.subarray(-2).toString("hex"), "ffd9");
});

test("a remix keeps PNG and JPEG files byte for byte", () => {
  const repo = tempRepo();
  try {
    const source = addEntry(repo.root, "alpha");
    mkdirSync(path.join(source, "assets"), { recursive: true });
    writeFileSync(path.join(source, "logo.png"), PNG);
    writeFileSync(path.join(source, "assets", "photo.jpg"), JPEG);
    const files = remixFiles(source, { id: "my-alpha", author: "octocat", added: TODAY });
    const target = path.join(repo.root, "remixes", "my-alpha");
    write(target, files);
    assert.ok(readFileSync(path.join(target, "logo.png")).equals(PNG), "logo.png changed");
    assert.ok(readFileSync(path.join(target, "assets", "photo.jpg")).equals(JPEG), "assets/photo.jpg changed");
    for (const rel of ["README.md", "main.mjs", "package.json"]) assert.ok(readFileSync(path.join(target, rel)).equals(readFileSync(path.join(source, rel))), `${rel} changed`);
    const manifest = JSON.parse(String(files.find((file) => file.rel === "omega.hub.json").content));
    assert.equal(manifest.id, "my-alpha");
    assert.equal(manifest.remix_of, "alpha");
  } finally {
    repo.cleanup();
  }
});

test("a remix of a source-backed entry (omega-coding-skills) is refused before any file is written", () => {
  const repo = tempRepo();
  try {
    const source = path.join(REPO_ROOT, "hub", "omega-coding-skills");
    assert.equal(JSON.parse(readFileSync(path.join(source, "omega.hub.json"), "utf8")).source, "skills");
    const target = path.join(repo.root, "remixes", "my-coding-skills");
    let message = "";
    assert.throws(
      () => write(target, remixFiles(source, { id: "my-coding-skills", author: "octocat", added: TODAY })),
      (error) => {
        message = error instanceof Error ? error.message : String(error);
        return true;
      }
    );
    assert.match(message, /omega-coding-skills/);
    assert.match(message, /"skills"/);
    assert.match(message, /copy/i);
    assert.equal(existsSync(target) && readdirSync(target).length > 0, false, "a file was written");
  } finally {
    repo.cleanup();
  }
});
