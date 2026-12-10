// The Studio API document,
// the serve-mode document and the project-manifest schema say what omega dev and omega serve do with a session key and a
// deployment token in the approved words, and the checked-in generated copies (openapi/) carry the same words. The
// approved wording covers setModelKey, dockerfileLines
// and the serve token.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STUDIO_PROJECT_MANIFEST_SCHEMA } from "./components.js";
import { studioOpenApiDocument } from "./openapi.js";

const SET_MODEL_KEY = "Gives omega dev a key for this session, or a service-account key file path for Vertex. A provider call checks it with a three-second timeout. The session manager sets the provider's environment variable and sends the update to the current worker. New workers inherit it. Forgetting the key restores the earlier variable. Providers that read credentials per call use the update immediately; providers initialized during import need a worker reload.";
const DOCKERFILE_LINES = "Extra Dockerfile instructions run after the system packages: RUN, ENV, ARG, LABEL, WORKDIR, ADD, COPY --from and EXPOSE; no FROM; detected secret names and shapes are refused.";
const SERVE_TOKEN_SCHEME = "This deployment's bearer token: the token `omega serve` was started with (`--token-file` or OMEGA_SERVE_TOKEN). Given the token's sha256 digest instead, the server compares digests; it never prints the token.";
const SERVE_TOKEN_LINES = [
  "The server reads its configured token or digest from `--token-file` or OMEGA_SERVE_TOKEN, not from command arguments.",
  "Given the token's sha256 digest instead, the server compares digests; it never prints the token.",
  "The `omega deploy` command keeps the token in its deployment token file. The server sets no cookie and reads"
];
const REPLACED = ["kept in omega dev's memory only", "no FROM and no secret values", "may hold only its sha256", "keeps it in the deployment's token file"];

const checkedIn = (file: string) => readFileSync(fileURLToPath(new URL(`../../openapi/${file}`, import.meta.url)), "utf8");
const quoted = (text: string) => JSON.stringify(text);
type Operation = { operationId: string; summary: string };

describe("CREDSTORE c2.1: what the documents say about keys and tokens", () => {
  it("setModelKey's summary is the approved text", () => {
    const post = (studioOpenApiDocument().paths as Record<string, Record<string, Operation>>)["/studio/v1/model-keys"]!.post!;
    expect(post.operationId).toBe("setModelKey");
    expect(post.summary).toBe(SET_MODEL_KEY);
  });

  it("the manifest schema's dockerfileLines says detected secret names and shapes are refused, once", () => {
    expect(JSON.stringify(STUDIO_PROJECT_MANIFEST_SCHEMA).split(`"description":${quoted(DOCKERFILE_LINES)}`)).toHaveLength(2);
  });

  it("in serve, the bearer scheme and the description say the server compares digests and never prints the token", () => {
    for (const deployment of [{ name: "support-bot", revision: 7 }, null]) {
      const serve = studioOpenApiDocument({ mode: "serve", deployment }) as {
        info: { description: string }; components: { securitySchemes: { studioToken: { description: string } } };
      };
      expect(serve.components.securitySchemes.studioToken.description).toBe(SERVE_TOKEN_SCHEME);
      const lines = serve.info.description.split("\n");
      const at = lines.indexOf(SERVE_TOKEN_LINES[0]!);
      expect(at).toBeGreaterThan(0);
      expect(lines.slice(at, at + 3)).toEqual(SERVE_TOKEN_LINES);
      expect(lines[at - 1]).toBe("Every operation except this document and `/docs` needs the deployment's bearer token as `Authorization: Bearer <token>`.");
      expect(lines[at + 3]).toBe("no token from a query string. A browser page on another origin must be allowed with `--allow-origin`.");
    }
  });

  it("the checked-in copies carry the approved words once each", () => {
    expect(checkedIn("fragments/model-keys.json").split(quoted(SET_MODEL_KEY))).toHaveLength(2);
    expect(checkedIn("studio-v1.openapi.json").split(quoted(SET_MODEL_KEY))).toHaveLength(2);
    expect(checkedIn("omega.studio.schema.json").split(quoted(DOCKERFILE_LINES))).toHaveLength(2);
  });

  it("no document, schema or checked-in copy keeps the replaced wording", () => {
    const texts = {
      dev: JSON.stringify(studioOpenApiDocument()),
      serve: JSON.stringify(studioOpenApiDocument({ mode: "serve", deployment: { name: "support-bot", revision: 7 } })),
      schema: JSON.stringify(STUDIO_PROJECT_MANIFEST_SCHEMA),
      fragment: checkedIn("fragments/model-keys.json"),
      openapi: checkedIn("studio-v1.openapi.json"),
      manifest: checkedIn("omega.studio.schema.json")
    };
    for (const [name, text] of Object.entries(texts)) for (const phrase of REPLACED) expect(text, `${name}: ${phrase}`).not.toContain(phrase);
  });
});
