import { resolveFutureAgiTracingConfig } from "@omega/core";

/** Inspect automatic FI configuration without creating an exporter or printing any values. */
export async function main(env: Readonly<Record<string, string | undefined>> = process.env) {
  const missing = ["FI_API_KEY", "FI_SECRET_KEY"].filter((name) => !env[name]?.trim());
  const config = resolveFutureAgiTracingConfig(env);
  const state = {
    credentials: missing.length === 0 ? "both present (not validated)" : `missing: ${missing.join(", ")}`,
    automaticFutureAgi: config === undefined ? "not configured" : "configured (delivery not checked)",
    contentCapture: config === undefined ? "not applicable" : config.captureContent ? "on" : "off"
  };
  console.log(JSON.stringify(state, null, 2));
  return state;
}
