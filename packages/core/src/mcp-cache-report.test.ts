import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("records the optional tool-list cache and its invalidation API in the Core report", () => {
  const report = readFileSync(new URL("../../../api-reports/core/index.api.md", import.meta.url), "utf8");
  const members = {
    McpClient: "invalidateToolsList?(): void;",
    McpHttpClient: "invalidateToolsList(): void;",
    McpStdioClient: "invalidateToolsList(): void;",
    McpHttpClientOptions: "readonly cacheToolsList?: boolean;",
    McpStdioClientOptions: "readonly cacheToolsList?: boolean;",
    ConnectAndRegisterOptions: "readonly cacheToolsList?: boolean;"
  };
  for (const [name, member] of Object.entries(members)) {
    const declaration = report.match(new RegExp(`^export (?:class|interface) ${name}\\b[^]*?^}`, "m"))?.[0];
    expect(declaration, name).toContain(member);
  }
});
