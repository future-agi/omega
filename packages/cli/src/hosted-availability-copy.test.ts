import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The hosted Future AGI product is not available in this release, so runtime text must not suggest a
// hosted server is there to connect to. The wording matches the docs ("part of the hosted Future AGI
// product, not available in this release").
// Wordings that read as an offer of a hosted server; none may appear in these sources.
const AVAILABLE = [
  "the hosted Future AGI product runs one",
  "such as the hosted Future AGI product",
  "Connect this client to a hosted Omega server"
] as const;
const NOT_AVAILABLE = "not available in this release";
const sources = [
  "./cli-main.ts",
  "./os-command.ts",
  "./account-command.ts",
  "./chat/realtime-status.ts",
  "./omega-server-unreachable.ts",
  "./realtime-command.ts"
] as const;

describe("hosted availability copy", () => {
  it.each(sources)("%s says the hosted server is not available in this release", (file) => {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const wording of AVAILABLE) expect(text).not.toContain(wording);
    expect(text).toContain(NOT_AVAILABLE);
  });

  it("the chat realtime panel and personal supervise recovery say the hosted product is not available", () => {
    const status = readFileSync(new URL("./chat/realtime-status.ts", import.meta.url), "utf8");
    expect(status).toContain("run on a hosted Omega server, which is part of the hosted Future AGI product, not available in this release.");
    const main = readFileSync(new URL("./cli-main.ts", import.meta.url), "utf8");
    expect(main).toContain("needs the hosted Future AGI product, which is not available in this release; this public CLI cannot start");
  });
});
