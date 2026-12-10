// What the control plane says about the upload while it builds: its build log carries `Notice:` lines (a langgraph.json key
// it translated or dropped, for example). The upload answer itself has no such field, so after a live deploy the CLI reads
// the revision's build log and prints each notice line as the control plane wrote it, for a CLI user as for an API user.
import { DeploymentClient, type DeploymentClientOptions } from "@omega/agent-server";

/** The build log line is a notice when the control plane marks it so: "[deploy] Notice: ...". */
const NOTICE = /^\[deploy\] Notice:/u;

export interface BuildNotices {
  /** Each notice line, as the control plane wrote it (the caller redacts and cleans it before printing). */
  readonly lines: readonly string[];
  /** The build log could not be read: the notices, if any, are in `omega deploy logs --build`. */
  readonly unreadable: boolean;
}

export async function readBuildNotices(
  options: Pick<DeploymentClientOptions, "baseUrl" | "token" | "fetch">, deployment: { readonly id: string; readonly revision: number }
): Promise<BuildNotices> {
  const lines: string[] = [];
  try {
    const client = new DeploymentClient({ ...options, timeoutMs: 15_000 });
    for await (const event of client.logs(deployment.id, { source: "build", revision: deployment.revision })) {
      if (event.kind === "line" && NOTICE.test(event.line)) lines.push(event.line);
    }
    return { lines, unreadable: false };
  } catch {
    return { lines, unreadable: true };
  }
}
