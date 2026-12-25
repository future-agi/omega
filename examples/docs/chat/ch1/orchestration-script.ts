// A keyless orchestration-script walkthrough: a loopback scripted model asks chat to run `return 1;`.
// The result line is suitable for the orchestration-script sandbox page's command example.
import { cleanEnv, omega, records, sandbox } from "./chat-cli.ts";
import { gatewayEnv, startScriptedModel, withoutReminders } from "./scripted-model.ts";

const PROMPT = "Run the orchestration script";
const SCRIPT = "return 1;";
const LAUNCHER_DIAGNOSTIC = /^orchestration scripts need (?:an OS|a runtime-proven macOS) sandbox/u;

export interface OrchestrationCheckpoint {
  readonly status: string;
  readonly result?: unknown;
  readonly reason?: string;
  readonly error?: string;
  readonly line: string;
}

function toolResult(model: Awaited<ReturnType<typeof startScriptedModel>>): Record<string, unknown> {
  for (const request of [...model.requests].reverse()) {
    for (const message of [...request.messages].reverse()) {
      if (message.role !== "tool") continue;
      const content = typeof message.content === "string" ? withoutReminders(message.content) : "";
      try {
        const parsed: unknown = JSON.parse(content);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "status" in parsed) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // A provider can use a non-JSON tool message; the scripted endpoint uses JSON.
      }
    }
  }
  throw new Error("the scripted model did not receive a run_orchestration_script result");
}

export async function main(): Promise<{ readonly checkpoint: OrchestrationCheckpoint; readonly records: readonly Record<string, unknown>[]; readonly requests: readonly import("./scripted-model.ts").SeenRequest[] }> {
  const box = sandbox();
  const model = await startScriptedModel({
    [PROMPT]: [
      { tool: "run_orchestration_script", args: { script: SCRIPT } },
      { text: "The orchestration script returned 1." }
    ]
  });
  try {
    const run = await omega(["chat", "--backend", "gateway", "--json", "--no-tui", "--dangerously-allow-all-tools", "--orchestration-scripts"], {
      cwd: box.project,
      env: cleanEnv(box.home, gatewayEnv(model)),
      input: `${PROMPT}\n`
    });
    if (run.status !== 0) throw new Error(`omega chat exited with ${String(run.status)}: ${run.stderr}`);
    const result = toolResult(model);
    const status = result.status;
    if (status === "done") {
      if (result.result !== 1) throw new Error(`unexpected successful result: ${JSON.stringify(result)}`);
      const line = "checkpoint: run_orchestration_script status=done result=1";
      console.log(line);
      return { checkpoint: { status, result: result.result, line }, records: records(run.stdout), requests: model.requests };
    }
    if (status !== "failed" || result.reason !== "sandbox_unavailable" || typeof result.error !== "string" || !LAUNCHER_DIAGNOSTIC.test(result.error)) {
      throw new Error(`unexpected sandbox result: ${JSON.stringify(result)}`);
    }
    const line = `checkpoint: run_orchestration_script status=failed reason=sandbox_unavailable error=${result.error}`;
    console.log(line);
    return { checkpoint: { status, reason: result.reason, error: result.error, line }, records: records(run.stdout), requests: model.requests };
  } finally {
    await model.close();
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
