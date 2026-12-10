import { describe, expect, it } from "vitest";
import { envKeys, parseEnvFile } from "./cli-env.js";

describe("CLI env-file parsing", () => {
  it("parses common dotenv syntax without treating comments as values", () => {
    expect(parseEnvFile(`
# ignored
export TOKEN="abc" # trailing comment
SINGLE='quoted # value' # comment
PLAIN=value # trailing comment
INLINE_HASH=value#kept
SPACED = spaced value
EMPTY=
BAD-NAME=skip
ESCAPED="line\\nquote\\"slash\\\\"
NO_EQUALS
`)).toEqual({
      TOKEN: "abc",
      SINGLE: "quoted # value",
      PLAIN: "value",
      INLINE_HASH: "value#kept",
      SPACED: "spaced value",
      EMPTY: "",
      ESCAPED: "line\nquote\"slash\\"
    });
  });

  it("reports sorted defined keys including empty values", () => {
    expect(envKeys({ B: "2", A: "", C: undefined })).toEqual(["A", "B"]);
  });
});
