import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { rememberEnvKey } from "../unnamed-model.js";
import { prepareChatTuiLaunch } from "./entry.js";

/** The full screen fetches each provider's model list at the start. A chat that runs on no provider yet sends no key for it. */
const scratch = mkdtempSync(path.join(tmpdir(), "omega-model-list-env-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function modelListEnv(args: readonly string[], agreed = false) {
  const root = mkdtempSync(path.join(scratch, "case-"));
  const workspace = path.join(root, "work");
  mkdirSync(workspace);
  const env = {
    HOME: root,
    OMEGA_HOME: path.join(root, ".omega"),
    OPENAI_API_KEY: "fake-env-key",
    CI: "true",
  };
  mkdirSync(env.OMEGA_HOME);
  if (agreed) rememberEnvKey(env, "OPENAI_API_KEY");
  const launch = await prepareChatTuiLaunch(
    [...args, "--workspace", workspace],
    { env, workspace },
    { skipOsc11Probe: true },
  );
  launch.disposeRejectionHandler();
  return launch.appProps.modelListEnv;
}

describe("the keys a full-screen launch may use for its model list", () => {
  it("none while no provider was chosen", async () => {
    for (const args of [["--no-onboarding"], ["--demo"], ["--backend", "echo"]]) {
      const env = await modelListEnv(args);
      expect(env, args.join(" ")).toBeDefined();
      expect(env, args.join(" ")).not.toHaveProperty("OPENAI_API_KEY");
      expect(env, args.join(" ")).toHaveProperty("OMEGA_HOME");
    }
  });

  it("the environment as it is once one was: by name, or with a yes to the key", async () => {
    expect(await modelListEnv(["--backend", "openai"])).toBeUndefined();
    expect(await modelListEnv(["--no-onboarding"], true)).toBeUndefined();
  });
});
