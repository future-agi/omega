import { spawnSync } from "node:child_process";
import { resolveOmegaBin } from "./omega-bin.mjs";

const STATUS_ARGS = ["connect", "status", "--json"];
const READY_SOURCES = new Set(["stored", "env", "local"]);

/**
 * Read the public, redacted Omega Connect setup receipt. This is deliberately
 * a local readiness check: it does not construct a provider or make a model
 * request, and it never returns command output or secret-bearing values.
 */
export function readOpenAiOauthReadiness(options = {}) {
  const env = options.env ?? process.env;
  const run = options.run ?? spawnSync;
  let result;
  try {
    result = run(options.omegaBin ?? resolveOmegaBin(env), STATUS_ARGS, {
      cwd: options.cwd ?? process.cwd(),
      env,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    return unavailableReadiness();
  }

  let parsed;
  try {
    parsed = JSON.parse(String(result?.stdout ?? ""));
  } catch {
    return unavailableReadiness();
  }

  const credentials = parsed?.setupOnboarding?.credentials;
  const ready = Array.isArray(credentials?.readyBackends)
    ? credentials.readyBackends.find((entry) =>
      entry?.backend === "openai" && /\boauth\b/iu.test(String(entry?.label ?? ""))
    )
    : undefined;
  const source = typeof ready?.source === "string" && READY_SOURCES.has(ready.source)
    ? ready.source
    : undefined;
  const verified = result?.status === 0 && ready !== undefined && credentials?.valuesPrinted === false;

  if (!verified) {
    return {
      verified: false,
      status: result?.status === 0 ? "missing" : "unavailable",
      vendor: "openai",
      mode: "oauth",
      valuesPrinted: credentials?.valuesPrinted === false,
      check: "omega-connect-status-v1",
    };
  }

  return {
    verified: true,
    status: "ready",
    vendor: "openai",
    mode: "oauth",
    source,
    valuesPrinted: false,
    check: "omega-connect-status-v1",
  };
}

function unavailableReadiness() {
  return {
    verified: false,
    status: "unavailable",
    vendor: "openai",
    mode: "oauth",
    valuesPrinted: null,
    check: "omega-connect-status-v1",
  };
}
