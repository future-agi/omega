import { formatModelListRefresh, refreshModelList } from "./connect/model-list-refresh.js";

/** `omega models refresh [--json]`: refresh now and print the result. Exit 0, 1 when every source failed, 2 on a usage error. */
export async function modelsRefreshCommand(
  args: readonly string[],
  io: {
    readonly stdout?: { write(chunk: string): void };
    readonly stderr?: { write(chunk: string): void };
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<number> {
  const unknown = args.filter((arg) => arg !== "--json");
  if (unknown.length > 0) {
    (io.stderr ?? process.stderr).write(
      `omega models refresh: unknown argument ${unknown[0]}. Usage: omega models refresh [--json]\n`,
    );
    return 2;
  }
  const { dropRefusedEnvKeys } = await import("./chat/unnamed-model.js");
  await dropRefusedEnvKeys((io.env as NodeJS.ProcessEnv | undefined) ?? process.env);
  const result = await refreshModelList({
    trigger: "manual",
    ...(io.env !== undefined ? { env: io.env as NodeJS.ProcessEnv } : {}),
  });
  (io.stdout ?? process.stdout).write(
    args.includes("--json")
      ? `${JSON.stringify(result, null, 2)}\n`
      : `${formatModelListRefresh(result)}\n`,
  );
  return result.status === "failed" ? 1 : 0;
}
