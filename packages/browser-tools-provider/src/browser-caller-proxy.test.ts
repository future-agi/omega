// Which proxy of the caller's the allowed-origin egress proxy forwards through, read from the launch and context
// options without a browser, and the launch options the browser gets instead (its egress proxy, and WebRTC kept on
// proxied connections): one case per property.
import { describe, expect, it } from "vitest";

import { boundaryLaunchOptions, callerBrowserProxy, callerProxySetting, ignoreDefaultArgsRefusal } from "./browser-caller-proxy.js";

const PAC_OR_DETECT =
  "allowedOrigins cannot forward through a proxy auto-config script or proxy auto-detection (--proxy-pac-url, --proxy-auto-detect); pass launchOptions.proxy.";
const PAC = "--proxy-pac-url=http://127.0.0.1:9/proxy.pac";

describe("callerBrowserProxy", () => {
  it("prefers contextOptions.proxy over every launch setting, as a context's proxy overrides the browser's", () => {
    expect(callerBrowserProxy("chromium", { proxy: { server: "http://context:1" } }, { proxy: { server: "http://launch:1" }, args: [PAC, "--proxy-server=127.0.0.1:3128"] }))
      .toEqual({ server: "http://context:1" });
  });

  it("reads launchOptions.proxy with its credentials when no argument overrides it", () => {
    expect(callerBrowserProxy("chromium", {}, { proxy: { server: "http://launch:1", bypass: ".corp", username: "u", password: "p" }, args: ["--lang=en"] }))
      .toEqual({ server: "http://launch:1", bypass: ".corp", username: "u", password: "p" });
  });

  it("reads one Chromium --proxy-server= with its bypass list", () => {
    expect(callerBrowserProxy("chromium", {}, { args: ["--proxy-server=127.0.0.1:3128", "--proxy-bypass-list=<local>;10.0.0.0/8"] }))
      .toEqual({ server: "127.0.0.1:3128", bypass: "<local>,10.0.0.0/8" });
  });

  it("takes the last of each switch, after launchOptions.proxy's, as Chromium applies them, and reads a one-dash switch", () => {
    expect(callerBrowserProxy("chromium", {}, { proxy: { server: "http://launch:1", bypass: ".corp" }, args: ["--proxy-server=127.0.0.1:1", "-proxy-server=127.0.0.1:3128"] }))
      .toEqual({ server: "127.0.0.1:3128", bypass: ".corp" });
  });

  const launch = { server: "http://launch:1" };
  it.each([
    { label: "a PAC script with --proxy-server=", args: [PAC, "--proxy-server=127.0.0.1:3128"] },
    { label: "auto-detection with --proxy-server=", args: ["--proxy-auto-detect", "--proxy-server=127.0.0.1:3128"] },
    { label: "a PAC script with launchOptions.proxy", args: [PAC], proxy: launch },
    { label: "auto-detection with launchOptions.proxy", args: ["--proxy-auto-detect"], proxy: launch },
    { label: "a PAC script alone", args: [PAC] },
    { label: "auto-detection alone", args: ["--proxy-auto-detect"] }
  ])("throws for $label in Chromium, which prefers a PAC script or auto-detection to a fixed proxy", ({ args, proxy }) => {
    expect(() => callerBrowserProxy("chromium", {}, { args, ...(proxy !== undefined ? { proxy } : {}) })).toThrow(PAC_OR_DETECT);
  });

  it("takes --no-proxy-server as no proxy, as Chromium does over every other proxy setting", () => {
    expect(callerBrowserProxy("chromium", {}, { proxy: { server: "http://launch:1" }, args: [PAC, "--proxy-server=127.0.0.1:3128", "--no-proxy-server"] })).toBeUndefined();
  });

  it.each([
    [1, "manual proxy settings"],
    [2, "a proxy auto-config (PAC) file"],
    [4, "proxy auto-detection"]
  ])("throws for a Firefox network.proxy.type %i preference (%s)", (type, named) => {
    expect(() => callerBrowserProxy("firefox", {}, { firefoxUserPrefs: { "network.proxy.type": type, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": 3128 } }))
      .toThrow(`allowedOrigins cannot forward through ${named} set in firefoxUserPrefs (network.proxy.type ${type}); pass launchOptions.proxy.`);
  });

  it.each([[0], [5], [undefined]])("names no proxy for a Firefox network.proxy.type of %s", (type) => {
    expect(callerBrowserProxy("firefox", {}, { firefoxUserPrefs: type === undefined ? {} : { "network.proxy.type": type } })).toBeUndefined();
  });

  it.each([["firefox"], ["webkit"]] as const)("reads no Chromium argument in %s, which does not take them", (engine) => {
    expect(callerBrowserProxy(engine, {}, { args: ["--proxy-server=127.0.0.1:3128", PAC] })).toBeUndefined();
  });

  it.each([
    ["--proxy=http://127.0.0.1:3128", "--proxy"],
    ["--proxy", "--proxy"],
    ["--ignore-host=*", "--ignore-host"],
    ["--proxy-bypass-list=*", "--proxy-bypass-list"],
    ["--curl-proxy=http://127.0.0.1:3128", "--curl-proxy"],
    ["--curl-noproxy=*", "--curl-noproxy"]
  ])("throws for a WebKit %s argument, which WebKit applies after the egress proxy, even next to contextOptions.proxy", (argument, named) => {
    expect(() => callerBrowserProxy("webkit", { proxy: { server: "http://context:1" } }, { proxy: { server: "http://launch:1" }, args: ["--lang=en", argument] }))
      .toThrow(`allowedOrigins cannot forward through a WebKit ${named} argument in launchOptions.args; pass launchOptions.proxy.`);
  });

  it("keeps WebKit arguments that only start like a proxy argument", () => {
    expect(callerBrowserProxy("webkit", {}, { args: ["--proxyish=1", "--ignore-hosts-file=x"] })).toBeUndefined();
  });
});

describe("callerProxySetting", () => {
  it.each([
    { label: "--no-proxy-server", engine: "chromium" as const, launch: { args: ["--no-proxy-server"] } },
    { label: "an empty --proxy-server=", engine: "chromium" as const, launch: { args: ["--proxy-server="] } },
    { label: "--proxy-server=direct://", engine: "chromium" as const, launch: { args: ["--proxy-server=DIRECT://"] } },
    { label: "a Firefox network.proxy.type of 0", engine: "firefox" as const, launch: { firefoxUserPrefs: { "network.proxy.type": 0 } } }
  ])("tells an explicit no proxy ($label) apart from no setting, so the proxy variables do not apply", ({ engine, launch }) => {
    expect(callerProxySetting(engine, {}, launch)).toEqual({ kind: "direct" });
  });

  it.each([
    ["chromium", { args: ["--lang=en"] }],
    ["firefox", { firefoxUserPrefs: { "network.proxy.type": 5 } }],
    ["webkit", {}]
  ] as const)("reports no setting in %s when no proxy option is given, so the proxy variables apply", (engine, launch) => {
    expect(callerProxySetting(engine, {}, launch)).toEqual({ kind: "unset" });
  });

  it("reports a caller proxy with its credentials", () => {
    expect(callerProxySetting("firefox", {}, { proxy: { server: "http://launch:1", username: "u", password: "p" } }))
      .toEqual({ kind: "proxy", proxy: { server: "http://launch:1", username: "u", password: "p" } });
  });
});

describe("boundaryLaunchOptions", () => {
  const egress = { server: "http://127.0.0.1:4000", bypass: "<-loopback>", username: "omega-x", password: ["fixture", "secret"].join("-") };
  // Both names of the policy: the full Chromium honours the first, the headless shell only the second.
  const WEBRTC = ["--webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];

  it("makes the egress proxy Chromium's own proxy, removes every proxy switch of the caller's and adds the WebRTC policy, keeping the rest", () => {
    expect(boundaryLaunchOptions("chromium", {
      proxy: { server: "http://launch:1" },
      headless: true,
      args: ["--lang=en", "--proxy-server=127.0.0.1:3128", "-proxy-bypass-list=<local>", "--no-proxy-server", "--proxy-pac-url=x", "--proxy-auto-detect", "--proxy-server-extra=1"]
    }, egress)).toEqual({ headless: true, args: ["--lang=en", "--proxy-server-extra=1", ...WEBRTC], proxy: egress });
  });

  it("replaces the caller's own WebRTC policy switches in Chromium, under either name, which applies the last one", () => {
    expect(boundaryLaunchOptions("chromium", { args: ["--webrtc-ip-handling-policy=default", "-webrtc-ip-handling-policy=default_public_interface_only", "--force-webrtc-ip-handling-policy=default", "-force-webrtc-ip-handling-policy=default", "--lang=en"] }, egress).args)
      .toEqual(["--lang=en", ...WEBRTC]);
  });

  it("adds the WebRTC policy under both names in Chromium without caller arguments, and before a bare -- that ends the switches", () => {
    expect(boundaryLaunchOptions("chromium", {}, egress).args).toEqual(WEBRTC);
    expect(boundaryLaunchOptions("chromium", { args: ["--lang=en", "--", "--webrtc-ip-handling-policy=default"] }, egress).args)
      .toEqual(["--lang=en", ...WEBRTC, "--", "--webrtc-ip-handling-policy=default"]);
  });

  it("makes the egress proxy Firefox's own proxy and sets media.peerconnection.ice.proxy_only over the caller's preferences", () => {
    expect(boundaryLaunchOptions("firefox", {
      proxy: { server: "http://launch:1" },
      args: ["--proxy-server=127.0.0.1:3128"],
      firefoxUserPrefs: { "media.peerconnection.ice.proxy_only": false, "intl.accept_languages": "en" }
    }, egress)).toEqual({
      args: ["--proxy-server=127.0.0.1:3128"],
      firefoxUserPrefs: { "media.peerconnection.ice.proxy_only": true, "intl.accept_languages": "en", "network.proxy.allow_hijacking_localhost": true, "network.proxy.no_proxies_on": "", "network.proxy.failover_direct": false, "network.proxy.allow_bypass": false },
      proxy: egress
    });
  });

  it("makes the egress proxy WebKit's own proxy and leaves its arguments alone", () => {
    expect(boundaryLaunchOptions("webkit", { proxy: { server: "http://launch:1" }, args: ["--lang=en"] }, egress))
      .toEqual({ args: ["--lang=en"], proxy: egress });
  });
});

describe("ignoreDefaultArgsRefusal", () => {
  it("refuses ignoreDefaultArgs: true on every engine, which drops the egress proxy, the WebRTC switches and the profile", () => {
    for (const engine of ["chromium", "firefox", "webkit"] as const) {
      expect(ignoreDefaultArgsRefusal(engine, { ignoreDefaultArgs: true })).toBe(
        "allowedOrigins cannot hold with launchOptions.ignoreDefaultArgs: true, which drops the arguments that put the " +
          "browser behind its egress proxy and keep its WebRTC on proxied connections; list the arguments to drop instead."
      );
    }
  });

  it("refuses a list naming a Chromium proxy or WebRTC policy switch, in either form", () => {
    for (const argument of ["--proxy-server=http://127.0.0.1:4000", "--proxy-bypass-list=<-loopback>", "-proxy-server", "--no-proxy-server", "--webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]) {
      expect(ignoreDefaultArgsRefusal("chromium", { ignoreDefaultArgs: ["--mute-audio", argument] })).toBe(
        `allowedOrigins cannot hold with ${argument.split("=")[0]} in launchOptions.ignoreDefaultArgs: the browser would ` +
          "leave its egress proxy or its WebRTC policy. Remove it from the list."
      );
    }
  });

  it("refuses a list naming Firefox's -profile, where its preferences are", () => {
    expect(ignoreDefaultArgsRefusal("firefox", { ignoreDefaultArgs: ["-profile"] })).toMatch(/^allowedOrigins cannot hold with -profile in launchOptions\.ignoreDefaultArgs: /u);
    expect(ignoreDefaultArgsRefusal("firefox", { ignoreDefaultArgs: ["--profile"] })).toMatch(/with --profile in /u);
  });

  it("leaves no option, false and a list of other arguments alone", () => {
    expect(ignoreDefaultArgsRefusal("chromium", {})).toBeUndefined();
    expect(ignoreDefaultArgsRefusal("chromium", { ignoreDefaultArgs: false })).toBeUndefined();
    expect(ignoreDefaultArgsRefusal("chromium", { ignoreDefaultArgs: ["--mute-audio", "--hide-scrollbars", "--proxy-server-extra=1"] })).toBeUndefined();
    expect(ignoreDefaultArgsRefusal("firefox", { ignoreDefaultArgs: ["-silent", "--proxy-server=x"] })).toBeUndefined();
  });
});

describe("boundaryLaunchOptions Firefox proxy prefs", () => {
  it("keeps loopback on the proxy whatever the caller's prefs say", () => {
    const options = boundaryLaunchOptions("firefox", { firefoxUserPrefs: { "network.proxy.allow_hijacking_localhost": false, "network.proxy.no_proxies_on": "*" } }, { server: "http://127.0.0.1:1" });
    expect(options.firefoxUserPrefs).toMatchObject({ "network.proxy.allow_hijacking_localhost": true, "network.proxy.no_proxies_on": "" });
  });

  it("keeps Firefox from going direct when the proxy fails, whatever the caller's prefs say", () => {
    const options = boundaryLaunchOptions(
      "firefox",
      { firefoxUserPrefs: { "network.proxy.failover_direct": true, "network.proxy.allow_bypass": true, "network.proxy.failover_timeout": 1 } },
      { server: "http://127.0.0.1:1" }
    );
    expect(options.firefoxUserPrefs).toMatchObject({ "network.proxy.failover_direct": false, "network.proxy.allow_bypass": false });
  });

  it("pins the same prefs when the caller sets none", () => {
    expect(boundaryLaunchOptions("firefox", {}, { server: "http://127.0.0.1:1" }).firefoxUserPrefs).toMatchObject({ "network.proxy.failover_direct": false, "network.proxy.allow_bypass": false });
  });
});
