// The gitleaks self-test's archive checks (fix round 3 of OSS-CI-PUBLIC). gitleaks opens no archive
// unless --max-archive-depth is set (its default is 0), so a key committed inside a .zip or a .tar was
// read by neither the tree scan nor the change and history scans. adapters.mjs now passes
// GITLEAKS_ARCHIVE_DEPTH; these checks prove, against the pinned binary and with keys generated at run
// time (never committed), that a key inside each archive form gitleaks 8.30.1 opens is reported, in a
// tree and in a commit. The archives are written here byte by byte (a stored zip, a ustar tar, gzip
// from node:zlib), so the check needs no zip or tar binary on the runner.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, gzipSync } from "node:zlib";
import { gitleaks } from "./adapters.mjs";
import { freshAwsKeyId } from "./selftest-generated.mjs";
import { REPO_ROOT } from "./seeds.mjs";

const CONFIG = join(REPO_ROOT, "scripts/ci/security/gitleaks.toml");
const same = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

/** A zip archive holding one stored (uncompressed) file. Pure. */
export function zipOne(name, data) {
  const file = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(0x21, 12); // date: 1980-01-01
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4); // version made by
  central.writeUInt16LE(20, 6); // version needed
  central.writeUInt16LE(0x21, 14);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(file.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + file.length, 12);
  end.writeUInt32LE(local.length + file.length + data.length, 16);
  return Buffer.concat([local, file, data, central, file, end]);
}

/** A ustar archive holding one regular file. Pure. */
export function tarOne(name, data) {
  const header = Buffer.alloc(512);
  const put = (text, offset) => header.write(text, offset, "ascii");
  put(name, 0);
  put("0000644\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  put("00000000000\0", 136);
  put("        ", 148); // the checksum field counts as spaces while summing
  put("0", 156);
  put("ustar\0", 257);
  put("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, pad, Buffer.alloc(1024)]);
}

/** Each archive form gitleaks 8.30.1 opens, holding `creds.js` with its own fresh key: path -> bytes. */
function archives() {
  const creds = () => Buffer.from(`const key = "${freshAwsKeyId()}";\n`);
  return {
    "pkg/creds.zip": zipOne("creds.js", creds()),
    "pkg/creds.tar": tarOne("creds.js", creds()),
    "pkg/creds.tar.gz": gzipSync(tarOne("creds.js", creds())),
    "pkg/creds.js.gz": gzipSync(creds()),
  };
}

/** gitleaks names a file inside an archive `<archive>!<member>`; a gzip of one file by the archive. */
const expectedFor = (paths) => paths.map((path) => `${path.endsWith(".js.gz") ? path : `${path}!creds.js`}:aws-access-token`);

function inTempDir(prefix, body) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const git = (cwd, args) => execFileSync("git", ["-c", "user.name=omega-selftest", "-c", "user.email=selftest@invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });

function write(root, files) {
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  }
}

/** A key inside a zip, a tar, a tar.gz and a gzip is reported, in a tree and in a commit. */
export function archiveChecks(tools) {
  const tree = inTempDir("omega-archives-tree-", (root) => {
    const files = archives();
    write(root, files);
    const reported = gitleaks(tools, { mode: "dir", target: root, config: CONFIG }).map((item) => `${item.file}:${item.rule}`);
    const expected = expectedFor(Object.keys(files));
    return { tool: "gitleaks", seed: "(generated) a key inside a .zip, .tar, .tar.gz or .gz in a tree is reported", expected, reported, ok: same(reported, expected) };
  });
  const history = inTempDir("omega-archives-git-", (root) => {
    git(root, ["init", "-q"]);
    const files = archives();
    write(root, files);
    git(root, ["add", "--", ...Object.keys(files)]);
    git(root, ["commit", "-q", "-m", "add archives"]);
    const reported = gitleaks(tools, { mode: "git", target: root, config: CONFIG }).map((item) => `${item.file}:${item.rule}`);
    const expected = expectedFor(Object.keys(files));
    return { tool: "gitleaks", seed: "(generated) a key inside a committed .zip, .tar, .tar.gz or .gz is reported by a git scan", expected, reported, ok: same(reported, expected) };
  });
  return [tree, history];
}
