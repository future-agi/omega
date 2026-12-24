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
