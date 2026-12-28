// What a message may tell a person to install for a package that a project imports and does not have. Omega's own files
// import its packages as `@omega/<name>`. npm has them under their published names, and a package that npm has under
// the short name is somebody else's, so a message never tells anyone to install that name alone.

const PUBLISHED_PREFIX = "@future-agi/omega",
  SHORT_SCOPE = "@omega/";
/** `ship.libraries` of release/distribution.json, without the scope (install-name.test.ts compares the two). */
const PUBLISHED_LIBRARIES: ReadonlySet<string> = new Set(
  (
    "memory core sdk studio-protocol studio-ui agent-harness bench browser-tools-provider code-worker-adapter " +
    "gateway model-provider-adapter model-chat-provider model-response-provider realtime-adapter " +
    "realtime-room-provider realtime-web-provider realtime-telephony-provider robotics-adapter " +
    "robotics-ros2-provider sandbox-hosted-provider workflow-runtime-adapter workflow-local-provider " +
    "workflow-graph-provider studio-adapter-omega-agents langchain-adapter computer-use-provider hub " +
    "bridge-runtime-node studio-adapter-bridge studio agent-server"
  ).split(" "),
);

/** What stands behind `npm install` for this package, or undefined when npm does not have it from Omega. */
export function installName(pkg: string): string | undefined {
  if (!pkg.startsWith(SHORT_SCOPE)) return pkg;
  const name = pkg.slice(SHORT_SCOPE.length);
  return PUBLISHED_LIBRARIES.has(name) ? `"${pkg}@npm:${PUBLISHED_PREFIX}-${name}@^1"` : undefined;
}

/** The next step for a package that is missing. `checkout` is what helps in a source checkout of Omega. */
export function installHint(pkg: string, checkout = ""): string {
  const name = installName(pkg);
  return name === undefined
    ? `Omega does not publish ${pkg}, and a package that npm has under this name is not Omega's. Correct the import, then save the file or restart omega dev.`
    : `Install it (for example \`pnpm add ${name}\` or \`npm install ${name}\`)${checkout}, then save the file again or restart omega dev.`;
}
