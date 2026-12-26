import { expect, it } from "vitest";
import { variableSecrets } from "./provider-setting-secrets.js";

const KEY = ["b8xk2", "qf91m", "7rt0z"].join("");

it("a provider's setting that Omega knows is no secret, and `true` never is", () => {
  for (const [name, value] of Object.entries({
    LANGSMITH_PROJECT: "claims-desk",
    LANGSMITH_ENDPOINT: "https://eu.api.smith.example",
    OPENAI_BASE_URL:
      "https://models.example:8443/openai/deployments/gpt-4o-mini-2024-07-18?api-version=2024-10-21",
    GOOGLE_CLOUD_LOCATION: "europe-west4",
    LANGSMITH_TRACING: "true",
    MY_OWN_FLAG: "False",
    API_KEY: "none",
  }))
    expect(variableSecrets(name, value), name).toEqual([]);
});

it("every other variable is hidden whole: a name or a form cannot say that a value is no secret", () => {
  for (const [name, value] of Object.entries({
    DESK_ORACLE_URL: "jdbc:oracle:thin:desk/swordfish1@db:1521:x",
    DESK_GO_URL: "desk:swordfish2@tcp(127.0.0.1:3306)/desk",
    DESK_ODBC_URL: "mssql+pyodbc:///?odbc_connect=UID%3Dsa%3BPWD%3Dswordfish3",
    DESK_HOOK_URL: "https://hooks.example/hooks/catch/1234567/b8xk2qf/",
    DESK_DOOR_CODE: "4821377",
    DATABASE_URL: "postgresql://claims:garden@db.example/claims",
    WIFI_PSK: "sunflower",
    LOG_LEVEL: "debugging",
    DESK: "Hamburg",
    LANGSMITH_API_KEY: "made-up",
  }))
    expect(variableSecrets(name, value), name).toEqual([value]);
});

it("of a provider's address the user or password, the query and a key in the path are secret", () => {
  const of = (value: string, name = "OPENAI_BASE_URL"): string[] =>
    variableSecrets(name, value).filter((secret) => secret !== value);
  expect(of("https://proxy:g%40rden@models.example/v1")).toEqual(["g%40rden", "g@rden"]);
  expect(of("http://swordfish@proxy.example:8080", "OPENAI_PROXY")).toEqual(["swordfish"]);
  expect(of("proxy:swordfish@proxy.example:8080", "OPENAI_PROXY")).toEqual(["swordfish"]);
  for (const filler of [":", ":x", ":x-oauth-basic"])
    expect(of(`https://${KEY}${filler}@models.example/v1`), filler).toContain(KEY);
  for (const around of [" ", '"', "' ", "\n"])
    expect(of(`${around}https://${KEY}@models.example/v1${around}`), around).toEqual([KEY]);
  expect(of("https://api.example/v1?access=sword%2Dfish&api-version=2024-10-21")).toEqual([
    "sword%2Dfish",
    "sword-fish",
  ]);
  // The keys of these forms are made up.
  for (const part of [
    KEY,
    "sk-helicone-abcdefg-hijklmn-opqrstu",
    "b8kz2qp9",
    "abcdefghijklmnopqrstuvwx",
    "48213774821377482137",
    "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  ])
    expect(of(`https://gateway.example/v1/${part}/openai`), part).toEqual([part]);
  expect(of("https://gateway.example/v1;key=b8kz2qp9/openai")).toEqual(["b8kz2qp9"]);
  expect(of("https://gateway.example/b8kz%2Bqp9/v1")).toEqual(["b8kz%2Bqp9", "b8kz+qp9"]);
});

it("the ordinary words of a provider's address stay readable", () => {
  for (const value of [
    "https://generativelanguage.googleapis.com/v1beta/openai/",
    "https://us-central1-aiplatform.googleapis.com/v1/projects/claims-desk-2026/locations/us-central1/endpoints/openapi",
    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    "https://models.example/v1/models/claude-sonnet-4-20250514",
  ])
    expect(variableSecrets("OPENAI_BASE_URL", value), value).toEqual([]);
  expect(variableSecrets("LANGSMITH_PROJECT", "claims/desk-2026@night")).toEqual([]);
});

it("a key that stands in another setting by mistake is hidden whole", () => {
  const key = ["sk-proj", "Zk8Qw3Rt7Lp2", "Xv9Bn4Hs6Dj1", "Fg5Mc0YaTe8U"].join("-");
  for (const name of ["OPENAI_PROJECT", "LANGSMITH_PROJECT", "OPENAI_BASE_URL"])
    expect(variableSecrets(name, key), name).toEqual([key]);
});

it("a header's value is a secret in whatever form the headers stand", () => {
  const of = (value: string): string[] => variableSecrets("LANGCHAIN_CUSTOM_HEADERS", value);
  expect(of("X-Team: desk\nAuthorization: Bearer swordfish")).toEqual([
    "desk",
    "Bearer swordfish",
    "swordfish",
  ]);
  expect(of("X-Key=swordfish")).toEqual(["X-Key=swordfish", "swordfish"]);
  expect(of("x-key=swordfish,x-url=https://gw.example")).toContain("swordfish");
  expect(of('{"X":{"deep":["swordfish",4821377]},"on":true}')).toEqual(["swordfish", "4821377"]);
  expect(of('{"X-Key": "swordfish"')).toContain("swordfish");
  for (const short of ["X-Api-Key=abc", '{"X-Api-Key":["abc"]}', "X-Api-Key: abc"])
    expect(of(short), short).toEqual([short]);
});

it("a long run of blanks or quotes inside a value takes no time", () => {
  const began = performance.now();
  for (const sign of ['"', " "]) {
    const long = sign.repeat(120_000);
    expect(variableSecrets("OPENAI_BASE_URL", `https://${KEY}@models.example/v1/${long}x`)).toContain(KEY);
    expect(variableSecrets("ANTHROPIC_CUSTOM_HEADERS", `X-Team: a${long}b`)).toHaveLength(1);
  }
  expect(performance.now() - began).toBeLessThan(2_000);
});
