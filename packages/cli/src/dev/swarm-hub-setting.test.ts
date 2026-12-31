import { describe, expect, it } from "vitest";
import { devSwarmHub } from "./swarm-hub-setting.js";

const OMEGA_SWARM_HUB_URL = "https://hub.example.com/omega/swarm/v1/swarms/night%20run";

describe("the swarm hub of omega dev", () => {
  it("is none without an address, and the named swarm with one", () => {
    expect(devSwarmHub({})).toEqual({});
    expect(devSwarmHub({ OMEGA_SWARM_HUB_URL: " ", OMEGA_SWARM_TOKEN: "t" })).toEqual({});
    expect(devSwarmHub({ OMEGA_SWARM_HUB_URL, OMEGA_SWARM_TOKEN: " t " })).toEqual({
      swarmHub: { serverUrl: "https://hub.example.com/omega", swarmId: "night run", token: "t" },
    });
  });

  it("stops the start on an address without a token, without a swarm, or in clear text", () => {
    expect(() => devSwarmHub({ OMEGA_SWARM_HUB_URL })).toThrow("OMEGA_SWARM_TOKEN");
    expect(() =>
      devSwarmHub({ OMEGA_SWARM_HUB_URL: "https://hub.example.com", OMEGA_SWARM_TOKEN: "t" }),
    ).toThrow("/swarm/v1/swarms/<id>");
    expect(() =>
      devSwarmHub({
        OMEGA_SWARM_HUB_URL: OMEGA_SWARM_HUB_URL.replace("https", "http"),
        OMEGA_SWARM_TOKEN: "t",
      }),
    ).toThrow("https://");
  });
});
