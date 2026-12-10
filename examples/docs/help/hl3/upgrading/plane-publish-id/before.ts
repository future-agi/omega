import {
  OmegaRemoteCapabilityPlane,
  capabilityPlaneHandlerToFetch,
  createCapabilityPlaneHttpHandler,
  createInMemoryCapabilityPlane,
  type MultiGoalCapability
} from "@omega/core";

type Share = (capability: MultiGoalCapability) => Promise<void>;
type OldShare = (capability: MultiGoalCapability) => void | Promise<void>;
/** (d) A plane type of your own whose publish resolves nothing, such as a copy of the old contract. */
type OwnPlane = {
  publish(capability: MultiGoalCapability): void | Promise<void>;
  recall(limit: number): Promise<MultiGoalCapability[]>;
};
const shareWith = (share: Share, capability: MultiGoalCapability) => share(capability);

class CountingPlane extends OmegaRemoteCapabilityPlane {
  published = 0;
  // @ts-expect-error (c) an override typed Promise<void> no longer matches the publish it overrides
  override async publish(capability: MultiGoalCapability): Promise<void> {
    this.published += 1;
    await super.publish(capability);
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
  // @ts-expect-error (a) publish resolves { id } now, which a Promise<void> cannot hold
  const share: Share = (capability) => plane.publish(capability);
  // @ts-expect-error (a) nor can the old void | Promise<void>
  const shareOld: OldShare = (capability) => plane.publish(capability);
  await share(tool("json-repair"));
  await shareOld(tool("csv-parser"));
  // @ts-expect-error (b) assigned to a Promise<void>
  const one: Promise<void> = plane.publish(tool("yaml-lint"));
  // @ts-expect-error (b) Promise.all typed Promise<void[]>
  const both: Promise<void[]> = Promise.all([plane.publish(tool("xml-fix")), plane.publish(tool("ini-fix"))]);
  // @ts-expect-error (b) a then-chain typed Promise<void>
  const chained: Promise<void> = one.then(() => plane.publish(tool("toml-fix")));
  await Promise.all([both, chained]);
  // @ts-expect-error (d) the client where your own type says publish resolves nothing
  const own: OwnPlane = plane;
  await own.publish(tool("md-fix"));
  // @ts-expect-error (d) its publish passed where your own type says so
  await shareWith(plane.publish.bind(plane), tool("jsonl-fix"));
  const counting = new CountingPlane(options);
  await counting.publish(tool("sql-fix"));
  const ids = (await plane.recall(16)).map((c) => c.id).sort();
  return { ids, counted: counting.published }; // expects 9 ids, counted 1
}

if (process.argv[1] === import.meta.filename) console.log(await main());
