// `omega deploy vulnerabilities --local-docker`: the recorded revision's SBOM looked up in OSV (see
// agent-server local-docker-vulns.ts), printed as the control-plane report is: same rows, same --severity filter, same
// exit codes (report only: a successful read exits 0 whatever it found; no deployment or no recorded SBOM, or a lookup
// that could not complete, exits 1; an SBOM that records no package sources, so nothing could be checked, exits 3).
// Package NAMES and VERSIONS of provably public npm packages are sent to api.osv.dev; nothing else leaves the machine.
import { localDockerVulnerabilities } from "@omega/agent-server";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { bySeverity, severityOption, vulnerabilityLines, type Row } from "./deploy-sbom.js";
import { localManagementLocation } from "./deploy-local-sbom.js";
import { ownField } from "./own-fields.js";
import { notFoundLine } from "./deploy-local-management.js";

/** Exit code when the SBOM records no package sources: nothing was sent and nothing was checked. */
const NOTHING_CHECKED = 3;
const HINT = "Deploy with omega deploy --local-docker, or check --project, --name and --revision.";

export async function localVulnerabilitiesCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const severityText = ownField(parsed, "severity"), revision = ownField(parsed, "revision"), json = ownField(parsed, "json") === true;
  const offline = ownField(parsed, "offline") === true, osvUrl = ownField(parsed, "osvUrl");
  const least = severityText === undefined ? undefined : severityOption(severityText);
  const { projectRoot, name } = localManagementLocation(parsed);
  const safe = (value: string) => output.text(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");
  let found;
  try { found = await localDockerVulnerabilities({ projectRoot, name, offline, env: io.env, ...(typeof osvUrl === "string" ? { osvUrl } : {}), ...(revision === undefined ? {} : { revision }) }); }
  catch (error) { io.printError(safe(`${error instanceof Error ? error.message : "Could not read the vulnerabilities."} ${HINT}`)); return 1; }
  if (found === undefined) { io.printError(safe(notFoundLine(name, projectRoot))); return 1; }
  const { report } = found, shown = bySeverity(report.findings, least);
  const { possiblyPrivate, privateOrUnknown, sourceNotRecorded } = found.notChecked, notChecked = possiblyPrivate.length + privateOrUnknown.length + sourceNotRecorded.length;
  const exit = sourceNotRecorded.length > 0 ? NOTHING_CHECKED : 0;
  if (json) {
    io.print(JSON.stringify(output.value({ deployment: { name }, revision: found.revision, severity: least ?? null, format: report.format, mirror: report.mirror,
      scanned: report.scanned, findings: shown, os: null, ...(offline || notChecked > 0 ? { notChecked: found.notChecked } : {}) }), null, 2).replace(/[\u007f-\u009f]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
    return exit;
  }
  const rows: Row[] = shown;
  for (const line of vulnerabilityLines(name, found.revision, report, rows, least, shown.length, 0, safe)) io.print(line);
  if (found.notChecked.offline > 0) io.print(`Not checked (offline): ${found.notChecked.offline} package${found.notChecked.offline === 1 ? "" : "s"}; nothing was sent.`);
  for (const [reason, list, tail] of [["private or unknown source", privateOrUnknown, "nothing was sent for them"], ["possibly private", possiblyPrivate, "nothing was sent for them"],
    ["source not recorded; redeploy to record it", sourceNotRecorded, "nothing was sent; run omega deploy --local-docker again so the new revision records each package's source"]] as const) {
    if (list.length === 0) continue;
    io.print(`Not checked (${reason}): ${list.length} package${list.length === 1 ? "" : "s"}; ${tail}.`);
    for (const label of list) io.print(`  ${safe(label)}`);
  }
  return exit;
}
