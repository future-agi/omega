// tool-forge-exposure-policy - decide how forged tools enter a member turn.
//
// Heavy benches need lean prompts, but lean must not mean "no forge." This
// component keeps the forge meta-tools available while making durable forged
// archives searchable/direct according to explicit policy.

import { fileURLToPath } from "node:url";

export const TOOL_FORGE_EXPOSURE_POLICY_PROTOCOL = "omega-tool-forge-exposure-policy/v0";

function envFlag(env, name, defaultValue = true) {
  const value = env && Object.prototype.hasOwnProperty.call(env, name) ? String(env[name]) : "";
  if (!value) return !!defaultValue;
  if (/^(0|false|off|no)$/i.test(value)) return false;
  if (/^(1|true|on|yes)$/i.test(value)) return true;
  return !!defaultValue;
}

function envNumber(env, name, defaultValue) {
  const raw = env && Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : defaultValue;
}

export function isHeavyToolBench(benchmark) {
  return benchmark === "swe" || benchmark === "tb2";
}

export function toolForgeExposurePolicy({ benchmark = "", env = process.env } = {}) {
  const bench = String(benchmark || "");
  const heavy = isHeavyToolBench(bench);
  const leanToolBench = heavy && envFlag(env, "OMEGA_ORG_LEAN_TOOL_BENCH", true);
  const exposeForgeMetaTools = envFlag(env, "OMEGA_FORGE_META_TOOLS", true);
  const exposeImproveTool = exposeForgeMetaTools && envFlag(env, "OMEGA_FORGE_IMPROVE_TOOL", true);
  const searchableForgeArchive = envFlag(env, "OMEGA_FORGE_SEARCH_ARCHIVE", true);
  const includeM1Tools = bench === "gaia" || bench === "finance";

  let directArchiveLimit;
  if (bench === "arc") {
    directArchiveLimit = envNumber(env, "OMEGA_TOOL_SEARCH_ARC_DIRECT_TOP", 0);
  } else if (leanToolBench) {
    directArchiveLimit = envNumber(env, "OMEGA_TOOL_SEARCH_HEAVY_DIRECT_TOP", 0);
  } else {
    directArchiveLimit = envNumber(env, "OMEGA_TOOL_SEARCH_DIRECT_TOP", 14);
  }

  return {
    protocol: TOOL_FORGE_EXPOSURE_POLICY_PROTOCOL,
    benchmark: bench,
    heavy,
    leanToolBench,
    exposeForgeMetaTools,
    exposeImproveTool,
    searchableForgeArchive,
    directArchiveLimit,
    includeM1Tools,
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[tool-forge-exposure-policy-selftest] FAIL " + name);
    }
  };

  const tb2 = toolForgeExposurePolicy({ benchmark: "tb2", env: {} });
  ok("tb2 stays lean", tb2.leanToolBench === true && tb2.directArchiveLimit === 0);
  ok("tb2 still exposes forge meta-tools", tb2.exposeForgeMetaTools === true && tb2.exposeImproveTool === true);
  ok("tb2 keeps forged archive searchable", tb2.searchableForgeArchive === true);

  const sweDirect = toolForgeExposurePolicy({ benchmark: "swe", env: { OMEGA_TOOL_SEARCH_HEAVY_DIRECT_TOP: "2" } });
  ok("heavy direct archive override works", sweDirect.directArchiveLimit === 2);

  const gaia = toolForgeExposurePolicy({ benchmark: "gaia", env: {} });
  ok("gaia uses normal archive preload and m1 tools", gaia.leanToolBench === false && gaia.directArchiveLimit === 14 && gaia.includeM1Tools === true);

  const arc = toolForgeExposurePolicy({ benchmark: "arc", env: {} });
  ok("arc direct archive default is zero", arc.directArchiveLimit === 0 && arc.searchableForgeArchive === true);

  const disabledMeta = toolForgeExposurePolicy({ benchmark: "tb2", env: { OMEGA_FORGE_META_TOOLS: "0" } });
  ok("meta off also disables improve", disabledMeta.exposeForgeMetaTools === false && disabledMeta.exposeImproveTool === false);

  const disabledSearch = toolForgeExposurePolicy({ benchmark: "swe", env: { OMEGA_FORGE_SEARCH_ARCHIVE: "0" } });
  ok("search archive can be disabled", disabledSearch.searchableForgeArchive === false);

  const heavyNotLean = toolForgeExposurePolicy({ benchmark: "tb2", env: { OMEGA_ORG_LEAN_TOOL_BENCH: "0", OMEGA_TOOL_SEARCH_DIRECT_TOP: "5" } });
  ok("heavy lean mode can be disabled", heavyNotLean.leanToolBench === false && heavyNotLean.directArchiveLimit === 5);

  console.log("[tool-forge-exposure-policy-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  runSelftest();
}
