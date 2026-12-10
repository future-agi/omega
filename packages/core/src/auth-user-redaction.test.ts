// The decoded serve auth user (`serverAuthUser`, and the bridge's `langgraph_auth_*` keys) is redacted wherever structured
// redaction applies: a worker message, a bridge request, text that carries it as JSON, and custom span attributes.
import { describe, expect, it } from "vitest";
import { redactSecretsInJsonValue, REDACTED_PLACEHOLDER } from "./secret-redaction.js";
import { redactSecretsInJsonText } from "./json-text-redaction.js";
import { customSpanData } from "./trace-context/custom-span-data.js";
import { SENSITIVE_FIELD_NAMES } from "./sensitive-field-names.js";

const USER = { identity: "alice-7q-identity", permissions: ["threads:read", "synthetic-perm-7q:write"], display: { name: "Alice Synthetic-7Q", email: "alice.7q@example.test" } };
const NEEDLES = ["alice-7q-identity", "synthetic-perm-7q:write", "Alice Synthetic-7Q", "alice.7q@example.test"];
const clear = (value: unknown) => NEEDLES.filter(needle => JSON.stringify(value).includes(needle));

describe("serverAuthUser and langgraph_auth_* are withheld by structured redaction", () => {
  it("a worker message that carries serverAuthUser", () => {
    const message = { type: "run", runId: "r1", request: { entryId: "graph", input: "hi", serverAuthUser: USER } };
    expect(clear(redactSecretsInJsonValue(message))).toEqual([]);
    expect((redactSecretsInJsonValue(message) as any).request.input).toBe("hi");
  });

  it("a bridge request with serverAuthUser, and the keys the bridge derives from it", () => {
    const request = { entryId: "graph", runId: "r1", serverAuthUser: USER,
      configurable: { langgraph_auth_user: USER, langgraph_auth_user_id: USER.identity, langgraph_auth_permissions: USER.permissions } };
    expect(clear(redactSecretsInJsonValue(request as never))).toEqual([]);
    expect((redactSecretsInJsonValue(request as never) as any).entryId).toBe("graph");
  });

  it("JSON text that carries it, and custom span attributes", () => {
    expect(clear(redactSecretsInJsonText(JSON.stringify({ serverAuthUser: USER })))).toEqual([]);
    const span = customSpanData("auth", { serverAuthUser: USER, langgraph_auth_user_id: USER.identity, nested: { langgraph_auth_permissions: USER.permissions } });
    expect(clear(span)).toEqual([]);
    expect(span.attributes).toMatchObject({ serverAuthUser: REDACTED_PLACEHOLDER });
  });

  it("the shared field-name list names them", () => {
    for (const name of ["serverauthuser", "langgraph_auth_user", "langgraph_auth_user_id", "langgraph_auth_permissions"]) expect(SENSITIVE_FIELD_NAMES.has(name), name).toBe(true);
  });
});
