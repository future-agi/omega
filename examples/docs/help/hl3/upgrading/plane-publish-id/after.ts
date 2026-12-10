import {
  OmegaRemoteCapabilityPlane,
  capabilityPlaneHandlerToFetch,
  createCapabilityPlaneHttpHandler,
  createInMemoryCapabilityPlane,
  type MultiGoalCapability,
  type MultiGoalCapabilityPlane,
  type MultiGoalCapabilityPublished
} from "@omega/core";

type Share = (capability: MultiGoalCapability) => Promise<void>;
type OldShare = (capability: MultiGoalCapability) => void | Promise<void>;
/** (d) your own plane type widened to MultiGoalCapabilityPlane, whose publish may resolve { id } */
type OwnPlane = MultiGoalCapabilityPlane;
const shareWith = (share: MultiGoalCapabilityPlane["publish"], capability: MultiGoalCapability) => share(capability);

class CountingPlane extends OmegaRemoteCapabilityPlane {
  published = 0;
  // (c) the override resolves what the publish it overrides resolves
  override async publish(capability: MultiGoalCapability): Promise<MultiGoalCapabilityPublished | undefined> {
    this.published += 1;
    return super.publish(capability);
  }
}

const tool = (id: string) => ({ id, goalId: "ingest", name: id, payload: `${id}.mjs`, fitness: 0.9 });

export async function main() {
  const handler = createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), {
    token: "team-token", tenantId: "acme", authorize: () => ({ tenantId: "acme" })
  });
  const fetch = capabilityPlaneHandlerToFetch(handler, "http://plane.internal");
  const options = { baseUrl: "http://plane.internal", token: "team-token", fetch };
  const plane = new OmegaRemoteCapabilityPlane(options);
  // (a) await it in a block body
  const share: Share = async (capability) => {
    await plane.publish(capability);
  };
  const shareOld: OldShare = async (capability) => {
    await plane.publish(capability);
  };
  await share(tool("json-repair"));
  await shareOld(tool("csv-parser"));
  // (b) type the promise with what publish resolves, or leave the type out
  const one: Promise<MultiGoalCapabilityPublished | undefined> = plane.publish(tool("yaml-lint"));
  const both = Promise.all([plane.publish(tool("xml-fix")), plane.publish(tool("ini-fix"))]);
  const chained: Promise<void> = one.then(async () => {
    await plane.publish(tool("toml-fix"));
  });
  await Promise.all([both, chained]);
  const own: OwnPlane = plane;
  await own.publish(tool("md-fix"));
  await shareWith(plane.publish.bind(plane), tool("jsonl-fix"));
  const counting = new CountingPlane(options);
  await counting.publish(tool("sql-fix"));
  const ids = (await plane.recall(16)).map((c) => c.id).sort();
  return { ids, counted: counting.published }; // expects 9 ids, counted 1
}

if (process.argv[1] === import.meta.filename) console.log(await main());
