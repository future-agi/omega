// Drive an installed `omega dev` the way a user's browser would, and report what it really did.
//
// The probe starts `omega dev` on a free loopback port (never Studio's default 4191, which other
// sessions use), reads the per-start token from --token-file, and checks, through the real HTTP API:
//   - /studio/v1/info answers 200 with the token and 401 without it;
//   - the `router` entry loads from the project's own installed packages;
//   - a run of `router` streams the `custom` frame its model step emits (the frame crosses from the
//     project's copy of the protocol package to the copy inlined in the CLI) and ends `succeeded`,
//     with the `route` step's output content `{"route":"fast"}`;
//   - the Studio page is served (the browser bundle shipped inside the CLI package).
// It then stops the server with SIGINT and waits for it to exit. Nothing is mocked: the only fake is
// the project's own deterministic model.

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const START_TIMEOUT_MS = 60_000;
const RUN_TIMEOUT_MS = 60_000;

async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Read an SSE response until it closes or `stop(frames)` says enough. Returns the parsed frames. */
async function readSse(response, stop, timeoutMs) {
  const frames = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const timer = setTimeout(() => reader.cancel().catch(() => {}), timeoutMs);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const frame = { event: "message", data: "" };
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) frame.event = line.slice(6).trim();
          else if (line.startsWith("data:")) frame.data += line.slice(5).trimStart();
          else if (line.startsWith("id:")) frame.id = line.slice(3).trim();
        }
        if (frame.data !== "") {
          try {
            frame.json = JSON.parse(frame.data);
          } catch {
            /* a non-JSON frame stays as text */
          }
        }
        frames.push(frame);
        if (stop(frames)) {
          await reader.cancel().catch(() => {});
          return frames;
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return frames;
}

/**
 * The variables that put `omega dev` in Future AGI embed mode (FI_APP_URL, or FI_API_KEY with FI_SECRET_KEY). The probe
 * checks the plain local start (its link carries the token in `#t=`), so an operator's shell must not switch the child
 * into embed mode: these are dropped from the inherited environment. A caller's explicit `env` still wins.
 */
export const EMBED_MODE_ENV = Object.freeze(["FI_APP_URL", "FI_API_KEY", "FI_SECRET_KEY"]);

/** The environment the probe gives `omega dev`: the parent's, without the embed-mode variables, then the caller's `env`. */
export function probeChildEnv(parentEnv, env = {}) {
  const inherited = { ...parentEnv };
  for (const key of EMBED_MODE_ENV) delete inherited[key];
  return { ...inherited, ...env };
}

/**
 * Probe `omega dev` for one project.
 * @param {{ omega: string[], project: string, env?: Record<string,string>, cwd?: string, log?: (line: string) => void }} options
 *   `omega` is the argv that runs the installed CLI, e.g. [nodePath, ".../node_modules/.bin/omega"].
 */
export async function probeOmegaDev({ omega, project, env = {}, cwd = project, log = () => {} }) {
  const scratch = await mkdtemp(path.join(tmpdir(), "omega-dev-probe-"));
  const tokenFile = path.join(scratch, "token");
  const [command, ...prefix] = omega;
  const args = [...prefix, "dev", "--project", project, "--port", "0", "--token-file", tokenFile, "--reload", "off"];
  const child = spawn(command, args, { cwd, env: probeChildEnv(process.env, env), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  const result = { checks: [], stdoutTail: "", stderrTail: "" };
  const check = (name, ok, detail = "") => {
    result.checks.push({ name, ok, detail });
    log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
    if (!ok) throw new Error(`omega dev probe: ${name} failed${detail ? `: ${detail}` : ""}`);
  };
  try {
    const base = await waitFor(() => {
      const match = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
      return match ? `http://127.0.0.1:${match[1]}` : child.exitCode !== null ? Promise.reject(new Error(`omega dev exited early (${child.exitCode}): ${stderr.slice(-2000)}`)) : undefined;
    }, START_TIMEOUT_MS, "omega dev to print its link");
    const token = (await waitFor(async () => (await readFile(tokenFile, "utf8").catch(() => "")).trim(), START_TIMEOUT_MS, "the token file")).trim();
    check("the start printed a loopback link with <key> in place of the token", stdout.includes("/#t=<key>") && !stdout.includes(token));
    const auth = { authorization: `Bearer ${token}` };

    const noToken = await fetch(`${base}/studio/v1/info`);
    check("info without the token is refused", noToken.status === 401, `status ${noToken.status}`);
    const info = await fetch(`${base}/studio/v1/info`, { headers: auth });
    const infoBody = await info.json();
    check("info with the token answers", info.status === 200, `status ${info.status}, protocol ${infoBody.protocolVersion ?? infoBody.protocol ?? "?"}`);
    result.info = infoBody;

    const entries = await waitFor(async () => {
      const response = await fetch(`${base}/studio/v1/entries`, { headers: auth });
      const body = await response.json();
      const list = Array.isArray(body) ? body : body.entries ?? body.items ?? [];
      const router = list.find((entry) => entry.id === "router");
      return router && router.status !== "loading" ? list : undefined;
    }, START_TIMEOUT_MS, "the router entry to load");
    const router = entries.find((entry) => entry.id === "router");
    check("the router entry loads from the project's installed packages", router.status === undefined || router.status === "ready" || router.status === "ok", JSON.stringify({ status: router.status, error: router.error ?? router.loadError }).slice(0, 400));

    const created = await fetch(`${base}/studio/v1/runs`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ entry: "router", input: { question: "Which lane?" } })
    });
    const run = await created.json();
    check("a run of router starts", created.status === 200 || created.status === 201 || created.status === 202, `status ${created.status} ${JSON.stringify(run).slice(0, 300)}`);
    const runId = run.id ?? run.runId ?? run.run?.id;

    const stream = await fetch(`${base}/studio/v1/runs/${runId}/stream?streamMode=custom,updates`, {
      headers: { ...auth, accept: "text/event-stream", "last-event-id": "0" }
    });
    const frames = await readSse(stream, () => false, RUN_TIMEOUT_MS);
    const custom = frames.filter((frame) => frame.event === "custom");
    const updates = frames.filter((frame) => frame.event === "updates");
    result.streamModes = [...new Set(frames.map((frame) => frame.event))];
    check("the run streams the custom frame the project's model step emits", custom.some((frame) => JSON.stringify(frame.json ?? frame.data).includes("route.thinking")), `${custom.length} custom frame(s), modes ${result.streamModes.join(",")}`);
    check("the run streams step updates", updates.length > 0, `${updates.length} update frame(s)`);

    const joined = await (await fetch(`${base}/studio/v1/runs/${runId}/join`, { headers: auth })).json();
    check("the run succeeds", joined.status === "succeeded", `status ${joined.status}`);
    const state = await (await fetch(`${base}/studio/v1/runs/${runId}/state`, { headers: auth })).json();
    const stateText = JSON.stringify(state);
    check("the route step's output content is {\"route\":\"fast\"}", stateText.includes('{\\"route\\":\\"fast\\"}'), stateText.slice(0, 200));
    result.run = { id: runId, status: joined.status, steps: (joined.steps ?? []).map((step) => step.nodeId ?? step.id ?? step.name) };

    const page = await fetch(`${base}/`);
    const html = await page.text();
    check("the Studio page is served from the installed package", page.status === 200 && /<html/i.test(html), `status ${page.status}`);
    return result;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const end = await exited;
    clearTimeout(deadline);
    result.exit = end;
    result.stdoutTail = stdout.replace(/#t=[A-Za-z0-9_-]+/g, "#t=<token>").slice(-1500);
    result.stderrTail = stderr.slice(-1500);
    await rm(scratch, { recursive: true, force: true });
  }
}
