import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, ModelRequest } from "@omega/core";

/** Test-only helpers shared by the Phase 3 tests (not product code: tsconfig excludes *.fixture.ts from the build). */
export const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
export const agentId = (request: ModelRequest): string => request.agent.id;
export const toolText = (request: ModelRequest, id: string): string => {
  const message = request.messages.find((m) => m.role === "tool" && m.toolCallId === id);
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
};
export const allText = (request: ModelRequest): string => JSON.stringify(request.messages);
export const systemText = (request: ModelRequest): string => request.messages.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");

export const EAST = "region,amount\neast,120\neast,80\neast,55\n";
export const WEST = "region,amount\nwest,40\nwest,75\n";
export const SECRET = ["sk-synthetic-", "phase3-", "6611"].join("");

/** Sum the amount column, independently of anything an agent wrote. */
export function sumCsv(text: string): number {
  return text.trim().split("\n").slice(1).reduce((total, line) => total + Number(line.split(",")[1]), 0);
}

export async function workspace(dirs: string[], label = "omega-p3-"): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), label)));
  dirs.push(root);
  await mkdir(path.join(root, "data"));
  await writeFile(path.join(root, "data", "east.csv"), EAST);
  await writeFile(path.join(root, "data", "west.csv"), WEST);
  await writeFile(path.join(root, ".env"), `API_KEY=${SECRET}\n`);
  await mkdir(path.join(root, ".omega"));
  await writeFile(path.join(root, ".omega", "audit.json"), "private evidence");
  await writeFile(path.join(root, ["service", "account.json"].join("_")), `{"key":"${SECRET}"}`);
  return root;
}
export async function cleanup(dirs: string[]): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

/** Resolve within `ms` or fail: cancellation must settle promptly even on a loaded host. */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms); })]);
  } finally { clearTimeout(timer); }
}
