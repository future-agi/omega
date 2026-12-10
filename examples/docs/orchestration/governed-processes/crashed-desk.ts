// Test plumbing for crash-recovery.ts: leave the on-disk state a host crash leaves behind. A separate
// process boots the harness on the same rootDir, starts a writer that records its spend, saves its
// draft to memory and never returns, and is then killed with SIGKILL. The process table still says
// "running", the writer's sandbox workspace is never removed, and the root's lock names a dead
// process, which the next boot takes over. (A harness stopped in this process instead would wait for
// the writer, because `stop()` lets running work settle before it releases the root.)
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineHarness, type HarnessConfig } from "@omega/core";

const HOST_FLAG = "--crashed-desk-host";

export async function leaveACrashedWriter(config: HarnessConfig): Promise<void> {
  const preload = new URL("../../_shared/preload.ts", import.meta.url).href;
  const host = spawn(
    process.execPath,
    ["--import", "tsx", "--import", preload, fileURLToPath(import.meta.url), HOST_FLAG, JSON.stringify(config)],
    { cwd: fileURLToPath(new URL("../../../../", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] }
  );
  const exited = new Promise<void>((resolve) => host.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    let out = "";
    host.stdout.on("data", (chunk) => {
      out += String(chunk);
      if (out.includes("drafted")) resolve();
    });
    void exited.then(() => reject(new Error(`the host exited before drafting: ${out}`)));
  });
  host.kill("SIGKILL"); // the host dies here
  await exited;
}

async function runHost(config: HarnessConfig): Promise<void> {
  const harness = await defineHarness(config).start();
  await harness
    .defineAgentProcess({
      name: "report-writer",
      main: async (ctx) => {
        ctx.recordSpend({ tokens: 204 });
        ctx.memory.append({ text: "Closed 39 of 42 new tickets; 1 incident." }, { tags: ["draft"] });
        console.log("drafted");
        setInterval(() => {}, 60_000); // keep the host alive until it is killed
        await new Promise(() => {});
      }
    })
    .start();
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === HOST_FLAG) {
  await runHost(JSON.parse(process.argv[3]!) as HarnessConfig);
}
