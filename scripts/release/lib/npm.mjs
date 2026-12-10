// Run npm with nothing from the operator's machine: its own HOME, XDG dirs, user config, global git
// config and cache, so no saved token or registry setting can leak into a release step, and a step
// cannot fall back to a registry the caller did not name.

import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** An isolated environment rooted at `home`; `npmrc` lines go into its user config. */
export async function isolatedNpmEnv(home, npmrcLines = []) {
  await mkdir(path.join(home, ".config"), { recursive: true });
  await mkdir(path.join(home, ".cache"), { recursive: true });
  const userconfig = path.join(home, ".npmrc");
  await writeFile(userconfig, npmrcLines.length > 0 ? `${npmrcLines.join("\n")}\n` : "", { mode: 0o600 });
  await writeFile(path.join(home, ".gitconfig"), "");
  const env = {};
  for (const key of ["PATH", "LANG", "TERM", "TMPDIR", "SYSTEMROOT"]) if (process.env[key] !== undefined) env[key] = process.env[key];
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    NPM_CONFIG_USERCONFIG: userconfig,
    NPM_CONFIG_GLOBALCONFIG: path.join(home, "npm-globalrc-unused"),
    NPM_CONFIG_CACHE: path.join(home, ".npm"),
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    NPM_CONFIG_FUND: "false",
    NPM_CONFIG_AUDIT: "false",
    NO_UPDATE_NOTIFIER: "1"
  };
}

/** The npm that ships with the running Node (beside process.execPath), never one found elsewhere. */
export function npmCommand() {
  const bin = path.dirname(process.execPath);
  return process.platform === "win32" ? path.join(bin, "npm.cmd") : path.join(bin, "npm");
}

/** Run a command; resolves { code, stdout, stderr } and never throws on a non-zero exit. */
export function run(command, args, { cwd, env, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Run, and throw with the output when it fails. */
export async function runChecked(command, args, options = {}) {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    throw new Error(`${path.basename(command)} ${args.join(" ")} exited ${result.code}\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-2000)}`);
  }
  return result;
}
