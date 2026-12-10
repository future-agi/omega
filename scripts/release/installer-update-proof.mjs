#!/usr/bin/env node
// Prove what `omega update` does for the bundle install.sh installs: it is the self-updating bundle,
// never an npm-managed package, even though install.sh installs it with npm into its own node_modules,
// and it really replaces itself when the release server offers a newer version.
//
//   node scripts/release/installer-update-proof.mjs --bundle packages/cli/dist-bundle --work <empty dir> [--receipt <file>]
//
// Runs the real install.sh (its OMEGA_INSTALL_TEST_BUNDLE_DIR seam installs the packed bundle without a
// rebuild) into an isolated HOME, starts a loopback release server that logs every request, and checks:
//   - `omega update` with no release server: says none is configured, exits 1, sends no request;
//   - `omega update --check` with OMEGA_RELEASE_BASE_URL: GET /stable/latest.json reaches the server;
//   - `omega update --yes`: reads latest.json, reports up to date, downloads nothing, exits 0;
//   - `omega update rollback`: points back at install.sh, never at an npm package;
//   - a newer version whose download does not match the published sha256: `--yes` refuses, exits 1,
//     and `omega --version` still prints the installed version;
//   - a download that matches its sha256 but is the wrong artifact: the installed version under the
//     newer version's name, the registry package (another manifest name, a release identity) that
//     install.sh would no longer recognise as its own, or the newer version with a bin that lost its
//     exec bit, without apply-bundle-swap.sh or without held-name-guard.cjs: `--yes` refuses, nothing
//     changes, and no staging copy is left beside the install;
//   - a newer version with the right sha256 (this bundle repacked at the next patch version): `--check`
//     reports it, `--yes` downloads exactly latest.json and the tarball, swaps the install in place, keeps
//     the copy it replaced at node_modules/@omega/.cli.previous and exits 0; `omega --version` then prints
//     the new version through the same command link, and install.sh's receipt is untouched;
//   - `omega update rollback` (no request) swaps the kept copy back: `omega --version` prints the installed
//     version again through the same link, the release rolled back from is kept, and a second rollback
//     returns to it; nothing is left beside the install but the install, the kept copy and the user's own
//     directory there;
//   - a user's own files (in the install directory, in a directory of theirs beside the CLI under
//     node_modules/@omega, next to the command link, and in the working directory) keep their type, mode
//     and bytes through every update and both rollbacks;
//   - no output names an npm install command or a third-party-held @omega/* name.
// Then `install.sh uninstall` must remove the swapped install, kept copy included (it still recognises it as its own).
// Exits 1 on the first failed check.

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmod, cp, lstat, mkdir, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "./coordinates.mjs";
import { run, runChecked } from "./lib/npm.mjs";

const NPM_COMMAND = /\bnpm\s+(?:i|install)\b/;
const HELD = /@omega\/[a-z0-9-]+/;

/** A loopback release server. `offer` sets what latest.json names; every request is logged. */
export function releaseServer() {
  const requests = [];
  let offered = null;
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    const base = `http://127.0.0.1:${server.address().port}`;
    if (request.method === "GET" && request.url === "/stable/latest.json" && offered) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ version: offered.version, url: `${base}/stable/omega-cli-${offered.version}.tgz`, sha256: offered.sha256 }));
      return;
    }
    if (request.method === "GET" && offered?.bytes && request.url === `/stable/omega-cli-${offered.version}.tgz`) {
      response.writeHead(200, { "content-type": "application/gzip", "content-length": offered.bytes.length });
      response.end(offered.bytes);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const offer = (next) => {
    offered = next;
  };
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests, offer, url: `http://127.0.0.1:${server.address().port}` })));
}

/** The next patch version: 0.0.1 → 0.0.2 (a prerelease suffix is dropped). */
export function nextPatchVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) throw new Error(`not a version: ${version}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

/**
 * This bundle repacked at `version` (plus `fields`), laid out as npm pack does (everything under
 * package/). `alter` may change the unpacked copy first (drop a file, clear an exec bit).
 */
export async function repackBundle(bundle, work, label, version, fields = {}, alter = async () => {}) {
  const stage = path.join(work, `repack-${label}`);
  await cp(bundle, path.join(stage, "package"), { recursive: true });
  const manifestPath = path.join(stage, "package", "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, version, ...fields }, null, 2)}\n`);
  await alter(path.join(stage, "package"));
  const tarball = path.join(stage, `omega-cli-${version}.tgz`);
  // COPYFILE_DISABLE keeps macOS tar from adding AppleDouble (._*) entries for extended attributes.
  await runChecked("tar", ["-czf", tarball, "-C", stage, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const bytes = await readFile(tarball);
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * Each file's type, mode and sha256 (a symlink's target; "missing" when nothing is there), keyed by path: two equal
 * results mean no file was changed, moved, removed or replaced.
 */
export async function userFileStates(files) {
  const states = {};
  for (const file of files) {
    const stat = await lstat(file).catch(() => null);
    if (!stat) states[file] = "missing";
    else if (stat.isSymbolicLink()) states[file] = `link ${await readlink(file)}`;
    else if (!stat.isFile()) states[file] = `not a file (mode ${stat.mode.toString(8)})`;
    else states[file] = `file ${(stat.mode & 0o7777).toString(8)} ${createHash("sha256").update(await readFile(file)).digest("hex")}`;
  }
  return states;
}

export async function installerUpdateProof({ bundle, work, installer = path.join(REPO_ROOT, "install.sh") }) {
  const { version } = JSON.parse(await readFile(path.join(bundle, "package.json"), "utf8"));
  const next = nextPatchVersion(version);
  const home = path.join(work, "home");
  const binDir = path.join(work, "bin");
  const installDir = path.join(work, "share", "omega");
  await mkdir(home, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, LANG: process.env.LANG ?? "C", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", NPM_CONFIG_UPDATE_NOTIFIER: "false" };
  const installerEnv = { ...env, OMEGA_INSTALL_TEST_BUNDLE_DIR: bundle, OMEGA_BIN_DIR: binDir, OMEGA_INSTALL_DIR: installDir };
  const receipt = { bundle, version, next, installer, platform: `${process.platform}-${process.arch}`, node: process.version, checks: [] };
  const check = (name, ok, detail) => {
    receipt.checks.push({ name, ok, ...detail });
    process.stdout.write(`${ok ? "ok  " : "FAIL"} ${name}\n`);
    if (!ok) throw new Error(`${name}: ${JSON.stringify(detail).slice(0, 2000)}`);
  };
  const omega = path.join(binDir, "omega");
  const keptDir = path.join(installDir, "node_modules", "@omega", ".cli.previous");
  const server = await releaseServer();
  server.offer({ version, sha256: "0".repeat(64) });
  const before = () => server.requests.length;
  let swapped = false;
  try {
    const install = await run("bash", [installer], { cwd: work, env: installerEnv });
    check("install.sh installs the bundle", install.code === 0, { exit: install.code, tail: install.stdout.slice(-400) + install.stderr.slice(-800) });
    const link = await readlink(omega).catch(() => "");
    const ownerPath = path.join(installDir, ".omega-install-owner");
    const owner = await readFile(ownerPath, "utf8").catch(() => "");
    check("the command links into install.sh's own node_modules, beside its owner receipt", link === path.join(installDir, "node_modules", ".bin", "omega") && owner.startsWith("omega-cli-install-owner-v1\n"), { link });

    // A user's own files where the swap and the rollbacks work: no update or rollback may change, move or remove one.
    const userFiles = [
      path.join(installDir, "my-notes.txt"),
      path.join(installDir, "node_modules", "@omega", "my-files", "notes.txt"),
      path.join(binDir, "my-tool"),
      path.join(work, "my-project", "notes.md")
    ];
    for (const file of userFiles) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `the user's own ${path.basename(file)}\n`, { mode: file.endsWith("my-tool") ? 0o755 : 0o644 });
    }
    const userBefore = await userFileStates(userFiles);

    const outputs = [];
    const omegaRun = async (args, extraEnv = {}) => {
      const result = await run(omega, args, { cwd: work, env: { ...env, ...extraEnv } });
      outputs.push(`${result.stdout}${result.stderr}`);
      return { args: args.join(" "), exit: result.code, out: `${result.stdout}${result.stderr}`.trim().split("\n").slice(0, 6) };
    };

    let sent = before();
    const unset = await omegaRun(["update"]);
    check("omega update with no release server says so, exits 1 and sends nothing", unset.exit === 1 && unset.out.join("\n").includes("no release server is configured") && before() === sent, unset);

    const configured = { OMEGA_RELEASE_BASE_URL: server.url };
    sent = before();
    const checkRun = await omegaRun(["update", "--check"], configured);
    const asked = server.requests.slice(sent);
    check("omega update --check reads the configured release server", checkRun.exit === 0 && asked.includes("GET /stable/latest.json"), { ...checkRun, requests: asked });

    sent = before();
    const yes = await omegaRun(["update", "--yes"], configured);
    const yesAsked = server.requests.slice(sent);
    check("omega update --yes compares with the server and downloads nothing when up to date", yes.exit === 0 && yes.out.join("\n").includes("up to date") && yesAsked.length === 1 && yesAsked[0] === "GET /stable/latest.json", { ...yes, requests: yesAsked });

    const rollback = await omegaRun(["update", "rollback"]);
    check("omega update rollback points back at install.sh", rollback.out.join("\n").includes("install.sh"), rollback);

    const newer = await repackBundle(bundle, work, "newer", next);
    const tarballRequest = `GET /stable/omega-cli-${next}.tgz`;
    const wrongArtifacts = [
      { label: "the installed version under the newer version's name", artifact: await repackBundle(bundle, work, "same", version), refusal: `its manifest says version ${version}, not ${next}` },
      {
        label: "the registry package",
        artifact: await repackBundle(bundle, work, "registry", next, { name: "@future-agi/omega", omegaRelease: { version: 1, name: "@future-agi/omega" } }),
        refusal: "it is the package npm installs from a registry"
      },
      {
        label: `${next} with a bin that is not executable`,
        artifact: await repackBundle(bundle, work, "no-exec", next, {}, (dir) => chmod(path.join(dir, "omega-launch.cjs"), 0o644)),
        refusal: "omega-launch.cjs is not executable"
      },
      {
        label: `${next} without the swap helper`,
        artifact: await repackBundle(bundle, work, "no-swap", next, {}, (dir) => rm(path.join(dir, "apply-bundle-swap.sh"))),
        refusal: "it has no apply-bundle-swap.sh"
      },
      {
        label: `${next} without the held-name guard`,
        artifact: await repackBundle(bundle, work, "no-guard", next, {}, (dir) => rm(path.join(dir, "held-name-guard.cjs"))),
        refusal: "it has no held-name-guard.cjs"
      }
    ];
    const swapRemnants = async () => (await readdir(path.join(installDir, "node_modules", "@omega")).catch(() => [])).filter((name) => name.startsWith(".omega-swap-"));
    for (const { label, artifact, refusal } of wrongArtifacts) {
      server.offer({ version: next, sha256: artifact.sha256, bytes: artifact.bytes });
      sent = before();
      const wrong = await omegaRun(["update", "--yes"], configured);
      const wrongAsked = server.requests.slice(sent);
      const unchanged = await omegaRun(["--version"]);
      const remnants = await swapRemnants();
      check(
        `a download that matches its sha256 but is ${label} is refused and nothing changes`,
        wrong.exit === 1 && wrong.out.join("\n").includes(refusal) && wrongAsked.join(",") === `GET /stable/latest.json,${tarballRequest}` && unchanged.out[0] === version && remnants.length === 0,
        { ...wrong, requests: wrongAsked, versionAfter: unchanged.out[0], remnants }
      );
    }
    server.offer({ version: next, sha256: createHash("sha256").update("not the tarball").digest("hex"), bytes: newer.bytes });
    sent = before();
    const tampered = await omegaRun(["update", "--yes"], configured);
    const tamperedAsked = server.requests.slice(sent);
    const stillOld = await omegaRun(["--version"]);
    check(
      `a newer version (${next}) whose download does not match its sha256 is refused and nothing changes`,
      tampered.exit === 1 && tampered.out.join("\n").includes("refused to install") && tamperedAsked.join(",") === `GET /stable/latest.json,${tarballRequest}` && stillOld.out[0] === version,
      { ...tampered, requests: tamperedAsked, versionAfter: stillOld.out[0] }
    );

    server.offer({ version: next, sha256: newer.sha256, bytes: newer.bytes });
    sent = before();
    const offered = await omegaRun(["update", "--check"], configured);
    check(`omega update --check reports ${next} as available`, offered.exit === 0 && offered.out.join("\n").includes(`omega ${next} is available`) && server.requests.slice(sent).join(",") === "GET /stable/latest.json", offered);

    sent = before();
    const update = await omegaRun(["update", "--yes"], configured);
    const updateAsked = server.requests.slice(sent);
    check(
      `omega update --yes downloads ${next}, verifies it and swaps install.sh's install in place`,
      update.exit === 0 && update.out.join("\n").includes(`updated omega ${version} → ${next}`) && updateAsked.join(",") === `GET /stable/latest.json,${tarballRequest}`,
      { ...update, requests: updateAsked }
    );
    const keptVersion = async () => JSON.parse(await readFile(path.join(keptDir, "package.json"), "utf8").catch(() => "{}")).version;
    check(
      `omega update --yes keeps ${version} beside the install for omega update rollback`,
      update.out.join("\n").includes(`kept omega ${version} at ${keptDir}`) && (await keptVersion()) === version,
      { ...update, keptVersion: await keptVersion() }
    );
    swapped = true;
    const after = await omegaRun(["--version"]);
    const installed = JSON.parse(await readFile(path.join(installDir, "node_modules", "@omega", "cli", "package.json"), "utf8").catch(() => "{}"));
    const linkAfter = await readlink(omega).catch(() => "");
    const ownerAfter = await readFile(ownerPath, "utf8").catch(() => "");
    check(
      `the same omega command now runs ${next}, and install.sh's link and receipt are untouched`,
      after.exit === 0 && after.out[0] === next && installed.version === next && linkAfter === link && ownerAfter === owner,
      { versionAfter: after.out[0], installedVersion: installed.version, linkAfter }
    );
    const userAfterSwap = await userFileStates(userFiles);
    check("the refused downloads and the swap leave every user file as it was", JSON.stringify(userAfterSwap) === JSON.stringify(userBefore), { before: userBefore, after: userAfterSwap });

    sent = before();
    const current = await omegaRun(["update", "--yes"], configured);
    check(`after the swap, --yes finds ${next} up to date and downloads nothing`, current.exit === 0 && current.out.join("\n").includes("up to date") && server.requests.slice(sent).join(",") === "GET /stable/latest.json", current);

    const besideInstall = async () => (await readdir(path.join(installDir, "node_modules", "@omega")).catch(() => [])).sort().join(",");
    for (const [from, to] of [[next, version], [version, next]]) {
      sent = before();
      const back = await omegaRun(["update", "rollback"]);
      const now = await omegaRun(["--version"]);
      const linkNow = await readlink(omega).catch(() => "");
      const ownerNow = await readFile(ownerPath, "utf8").catch(() => "");
      const userNow = await userFileStates(userFiles);
      check(
        `omega update rollback puts ${to} back through the same command, keeps ${from}, leaves every user file as it was, and sends nothing`,
        back.exit === 0 && back.out.join("\n").includes(`rolled back omega ${from} → ${to}`) && now.out[0] === to && (await keptVersion()) === from &&
          linkNow === link && ownerNow === owner && (await besideInstall()) === ".cli.previous,cli,my-files" &&
          JSON.stringify(userNow) === JSON.stringify(userBefore) && before() === sent,
        { ...back, versionAfter: now.out[0], keptVersion: await keptVersion(), beside: await besideInstall(), userFiles: userNow, requests: server.requests.slice(sent) }
      );
    }

    const offending = outputs.filter((text) => NPM_COMMAND.test(text) || HELD.test(text));
    check("no update output names an npm install command or an @omega/* package", offending.length === 0, { offending });
    receipt.requests = server.requests;
    receipt.ok = true;
  } catch (error) {
    receipt.ok = false;
    receipt.error = String(error.message ?? error).slice(0, 4000);
  } finally {
    server.server.close();
    const uninstall = await run("bash", [installer, "uninstall"], { cwd: work, env: installerEnv });
    const linkGone = (await readlink(omega).catch(() => null)) === null;
    const keptGone = (await readdir(keptDir).catch(() => null)) === null;
    receipt.uninstall = { exit: uninstall.code, afterSwap: swapped, commandLinkRemoved: linkGone, keptCopyRemoved: keptGone, tail: (uninstall.stdout + uninstall.stderr).slice(-600) };
  }
  return receipt;
}

async function main() {
  const { values } = parseArgs({ options: { bundle: { type: "string" }, work: { type: "string" }, receipt: { type: "string" } } });
  if (!values.bundle || !values.work) {
    process.stderr.write("usage: installer-update-proof.mjs --bundle <packages/cli/dist-bundle> --work <empty dir> [--receipt <file>]\n");
    process.exit(2);
  }
  const receipt = await installerUpdateProof({ bundle: path.resolve(values.bundle), work: path.resolve(values.work) });
  if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(receipt, null, 2)}\n`);
  const uninstalled = receipt.uninstall?.exit === 0 && receipt.uninstall?.commandLinkRemoved === true && receipt.uninstall?.keptCopyRemoved === true;
  process.stdout.write(
    `installer update proof ${receipt.ok ? "PASSED" : `FAILED: ${receipt.error}`} (${receipt.checks.filter((entry) => entry.ok).length}/${receipt.checks.length} checks, ` +
      `uninstall exit ${receipt.uninstall?.exit}${receipt.uninstall?.afterSwap ? " after the swap" : ""}, command link removed ${receipt.uninstall?.commandLinkRemoved}, kept copy removed ${receipt.uninstall?.keptCopyRemoved})\n`
  );
  process.exit(receipt.ok && uninstalled ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`installer-update-proof failed: ${error.stack ?? error}\n`);
    process.exit(1);
  });
}
