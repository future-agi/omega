import * as core from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ComputerUseController } from "./controller.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runGeminiComputerUse } from "./native-gemini.js";
import { replay } from "./native.test-support.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

// fw121 r2 (the fw121 review's SEC-02 / OPS-01; omega-agent ACK): the native computer-use loops send a failed action's
// error back to the vendor as the tool result, and the controller keeps it in the session record. A credential value the process holds, quoted by a desktop or controller error, is replaced
// by [redacted] before that next request leaves. Asserted on the captured second request body, parsed.

/** Read through the namespace, so this file compiles where core does not have it yet (the red commit). */
const api = core as unknown as {
  readonly registerKnownSecretValuesSource?: (source: () => readonly string[]) => () => void;
  readonly resetKnownSecretValuesSourcesForTests?: () => void;
};
// Synthetic values (not credentials).
const ENV_VALUE = "env-credential-value-0123456789";
const STORED = "Zq3vT8bLm2Xr7Kp1+Wn5Yc9Hd4Gf6Js0A==";

class FailingDesktop extends RecordingDesktop {
  override async perform(): Promise<void> {
    throw new Error(`xdotool failed: OMEGA_TEST_DESKTOP_TOKEN=${ENV_VALUE} key=${STORED}`);
  }
}

afterEach(() => {
  api.resetKnownSecretValuesSourcesForTests?.();
  vi.unstubAllEnvs();
});

function arm(): void {
  vi.stubEnv("OMEGA_TEST_DESKTOP_TOKEN", ENV_VALUE);
  api.registerKnownSecretValuesSource?.(() => [STORED]);
}

describe("a native computer-use tool result never carries a credential value the process holds", () => {
  it("Anthropic: the failed action's tool_result content is masked; the error's words stay", async () => {
    arm();
    const controller = new ComputerUseController({ desktop: new FailingDesktop(), settleMs: 0 });
    const wire = replay([
      { request: {}, status: 200, response: { id: "m1", type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "left_click", toolset_name: "computer", input: { coordinate: [10, 10] } }] } },
      { request: {}, status: 200, response: { id: "m2", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "It failed." }] } }
    ]);
    await runAnthropicComputerUse({ controller, model: "claude-opus-5-5", apiKey: "test-key", task: "click", fetch: wire.fetch });
    expect(wire.sent).toHaveLength(2);
    const result = (wire.sent[1]!.body as { messages: { content: Record<string, unknown>[] }[] }).messages.at(-1)!.content[0]!;
    expect(result).toMatchObject({ type: "tool_result", tool_use_id: "t1", is_error: true });
    const content = String(result.content);
    expect(content).toContain("xdotool failed: OMEGA_TEST_DESKTOP_TOKEN=[redacted] key=[redacted]");
    expect(JSON.stringify(wire.sent[1]!.body)).not.toContain(ENV_VALUE);
    expect(JSON.stringify(wire.sent[1]!.body)).not.toContain("Zq3vT8bLm2Xr7Kp1");
    // The session record's failure detail (controller.ts) is masked the same way.
    const failed = controller.record.events().filter((event) => event.kind === "action.failed");
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed)).toContain("OMEGA_TEST_DESKTOP_TOKEN=[redacted] key=[redacted]");
    expect(JSON.stringify(controller.record.events())).not.toContain(ENV_VALUE);
  });

  it("Gemini: the failed call's functionResponse error is masked", async () => {
    arm();
    const controller = new ComputerUseController({ desktop: new FailingDesktop(), settleMs: 0 });
    const wire = replay([
      { request: {}, status: 200, response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "call_1", name: "click", args: { x: 500, y: 500 } } }] } }] } },
      { request: {}, status: 200, response: { candidates: [{ content: { role: "model", parts: [{ text: "It failed." }] } }] } }
    ]);
    await runGeminiComputerUse({ controller, url: "https://vertex.test", headers: async () => ({ authorization: "Bearer test-token" }), task: "click", fetch: wire.fetch });
    expect(wire.sent).toHaveLength(2);
    const body = JSON.stringify(wire.sent[1]!.body);
    expect(body).toContain("xdotool failed: OMEGA_TEST_DESKTOP_TOKEN=[redacted] key=[redacted]");
    expect(body).not.toContain(ENV_VALUE);
    expect(body).not.toContain("Zq3vT8bLm2Xr7Kp1");
  });
});
