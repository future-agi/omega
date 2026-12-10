import { deployEnvNameProblem, RESERVED_ENV_NAMES } from "../../../../packages/sdk/dist/deploy-client/protocol.js";
import { BRIDGE_HOST_RESERVED_ENV_NAMES } from "../../../../packages/studio-adapter-bridge/dist/host-reserved-env.js";

function allCases(name) {
  let variants = [""];
  for (const char of name) {
    variants = variants.flatMap((prefix) => char === "_" ? [prefix + char] : [prefix + char, prefix + char.toLowerCase()]);
  }
  return variants;
}

const groups = {
  deployment: RESERVED_ENV_NAMES,
  proxy: ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY"].flatMap(allCases),
  bridge: BRIDGE_HOST_RESERVED_ENV_NAMES.filter((name) => name.startsWith("OMEGA_BRIDGE_")),
  bridgePrefix: ["OMEGA_BRIDGE_", "OMEGA_BRIDGE_FUTURE_42"],
  layout: ["OMEGA_LAYOUT_H_CHILD_IDENTITY"],
  invalid: ["", "9START", "HAS-DASH", "HAS.DOT", "HAS SPACE", "ONE=VALUE", "é", "NAME\n"],
  ordinary: [
    "APP_PORT", "PORT", "PATH", "LANG", "LOG_LEVEL", "DATABASE_URL", "APP_MODE", "REGION", "FEATURE_FLAG_2", "_LOCAL",
    "mySetting", "MY_DIGEST", "OMEGA_PLATFORM_CREDENTIAL_DIGEST_NOTE", "omega_deploy_name", "OMEGA_BRIDGE", "Omega_BRIDGE_PORT",
    "OMEGA_LAYOUT_H_CHILD_IDENTITY_NOTE", "HTTP_PROXY_URL", "LOCAL_NO_PROXY", "OMEGA_SERVE_NO_STUDIO",
  ],
};
const table = Object.entries(groups).flatMap(([group, names]) => names.map((name) => ({
  group, name, problem: deployEnvNameProblem(name) ?? null,
})));
console.log(JSON.stringify(table));
