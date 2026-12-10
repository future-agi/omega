import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { cp, fixtureSandbox, producerInput, WARNING } from "./approval-sanitize-test-support.js";

let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "approval-sanitize-r3-line-"));
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubGlobal("fetch", async () => { throw new Error("AS3-C006: network forbidden"); });
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true }); });

// COVERAGE-006: no injected confirm, no replacement renderer, no fake preview.
// The real file_write gate prints renderEditDiffCard and reads the direct yes path.
for (const shape of ["NEW", "REPLACE", "REMOVE"] as const) for (const count of [20, 21]) {
  for (const hidden of [false, true]) for (const answer of ["yes", "n"] as const) {
    const id = `AS3-C006-${shape}-N${count}-${hidden ? "HIDDEN" : "PRINTABLE"}-${answer}`;
    it(id, async () => {
      const removed = shape === "NEW" ? [] : Array.from({ length: count }, (_, index) => `removed${String(index).padStart(3, "0")}end`);
      const added = Array.from({ length: shape === "REMOVE" ? 1 : count }, (_, index) => `added${String(index).padStart(3, "0")}end`);
      // The final changed row carries the hidden point: disclosure must precede clipping.
      if (hidden) {
        if (shape === "REMOVE") removed[removed.length - 1] += cp(0x200b);
        else added[added.length - 1] += cp(0x200b);
      }
      const content = added.join("\n");
      const current = removed.join("\n");
      const input = producerInput(shape === "NEW" ? "WRITENEW" : "WRITEADDED", "fixture");
      let output = "";
      let reads = 0;
      const request = asBuiltInCall({ ...input.request, arguments: { path: "fixture.txt", content } });
      const gate = makeChatApproveTool({ isTty: true, stdinIsTty: true, color: false,
        stdout: { write(value) { output += String(value); return true; } },
        readControlLine: async () => { reads += 1; return reads === 1 ? answer : "n"; }
      }, true, fixtureSandbox({ ...input, workspace: directory, current }), false, () => [],
        undefined, undefined, undefined, undefined,
        directoryTrustAutoApprovalGate({ workspaceRoot: directory, env: { OMEGA_HOME: directory } }));
      const result = await gate(request);
      // Fixed ASCII markers ignore only the separately tested hidden point, not missing changed text.
      const allShown = [...removed, ...added].every((row) => output.includes(row.replace(cp(0x200b), "")));
      const warning = output.includes(WARNING);
      console.info("APPROVAL_SANITIZE_R3 " + JSON.stringify({ id, count, reads, allShown, warning, approved: result.approved }));
      expect(output.includes("edit"), `${id}: real edit diff producer rendered a card`).toBe(true);
      expect(warning === hidden, `${id}: original changed tail supplies warning provenance`).toBe(true);
      expect.soft(!result.approved || allShown, `${id}: direct yes cannot approve undisplayed changed rows`).toBe(true);
      if (answer === "n") expect(!result.approved, `${id}: decline always rejects the complete write`).toBe(true);
      if (count === 20 && answer === "yes") expect(result.approved && allShown,
        `${id}: fully displayed diff retains direct yes approval`).toBe(true);
      expect(request.arguments["content"] === content, `${id}: display never rewrites original proposed content`).toBe(true);
    });
  }
}
