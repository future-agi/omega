import { describe, expect, it } from "vitest";
import { carriesKey, shownAddress } from "./settings-secrets.js";

describe("carriesKey", () => {
  it.each(["PGPASS", "SMTP_PASS", "DB_PASS", "DB_PASSWORD", "MYSQL_PWD"])(
    "takes the value of %s for a key, also one that begins with $",
    (name) => {
      expect(carriesKey(name, "tiger7")).toBe(true);
      expect(carriesKey(name, "$uperS3cret")).toBe(true);
      expect(carriesKey(name, "${OTHER_NAME}")).toBe(false);
      expect(carriesKey(name, "${env:OTHER_NAME}")).toBe(false);
    },
  );

  it("reads a reference to one of the plugin settings as a name, unless other text stands next to it", () => {
    expect(carriesKey("--token", "${config:ACME_TOKEN}")).toBe(false);
    expect(carriesKey("", "--token=${config:ACME_TOKEN}")).toBe(false);
    expect(carriesKey("", "https://mcp.example.com/${config:ACME_TOKEN}/mcp")).toBe(false);
    expect(carriesKey("", "--token=${config:ACME_TOKEN}tiger7")).toBe(true);
    expect(carriesKey("", "--token=${config:ACME_TOKEN:-tiger7}")).toBe(true);
    expect(carriesKey("", "--token=tiger7${config:ACME_TOKEN}")).toBe(true);
    expect(carriesKey("", "--x=${config:ACME_TOKEN}sk-abcdefghij")).toBe(true);
    expect(carriesKey("", "--x=${env:OTHER_NAME}sk-abcdefghij")).toBe(true);
    expect(carriesKey("", "https://h.example/${config:ACME_TOKEN}ghp_abcdefghijkl")).toBe(true);
    expect(carriesKey("", "--token=${env:OTHER_NAME}tiger7")).toBe(true);
    expect(carriesKey("", "https://user:${OTHER_NAME}tiger7@mcp.example.com/mcp")).toBe(true);
    expect(carriesKey("", "https://user:tiger7@mcp.example.com/${config:ACME_TOKEN}")).toBe(true);
  });
  it("leaves names and lines for a shell alone", () => {
    expect(carriesKey("PASSES", "3 of 4")).toBe(false);
    expect(carriesKey("", 'curl -H "Authorization: Bearer $MY_TOKEN" https://a.example')).toBe(
      false,
    );
    expect(carriesKey("", "postgresql://app:$PGPASS@db.example.com/app")).toBe(false);
  });

  it("answers at once for a very long text", () => {
    const start = performance.now();
    expect(carriesKey("", "a".repeat(1_000_000))).toBe(true);
    shownAddress(`https://${"a".repeat(1_000_000)}`);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
