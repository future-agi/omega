/**
 * The shell used for a user-provided command line on the local host.
 *
 * POSIX hosts use bash so the existing shell-tool language stays stable. Windows uses the
 * host-selected command interpreter (`ComSpec`) with explicit flags; it must not assume bash or WSL.
 */
export interface SupportedShellInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly description: string;
}

export function resolveSupportedShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  loginShell = true,
): SupportedShellInvocation {
  if (platform === "win32") {
    const command = env.ComSpec?.trim() || env.COMSPEC?.trim() || "cmd.exe";
    return {
      command,
      args: ["/d", "/s", "/c"],
      description: `${command} /d /s /c`,
    };
  }
  const flag = loginShell ? "-lc" : "-c";
  return {
    command: "bash",
    args: [flag],
    description: `bash ${flag}`,
  };
}

export function shellInvocationArgv(
  commandLine: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  loginShell = true,
): readonly string[] {
  const shell = resolveSupportedShell(platform, env, loginShell);
  return [shell.command, ...shell.args, commandLine];
}
