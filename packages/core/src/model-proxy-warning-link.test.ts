import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createModelHttpFetch, PROXY_VARIABLES_IGNORED_WARNING_CODE } from "./model-http-fetch.js";

// The proxy-variables warning a user sees when HTTP_PROXY or HTTPS_PROXY is set and model calls go direct ends with a
// link to the docs section that explains proxies, and that section's heading exists, so the link lands on it.

const PAGE = fileURLToPath(new URL("../../../docs/public-docs/components/models-and-providers.md", import.meta.url));
const LINK = "https://docs.futureagi.com/docs/omega/components/models-and-providers#proxies-and-the-global-dispatcher";

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((_request, response) => response.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("the proxy-variables warning links to the docs section on proxies", async () => {
  const warnings: Error[] = [];
  const listen = (warning: Error): void => {
    warnings.push(warning);
  };
  process.on("warning", listen);
  const saved = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:9";
  try {
    const response = await createModelHttpFetch()(`${origin}/`);
    expect(await response.text()).toBe("ok");
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    if (saved === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = saved;
    process.off("warning", listen);
  }
  const proxyWarnings = warnings.filter((warning) => (warning as Error & { code?: string }).code === PROXY_VARIABLES_IGNORED_WARNING_CODE);
  expect(proxyWarnings).toHaveLength(1);
  expect(proxyWarnings[0]!.message.endsWith(` See ${LINK}.`)).toBe(true);
  // One plain sentence and one action, in a CLI user's words: no dispatcher or undici class names.
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  expect(proxyWarnings[0]!.message).toBe(major >= 24 || (major === 22 && minor >= 21)
    ? `Node does not use HTTP_PROXY for model calls. Run with NODE_USE_ENV_PROXY=1 to use it. See ${LINK}.`
    : `Node ${process.versions.node} does not use HTTP_PROXY for model calls, and NODE_USE_ENV_PROXY=1 needs Node 22.21 or later. ` +
      `Upgrade Node, or set a ProxyAgent as the global dispatcher in your code. See ${LINK}.`);
  expect(proxyWarnings[0]!.message).not.toContain("127.0.0.1:9");
});

it("the linked anchor is a heading on the models-and-providers page", () => {
  const headings = readFileSync(PAGE, "utf8")
    .split("\n")
    .filter((line) => /^#{2,4} /.test(line))
    .map((line) =>
      line
        .replace(/^#+ /, "")
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, "")
        .replace(/ /g, "-")
    );
  expect(headings).toContain(LINK.slice(LINK.indexOf("#") + 1));
});
