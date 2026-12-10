// The command a front cutover's failure line prints to finish it: the same deployment, so the same --name and, when it is not
// the default, the same --prefix. Pure; loaded dynamically so a missing export fails by assertion, not at import.
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { expect, it } from "vitest";

async function finish(): Promise<(prefix: string, name: string) => string> {
  const source = new URL("./local-docker-front.ts", import.meta.url);
  const module: unknown = existsSync(fileURLToPath(source)) ? await import(/* @vite-ignore */ source.href) : {};
  const value = module !== null && typeof module === "object" && Object.hasOwn(module, "finishCutoverCommand")
    ? (module as Record<string, unknown>).finishCutoverCommand : undefined;
  return typeof value === "function" ? value as (prefix: string, name: string) => string : () => "";
}

it("the finishing command names the deployment, and its prefix only when it is not the default", async () => {
  const command = await finish();
  expect(command("omega-deploy", "support-bot")).toBe("omega deploy --local-docker --name support-bot");
  expect(command("acme", "support-bot")).toBe("omega deploy --local-docker --name support-bot --prefix acme");
});
