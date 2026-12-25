import { spawnForPerson as spawn, type ChildProcess } from "./own-programs.js";
import { isIP } from "node:net";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { openCommand } from "./dev/dev-open.js";
import { ownField, regExpTest } from "./own-fields.js";

export type DeployOpenSpawn = (command: string, args: readonly string[]) => Pick<ChildProcess, "once" | "unref">;
const defaultSpawn: DeployOpenSpawn = (command, args) =>
  spawn(command, [...args], { stdio: "ignore", detached: process.platform !== "win32" });

function deploymentUrl(value: unknown): string {
  if (value === null || value === undefined || value === "") throw new Error("This deployment has no URL yet. Check omega deploy status and try again when it is live.");
  const invalid = () => new Error("The deployment URL must use HTTPS (or loopback HTTP), without credentials, query or fragment.");
  if (typeof value !== "string" || regExpTest(/[\u0000- \u007f-\u009f]/u, value) || value.includes("?") || value.includes("#")) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  // A loopback IPv4 address must be an IP in 127.0.0.0/8, not a hostname that merely starts with "127.".
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && regExpTest(/^127\./, url.hostname));
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username !== "" || url.password !== "") throw invalid();
  return value;
}

async function openStudio(url: string, env: NodeJS.ProcessEnv, start: DeployOpenSpawn): Promise<boolean> {
  try {
    const command = openCommand(url, env);
    if ("none" in command) return false;
    return await new Promise<boolean>((resolve) => {
      const child = start(command.command, command.args);
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
    });
  } catch { return false; }
}

/** Resolve the workspace deployment once; never append management credentials to its Studio URL. */
export async function deployOpenCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(),
  connect?: DeploymentClientFactory, start: DeployOpenSpawn = defaultSpawn
): Promise<number> {
  const name = managementName(parsed), session = openManagementSession(parsed, io, output, connect);
  try {
    const found = await session.find(name);
    const url = deploymentUrl(ownField(found, "url"));
    const studioUrl = new URL("studio", url.endsWith("/") ? url : `${url}/`).href;
    // A credential accidentally returned inside a path must not reach an opener's argument list either.
    if (session.safe(url) !== url || session.safe(studioUrl) !== studioUrl) throw new Error("The deployment URL contains sensitive or unsafe text.");
    if (ownField(parsed, "print") === true || ownField(parsed, "json") === true) {
      session.emit({ deployment: { id: found.id, name }, url, studioUrl }, [studioUrl]);
    } else if (!await openStudio(studioUrl, io.env, start)) {
      session.emit({ deployment: { id: found.id, name }, url, studioUrl }, [studioUrl]);
    }
    return 0;
  } catch (error) { throw managementFailure(error, parsed); }
}
