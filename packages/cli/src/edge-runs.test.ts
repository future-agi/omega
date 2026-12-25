import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { codeWorkerMailboxRuntimeSessionIdFromArgs } from "./code-worker-mailbox-bridge.js";
import { normalizeCodeWorkerServerUrl } from "./code-worker-server-access.js";
import { createGitLabOAuthFetch } from "./connect/gitlab-token-exchange.js";
import { ollamaHostBaseUrl } from "./connect/ollama-host.js";
import { normalizeAnthropicBaseUrl } from "./connect/vendor-metadata.js";
import { withoutEdgeRuns, withoutTrailingSlashes } from "./edge-runs.js";

// Server URLs, base URLs and mailbox ids are trimmed at their edges by linear scans. The patterns these replace
// (/\/+$/ and /^_+|_+$/g) backtrack: a long run of the trimmed character that the text does not end with took seconds
// at 100,000 characters. Each scan gives the text the pattern gave. Values are synthetic.

const RUN = 100_000;
const BOUND_MS = 1_000;

function timed<T>(run: () => T): { readonly value: T; readonly ms: number } {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}

describe("cli linear edge trims", () => {
  it("edge-runs.ts imports nothing, so the startup paths that use it load no other module through it", () => {
    const source = readFileSync(new URL("./edge-runs.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^import\s|\bfrom\s+["']|\brequire\(|\bimport\(/mu);
  });

  it("withoutTrailingSlashes and withoutEdgeRuns give what the patterns gave, a text of only the character included", () => {
    expect(withoutTrailingSlashes("")).toBe("");
    expect(withoutTrailingSlashes("///")).toBe("");
    expect(withoutTrailingSlashes("http://h/v1//")).toBe("http://h/v1");
    expect(withoutTrailingSlashes("//h//x")).toBe("//h//x");
    expect(withoutEdgeRuns("___", "_")).toBe("");
    expect(withoutEdgeRuns("__a_b__", "_")).toBe("a_b");
    expect(withoutEdgeRuns("-_-", "_")).toBe("-_-");
  });

  it("server and base URLs keep their values, and a long run of slashes inside costs no backtracking", () => {
    expect(normalizeCodeWorkerServerUrl("http://h:1//")).toBe("http://h:1");
    expect(normalizeAnthropicBaseUrl(" https://proxy.example/v1/messages// ")).toBe(
      "https://proxy.example",
    );
    expect(ollamaHostBaseUrl({ OLLAMA_HOST: "host:11434//" })).toBe("http://host:11434/v1");
    expect(ollamaHostBaseUrl({ OLLAMA_HOST: "https://h/v1/" })).toBe("https://h/v1");
    const url = `http://h${"/".repeat(RUN)}x`;
    const checks = [
      timed(() => normalizeCodeWorkerServerUrl(url) === url),
      timed(() => normalizeAnthropicBaseUrl(url) === url),
      timed(() => ollamaHostBaseUrl({ OLLAMA_HOST: url }) === `${url}/v1`),
    ];
    for (const check of checks) {
      expect(check.value).toBe(true);
      expect(check.ms).toBeLessThan(BOUND_MS);
    }
  });

  it("a mailbox session id keeps its value, and a long run of underscores costs no backtracking", () => {
    const sessionId = (id: string) =>
      codeWorkerMailboxRuntimeSessionIdFromArgs([
        "--mailbox-store",
        "store",
        "--mailbox-session-id",
        id,
      ]);
    expect(sessionId(" __a b__ ")).toBe("code-worker-a_b");
    expect(sessionId("___")).toBe("code-worker-id");
    const id = `a${"_".repeat(RUN)}a`;
    const long = timed(() => sessionId(id));
    expect(long.value).toBe(`code-worker-${id}`);
    expect(long.ms).toBeLessThan(BOUND_MS);
  });

  it("the GitLab direct-access exchange goes to the same URL, and a long run of slashes costs no backtracking", async () => {
    const exchanged = async (
      instanceUrl: string,
    ): Promise<{ readonly url: string | undefined; readonly ms: number }> => {
      let url: string | undefined;
      const fetchImpl = (async (input: RequestInfo | URL) => {
        url ??=
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        throw new Error("stub: no exchange");
      }) as typeof fetch;
      const wrapped = createGitLabOAuthFetch({
        tokenManager: {
          getToken: () => "t",
          ensureFresh: async () => undefined,
          refreshOnUnauthorized: async () => false,
        },
        baseFetch: fetchImpl,
        instanceUrl,
        compatBaseUrl: "https://cloud.gitlab.com/ai/v1/proxy/openai/v1",
      });
      const start = performance.now();
      await wrapped("https://cloud.gitlab.com/ai/v1/proxy/openai/v1/chat/completions", {
        method: "POST",
        body: "{}",
      }).catch(() => undefined);
      return { url, ms: performance.now() - start };
    };
    expect((await exchanged("https://gitlab.example//")).url).toBe(
      "https://gitlab.example/api/v4/ai/third_party_agents/direct_access",
    );
    const longUrl = `https://gitlab.example${"/".repeat(RUN)}x`;
    const long = await exchanged(longUrl);
    expect(long.url).toBe(`${longUrl}/api/v4/ai/third_party_agents/direct_access`);
    expect(long.ms).toBeLessThan(BOUND_MS);
  });
});
