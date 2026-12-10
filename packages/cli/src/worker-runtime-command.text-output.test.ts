import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workerRuntimeCommand } from "./worker-runtime-command.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

async function run(args: readonly string[]): Promise<{ code: number; text: string }> {
  let text = "";
  const code = await workerRuntimeCommand(args, { stdout: { write: (chunk: string) => { text += chunk; return true; } } });
  return { code, text };
}

describe("worker-runtime text output (no --json)", () => {
  it("eval, admission-list, admission-get, admission-save and to-delegated-adapter print their result, not just the action id", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-text-"));
    dirs.push(tmp);
    const contractPath = path.join(tmp, "runtime.json");
    const sessionPath = path.join(tmp, "session.json");
    const admissionPath = path.join(tmp, "admission.json");
    const admissionStorePath = path.join(tmp, "admissions.json");
    const secondStorePath = path.join(tmp, "admissions-2.json");
    const adapterOutPath = path.join(tmp, "adapter.json");

    // A worker that reports progress and a result but never consumes a control answer or emits an
    // artifact, so an eval that requires both has a blocking finding (control answer) and a warning
    // (artifact) to report.
    await run([
      "manifest",
      "--runtime-id", "runtime:text-output",
      "--name", "Text Output Runtime",
      "--command", process.execPath,
      "--arg", "-e",
      "--arg", [
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'progress',content:'working',evidenceRefs:['proof:text']}));",
        "console.log('OMEGA_EVENT '+JSON.stringify({kind:'result',content:'done',evidenceRefs:['proof:text-result']}));"
      ].join(""),
      "--task-delivery", "args",
      "--out", contractPath,
      "--json"
    ]);
    await run(["run", "--contract", contractPath, "--task", "t", "--sandbox-root", tmp, "--session-id", "text-session", "--out", sessionPath, "--json"]);

    // eval: status, score and the failed (blocking) gates, plus warnings.
    const evalArgs = ["eval", sessionPath, "--eval-id", "text-eval", "--require-control-answer", "--require-artifact"];
    const evalJson = JSON.parse((await run([...evalArgs, "--json"])).text) as {
      evaluation: { status: string; score: number; findings: Array<{ id: string; severity: string }> };
    };
    const blocking = evalJson.evaluation.findings.filter((finding) => finding.severity === "blocking").map((finding) => finding.id);
    const warnings = evalJson.evaluation.findings.filter((finding) => finding.severity === "warning").map((finding) => finding.id);
    expect(blocking).toContain("worker_runtime_missing_control_answer");
    expect(warnings).toContain("worker_runtime_missing_artifact_event");
    const evalResult = await run(evalArgs);
    const evalText = evalResult.text;
    expect(evalText).not.toBe("worker-runtime.eval\n");
    expect(evalText).toContain("text-eval");
    expect(evalText).toContain(evalJson.evaluation.status);
    expect(evalText).toContain(`score ${evalJson.evaluation.score}`);
    const failedLine = evalText.split("\n").find((line) => line.startsWith("Failed gates:")) ?? "";
    for (const id of blocking) {
      expect(failedLine).toContain(id);
    }
    const warningLine = evalText.split("\n").find((line) => line.startsWith("Warnings:")) ?? "";
    for (const id of warnings) {
      expect(warningLine).toContain(id);
    }

    // Admit (JSON, setup only) so there is a record to list and fetch.
    await run([
      "admit", "--contract", contractPath, "--task", "t", "--sandbox-root", tmp,
      "--admission-id", "text-admission", "--no-require-evidence",
      "--admission-store", admissionStorePath, "--admission-record-id", "text-admission-record",
      "--out", admissionPath, "--json"
    ]);

    const listText = (await run(["admission-list", "--admission-store", admissionStorePath])).text;
    expect(listText).not.toBe("worker-runtime.admission-list\n");
    expect(listText).toContain("1");
    expect(listText).toContain("text-admission-record");

    const getText = (await run(["admission-get", "text-admission-record", "--admission-store", admissionStorePath])).text;
    expect(getText).not.toBe("worker-runtime.admission-get\n");
    expect(getText).toContain("text-admission-record");
    expect(getText).toMatch(/passed|warning|failed/);

    const saveText = (await run(["admission-save", admissionPath, "--admission-store", secondStorePath])).text;
    expect(saveText).not.toBe("worker-runtime.admission-save\n");
    expect(saveText).toMatch(/Worker runtime admission record: \S+/);

    const adapterText = (await run(["to-delegated-adapter", "--contract", contractPath, "--out", adapterOutPath])).text;
    expect(adapterText).not.toBe("worker-runtime.to-delegated-adapter\n");
    expect(adapterText).toContain("worker-adapter-runtime:text-output");
    expect(adapterText).toContain(adapterOutPath);
  }, 60_000);
});
