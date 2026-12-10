// The missing-container recovery with kept secret values: a managed deploy given two secrets keeps their values for the deployment.
// After a hand removal of the live container, status and start print a plain redeploy. Run from a shell that holds neither
// secret, that redeploy reuses the kept values as a plain redeploy, env set, scale and rollback do. It announces them once and
// boots the new revision with both. Fake Docker; no daemon.
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLocalDeploySecrets, readLocalRecord, type DockerRunner, type LocalDockerDeployOptions } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

const seam = vi.hoisted(() => ({ docker: undefined as DockerRunner | undefined }));
vi.mock("@omega/agent-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/agent-server")>();
  return {
    ...actual,
    deployLocalDocker: (opts: LocalDockerDeployOptions) => actual.deployLocalDocker({ ...opts, docker: seam.docker! }),
    revisionNamesProvenHere: (opts: Parameters<typeof actual.revisionNamesProvenHere>[0]) => actual.revisionNamesProvenHere({ ...opts, docker: seam.docker! })
  };
});

type FakeDocker = { readonly docker: DockerRunner; readonly fetch: (url: string) => Response; readonly containers: Map<string, { readonly running: boolean }> };
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "demo", PREFIX = "private", API = "omega-test-fixture-api", DB = "omega-test-fixture-database";
let base: string, root: string, fake: FakeDocker;
let bootSecrets: Record<string, string | undefined> | undefined;
const scope = () => ({ projectRoot: root, prefix: PREFIX, name: NAME });

beforeEach(async () => {
  base = mkdtempSync(path.join(tmpdir(), "omega-missing-kept-"));
  root = path.join(base, "project");
  const home = path.join(base, "home");
  mkdirSync(home);
  cpSync(FIXTURE, root, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  for (const key of ["API_KEY", "DB_PASSWORD", "OMEGA_LOCAL_DEPLOY_KEY"]) vi.stubEnv(key, undefined);
  const { fakeDocker } = await vi.importActual<{ fakeDocker: (options: { name: string; prefix: string; onServe: (args: readonly string[], env: NodeJS.ProcessEnv | undefined) => void }) => FakeDocker }>(
    "../../agent-server/src/deploy/testing/local-docker-fixture.js");
  bootSecrets = undefined;
  fake = fakeDocker({ name: NAME, prefix: PREFIX, onServe: (args, env) => {
    bootSecrets = Object.fromEntries(["API_KEY", "DB_PASSWORD"].filter((key) => args.some((word, index) => args[index - 1] === "--env" && word === key)).map((key) => [key, env?.[key]]));
    for (const value of [API, DB]) expect(args.some((word) => word.includes(value))).toBe(false);
  } });
  seam.docker = fake.docker;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });

async function run(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = [];
  const code = await deployCommand([...args], { env, print: (line) => lines.push(line), printError: (line) => lines.push(line) });
  const text = lines.join("\n");
  for (const value of [API, DB]) expect(text).not.toContain(value);
  return { code, text, lines };
}
const scoped = (...args: string[]) => [...args, "--local-docker", "--project", root, "--prefix", PREFIX, "--name", NAME];

describe("a missing live container's printed redeploy reuses the deployment's kept secret values", () => {
  it("container removed, then the plain redeploy from an empty shell boots revision 2 with both kept values", async () => {
    const first = await run(scoped("--secret", "API_KEY", "--secret", "DB_PASSWORD"), { API_KEY: API, DB_PASSWORD: DB });
    expect(first.code, first.text).toBe(0);
    expect(readLocalDeploySecrets(scope())).toEqual({ API_KEY: API, DB_PASSWORD: DB });
    expect(bootSecrets).toEqual({ API_KEY: API, DB_PASSWORD: DB });

    const live = readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 1)!.container;
    expect(fake.containers.delete(live)).toBe(true);

    bootSecrets = undefined;
    // The redeploy status and start print for a missing container: the plain deploy of this deployment.
    const again = await run(scoped());
    expect(again.code, again.text).toBe(0);
    expect(again.lines.filter((line) => line === "Using the kept values of API_KEY, DB_PASSWORD.")).toHaveLength(1);
    expect(again.text).not.toMatch(/records secrets this deploy does not pass|would run without/u);
    expect(bootSecrets).toEqual({ API_KEY: API, DB_PASSWORD: DB });
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    expect(readLocalDeploySecrets(scope())).toEqual({ API_KEY: API, DB_PASSWORD: DB });

    // Revision 2 boots in revision 1's place and serves.
    const boot = readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 2)!.container;
    expect(fake.containers.get(boot)).toMatchObject({ running: true });
  });
});
