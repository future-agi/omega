/** Display grouping for Omega packages (the site's reference.config.json overrides this). */
export function packageGroup(name) {
  if (!name.startsWith("@omega/")) return {};
  const short = name.slice("@omega/".length);
  let subgroup = "Core";
  if (/-provider$/.test(short)) subgroup = "Providers";
  else if (/-adapter$/.test(short)) subgroup = "Adapter kits";
  else if (["cli", "bench"].includes(short)) subgroup = "Tooling";
  return { group: "Agent framework", subgroup };
}
