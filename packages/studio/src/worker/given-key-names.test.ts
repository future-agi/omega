// The variable that a key given in Studio's page is set as reaches the worker, for every provider the page lists. The path of a
// Vertex AI key file goes into OMEGA_VERTEX_CREDS, which nothing but such a key may write: not a project's env, not another
// revision of the host, not a message without the flag.
import { describe, expect, it } from "vitest";
import { bridgeChildEnvironment } from "../boundary/bridge-child-environment.js";
import { ONE_KEY_PROVIDER } from "../keys/one-key.js";
import { STUDIO_PROVIDERS, studioProvider } from "../keys/providers.js";
import { StudioEnvironment } from "../project/env.js";
import { validateStudioSessionEnvRevision } from "./spawn.js";
import { applyWorkerEnvValues } from "./worker-env.js";

const NAME = "OMEGA_VERTEX_CREDS";
const FILE = "/keys/made-up-0009.json";
const revision =
  (name: string, value: string | null, sessionKeys: boolean): (() => void) =>
  () =>
    validateStudioSessionEnvRevision({
      inherited: {},
      patch: { [name]: value },
      effective: value === null ? {} : { [name]: value },
      sessionKeys,
    });

describe("a key given in the page", () => {
  it.each(
    [...STUDIO_PROVIDERS, ONE_KEY_PROVIDER].map(({ id, sessionVariable }) => [id, sessionVariable]),
  )("of %s is set and forgotten in %s, by the host and in the worker", (_id, name) => {
    expect(revision(name, "a-key", true)).not.toThrow();
    expect(revision(name, null, true)).not.toThrow();
    const worker: NodeJS.ProcessEnv = {};
    applyWorkerEnvValues({ [name]: "a-key" }, worker, true);
    expect(worker).toEqual({ [name]: "a-key" });
    applyWorkerEnvValues({ [name]: null }, worker, true);
    expect(worker).toEqual({});
  });

  it("of Vertex AI takes the variable that core reads first", () => {
    expect(studioProvider("vertex")!.sessionVariable).toBe(NAME);
    expect(studioProvider("vertex")!.variables[0]).toBe(NAME);
  });
});

describe("OMEGA_VERTEX_CREDS from anybody else", () => {
  it("is refused in a project's env, and the project is told the name it can use", () => {
    const target: NodeJS.ProcessEnv = {};
    const apply = () => new StudioEnvironment(target).apply({ [NAME]: FILE }, "The project env");
    expect(apply).toThrow("a project names its key file in GOOGLE_APPLICATION_CREDENTIALS.");
    expect(apply).not.toThrow(FILE);
    expect(target).toEqual({});
  });

  it("is refused in a revision and in a message that no given key made", () => {
    expect(revision(NAME, FILE, false)).toThrow("reserved for the host (omega)");
    expect(revision(NAME, null, false)).toThrow("reserved for the host (omega)");
    const worker: NodeJS.ProcessEnv = {};
    expect(() => applyWorkerEnvValues({ [NAME]: FILE }, worker)).toThrow(
      "reserved for the host (omega)",
    );
    expect(worker).toEqual({});
  });

  it("lets no other name of Omega's through beside it", () => {
    for (const name of [
      NAME.toLowerCase(),
      "OMEGA_VERTEX_SA",
      "OMEGA_VERTEX_PROJECT",
      "OMEGA_HOME",
    ]) {
      expect(revision(name, FILE, true), name).toThrow("reserved for the host (omega)");
      expect(() => applyWorkerEnvValues({ [NAME]: FILE, [name]: FILE }, {}, true), name).toThrow(
        name,
      );
    }
  });

  it("does not reach a Python child, from either writer", () => {
    const env = bridgeChildEnvironment({
      launch: { PATH: "/usr/bin" },
      applied: { [NAME]: FILE },
      session: { [NAME]: FILE },
    });
    expect({ ...env }).toEqual({ PATH: "/usr/bin" });
  });
});
