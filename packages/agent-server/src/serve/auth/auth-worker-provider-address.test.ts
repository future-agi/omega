// An auth worker is never given a provider's address (auth-worker-env.test.ts). It keeps its key, and the server's log says where that goes.
import { expect, it } from "vitest";
import { authWorkerEnvironmentWithCount } from "./python-auth.js";

const server = {
  PATH: "/usr/bin",
  OPENAI_API_KEY: "synthetic server key",
  OPENAI_BASE_URL: "https://gateway.example/v1",
};
const declared = { serverNames: ["OPENAI_API_KEY", "OPENAI_BASE_URL"] };
const without = (built: ReturnType<typeof authWorkerEnvironmentWithCount>): string[] =>
  built.withoutAddress.map(({ key, address }) => `${key} ${address!.name} ${address!.home}`);

it("a key whose address is set on the server is given as before and named, with a list and without one", () => {
  for (const list of [undefined, new Set(["OPENAI_API_KEY", "OPENAI_BASE_URL"])]) {
    const built = authWorkerEnvironmentWithCount(server, declared, list);
    expect(built.env).toEqual({ PATH: "/usr/bin", OPENAI_API_KEY: "synthetic server key" });
    expect(without(built)).toEqual(["OPENAI_API_KEY OPENAI_BASE_URL api.openai.com"]);
  }
});

it("a key is given as before without an address, and when it is the project's own", () => {
  const { OPENAI_BASE_URL: _address, ...plain } = server;
  const built = authWorkerEnvironmentWithCount(plain, declared, undefined);
  expect(built.env).toEqual(plain);
  expect(without(built)).toEqual([]);
  const { OPENAI_API_KEY: _key, ...address } = server;
  for (const [base, list] of [
    [server, new Set<string>()],
    [address, undefined],
  ] as const) {
    const own = authWorkerEnvironmentWithCount(
      base,
      { values: { OPENAI_API_KEY: "synthetic project key" } },
      list,
    );
    expect(own.env).toEqual({ PATH: "/usr/bin", OPENAI_API_KEY: "synthetic project key" });
    expect(without(own)).toEqual([]);
  }
});
