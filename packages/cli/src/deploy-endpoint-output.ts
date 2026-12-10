// How a control-plane deployment's status, endpoint reach and Observe state read in `omega deploy` output: one
// concern. The wire status is never changed; `live` with no URL only reads as live without an endpoint.
import type { DeploymentView } from "@omega/agent-server";

/** The status JSON consumers can show: `live-without-endpoint` when the control plane answered live with no URL. */
export function deploymentDisplayStatus(view: DeploymentView): string {
  return view.status === "live" && view.url === null ? "live-without-endpoint" : view.status;
}

/** The status as a line says it. */
export function deploymentStatusText(view: DeploymentView): string {
  return view.status === "live" && view.url === null ? "live (no endpoint reported)" : view.status;
}

/** Reach is a report from the control plane, not a local connectivity guarantee. */
export function deploymentUrlText(view: DeploymentView): string {
  if (view.url === null) return "(the control plane gave none)";
  const reach = Object.hasOwn(view, "urlReach") ? view.urlReach : undefined;
  const qualifier = reach === "deployment-host" ? "(reported as reachable only from the deployment host)"
    : reach === "network" ? "(reported as reachable from the network)" : "(reach unknown or not reported)";
  return `${view.url} ${qualifier}`;
}

/**
 * The lines under the URL: who can reach it and the control plane's own note about that (printed as it is, never a
 * second warning of this CLI's), and where traces land. A view without the metadata adds no line.
 */
export function deploymentEndpointLines(view: DeploymentView): string[] {
  const lines: string[] = [];
  // Only the view's own fields: a view without the metadata never shows what a polluted Object.prototype offers.
  const note = Object.hasOwn(view, "urlNote") ? view.urlNote : undefined;
  if (typeof note === "string" && note !== "") lines.push(`  Note            ${terminalText(note)}`);
  const observe = observeText(Object.hasOwn(view, "observe") ? view.observe : undefined);
  if (observe !== undefined) lines.push(`  Observe         ${observe}`);
  // A count only: the control plane revokes earlier deploy-time secrets on its own, so the line suggests no command.
  const pending = Object.hasOwn(view, "pendingSecretRevokes") ? view.pendingSecretRevokes : undefined;
  if (typeof pending === "number" && Number.isSafeInteger(pending) && pending >= 1) {
    lines.push(`  Secrets         ${pending} earlier secret${pending === 1 ? "" : "s"} pending revocation (retried automatically)`);
  }
  return lines;
}

function observeText(observe: DeploymentView["observe"]): string | undefined {
  if (observe === undefined) return undefined;
  if (observe === null) return "not configured on this control plane";
  const project = observe.projectName === null ? "" : ` (project ${terminalText(observe.projectName)})`;
  switch (observe.link) {
    case "linked": return `linked${project}`;
    case "pending": return `pending: traces are not linked yet${project}`;
    case "failing": return `failing: traces are not linked${observe.linkError === null ? "" : ` (${terminalText(observe.linkError.message)})`}${project}`;
    case "off": return `off: traces are not linked (this control plane links no Observe workspace)${project}`;
    default: return `unknown: the control plane reported a link state this CLI does not know; traces may not be linked${project}`;
  }
}

/** Text from the control plane without terminal control characters (C0, DEL and C1), so it cannot drive the terminal. */
export function terminalText(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) out += char;
  }
  return out;
}
