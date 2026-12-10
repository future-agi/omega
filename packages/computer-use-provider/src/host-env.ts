/** Internal: the package index does not export this module. */

/**
 * Names that configure the host's own `docker` process: where it connects, which docker or libraries run, its credentials and proxies.
 * The environment given to a stream runner is meant for the command in the container, so these are refused.
 */
const HOST_ENV_NAME = /^(?:DOCKER_|CONTAINER_|BUILDKIT_|COMPOSE_|LD_|DYLD_|XDG_|SSH_|SSL_CERT_|NODE_)|^(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|KUBECONFIG|GODEBUG|GOMAXPROCS)$|(?:^|_)PROXY$/iu;

// Captured when the module loads: `RegExp.prototype` stays unfrozen, so a later change to its `exec` or `test` must not answer the check.
const capturedApply = Reflect.apply;
const capturedExec = RegExp.prototype.exec;

/** Whether `pattern` matches `value`, through the `exec` captured when the module loaded. */
function regExpTest(pattern: RegExp, value: string): boolean {
  return capturedApply(capturedExec, pattern, [value]) !== null;
}

/** Refuses an environment name that would change the host's own `docker` process rather than the command in the container. */
export function checkHostEnvName(name: string): void {
  if (regExpTest(HOST_ENV_NAME, name)) throw new Error("this environment name is reserved for the host's own docker process and is not allowed");
}
