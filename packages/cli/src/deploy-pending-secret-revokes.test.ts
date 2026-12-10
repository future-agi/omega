import { parseDeploymentView } from "@omega/agent-server";
import { describe, expect, it } from "vitest";
import { deploymentEndpointLines } from "./deploy-endpoint-output.js";

// `omega deploy --control-plane` and `omega deploy status` show how many earlier deploy-time secrets the control plane is
// still revoking (fidep EE READY 4d4694e8). A count only; the control plane retries on its own, so no command is suggested.
const base = { id: "d1", name: "demo", revision: 2, status: "live", url: "http://127.0.0.1:4200", studioUrl: null, message: null };
const line = (body: Record<string, unknown>) => deploymentEndpointLines(parseDeploymentView(body)).filter((text) => text.startsWith("  Secrets "));

describe("earlier secrets pending revocation", () => {
  it("names the count, singular and plural, and says it is retried", () => {
    expect(line({ ...base, pendingSecretRevokes: 1 })).toEqual(["  Secrets         1 earlier secret pending revocation (retried automatically)"]);
    expect(line({ ...base, pendingSecretRevokes: 3 })).toEqual(["  Secrets         3 earlier secrets pending revocation (retried automatically)"]);
  });

  it("prints nothing when the control plane sends no count", () => {
    expect(line(base)).toEqual([]);
    expect(line({ ...base, pendingSecretRevokes: 0 })).toEqual([]);
  });
});
