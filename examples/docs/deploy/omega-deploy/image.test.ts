// The `omega deploy dockerfile` and `omega deploy build` commands of the `omega deploy` reference, run by the built
// CLI: what each one printed, what it wrote, and what it refused.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DOCKERFILE_DIR, IMAGE_STEPS, imageLines, main, runImageSession, type ImageSession } from "./image.ts";
import { SHOWN_HOME } from "./session.ts";

const OUT = `${SHOWN_HOME}/support-bot/${DOCKERFILE_DIR}`;

let ran: Promise<ImageSession> | undefined;
const session = () => (ran ??= runImageSession());

test("every command ends with the exit code the page gives", { timeout: 60_000 }, async () => {
  const done = await session();
  assert.deepEqual(done.runs.map((item) => [item.id, item.exit]), IMAGE_STEPS.map((item) => [item.id, item.exit]),
    done.runs.map((item) => `${item.id}: ${done.show(item.stderr)}`).join("\n"));
});

test("dockerfile --stdout prints the Dockerfile build builds and writes nothing", async () => {
  const done = await session();
  const stdout = done.runs[0]?.stdout ?? "";
  const lines = stdout.replace(/\n$/, "").split("\n");
  assert.match(lines[0] ?? "", /^# Omega deployment support-bot, revision 1: /);
  assert.equal(lines[1], "FROM omega-serve-runtime:local");
  assert.match(lines[2] ?? "", /^LABEL org\.omega\.deploy\.built-from="support-bot" /);
  assert.ok(lines.includes("ADD project.tar.gz /srv/omega/app/"), stdout);
  assert.match(done.runs[0]?.stderr ?? "", /^This Dockerfile is built with project\.tar\.gz and omega-sbom\.mjs beside it; /);
  assert.deepEqual(done.runs[0]?.written, []);
});

test("dockerfile writes the Dockerfile, the bundle and the SBOM collector under .omega/, and prints how to build it", async () => {
  const done = await session();
  assert.deepEqual(done.runs[1]?.written, ["support-bot/Dockerfile", "support-bot/omega-sbom.mjs", "support-bot/project.tar.gz"]);
  const lines = imageLines(done, "dockerfile");
  assert.equal(lines[0], `Wrote ${OUT}/Dockerfile for support-bot`);
  assert.equal(lines[1], `  Context         ${OUT}: Dockerfile, project.tar.gz, omega-sbom.mjs`);
  assert.equal(lines[2], "  FROM            omega-serve-runtime:local");
  assert.ok(lines.includes(`  Build it with   docker build --tag <ref> ${OUT}`), lines.join("\n"));
  // The Dockerfile on disk is the one --stdout printed, and the bundle beside it is the one it names.
  const written = done.files[`${DOCKERFILE_DIR}/Dockerfile`]?.toString("utf8");
  assert.equal(written, done.runs[0]?.stdout);
  const bundle = done.files[`${DOCKERFILE_DIR}/project.tar.gz`] ?? Buffer.alloc(0);
  const digest = createHash("sha256").update(bundle).digest("hex");
  assert.ok(written?.includes(`org.omega.deploy.bundle-sha256="${digest}"`), written);
  assert.ok(lines.some((line) => line.startsWith("  Bundle          3 files, sha256 ") && line.endsWith(digest)), lines.join("\n"));
});

test("dockerfile refuses an --out inside the project, outside its .omega/, and writes nothing there", async () => {
  const done = await session();
  const lines = imageLines(done, "dockerfile-inside-project");
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0] ?? "", /^--out .*\/support-bot\/docker is inside the project .*, so its next bundle would take in the files written there\. /);
  assert.equal(done.runs[2]?.dockerDir, false);
});

test("build refuses an r<N> tag before calling Docker: that form is reserved for local deployments' revisions", async () => {
  const done = await session();
  assert.deepEqual(imageLines(done, "build-reserved-tag"), [
    "Building support-bot as registry.example.com/team/support-bot:r5",
    "--tag ends in :r5; r<N> tags are reserved for local deployments' revisions. Choose another tag, such as :1.0."
  ]);
});

test("main prints one step's output, as the page's output blocks run it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main("dockerfile-inside-project");
  assert.equal(lines.length, 1);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

/** The bodies of the reference page's ```bash fences. */
function bashFences(): string[] {
  let text: string;
  try { text = readFileSync(new URL("../../../../docs/public-docs/reference/cli/deploy.md", import.meta.url), "utf8"); } catch { return []; }
  return [...text.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "");
}

test("the reference page shows every command this test runs, exactly as it runs it", () => {
  const fences = bashFences();
  const missing = IMAGE_STEPS.filter((item) => !fences.some((fence) => fence.includes(item.command))).map((item) => item.command);
  assert.deepEqual(missing, []);
});
