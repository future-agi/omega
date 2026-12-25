// How `omega serve` reads its run events wiring from the environment a deployment gives the container: the events
// address is the only switch; the key id is read once; the secret is read once from its one-shot file, which is then
// removed; neither the key id, the file's path nor the secret stays in the environment, reaches the worker running the
// project's code, or appears in a log line. Every way the wiring can be wrong fails closed and says which.
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";

const CALLBACK_ORIGINS = "OMEGA_RUN_CALLBACK_ORIGINS";
const CALLBACK_FILE = "OMEGA_RUN_CALLBACK_SECRET_FILE";
function callbackWiring(): NodeJS.ProcessEnv {
  return { OMEGA_DEPLOY_REVISION: "7", [CALLBACK_ORIGINS]: "https://hooks.example.com", [CALLBACK_FILE]: secretFile(randomBytes(32).toString("hex")) };
}

describe("direct callback configuration", () => {
  it("enables direct delivery with a separately provisioned one-shot key and strips callback settings", () => {
    const env = callbackWiring();
    const file = env[CALLBACK_FILE]!;
    const worker = withoutRunEventsCredential({ ...env, KEEP: "yes" });
    const events = readServeRunEvents(env);
    expect(events.state).toBe("on");
    expect(events.notices).toMatchObject({ directOrigins: ["https://hooks.example.com"], revision: 7 });
    expect(events.credential).toHaveProperty("directOrigins", ["https://hooks.example.com"]);
    expect(existsSync(file)).toBe(false);
    for (const name of [CALLBACK_ORIGINS, CALLBACK_FILE]) {
      expect(worker[name] === undefined).toBe(true);
      expect(env[name] === undefined).toBe(true);
    }
    expect(worker.KEEP).toBe("yes");
  });

  it("refuses mixed central and direct wiring after consuming both one-shot files", () => {
    const env = { ...wiring(), ...callbackWiring() };
    const centralFile = env.OMEGA_RUN_EVENTS_SECRET_FILE!;
    const directFile = env[CALLBACK_FILE]!;
    expect(() => readServeRunEvents(env)).toThrow(/exclusive/i);
    expect(existsSync(centralFile)).toBe(false);
    expect(existsSync(directFile)).toBe(false);
  });

  it("requires a bounded exact HTTPS origin allowlist rather than a wildcard or arbitrary URL", () => {
    for (const origins of ["", "*", "http://hooks.example.com", "https://hooks.example.com/path", "https://u@hooks.example.com", "https://hooks.example.com#x", "https://hooks.example.com?x", Array(33).fill("https://hooks.example.com").join(",")]) {
      const env = { ...callbackWiring(), [CALLBACK_ORIGINS]: origins };
      expect(() => readServeRunEvents(env)).toThrow(/origin/i);
    }
  });

  it("fails closed when the direct key is absent or cannot be removed without using relay credentials", () => {
    const missing = callbackWiring();
    delete missing[CALLBACK_FILE];
    expect(() => readServeRunEvents(missing)).toThrow(/callback.*secret/i);
    expect(() => readServeRunEvents(callbackWiring(), { unlink: () => { throw new Error("denied"); } })).toThrow(/callback.*secret/i);
    expect(() => readServeRunEvents({ ...callbackWiring(), OMEGA_RUN_EVENTS_KEY_ID: randomBytes(8).toString("hex") })).toThrow(/exclusive/i);
  });
});
import { deployEnvNameProblem, RESERVED_ENV_NAMES } from "../../deploy/protocol.js";
import { readServeRunEvents, RUN_EVENTS_ENV_NAMES, withoutRunEventsCredential } from "./config.js";

const SECRET = "test-run-events-secret-value";
const URL_VALUE = "http://127.0.0.1:9/deploy-telemetry/v1/dep-0123456789abcdef/run-events";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function secretFile(content = SECRET): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-run-events-config-"));
  dirs.push(dir);
  const file = path.join(dir, "secret");
  writeFileSync(file, content);
  chmodSync(file, 0o400);
  return file;
}

function wiring(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, OMEGA_RUN_EVENTS_URL: URL_VALUE, OMEGA_RUN_EVENTS_KEY_ID: "test-key-id", OMEGA_RUN_EVENTS_SECRET_FILE: secretFile(),
    OMEGA_DEPLOY_REVISION: "7", OMEGA_DEPLOY_ENV: "production", ...extra
  };
}

describe("the run events wiring", () => {
  it("names the four variables a deployment reserves for it, which a deploy refuses as a setting or a secret", () => {
    expect(RUN_EVENTS_ENV_NAMES).toEqual(["OMEGA_RUN_EVENTS_URL", "OMEGA_RUN_EVENTS_KEY_ID", "OMEGA_RUN_EVENTS_SECRET_FILE", "OMEGA_RUN_EVENTS_SECRET"]);
    expect(RESERVED_ENV_NAMES).toEqual(["OMEGA_SERVE_TOKEN", "OMEGA_DEPLOY_NAME", "OMEGA_DEPLOY_REVISION", "OMEGA_DEPLOY_PUBLIC_ORIGIN", ...RUN_EVENTS_ENV_NAMES,
      "OMEGA_PLATFORM_CREDENTIAL_DIGEST", "OMEGA_REVISION_CONTROL_DIGEST", "OMEGA_SERVE_PLATFORM_TOKEN_DIGEST"]);
    for (const name of RUN_EVENTS_ENV_NAMES) expect(deployEnvNameProblem(name), name).toBe(`${name} is set by the deployment itself; it cannot be a setting or a secret.`);
  });

  it("is off without an events address, and still keeps any credential names from the environment", () => {
    const env: NodeJS.ProcessEnv = { OMEGA_RUN_EVENTS_KEY_ID: "test-key-id", OMEGA_DEPLOY_REVISION: "7" };
    const events = readServeRunEvents(env);
    expect(events.state).toBe("off");
    expect(events.notices).toBeUndefined();
    expect(events.credential).toBeUndefined();
    expect(env.OMEGA_RUN_EVENTS_KEY_ID).toBeUndefined();
  });

  it("is on with the address, the key id, the one-shot secret file and the deployment stamp", () => {
    const env = wiring();
    const file = env.OMEGA_RUN_EVENTS_SECRET_FILE!;
    const events = readServeRunEvents(env);
    expect(events.state).toBe("on");
    expect(events.notices).toEqual({ environment: "production", revision: 7 });
    expect(events.credential).toEqual({ url: URL_VALUE, keyId: "test-key-id", secret: SECRET });
    // Read once, then removed; the key id and the path leave the environment.
    expect(existsSync(file)).toBe(false);
    expect(env.OMEGA_RUN_EVENTS_KEY_ID).toBeUndefined();
    expect(env.OMEGA_RUN_EVENTS_SECRET_FILE).toBeUndefined();
    expect(process.env.OMEGA_RUN_EVENTS_KEY_ID).toBeUndefined();
    expect(process.env.OMEGA_RUN_EVENTS_SECRET_FILE).toBeUndefined();
    const shown = JSON.stringify({ ...events, credential: undefined });
    expect(shown).not.toContain(SECRET);
    expect(shown).not.toContain("test-key-id");
  });

  it("drops a trailing newline from the secret file and takes production when the environment is not named", () => {
    const env = wiring({ OMEGA_RUN_EVENTS_SECRET_FILE: secretFile(`${SECRET}\n`) });
    delete env.OMEGA_DEPLOY_ENV;
    const events = readServeRunEvents(env);
    expect(events.credential?.secret).toBe(SECRET);
    expect(events.notices).toEqual({ environment: "production", revision: 7 });
  });

  it("with no secret file (a restart inside the same container) queues notices but sends none: no_secret", () => {
    const env = wiring();
    rmSync(env.OMEGA_RUN_EVENTS_SECRET_FILE!);
    const events = readServeRunEvents(env);
    expect(events).toEqual({ state: "no_secret", notices: { environment: "production", revision: 7 } });
  });

  it("refuses a secret in the environment (the retired wiring), warning with the name only, and sends nothing", () => {
    const lines: string[] = [];
    const env = wiring({ OMEGA_RUN_EVENTS_SECRET: SECRET });
    const file = env.OMEGA_RUN_EVENTS_SECRET_FILE!;
    const events = readServeRunEvents(env, { warn: (line) => lines.push(line) });
    expect(events.state).toBe("secret_in_env_refused");
    expect(events.credential).toBeUndefined();
    expect(events.notices).toEqual({ environment: "production", revision: 7 });
    expect(existsSync(file)).toBe(false);
    expect(env.OMEGA_RUN_EVENTS_SECRET).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("OMEGA_RUN_EVENTS_SECRET");
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("fails closed when the secret file cannot be removed: secret_not_removed, nothing sent", () => {
    const env = wiring();
    const events = readServeRunEvents(env, { unlink: () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); } });
    expect(events.state).toBe("secret_not_removed");
    expect(events.credential).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it("without a key id sends nothing: no_key_id", () => {
    const env = wiring();
    delete env.OMEGA_RUN_EVENTS_KEY_ID;
    const events = readServeRunEvents(env);
    expect(events.state).toBe("no_key_id");
    expect(events.credential).toBeUndefined();
  });

  it("without a valid revision or environment queues nothing, so a run that names a webhook is refused", () => {
    for (const revision of [undefined, "", "0", "1.5", "seven"]) {
      const env = wiring();
      if (revision === undefined) delete env.OMEGA_DEPLOY_REVISION; else env.OMEGA_DEPLOY_REVISION = revision;
      const events = readServeRunEvents(env);
      expect(events.state, String(revision)).toBe("invalid_revision");
      expect(events.notices).toBeUndefined();
      expect(events.credential).toBeUndefined();
    }
    for (const environment of ["Production", "", "a".repeat(33), "pre view"]) {
      const events = readServeRunEvents(wiring({ OMEGA_DEPLOY_ENV: environment }));
      expect(events.state, environment).toBe("invalid_environment");
      expect(events.notices).toBeUndefined();
    }
  });

  it("a check run's server queues and sends nothing", () => {
    const events = readServeRunEvents(wiring({ OMEGA_RUN_SOURCE: "check" }));
    expect(events.state).toBe("check_run");
    expect(events.notices).toBeUndefined();
    expect(events.credential).toBeUndefined();
  });

  it("the worker's environment never holds any of the four names", () => {
    const worker = withoutRunEventsCredential({ ...wiring({ OMEGA_RUN_EVENTS_SECRET: SECRET }), KEEP: "yes" });
    for (const name of RUN_EVENTS_ENV_NAMES) expect(worker[name], name).toBeUndefined();
    expect(worker.KEEP).toBe("yes");
    expect(worker.OMEGA_DEPLOY_REVISION).toBe("7");
  });
});
