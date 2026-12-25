// Stands in for core's omega-version.js where no Omega package.json can be read (usage-event-version.test.mjs).
export const OMEGA_VERSION_FALLBACK = "0.0.0-dev";
export function omegaVersion() {
  return OMEGA_VERSION_FALLBACK;
}
