import { describe, expect, it } from "vitest";
import * as transport from "./model-http-fetch.js";

// The proxy-variables warning names the action that works on the Node that prints it: NODE_USE_ENV_PROXY=1 reads the
// proxy variables from Node 22.21 (22.x) and from Node 24; on an older Node the flag does nothing, so the warning says
// so and names the two ways that work.

const LINK = "https://docs.futureagi.com/docs/omega/components/models-and-providers#proxies-and-the-global-dispatcher";
type Text = (names: readonly string[], nodeVersion: string) => string;
const text = (): Text => {
  const fn = (transport as unknown as { proxyVariablesWarningText?: Text }).proxyVariablesWarningText;
  expect(fn, "proxyVariablesWarningText: the warning text is chosen by Node version").toBeTypeOf("function");
  return fn!;
};

describe("the proxy-variables warning by Node version", () => {
  it.each(["22.21.0", "22.22.1", "24.0.0", "24.9.2", "25.1.0"])("Node %s: the flag works, so the warning gives it", (version) => {
    expect(text()(["HTTPS_PROXY"], version)).toBe(`Node does not use HTTPS_PROXY for model calls. Run with NODE_USE_ENV_PROXY=1 to use it. See ${LINK}.`);
    expect(text()(["HTTPS_PROXY", "HTTP_PROXY"], version)).toBe(`Node does not use HTTPS_PROXY or HTTP_PROXY for model calls. Run with NODE_USE_ENV_PROXY=1 to use them. See ${LINK}.`);
  });

  it.each(["22.18.0", "22.20.9", "20.19.0", "23.11.0"])("Node %s: the flag does nothing, so the warning says to upgrade or set a ProxyAgent", (version) => {
    expect(text()(["HTTPS_PROXY"], version)).toBe(
      `Node ${version} does not use HTTPS_PROXY for model calls, and NODE_USE_ENV_PROXY=1 needs Node 22.21 or later. ` +
        `Upgrade Node, or set a ProxyAgent as the global dispatcher in your code. See ${LINK}.`
    );
  });

  it("names the variables and never a proxy address", () => {
    expect(text()(["http_proxy"], "22.18.0")).not.toMatch(/\d+\.\d+\.\d+\.\d+:\d+|@/u);
  });
});
