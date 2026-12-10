import { describe, expect, it } from "vitest";
import { parseLangGraphHttp } from "./http-config.js";

describe("langgraph.json http parsing", () => {
  it("parses every accepted sub-key into the typed config", () => {
    expect(parseLangGraphHttp({
      app: "pkg.mod:app",
      cors: { allow_origins: ["https://a.example"], allow_methods: ["get", "post"], allow_headers: ["x-a"], allow_credentials: false,
        allow_origin_regex: "^https://[a-z]+\\.example$", expose_headers: ["x-b"], max_age: 60 },
      configurable_headers: { includes: ["X-User-*"], excludes: ["x-user-secret"] },
      disable_assistants: true, disable_threads: false, disable_runs: true, disable_store: true, disable_meta: true, disable_mcp: true, disable_a2a: true, disable_webhooks: true, disable_ui: true
    })).toEqual({
      app: "pkg.mod:app",
      cors: { allowOrigins: ["https://a.example"], allowMethods: ["GET", "POST"], allowHeaders: ["x-a"], allowCredentials: false,
        allowOriginRegex: "^https://[a-z]+\\.example$", exposeHeaders: ["x-b"], maxAge: 60 },
      configurableHeaders: { includes: ["x-user-*"], excludes: ["x-user-secret"] },
      disabled: ["assistants", "runs", "store", "meta", "mcp", "a2a", "webhooks", "ui"]
    });
  });
  it("accepts an empty section and a file-path app", () => {
    expect(parseLangGraphHttp({})).toEqual({ disabled: [] });
    expect(parseLangGraphHttp({ app: "./src/webapp.py:app" }).app).toBe("./src/webapp.py:app");
  });
  it.each(["mount_prefix", "middleware_order", "enable_custom_route_auth", "logging_headers"])("refuses %s by name as not supported yet", (key) => {
    expect(() => parseLangGraphHttp({ [key]: true })).toThrow(new RegExp(`http\\.${key} is not supported by omega serve yet`));
  });
  it.each([
    [{ surprise: 1 }, /http\.surprise/], [{ cors: { surprise: 1 } }, /http\.cors\.surprise/], [{ configurable_headers: { other: [] } }, /configurable_headers/],
    [{ app: "not an app" }, /http\.app/], [{ app: 3 }, /http\.app/], [{ disable_threads: "yes" }, /disable_threads/], [{ disable_nothing: true }, /disable_nothing/],
    [{ cors: { max_age: -1 } }, /max_age/], [{ cors: { allow_origin_regex: "(" } }, /allow_origin_regex/], [{ cors: { allow_origins: "x" } }, /allow_origins/],
    [{ configurable_headers: { includes: ["bad header"] } }, /includes/], [[], /must be an object/]
  ])("refuses %j", (value, message) => {
    expect(() => parseLangGraphHttp(value)).toThrow(message);
  });
  it.each([
    { allow_credentials: true, allow_origins: ["*"] }, { allow_credentials: true, allow_origin_regex: ".*" }, { allow_credentials: true, allow_origin_regex: "^https?://.+$" }
  ])("never produces a credentialed wildcard: %j", (cors) => {
    expect(() => parseLangGraphHttp({ cors })).toThrow(/allow_credentials/);
  });
  it.each(["https://.*", "^https://.+$", "https?://[^/]+", "https://.*\\.com", "https://[a-z0-9.-]+\\.(com|net|io)", "https://[a-z]{1,10}\\.[a-z]+",
    "^https://app\\.example$", "https://[a-z]+\\.partner\\.example"])(
    "refuses credentials with any allow_origin_regex, since none can be shown to name only its hosts: %s", (regex) => {
      expect(() => parseLangGraphHttp({ cors: { allow_credentials: true, allow_origin_regex: regex } })).toThrow(/allow_credentials cannot be true with allow_origin_regex/);
      // Without credentials a regex is accepted: it only widens which origins get credential-free CORS answers.
      expect(() => parseLangGraphHttp({ cors: { allow_origin_regex: regex } })).not.toThrow();
    });
  it("allows a wildcard origin without credentials and credentials for named origins", () => {
    expect(() => parseLangGraphHttp({ cors: { allow_origins: ["*"] } })).not.toThrow();
    expect(() => parseLangGraphHttp({ cors: { allow_credentials: true, allow_origins: ["https://app.example"] } })).not.toThrow();
  });
});
