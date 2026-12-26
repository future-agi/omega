import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { resolveTelemetryConfig } from "./config.js";
import { telemetryCommand } from "./telemetry-command.js";

it.each(["off", "on"])(
  "omega telemetry %s says so when the setting could not be kept, names the place to type it, and ends with an error",
  async (wish) => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-tel-not-kept-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    // As inside a chat, whose commands may not write into Omega's home.
    writeFileSync(path.join(home, "no-folder"), "");
    let out = "",
      err = "";
    const env = {
      HOME: home,
      OMEGA_HOME: path.join(home, "no-folder"),
      OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
    };
    const io = {
      env,
      allowInTest: true,
      stdout: { write: (text: string) => ((out += text), true) },
      stderr: { write: (text: string) => ((err += text), true) },
    };
    expect(await telemetryCommand([wish], io)).toBe(1);
    expect(out).toBe("");
    expect(err).toContain(`Not turned ${wish}`);
    expect(err).toContain("in a terminal, outside the chat");
    expect(await telemetryCommand([wish, "--json"], io)).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ ok: false });
    // Where it can be kept it is, and nothing else is said than before.
    out = err = "";
    const kept = { ...env, OMEGA_HOME: path.join(home, ".omega") };
    expect(await telemetryCommand([wish], { ...io, env: kept })).toBe(0);
    expect(err).toBe("");
    expect(resolveTelemetryConfig(kept, { allowInTest: true }).enabled).toBe(wish === "on");
  },
);
