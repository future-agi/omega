// The installer proof's own logic; the proof itself runs the real install.sh (see its header).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT } from "./coordinates.mjs";
import { nextPatchVersion } from "./installer-update-proof.mjs";

test("the offered newer version is the next patch version, and junk is refused", () => {
  assert.equal(nextPatchVersion("0.0.1"), "0.0.2");
  assert.equal(nextPatchVersion("1.9.9"), "1.9.10");
  assert.equal(nextPatchVersion("2.0.0-rc.1"), "2.0.1");
  assert.throws(() => nextPatchVersion("latest"), /not a version/);
});

test("the proof swaps to a newer version, not only the up-to-date path, then rolls back and forward again", () => {
  const source = readFileSync(path.join(REPO_ROOT, "scripts", "release", "installer-update-proof.mjs"), "utf8");
  for (const leg of ['includes("refused to install")', "it is the package npm installs from a registry", "its manifest says version ${version}, not ${next}", "includes(`omega ${next} is available`)", "includes(`updated omega ${version} → ${next}`)", "afterSwap: swapped", "includes(`kept omega ${version} at ${keptDir}`)", '["update", "rollback"]', "includes(`rolled back omega ${from} → ${to}`)", "[[next, version], [version, next]]", "keptCopyRemoved: keptGone", "const userBefore = await userFileStates(userFiles);", "const userAfterSwap = await userFileStates(userFiles);", "const userNow = await userFileStates(userFiles);", 'path.join(installDir, "node_modules", "@omega", "my-files", "notes.txt")', "JSON.stringify(userAfterSwap) === JSON.stringify(userBefore)", "JSON.stringify(userNow) === JSON.stringify(userBefore)", '=== ".cli.previous,cli,my-files"']) {
    assert.ok(source.includes(leg), `installer-update-proof.mjs checks ${leg}`);
  }
  // The user files' snapshot is taken before the wrong-artifact refusals, so it covers every later step (C4 LOW, mutant Z1).
  assert.ok(source.indexOf("const userBefore = await userFileStates(userFiles);") < source.indexOf("const wrongArtifacts = ["));
});

test("the proof plants a user file in each of the four places the swap and the rollbacks work", () => {
  const source = readFileSync(path.join(REPO_ROOT, "scripts", "release", "installer-update-proof.mjs"), "utf8");
  const block = /^ {4}const userFiles = \[\n([\s\S]*?)\n {4}\];$/m.exec(source)?.[1] ?? "";
  assert.deepEqual(
    block.split("\n").map((line) => line.trim().replace(/,$/, "")),
    ['path.join(installDir, "my-notes.txt")', 'path.join(installDir, "node_modules", "@omega", "my-files", "notes.txt")', 'path.join(binDir, "my-tool")', 'path.join(work, "my-project", "notes.md")'],
    "one in the install directory, one in a directory of the user's beside the CLI, one next to the command link and one in the working directory"
  );
  // What makes those the four places: install.sh installs into installDir and links the command into binDir, and every omega run starts in work.
  for (const place of ["OMEGA_BIN_DIR: binDir, OMEGA_INSTALL_DIR: installDir", 'const omega = path.join(binDir, "omega");', "run(omega, args, { cwd: work,"]) {
    assert.ok(source.includes(place), `installer-update-proof.mjs has ${place}`);
  }
});

test("a user file counts as changed when its bytes, mode or type change, or it is moved away; an untouched one does not", async () => {
  // Imported here, so that only this test fails where the proof has no user-file check.
  const { userFileStates } = await import("./installer-update-proof.mjs");
  const dir = mkdtempSync(path.join(tmpdir(), "iup-user-files-"));
  try {
    const [notes, tool, gone] = ["notes.txt", "tool", "gone.txt"].map((name) => path.join(dir, name));
    writeFileSync(notes, "mine\n");
    writeFileSync(tool, "#!/bin/sh\n");
    chmodSync(tool, 0o755);
    writeFileSync(gone, "mine too\n");
    const files = [notes, tool, gone, path.join(dir, "never-there")];
    const before = await userFileStates(files);
    assert.deepEqual(Object.keys(before), files);
    assert.match(before[tool], /^file 755 [0-9a-f]{64}$/);
    assert.equal(before[path.join(dir, "never-there")], "missing");
    assert.deepEqual(await userFileStates(files), before, "nothing changed");
    writeFileSync(notes, "mine!\n");
    chmodSync(tool, 0o644);
    renameSync(gone, `${gone}.moved`);
    symlinkSync(`${gone}.moved`, gone);
    const after = await userFileStates(files);
    for (const file of [notes, tool, gone]) assert.notEqual(after[file], before[file], `${path.basename(file)} counts as changed`);
    assert.equal(after[gone], `link ${gone}.moved`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
