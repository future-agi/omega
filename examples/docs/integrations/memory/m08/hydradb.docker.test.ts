// Runs the HydraDB page example against a real server. Skips when GET /healthz does not answer.
import { test } from "node:test";
import { main } from "./hydradb.ts";

const URL = process.env.OMEGA_TEST_HYDRADB_URL ?? "http://127.0.0.1:8443";
const TOKEN = process.env.OMEGA_TEST_HYDRADB_TOKEN ?? "local-development-token-32-bytes";

async function reachable(): Promise<boolean> {
  try {
    const response = await fetch(`${URL.replace(/\/$/, "")}/healthz`);
    if (!response.ok) return false;
    const body = (await response.json()) as { status?: unknown };
    return body.status === "ok";
  } catch {
    return false;
  }
}

const live = await reachable();

test("the HydraDB page example runs against a real server", { skip: !live }, async () => {
  await main({ url: URL, token: TOKEN });
});
