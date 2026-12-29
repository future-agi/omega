// The memory package carries TrajectDB's engine as text in one of its own files, which has no package.json of its own to
// find a license by. The notice lies in the memory package, and a bundle that takes the engine in has to repeat it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { VERSION } from "../build/trajectdb-wasm.mjs";
import { thirdPartyNotices } from "./third-party-notices.mjs";

const ENGINE = "packages/memory/dist/trajectdb/engine-bytes.generated.js";
const memory = new URL("../../packages/memory/", import.meta.url);
const notice = await readFile(new URL("THIRD-PARTY-NOTICES", memory), "utf8");

async function noticesOf(input) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-notices-trajectdb-")));
  const put = async (file, text) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  try {
    await put(
      "packages/memory/package.json",
      JSON.stringify({ name: "@omega/memory", version: "1.0.0" }),
    );
    await put("packages/memory/THIRD-PARTY-NOTICES", notice);
    await put(input, "export const x = 1;\n");
    const metafile = { outputs: { "out.js": { inputs: { [input]: { bytesInOutput: 10 } } } } };
    return await thirdPartyNotices({ metafile, baseDir: root, repoRoot: root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the notice is of the release the engine is from, with the license text of that release", async () => {
  assert.ok(notice.startsWith(`===== TrajectDB ${VERSION} =====`));
  const license = notice.slice(notice.indexOf("--- LICENSE ---\n") + "--- LICENSE ---\n".length);
  assert.equal(
    createHash("sha256").update(license).digest("hex"),
    "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
  );
});

test("the memory package ships the notice", async () => {
  assert.ok(
    JSON.parse(await readFile(new URL("package.json", memory), "utf8")).files.includes(
      "THIRD-PARTY-NOTICES",
    ),
  );
});

test("a bundle with the engine repeats the notice, and one without it does not", async () => {
  assert.ok((await noticesOf(ENGINE)).includes(notice.trimEnd()));
  assert.ok(!(await noticesOf("packages/memory/dist/index.js")).includes("TrajectDB"));
});
