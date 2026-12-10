// FullAccessToolkitOptions: `fetch_url` reaches public http and https addresses only, and
// `fetchUrlAllow` names the exceptions an app needs. Here the exception is a local test server.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createFullAccessAgentToolkit,
  FetchUrlRefusedError,
  LocalSandbox,
  type Sandbox,
  type ToolExecutionContext
} from "@omega/core";

export async function main(root: string) {
  const server = createServer((_request, response) => response.end("hello from 127.0.0.1"));
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const sandbox: Sandbox = new LocalSandbox({ mode: "local", root });
  const context = { sandbox } as ToolExecutionContext;
  try {
    const guarded = createFullAccessAgentToolkit().registry.get("fetch_url")!; // (1)
    const refused = await Promise.resolve(guarded.execute({ url }, context)).then(
      () => "fetched",
      (error: unknown) => (error instanceof FetchUrlRefusedError ? `${error.name} (${error.reason})` : String(error))
    ); // (2)
    const allowed = createFullAccessAgentToolkit({
      fetchUrlAllow: { hosts: ["127.0.0.1"] } // (3)
    }).registry.get("fetch_url")!;
    const fetched = (await allowed.execute({ url }, context)) as { body: string };
    console.log(`default:         ${refused}`);
    console.log(`127.0.0.1 named: ${fetched.body}`);
    return { refused, body: fetched.body };
  } finally {
    server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.cwd());
