// The GitHub release must attach an installable VS Code / Cursor extension (`.vsix`), not a tarball that
// `code --install-extension` cannot load, and the docs must say how to install it.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const workflow = read(".github/workflows/publish.yml");
const manifest = JSON.parse(read("integrations/vscode/package.json"));

test("vscode release asset: the GitHub release packages a .vsix and lists it in SHA256SUMS", () => {
  assert.ok(workflow.includes('package --no-dependencies --out "$OUT/omega-vscode-${VERSION}.vsix"'));
  assert.equal(
    (workflow.match(/--extra-checksum "\$OUT\/omega-vscode-\$\{VERSION\}\.vsix"/g) ?? []).length,
    2,
    "both unsigned and signed provenance steps include the .vsix in SHA256SUMS.txt",
  );
  assert.equal(
    (workflow.match(/--extra-checksum "\$OUT\/omega\.rb"/g) ?? []).length,
    2,
    "both unsigned and signed provenance steps include omega.rb in SHA256SUMS.txt",
  );
  assert.ok(workflow.includes("sha256sum -c SHA256SUMS.txt"));
  assert.ok(!/omega-vscode-[^\s"]*\.tar\.gz/.test(workflow), "no omega-vscode tarball is built or listed");
  assert.equal((workflow.match(/cp LICENSE integrations\/vscode\/LICENSE/g) ?? []).length, 2, "both package steps add the LICENSE");
});

test("vscode release asset: the manifest is publishable and packs only the bundle, README and LICENSE", () => {
  assert.deepEqual(manifest.files, ["dist/extension.js", "dist/omega-acp.mjs", "README.md", "LICENSE"]);
  assert.equal(manifest.main, "./dist/extension.js");
  assert.equal(manifest.publisher, "future-agi");
  assert.equal(manifest.private, undefined, "Marketplace and Open VSX packages must be public");
  assert.equal(manifest.repository?.url, "https://github.com/future-agi/omega.git");
});

test("vscode release asset: the protected publish job targets both marketplaces and runs the install smoke", () => {
  const job = workflow.slice(workflow.indexOf("\n  publish-vscode:"));
  assert.match(job, /VSCE_PAT: \$\{\{ secrets\.VSCE_PAT \}\}/);
  assert.match(job, /OVSX_PAT: \$\{\{ secrets\.OVSX_PAT \}\}/);
  assert.ok(job.includes("@vscode/vsce@3.2.2 publish"));
  assert.ok(job.includes("ovsx@0.10.2 publish"));
  assert.ok(job.includes("node scripts/release/vscode-extension-smoke.mjs --vsix"));
  assert.ok(job.includes("environment: vscode-publish"));
  const smokePath = join(root, "scripts/release/vscode-extension-smoke.mjs");
  assert.ok(existsSync(smokePath));
  const smoke = readFileSync(smokePath, "utf8");
  assert.ok(smoke.includes("session/prompt"));
  assert.ok(smoke.includes("--echo-test"));
});

test("vscode release asset: the docs give the install steps and are linked", () => {
  const page = read("docs/public-docs/get-started/editor-extension.md");
  assert.ok(page.includes("`code --install-extension omega-vscode-<version>.vsix`"));
  assert.ok(page.includes("`cursor --install-extension omega-vscode-<version>.vsix`"));
  assert.ok(page.includes("not on the VS Code Marketplace or Open VSX yet"));
  assert.ok(read("docs/public-docs/get-started/coding-agents.md").includes("(editor-extension.md)"));
  assert.ok(read("integrations/vscode/README.md").includes("get-started/editor-extension.md"));
});
