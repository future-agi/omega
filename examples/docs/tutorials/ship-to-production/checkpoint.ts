// The command behind the ship-to-production tutorial's Checkpoint blocks. `checkpoint.ts <step>` runs
// that step against recorded model replies (and, where the step needs them, a collector and a
// server on 127.0.0.1) and prints what the step prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/ship-to-production/checkpoint.ts 1
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@future-agi/omega-core/testing";
import { main as step3 } from "./budget.ts";
import { main as step1 } from "./desk.ts";
import { main as step2 } from "./evals.ts";
import { ELIGIBLE, STATUS, deskExchanges, spansIn, startCollector, suiteExchanges } from "./fakes.ts";
import { main as step7 } from "./release-gate.ts";
import { createDeskServer } from "./server.ts";
import { main as step4 } from "./tracing.ts";

const HERE = new URL(".", import.meta.url);

/** Start the step-5 server on a free loopback port; `url` is its base URL. */
export async function startDesk(env: Record<string, string | undefined> = {}) {
  const { server, stop } = createDeskServer(env);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop };
}

/** The Dockerfile's ENTRYPOINT, as the argument list it runs. */
export async function entrypoint() {
  const dockerfile = await readFile(new URL("Dockerfile", HERE), "utf8");
  const line = dockerfile.split("\n").find((candidate) => candidate.startsWith("ENTRYPOINT "));
  return JSON.parse(line!.slice("ENTRYPOINT ".length)) as string[];
}

/** Run the image's command from the checkout: start it, probe /health, stop it with SIGTERM. */
export async function runContainerCommand() {
  const [command, ...args] = await entrypoint();
  const child = spawn(command === "node" ? process.execPath : command!, args, {
    cwd: new URL("../../../../", HERE),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: "1", HOST: "127.0.0.1", PORT: "0" }
  });
  let stdout = "";
  const listening = new Promise<string>((resolve, reject) => {
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      const url = /on (http:\/\/\S+)/.exec(stdout)?.[1];
      if (url) resolve(url);
    });
    child.once("exit", (code) => reject(new Error(`the server exited with ${code} before listening`)));
  });
  const url = await listening;
  const health = await fetch(`${url}/health`);
  const body = await health.text();
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  return { args, url, status: health.status, body, exitCode: await exited };
}

export const STEPS: Readonly<Record<string, () => Promise<unknown>>> = {
  "1": async () => (await withReplay({ exchanges: deskExchanges(STATUS) }, () => step1(STATUS))).result,
  "2": async () => {
    const { result } = await withReplay({ exchanges: suiteExchanges() }, () => step2());
    process.exitCode = 0;
    return result;
  },
  "3": async () => {
    const exchanges = [...deskExchanges(STATUS), ...deskExchanges(ELIGIBLE).slice(0, 2)];
    return (await withReplay({ exchanges }, () => step3())).result;
  },
  "4": async () => {
    const collector = await startCollector();
    try {
      const env = { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, OTEL_SERVICE_NAME: "support-desk", DESK_VERSION: "1.4.0" };
      const { result } = await withReplay({ exchanges: deskExchanges(STATUS) }, () => step4(env));
      const { names, service } = spansIn(collector);
      console.log(`collector: ${collector.posts.length} POST to ${collector.posts[0]?.path}`);
      console.log(`service: ${Object.entries(service).map(([key, value]) => `${key}=${value}`).join(", ")}`);
      console.log(`spans: ${names.join(", ")}`);
      return result;
    } finally {
      await collector.close();
    }
  },
  "5": async () => {
    const { result } = await withReplay({ exchanges: deskExchanges(STATUS) }, async () => {
      const desk = await startDesk();
      try {
        const health = await fetch(`${desk.url}/health`);
        console.log(`GET /health -> ${health.status} ${await health.text()}`);
        const body = JSON.stringify({ message: STATUS });
        const reply = await fetch(`${desk.url}/chat`, { method: "POST", body });
        console.log(`POST /chat -> ${reply.status} ${await reply.text()}`);
        const missing = await fetch(`${desk.url}/chat`, { method: "POST", body: "{}" });
        console.log(`POST /chat with no message -> ${missing.status} ${await missing.text()}`);
        return reply.status;
      } finally {
        await desk.stop();
      }
    });
    return result;
  },
  "6": async () => {
    const run = await runContainerCommand();
    console.log(`$ ${run.args.length > 0 ? ["node", ...run.args].join(" ") : ""}`);
    console.log(`support desk on ${run.url.replace(/:\d+$/, ":<port>")}`);
    console.log(`GET /health -> ${run.status} ${run.body}`);
    console.log(`SIGTERM -> exit ${run.exitCode}`);
    return run;
  },
  "7": async () => {
    const desk = await startDesk();
    const dir = await mkdtemp(join(tmpdir(), "omega-tutorial-release-"));
    try {
      const { result } = await withReplay({ exchanges: suiteExchanges() }, () =>
        step7(`${desk.url}/health`, "1.4.0", join(dir, "release.json")));
      return result;
    } finally {
      await desk.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }
};

export async function main(step = process.argv[2] ?? "1") {
  const run = STEPS[step];
  if (run === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  return run();
}

if (process.argv[1] === import.meta.filename) await main();
