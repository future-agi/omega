// `omega deploy open --local-docker`: open this machine's deployment in the browser. Reads the deployment record only: no
// Docker call, no network, no credential. Refuses when there is no deployment or no live revision.
import { spawnForPerson as spawn } from "./own-programs.js";
import { readLocalRecord } from "@omega/agent-server";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { location } from "./deploy-local-management.js";
import type { DeployOpenSpawn } from "./deploy-open.js";
import { openCommand } from "./dev/dev-open.js";
import { ownField } from "./own-fields.js";

export type LocalOpenSpawn = DeployOpenSpawn;
const defaultSpawn: LocalOpenSpawn = (command, args) =>
  spawn(command, [...args], { stdio: "ignore", detached: process.platform !== "win32" });

async function openInBrowser(url: string, env: NodeJS.ProcessEnv, start: LocalOpenSpawn): Promise<boolean> {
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

export async function localOpenCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor, start: LocalOpenSpawn = defaultSpawn): Promise<number> {
  const { projectRoot, name } = location(parsed);
  const safe = (value: string) => output.text(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");
  const record = readLocalRecord(projectRoot, name);
  if (record === undefined) {
    io.printError(safe(`No local Docker deployment named ${name}. Deploy it with omega deploy --local-docker, or check --project and --name.`));
    return 1;
  }
  const port = ownField(record, "port"), current = ownField(record, "current");
  if (current === null || current === undefined || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    io.printError(safe(`Local Docker deployment ${name} has no live revision to open. Check omega deploy status --local-docker, or deploy again with omega deploy --local-docker.`));
    return 1;
  }
  const url = `http://127.0.0.1:${port}`;
  // Studio is served at /studio unless the deployment was made with --no-studio (the record keeps which).
  const studioUrl = ownField(record, "studio") === true ? `${url}/studio` : undefined;
  const target = studioUrl ?? url;
  const shown = { deployment: { name }, url, ...(studioUrl === undefined ? {} : { studioUrl }) };
  const print = () => {
    if (ownField(parsed, "json") === true) io.print(JSON.stringify(output.value(shown), null, 2));
    else io.print(safe(target));
  };
  if (ownField(parsed, "print") === true || ownField(parsed, "json") === true) print();
  else if (!await openInBrowser(target, io.env, start)) print();
  return 0;
}
