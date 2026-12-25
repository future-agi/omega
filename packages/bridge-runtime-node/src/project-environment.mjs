// What the project set in this process's environment by itself, for example from a .env file: the names, and for an address its host. As the
// Python bridge says it (sdks/python/omega_bridge/project_environment.py). Loaded before any code of the project.
const atStart = new Set(Object.keys(process.env));
const NAME =
  /^(?!FI_|OMEGA_|PYTHON|NODE_)[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|URL|BASE|ENDPOINT|HOST|PATH|NAME)$/;
export const setByProject = (name) =>
  !atStart.has(name) && typeof process.env[name] === "string" && process.env[name] !== "";
function host(value) {
  if (!value.includes("://")) return null;
  try {
    return new URL(value.trim()).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}
/** No other part of a value leaves this process. */
export const ownEnvironment = () =>
  Object.fromEntries(
    Object.keys(process.env)
      .filter((name) => NAME.test(name) && setByProject(name))
      .sort()
      .map((name) => [name, host(process.env[name])]),
  );
