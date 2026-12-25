// `omega deploy rotate-token`: ask the control plane for a new access token for a served project, and save it where
// `omega deploy` saves the one it gets on create: <project>/.omega/deploy/control-plane/<host-key>/<name>/<id>/token,
// 0600 in 0700 directories, symlinks refused. Only the file's path is printed; the token never is. --yes is required
// before the token is read or any request is made. A cron outlives the token that made it, so before rotating, the
// deployment's crons are read with the token being replaced (where omega deploy saved it) and listed with the result:
// id, schedule, and when and by which token (a short digest) each was made, and how to pause or delete each one. The
// result always says what to do if the old token may have been seen, whether or not the crons could be read. Rotation
// goes on if they cannot be read, and the result says why. The Idempotency-Key is made here, so --json can name it.
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DeploymentSummary } from "@omega/agent-server";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { foundDeploymentUrl, readDeploymentCrons, savedDeploymentToken, type DeploymentCronReader } from "./deploy-cron.js";
import { managementFailure, managementName, MANAGEMENT_TIMEOUT_S, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { ownField, regExpTest } from "./own-fields.js";

/** What the result always says: after the crons it lists, or before the line that says they could not be listed. */
export const ROTATE_TOKEN_CRONS_ADVICE =
  "If the old token may have been seen by someone else, delete every cron made before this rotation and create again the ones you want.";

type TokenStore = ReturnType<typeof controlPlaneTokenStore>;
type CronsRead = { readonly crons: Awaited<ReturnType<DeploymentCronReader>>["crons"] } | { readonly note: string };

export async function deployRotateTokenCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory,
  readCrons: DeploymentCronReader = readDeploymentCrons
): Promise<number> {
  if (ownField(parsed, "yes") !== true) {
    throw new Error("rotate-token issues a new access token for the served project, and its clients may need the new one. Repeat with --yes to confirm.");
  }
  const name = managementName(parsed);
  const session = openManagementSession(parsed, io, output, connect);
  // Prepared before any request, so a token the control plane issues always has somewhere to go.
  const store = tokenStore(projectRoot(ownField(parsed, "projectPath")), session.controlPlane, name);
  const saved: { file: string | null } = { file: null };
  try {
    const found = await session.find(name);
    const crons = await cronsBeforeRotation(parsed, session.controlPlane, found, output, readCrons);
    const idempotencyKey = `omega-rotate-token-${randomUUID()}`;
    const rotation = await session.client.rotateToken(found.id, {
      idempotencyKey,
      onAccessToken: (accessToken, id) => {
        output.remember(accessToken);
        try {
          saved.file = store.save(accessToken, id);
        } catch (error) {
          throw new Error(`A new access token was issued for ${name} (id ${id}), but it could not be saved to ${store.file(id)} (errno ${errnoOf(error)}). ` +
            "Run omega deploy rotate-token again to issue another, and check your control plane's token-rotation instructions if clients stop working.");
        }
      }
    });
    if (!rotation.issued || saved.file === null) {
      throw new Error(`The control plane answered without a new access token for ${name}; nothing was saved. Check your control plane's token-rotation instructions.`);
    }
    const cronsResult = "crons" in crons
      ? { crons: crons.crons, cronsAdvice: ROTATE_TOKEN_CRONS_ADVICE }
      : { crons: null, cronsAdvice: ROTATE_TOKEN_CRONS_ADVICE, cronsNote: crons.note };
    session.emit({ deployment: rotation.deployment, tokenFile: saved.file, ...cronsResult, idempotencyKey }, [
      `Issued a new access token for ${name}.`,
      `  Token file      ${saved.file} (send its contents as Authorization: Bearer)`,
      ...cronLines(crons)
    ]);
    return 0;
  } catch (error) {
    throw managementFailure(error);
  }
}

/** The deployment's crons, read with the token being replaced; a note instead when they could not be read. */
async function cronsBeforeRotation(
  parsed: DeployArgs, controlPlane: string, found: DeploymentSummary, output: DeployOutputRedactor, readCrons: DeploymentCronReader
): Promise<CronsRead> {
  if (found.url === null) return notListed(`${found.name} has no URL.`);
  try {
    foundDeploymentUrl(found.name, found.url);
  } catch (error) {
    return notListed(error instanceof Error ? error.message : String(error));
  }
  let token: string | undefined;
  try {
    token = savedDeploymentToken(projectRoot(ownField(parsed, "projectPath")), controlPlane, found.name, found.id);
  } catch {
    return notListed(`the saved access token for ${found.name} could not be read.`);
  }
  if (token === undefined) return notListed(`this project has no saved access token for ${found.name}. List them with omega deploy cron list.`);
  output.remember(token);
  const timeoutMs = Math.min((ownField(parsed, "timeoutSeconds") ?? MANAGEMENT_TIMEOUT_S) * 1000, 2_147_483_647);
  try {
    return { crons: (await readCrons(found.url, token, timeoutMs)).crons };
  } catch (error) {
    return notListed(error instanceof Error ? error.message : String(error));
  }
}

/** The note when the crons could not be listed: why, in the words the listing's own error uses. */
function notListed(why: string): CronsRead {
  return { note: `could not be listed: ${why}` };
}

/** The listing and the sentence about the old token: after the list, or before the line that says why there is none. */
function cronLines(read: CronsRead): string[] {
  const advice = `  ${ROTATE_TOKEN_CRONS_ADVICE}`;
  if (!("crons" in read)) return [advice, `  Crons           ${read.note}`];
  if (read.crons.length === 0) return ["  Crons           none on this deployment", advice];
  return [
    `  Crons           ${read.crons.length} on this deployment; each keeps running after the rotation:`,
    ...read.crons.flatMap((cron) => [
      `    ${cron.id}  ${cron.schedule} (${cron.timezone})  made ${cron.createdAt} by ${cron.createdBy}`,
      `      pause or delete it with omega deploy cron pause|delete ${wordToCopy(cron.id, "ID")}`
    ]),
    advice
  ];
}

/** --project's directory (or the directory of the omega.studio.json it names), as status and teardown read it. */
function projectRoot(projectPath: string | undefined): string {
  const resolved = path.resolve(projectPath ?? ".");
  return path.basename(resolved) === "omega.studio.json" ? path.dirname(resolved) : resolved;
}

function tokenStore(root: string, controlPlane: string, name: string): TokenStore {
  try {
    return controlPlaneTokenStore(root, controlPlane, name);
  } catch (error) {
    throw new Error(`Could not prepare the token directory under ${root} (errno ${errnoOf(error)}). Pass --project <dir> for a directory you can write.`);
  }
}

/** A filesystem error's code only (E...); never its message, which can carry caller-selected text. */
function errnoOf(error: unknown): string {
  const code = error !== null && typeof error === "object" ? ownField(error as { code?: unknown }, "code") : undefined;
  return typeof code === "string" && regExpTest(/^E[A-Z0-9_]+$/, code) ? code : "UNKNOWN";
}
import { wordToCopy } from "./copy-line.js";
