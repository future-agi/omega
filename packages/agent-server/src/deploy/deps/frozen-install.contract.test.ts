// The contract the dependency stage relies on, checked against the real package managers (run with
// OMEGA_LIVE_INSTALL=1; it needs the npm registry): package.json and the lockfile as planInstall prunes them
// install with each manager's frozen, production-only command, with no Omega checkout anywhere near, and
// install the production dependency only. The same commands run inside the dependency image's builder.

import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installCommand } from "../stages/node-dependencies.js";
import { planInstall } from "./install-plan.js";
import { readPackageManifest } from "./package-manifest.js";

const LIVE = process.env.OMEGA_LIVE_INSTALL === "1";
const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const LOCKS = { npm: ["npm-lock.fixture.json", "package-lock.json"], pnpm: ["pnpm-lock.fixture.yaml", "pnpm-lock.yaml"], yarn: ["yarn-lock.fixture.txt", "yarn.lock"] } as const;
const run = promisify(execFile);
let work: string;

describe.skipIf(!LIVE)("pruned package.json and lockfile under the real package managers", () => {
  beforeAll(async () => { work = await mkdtemp(path.join(tmpdir(), "omega-frozen-install-")); });
  afterAll(async () => { await rm(work, { recursive: true, force: true }); });

  it.each(["npm", "pnpm", "yarn"] as const)("%s installs the pruned pair frozen, production only", async (manager) => {
    const project = path.join(work, `${manager}-project`);
    await mkdir(project, { recursive: true });
    await cp(path.join(FIXTURES, "package.fixture.json"), path.join(project, "package.json"));
    await cp(path.join(FIXTURES, LOCKS[manager][0]), path.join(project, LOCKS[manager][1]));
    const plan = planInstall(project, readPackageManifest(project).manifest)!;
    // The stage gets these two files and nothing else, in a directory with no Omega checkout beside it.
    const stage = path.join(work, "isolated", manager);
    await mkdir(stage, { recursive: true });
    for (const [name, text] of Object.entries(plan.files)) await writeFile(path.join(stage, name), text);
    const command = installCommand(plan)
      .replace("/tmp/pnpm-store", path.join(work, "pnpm-store")).replace("/tmp/yarn-cache", path.join(work, "yarn-cache"));
    const env = { ...process.env, CI: "true", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", COREPACK_HOME: path.join(work, "corepack") };
    const [binary, ...args] = command.split(" ");
    await run(binary!, args, { cwd: stage, env, timeout: 300_000 });
    const installed = (await readdir(path.join(stage, "node_modules"))).filter((name) => !name.startsWith("."));
    expect(installed).toEqual(["zod"]);
  }, 300_000);
});
