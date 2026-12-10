import { fileURLToPath } from "node:url";

export const AUTOPILOT_PROMOTION_POLICY_PROTOCOL = "omega-autopilot-promotion-policy/v0";

const ENABLE_VALUES = new Set(["1", "true", "on", "yes", "enabled", "enable", "gated", "canary", "auto", "autonomous"]);
const DISABLE_VALUES = new Set(["0", "false", "off", "no", "disabled", "disable", "observe", "observe-only", "dry-run"]);

function clean(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function explicitEnvDecision(env = process.env) {
  if (!env || !Object.prototype.hasOwnProperty.call(env, "OMEGA_AUTOPILOT_PROMOTE")) return null;
  const raw = clean(env.OMEGA_AUTOPILOT_PROMOTE);
  if (!raw) return null;
  if (ENABLE_VALUES.has(raw)) {
    return {
      protocol: AUTOPILOT_PROMOTION_POLICY_PROTOCOL,
      enabled: true,
      mode: raw === "1" || raw === "true" || raw === "on" || raw === "yes" ? "operator-env" : raw,
      reason: "env-override-on",
      source: "env",
    };
  }
  if (DISABLE_VALUES.has(raw)) {
    return {
      protocol: AUTOPILOT_PROMOTION_POLICY_PROTOCOL,
      enabled: false,
      mode: "observe-only",
      reason: "env-override-off",
      source: "env",
    };
  }
  return {
    protocol: AUTOPILOT_PROMOTION_POLICY_PROTOCOL,
    enabled: false,
    mode: "observe-only",
    reason: "env-override-unrecognized",
    source: "env",
    raw,
  };
}

function scaleValueDecision(value) {
  if (value === true) return { enabled: true, mode: "gated", reason: "scale-enabled" };
  if (value === false || value == null) return { enabled: false, mode: "observe-only", reason: "scale-disabled" };
  if (typeof value === "number") {
    return value > 0
      ? { enabled: true, mode: "gated", reason: "scale-numeric-enabled" }
      : { enabled: false, mode: "observe-only", reason: "scale-numeric-disabled" };
  }
  if (typeof value === "string") {
    const raw = clean(value);
    if (ENABLE_VALUES.has(raw)) return { enabled: true, mode: raw === "1" || raw === "true" ? "gated" : raw, reason: "scale-enabled" };
    if (DISABLE_VALUES.has(raw)) return { enabled: false, mode: "observe-only", reason: "scale-disabled" };
    return { enabled: false, mode: "observe-only", reason: "scale-unrecognized", raw };
  }
  if (typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, "enabled")) return scaleValueDecision(value.enabled);
    if (Object.prototype.hasOwnProperty.call(value, "promote")) return scaleValueDecision(value.promote);
    if (Object.prototype.hasOwnProperty.call(value, "mode")) return scaleValueDecision(value.mode);
  }
  return { enabled: false, mode: "observe-only", reason: "scale-unsupported" };
}

export function autopilotPromotionDecision({ env = process.env, scale = {} } = {}) {
  const envDecision = explicitEnvDecision(env);
  if (envDecision) return envDecision;
  const value = scale && Object.prototype.hasOwnProperty.call(scale, "autopilotPromote")
    ? scale.autopilotPromote
    : null;
  const decision = scaleValueDecision(value);
  return {
    protocol: AUTOPILOT_PROMOTION_POLICY_PROTOCOL,
    enabled: decision.enabled === true,
    mode: decision.mode || (decision.enabled ? "gated" : "observe-only"),
    reason: decision.reason || (decision.enabled ? "scale-enabled" : "scale-disabled"),
    source: "scale",
    ...(decision.raw ? { raw: decision.raw } : {}),
  };
}

export function autopilotPromotionEnv(baseEnv = process.env, { scale = {} } = {}) {
  const decision = autopilotPromotionDecision({ env: baseEnv, scale });
  const env = { ...baseEnv };
  if (decision.enabled) env.OMEGA_AUTOPILOT_PROMOTE = "1";
  return { env, decision };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass++;
    else {
      fail++;
      console.error("[autopilot-promotion-policy-selftest] FAIL " + name);
    }
  };
  ok("default is observe-only", autopilotPromotionDecision({ env: {}, scale: {} }).enabled === false);
  ok("env 1 enables promotion", autopilotPromotionDecision({ env: { OMEGA_AUTOPILOT_PROMOTE: "1" }, scale: {} }).enabled === true);
  ok("env 0 overrides scale true", autopilotPromotionDecision({ env: { OMEGA_AUTOPILOT_PROMOTE: "0" }, scale: { autopilotPromote: true } }).enabled === false);
  ok("scale true enables gated promotion", autopilotPromotionDecision({ env: {}, scale: { autopilotPromote: true } }).mode === "gated");
  ok("scale string gated enables promotion", autopilotPromotionDecision({ env: {}, scale: { autopilotPromote: "gated" } }).enabled === true);
  ok("scale observe disables promotion", autopilotPromotionDecision({ env: {}, scale: { autopilotPromote: "observe-only" } }).enabled === false);
  const envOut = autopilotPromotionEnv({ KEEP: "1" }, { scale: { autopilotPromote: "gated" } });
  ok("promotion env injects runtime switch", envOut.env.OMEGA_AUTOPILOT_PROMOTE === "1" && envOut.env.KEEP === "1");
  console.log("[autopilot-promotion-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
