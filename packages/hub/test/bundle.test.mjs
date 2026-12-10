// The canonical bundle (omega-hub-bundle/v1): deterministic bytes, the registry checker's format, the
// catalog digest, a strict reader, and the publish fields `version` and `disclosure`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { REMIX_SUMMARY_PLACEHOLDER, buildCatalog, checkShape, derivedFrom, packEntry, publishFindings, readBundle, walk, writeBundle } from "../src/index.mjs";
import { REPO_ROOT, addEntry, tempRepo } from "./helpers.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const DISCLOSURE = {
  summary: "Prints a fixed greeting and exits; it calls no model.",
  network: "None.",
  files: "Reads nothing outside its folder. Writes nothing.",
  shell: "None.",
  background: "None. It exits when the line is printed.",
  credentials: "None. It needs no key."
};

test("packing the same folder twice, and after a touch, gives the same bytes", () => {
  const repo = tempRepo();
  try {
    const dir = addEntry(repo.root, "alpha");
    const first = packEntry(dir);
    for (const file of walk(dir).files) utimesSync(file.abs, new Date(2030, 0, 1), new Date(2030, 0, 1));
    const second = packEntry(dir);
    assert.equal(first.bundleSha256, second.bundleSha256);
    assert.equal(first.bundle.equals(second.bundle), true);
    assert.equal(first.bundleSha256, sha256(first.bundle));
    assert.equal(first.bundleBytes, first.bundle.length);
    assert.equal(first.bundle[9], 0xff, "the gzip OS byte does not depend on the host");
    assert.equal(first.schema, "omega-hub-bundle/v1");
    assert.equal(first.id, "alpha");
    assert.ok(first.files.every((file) => file.path.startsWith("entry/")));
  } finally {
    repo.cleanup();
  }
});

test("the tar inside matches the registry checker's canonical writer byte for byte", () => {
  // Reference: services/omega-hub-checker/src/pack.mjs `packCanonical` of the same members (hub-backend
  // 6a5d1f313). Pinned on the uncompressed tar, which does not depend on the zlib build.
  const files = [
    { name: "entry/omega.hub.json", data: Buffer.from('{"id":"tiny-entry"}\n') },
    { name: "entry/main.ts", data: Buffer.from("console.log(1);\n") },
    { name: "entry/Zeta.md", data: Buffer.from("z\n") },
    { name: "entry/sub/b.txt", data: Buffer.from("b\n") },
    { name: "source/skill/SKILL.md", data: Buffer.from("# s\n") }
  ];
  const bundle = writeBundle(files);
  assert.equal(sha256(gunzipSync(bundle)), "9afd9094d4005de95e1957320ac4a273c1a53be1117b4d95ab1776b67d64e25d");
  assert.equal(bundle.equals(writeBundle([...files].reverse())), true, "member order does not matter");
});

test("the bundle digest is the catalog digest, for a plain entry and for an Official entry with a source folder", () => {
  const catalog = buildCatalog(REPO_ROOT);
  for (const id of ["first-agent", "omega-coding-skills"]) {
    const packed = packEntry(path.join(REPO_ROOT, "hub", id));
    assert.equal(packed.digest, catalog.entries.find((entry) => entry.id === id).digest, id);
  }
  const skills = packEntry(path.join(REPO_ROOT, "hub", "omega-coding-skills"));
  assert.ok(skills.files.some((file) => file.path.startsWith("source/")), "the source folder travels under source/");
  const { entry, source } = readBundle(skills.bundle);
  assert.ok(entry.has("omega.hub.json"));
  assert.ok(source.size > 0);
});

test("readBundle returns what packEntry packed", () => {
  const repo = tempRepo();
  try {
    const dir = addEntry(repo.root, "alpha");
    const { entry, source } = readBundle(packEntry(dir).bundle);
    assert.deepEqual([...entry.keys()].sort(), walk(dir).files.map((file) => file.rel).sort());
    assert.equal(source.size, 0);
  } finally {
    repo.cleanup();
  }
});

test("packEntry refuses a symbolic link and a node_modules folder", () => {
  const repo = tempRepo();
  try {
    const linked = addEntry(repo.root, "linked");
    symlinkSync("/etc/hosts", path.join(linked, "hosts.txt"));
    assert.throws(() => packEntry(linked), /symbolic link/);
    const modules = addEntry(repo.root, "with-modules");
    mkdirSync(path.join(modules, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(modules, "node_modules", "x", "index.js"), "");
    assert.throws(() => packEntry(modules), /node_modules/);
  } finally {
    repo.cleanup();
  }
});

/** A tar of raw members (name, type flag, data), with a correct checksum, gzipped. */
function rawTar(members) {
  const blocks = [];
  for (const { name, type = "0", data = Buffer.alloc(0) } of members) {
    const block = Buffer.alloc(512);
    block.write(name, 0, "utf8");
    block.write("0000644\0", 100);
    block.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    block.write("        ", 148);
    block.write(type, 156);
    block.write("ustar\0", 257);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(block, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

test("readBundle refuses links, unsafe paths, stray folders, duplicates and data that is not gzip", () => {
  const manifest = { name: "entry/omega.hub.json", data: Buffer.from("{}") };
  assert.throws(() => readBundle(rawTar([manifest, { name: "entry/evil", type: "2" }])), /not a plain file/);
  assert.throws(() => readBundle(rawTar([manifest, { name: "entry/../../etc/x", data: Buffer.from("x") }])), /unsafe path/);
  assert.throws(() => readBundle(rawTar([manifest, { name: "/abs", data: Buffer.from("x") }])), /unsafe path/);
  assert.throws(() => readBundle(rawTar([manifest, { name: "other/x", data: Buffer.from("x") }])), /outside entry\/ and source\//);
  assert.throws(() => readBundle(rawTar([manifest, manifest])), /appears twice/);
  assert.throws(() => readBundle(rawTar([{ name: "entry/main.ts", data: Buffer.from("x") }])), /no entry\/omega.hub.json/);
  assert.throws(() => readBundle(Buffer.from("not a bundle")), /not gzip/);
});

test("publish needs a plain semver version and a complete disclosure; R1 checks both when present", () => {
  const file = "hub/alpha/omega.hub.json";
  const missing = publishFindings({}, file).map((item) => item.message);
  assert.deepEqual(missing, ["`version` is required to publish", "`disclosure` is required to publish"]);
  assert.deepEqual(publishFindings({ version: "1.0.0", disclosure: DISCLOSURE }, file), []);
  assert.match(publishFindings({ version: "1.0.0-beta.1", disclosure: DISCLOSURE }, file)[0].message, /MAJOR.MINOR.PATCH/);
  const short = publishFindings({ version: "1.0.0", disclosure: { ...DISCLOSURE, shell: "no", extra: "x" } }, file).map((item) => item.message);
  assert.ok(short.some((message) => message.includes("`disclosure.shell` must have 4 to 300 characters")));
  assert.ok(short.some((message) => message.includes("`disclosure.extra` is not a disclosure field")));
  const shape = checkShape({ version: "v1", disclosure: { summary: "too short" } }, file).map((item) => item.message);
  assert.ok(shape.some((message) => message.includes("`version` must be plain")));
  assert.ok(shape.some((message) => message.includes("`disclosure.summary` must have 20 to 200")));
  assert.ok(!shape.some((message) => message.includes("is not a hub field")), "version and disclosure are hub fields");
});

test("a version is strict SemVer: a leading zero is refused, so 1.0.3 and 1.0.03 cannot both exist", () => {
  const file = "hub/alpha/omega.hub.json";
  for (const good of ["0.0.0", "1.0.3", "10.20.30", "1.0.0"]) assert.deepEqual(publishFindings({ version: good, disclosure: DISCLOSURE }, file), [], good);
  for (const bad of ["1.0.03", "01.0.9", "1.00.0", "00.0.1"]) {
    assert.match(publishFindings({ version: bad, disclosure: DISCLOSURE }, file)[0]?.message ?? "", /MAJOR.MINOR.PATCH/, bad);
    assert.ok(checkShape({ version: bad }, file).some((item) => item.message.includes("`version` must be plain")), bad);
  }
  const schema = JSON.parse(readFileSync(path.join(REPO_ROOT, "packages", "hub", "schema", "omega.hub.schema.json"), "utf8"));
  const pattern = new RegExp(schema.properties.version.pattern);
  assert.ok(pattern.test("1.0.3") && !pattern.test("1.0.03") && !pattern.test("01.0.9"));
  const remix = new RegExp(schema.properties.remix_of.pattern);
  assert.ok(remix.test("future-agi/first-agent@1.0.0") && remix.test("first-agent") && !remix.test("future-agi/first-agent@1.0.03"));
});

test("a registry remix's summary starts with Derived from publisher/name, and the new --from placeholder is refused", () => {
  const file = "hub/alpha/omega.hub.json";
  const remix = (summary) => publishFindings({ version: "1.0.0", remix_of: "future-agi/first-agent@1.0.0", disclosure: { ...DISCLOSURE, summary } }, file).map((item) => item.message);
  assert.deepEqual(remix("Derived from future-agi/first-agent. Answers from a CSV file instead of chatting."), []);
  assert.ok(remix("Answers from a CSV file instead of chatting, with no model call.").some((message) => message.includes('starts with "Derived from future-agi/first-agent."')));
  assert.ok(remix(`Derived from future-agi/first-agent. ${REMIX_SUMMARY_PLACEHOLDER}`).some((message) => message.includes("still says")));
  assert.equal(derivedFrom("future-agi/first-agent@1.0.0"), "Derived from future-agi/first-agent.");
  assert.equal(derivedFrom("first-agent"), null);
  assert.deepEqual(publishFindings({ version: "1.0.0", remix_of: "first-agent", disclosure: DISCLOSURE }, file), [], "a checkout remix keeps its summary");
});
