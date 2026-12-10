# ROS 2 options
<!-- page: type=reference status=ready applies-to=sdk,cli -->

> **Experimental package surface:** `@omega/robotics-adapter`, `@omega/robotics-ros2-provider`. These entry points may change in a minor release without a deprecation period; pin the version and review the changelog.

Every field of the ROS 2 provider, its binding, the clients you wrap, and the conformance kit: what each one does, its default, and a tested example of its effect. [ROS 2](ros2.md) shows how the pieces fit together.

## When to use

- **Describing a robot's identity, protocols and capabilities**: [OmegaRos2RoboticsProviderConfig](#omegaros2roboticsproviderconfig).
- **Wrapping your rclnodejs or rosbridge clients**: [Clients](#clients); a real run is in [ROS 2](ros2.md#run-it-against-a-real-ros-2-graph).
- **Choosing what the check runs, read-only or full**: [What runs: smoke](#what-runs-smoke).
- **Writing release evidence and a proof receipt**: [OmegaRos2RoboticsProviderConformanceKitOptions](#omegaros2roboticsproviderconformancekitoptions).

## When not to use

- **Getting started with ROS 2**: [ROS 2](ros2.md) shows how the pieces fit together.
- **A robot not on ROS 2**: [Robots that are not on ROS 2](ros2.md#robots-that-are-not-on-ros-2).
- **Control loops or safety**: keep them in ROS 2 nodes; the kit checks that a stop is wired, not that the robot is safe ([ROS 2](ros2.md#when-not-to-use)).

## OmegaRos2RoboticsProviderConfig

`createOmegaRos2RoboticsProvider(config)` returns `{ id, adapter, createBinding(options) }`. The config only describes the robot: the provider records it in a descriptor and opens no ROS 2 connection. `createOmegaRos2RoboticsAdapterConfig(config)` returns the same descriptor settings as a plain object, and the kit takes every field below directly.

<!-- fields: @omega/robotics-ros2-provider#OmegaRos2RoboticsProviderConfig -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | No | `"omega-ros2-provider"` | — |
| `name` | `string` | No | `"Omega ROS2 provider"` | — |
| `provider` | `string` | No | `"ros2"` | — |
| `robotId` | `string` | No | — | — |
| `runtime` | `string` | No | `"ros2-node"` | — |
| `namespace` | `string` | No | `"/"` | — |
| `domainId` | `string` \| `number` | No | — | — |
| `domainIdEnv` | `string` | No | `"ROS_DOMAIN_ID"` | — |
| `endpoint` | `string` | No | — | — |
| `protocols` | `string[]` | No | — | — |
| `sensorModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `actuatorModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `serviceModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `capabilities` | [`OmegaRoboticsAdapterCapabilityFlags`](#omegaroboticsadaptercapabilityflags) | No | — | — |
| `requiredEnv` | `string[]` | No | — | — |
| `requiredCredentialRefs` | `string[]` | No | — | — |
| `requiredSecretRefs` | `string[]` | No | — | — |
| `evidenceRefs` | `string[]` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |

<!-- /fields -->

### Identity: id, name, provider, robotId, runtime, endpoint, namespace, domainId and domainIdEnv

- **`id`** names the provider and its descriptor; the binding, report and evidence ids derive from it. Omitted, it is `omega-ros2-provider`, so give each robot its own id, or two robots' evidence reads as one.
- **`name`** is a display name, default `Omega ROS2 provider`. **`provider`** labels who supplies the robot, default `ros2`; the kit's descriptor gate fails when it is blank.
- **`robotId`** is recorded in the descriptor and the release evidence, and **`endpoint`** in the descriptor and the transport binding, when set. **`runtime`** labels the process that talks to the robot, default `ros2-node`.
- **`namespace`** (default `/`), **`domainId`** and **`domainIdEnv`** (default `ROS_DOMAIN_ID`) go into the descriptor's metadata. `domainIdEnv` is also added to `requiredEnv`, so the descriptor says which variable the robot's domain id comes from. A number `domainId` is stored as a string. Nothing checks that the variable is set.

<!-- include: examples/docs/integrations/ix2/ros2/options/ros2-provider-config/identity.ts#L5-L28 -->
```ts
export async function main() {
  const defaults = createOmegaRos2RoboticsProvider(); // (1)
  const named = createOmegaRos2RoboticsProvider({
    id: "turtlebot4",
    name: "Warehouse TurtleBot 4",
    provider: "acme-ros2",
    robotId: "tb4-01", // (2)
    runtime: "ros2-humble",
    endpoint: "ros2://tb4-01.local",
    namespace: "/tb4", // (3)
    domainId: 7,
    domainIdEnv: "TB4_ROS_DOMAIN_ID" // (4)
  });

  for (const { adapter } of [defaults, named]) {
    const { id, name, provider, robotId, runtime, endpoint, requiredEnv } = adapter.descriptor;
    const meta = adapter.descriptor.metadata ?? {};
    console.log(`${id} / ${name} / ${provider}`);
    console.log(`  robot ${robotId ?? "-"}, runtime ${runtime}, endpoint ${endpoint ?? "-"}`);
    console.log(`  namespace ${meta.rosNamespace}, domain ${meta.rosDomainId ?? "-"}`);
    console.log(`  requiredEnv ${requiredEnv?.join(" ")}`);
  }
  return { defaults, named };
}
```

<!-- annotations -->
1. No config: every identity field takes its default.
2. Recorded, and copied into the release evidence.
3. `namespace`, `domainId` and `domainIdEnv` land in the descriptor's metadata.
4. The variable name replaces `ROS_DOMAIN_ID` in `requiredEnv`.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/ros2-provider-config/identity.ts -->
```text
omega-ros2-provider / Omega ROS2 provider / ros2
  robot -, runtime ros2-node, endpoint -
  namespace /, domain -
  requiredEnv ROS_DOMAIN_ID
turtlebot4 / Warehouse TurtleBot 4 / acme-ros2
  robot tb4-01, runtime ros2-humble, endpoint ros2://tb4-01.local
  namespace /tb4, domain 7
  requiredEnv TB4_ROS_DOMAIN_ID
```

<details><summary>Source</summary>

The defaults and the metadata (`packages/robotics-ros2-provider/src/index.ts:121-207`); the descriptor gate (`packages/robotics-adapter/src/index.ts:786-803`).

</details>

### What the robot supports: protocols, sensorModalities, actuatorModalities, serviceModalities and capabilities

These declare what the robot can do, and the kit compares them with what it requires:

- **`protocols`** defaults to `ros2` and `dds`. The kit's protocol gate fails when a required protocol is missing.
- **`sensorModalities`** (default `event`, `video`, `audio`), **`actuatorModalities`** (default `event`) and **`serviceModalities`** (default `event`, `text`) together, plus `event` whenever the robot has any sensor, service or action capability, are the binding's modalities. The kit requires `event`, `video`, `audio` and `text` by default.
- **`capabilities`** is a set of flags, all `true` for ROS 2; the flags you pass override those. The flags become the transport binding's portable capabilities (the next table), which the kit compares with the eleven it requires by default.

Narrow a declaration to what your robot really has, then narrow the kit's `requiredProtocols`, `requiredModalities` or `requiredCapabilities` to match; otherwise the coverage gate fails.

<!-- include: examples/docs/integrations/ix2/ros2/options/ros2-provider-config/coverage.ts#L9-L44 -->
```ts
const CASES: Record<string, Partial<OmegaRos2RoboticsProviderConformanceKitOptions>> = {
  "defaults": {},
  "ros2 only": { protocols: ["ros2"] }, // (1)
  "ros2 only, required": { protocols: ["ros2"], requiredProtocols: ["ros2"] },
  "no stop or interrupt": { capabilities: { emergencyStop: false, interrupt: false } }, // (2)
  "event sensors only": {
    sensorModalities: ["event"], // (3)
    actuatorModalities: ["event"],
    serviceModalities: ["event", "text"]
  },
  "event sensors, required": {
    sensorModalities: ["event"],
    requiredModalities: ["event", "text"],
    requiredCapabilities: ["tool_call", "interrupt"] // (4)
  }
};

export async function main() {
  const results: Record<string, Record<string, string>> = {};
  for (const [label, options] of Object.entries(CASES)) {
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      id: "turtlebot4",
      smoke: false,
      requireBinding: false,
      ...options
    });
    const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
    results[label] = gates;
    const [protocol, capability, modality] = ["protocol", "capability", "modality"].map(
      (kind) => gates[`${kind}_coverage`]
    );
    const summary = `protocol ${protocol}, capability ${capability}, modality ${modality}`;
    console.log(`${label.padEnd(24)} ${summary}`);
  }
  return results;
}
```

<!-- annotations -->
1. Without `dds`, the protocol gate fails against the default requirement; the next case lowers the requirement to match.
2. With both flags off, the binding has no `interrupt` capability, which the kit requires by default.
3. Sensors that produce only events: `video` and `audio` are then missing.
4. Required lists you set replace the defaults.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/ros2-provider-config/coverage.ts -->
```text
defaults                 protocol passed, capability passed, modality passed
ros2 only                protocol failed, capability passed, modality passed
ros2 only, required      protocol passed, capability passed, modality passed
no stop or interrupt     protocol passed, capability failed, modality passed
event sensors only       protocol passed, capability passed, modality failed
event sensors, required  protocol passed, capability passed, modality passed
```

<details><summary>Source</summary>

The ROS 2 defaults (`packages/robotics-ros2-provider/src/index.ts:121-140`, `packages/robotics-ros2-provider/src/index.ts:154-188`); the coverage gates (`packages/robotics-adapter/src/index.ts:829-876`); flags to capabilities and modalities (`packages/core/src/transport-common.ts:1555-1611`).

</details>

#### OmegaRoboticsAdapterCapabilityFlags

<!-- fields: OmegaRoboticsAdapterCapabilityFlags -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `sensorStream` | `boolean` | No | — | — |
| `actuatorCommand` | `boolean` | No | — | — |
| `serviceCall` | `boolean` | No | — | — |
| `actionGoal` | `boolean` | No | — | — |
| `telemetry` | `boolean` | No | — | — |
| `binaryFrames` | `boolean` | No | — | — |
| `multimodalInput` | `boolean` | No | — | — |
| `multimodalOutput` | `boolean` | No | — | — |
| `duplex` | `boolean` | No | — | — |
| `interrupt` | `boolean` | No | — | — |
| `emergencyStop` | `boolean` | No | — | — |
| `orderedDelivery` | `boolean` | No | — | — |
| `auth` | `boolean` | No | — | — |
| `sandbox` | `boolean` | No | — | — |
| `safetyEnvelope` | `boolean` | No | — | — |
| `proofReceipt` | `boolean` | No | — | — |
| `traceExport` | `boolean` | No | — | — |

<!-- /fields -->

The flags are not checked one by one. Each adds portable capabilities to the transport binding, and the kit checks those:

| Flags | Add to the transport binding |
| --- | --- |
| `sensorStream` or `telemetry` | `agent_message`, `streaming`, `ordered_delivery`, `trace_export`, `multimodal_input`; the family becomes `continuous_duplex` |
| `serviceCall`, `actionGoal` or `actuatorCommand` | `agent_message`, `agent_task`, `tool_call`; without a sensor flag, the family is `discrete_invocation` |
| `actuatorCommand` or `actionGoal` | `multimodal_output` |
| `orderedDelivery`, `traceExport`, `binaryFrames` | `ordered_delivery`, `trace_export`, `binary_frame` |
| `multimodalInput`, `multimodalOutput` | `multimodal_input`, `multimodal_output` |
| `duplex`, or a sensor flag with an output flag | `duplex` |
| `interrupt` or `emergencyStop` | `interrupt` |
| `proofReceipt`, or any evidence ref (every descriptor has one) | `proof_receipt` |
| `auth`, or any required variable, credential or secret (every ROS 2 descriptor requires its domain variable) | `auth_binding` |
| `sandbox` or `safetyEnvelope` | `sandbox` |

Outside ROS 2, in `@omega/robotics-adapter`, every flag defaults to `false` except `proofReceipt` and `traceExport`.

### Requirements and evidence: requiredEnv, requiredCredentialRefs, requiredSecretRefs, evidenceRefs and metadata

- **`requiredEnv`** lists more variables the robot's process needs; `domainIdEnv` is first in every case.
- **`requiredCredentialRefs`** and **`requiredSecretRefs`** name credentials and secrets by reference only, not by value.
- **`evidenceRefs`** points at your own evidence, such as a wiring review. The provider adds `robotics-ros2-provider:<id>` and `robotics-adapter:<id>`.
- **`metadata`** is merged into the descriptor's metadata, after the ROS 2 keys.

They are recorded, not checked: the kit passes whether or not the variables are set. Any of the first three adds `auth_binding` to the binding's capabilities. When you pass these fields to the kit, `metadata` is the kit's own and labels the report instead of the descriptor.

<!-- include: examples/docs/integrations/ix2/ros2/options/ros2-provider-config/requirements.ts#L9-L34 -->
```ts
const config: OmegaRos2RoboticsProviderConfig = {
  id: "turtlebot4",
  requiredEnv: ["RMW_IMPLEMENTATION"], // (1)
  requiredCredentialRefs: ["credential:fleet-api"],
  requiredSecretRefs: ["secret:fleet-token"],
  evidenceRefs: ["doc:tb4-wiring-review"], // (2)
  metadata: { site: "warehouse-3" } // (3)
};

export async function main() {
  const { descriptor } = createOmegaRos2RoboticsProvider(config).adapter;
  console.log(`requiredEnv: ${descriptor.requiredEnv?.join(", ")}`);
  console.log(`credential refs: ${descriptor.requiredCredentialRefs?.join(", ")}`);
  console.log(`secret refs: ${descriptor.requiredSecretRefs?.join(", ")}`);
  console.log(`evidence refs: ${descriptor.evidenceRefs?.join(", ")}`);
  console.log(`descriptor metadata.site: ${descriptor.metadata?.site}`);

  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    ...config,
    smoke: false,
    requireBinding: false
  });
  const onDescriptor = kit.report.descriptor.metadata?.site ?? "not set";
  console.log(`through the kit: report ${kit.report.metadata?.site}, descriptor ${onDescriptor}`); // (4)
  return { descriptor, kit };
}
```

<!-- annotations -->
1. Added after `ROS_DOMAIN_ID`.
2. Kept, with the two refs the provider adds.
3. On the descriptor when you build the provider yourself.
4. Through the kit, the same `metadata` lands on the report.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/ros2-provider-config/requirements.ts -->
```text
requiredEnv: ROS_DOMAIN_ID, RMW_IMPLEMENTATION
credential refs: credential:fleet-api
secret refs: secret:fleet-token
evidence refs: doc:tb4-wiring-review, robotics-ros2-provider:turtlebot4, robotics-adapter:turtlebot4
descriptor metadata.site: warehouse-3
through the kit: report warehouse-3, descriptor not set
```

<details><summary>Source</summary>

`requiredEnv`, the refs and `metadata` (`packages/robotics-ros2-provider/src/index.ts:189-206`); the kit takes `metadata` out before it builds the provider (`packages/robotics-ros2-provider/src/index.ts:242-280`); no gate reads the requirements (`packages/robotics-adapter/src/index.ts:424-547`).

</details>

## OmegaRos2RoboticsBindingOptions

`provider.createBinding(options)`, or the kit's `bindingOptions`, turns your clients into probes. Building a binding calls none of them.

<!-- fields: @omega/robotics-ros2-provider#OmegaRos2RoboticsBindingOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | No | — | — |
| `sensorSubscriptions` | [`OmegaRos2SensorSubscription[]`](#omegaros2sensorsubscription) | No | — | — |
| `serviceClients` | [`OmegaRos2ServiceClient[]`](#omegaros2serviceclient-omegaros2actionclient-and-omegaros2emergencystopclient) | No | — | — |
| `actionClients` | [`OmegaRos2ActionClient[]`](#omegaros2serviceclient-omegaros2actionclient-and-omegaros2emergencystopclient) | No | — | — |
| `emergencyStopClients` | [`OmegaRos2EmergencyStopClient[]`](#omegaros2serviceclient-omegaros2actionclient-and-omegaros2emergencystopclient) | No | — | — |
| `emergencyStop` | [`OmegaRos2EmergencyStopClient`](#omegaros2serviceclient-omegaros2actionclient-and-omegaros2emergencystopclient) | No | — | — |
| `supportedEncodings` | `string[]` | No | — | — |
| `evidenceRefs` | `string[]` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |

<!-- /fields -->

- **`sensorSubscriptions`**, **`serviceClients`** and **`actionClients`** become sensor, service and action probes, one each, in order.
- **`emergencyStopClients`** and **`emergencyStop`** both become emergency-stop probes: the list first, then the single one. Use `emergencyStop` when the robot has one stop.
- **`id`** names the binding, default `<provider id>.binding`.
- **`supportedEncodings`** is recorded on the transport binding, default `cdr` and `cbor`.
- **`evidenceRefs`** are added to the provider's. **`metadata`** is merged after the counts of each client kind.

<!-- include: examples/docs/integrations/ix2/ros2/options/ros2-binding-options/binding.ts#L6-L29 -->
```ts
export async function main(node: TurtleBotNode) {
  const provider = createOmegaRos2RoboticsProvider({ id: "turtlebot4" });
  const clients = turtlebotClients(node);

  const plain = provider.createBinding(clients); // (1)
  const labelled = provider.createBinding({
    ...clients,
    id: "tb4-01.binding",
    emergencyStopClients: [
      { id: "bumper-stop", topic: "/bumper_stop", stop: () => node.callService("/bumper_stop") } // (2)
    ],
    supportedEncodings: ["cdr"], // (3)
    evidenceRefs: ["doc:tb4-wiring-review"],
    metadata: { cabinet: "B" }
  });

  for (const binding of [plain, labelled]) {
    const stops = binding.emergencyStopProbes.map((probe) => probe.id).join(" + ");
    const encodings = binding.transportBinding.supportedEncodings.join(", ");
    console.log(`${binding.id}: stops ${stops}; encodings ${encodings}`);
  }
  console.log(`labelled metadata: ${JSON.stringify(labelled.metadata)}`);
  return { plain, labelled };
}
```

<!-- annotations -->
1. The clients from [wrapping your clients](ros2.md#wrap-your-ros-2-clients), with every other field left out.
2. A second stop, on a topic; it comes before the single `emergencyStop`.
3. Only CDR on the wire.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/ros2-binding-options/binding-output.ts -->
```text
turtlebot4.binding: stops estop; encodings cdr, cbor
tb4-01.binding: stops bumper-stop + estop; encodings cdr
labelled metadata: {"providerKit":"robotics-ros2-provider","rosNamespace":"/","rosDomainIdEnv":"ROS_DOMAIN_ID","sensorSubscriptions":1,"serviceClients":1,"actionClients":1,"emergencyStopClients":2,"cabinet":"B"}
```

<details><summary>Source</summary>

`createOmegaRos2RoboticsBinding` (`packages/robotics-ros2-provider/src/index.ts:209-240`); the binding id default (`packages/robotics-adapter/src/index.ts:413`).

</details>

## Clients

Each client is a plain object you write around your own ROS 2 code. The kit calls it once in its smoke step, and stores what it returns in the report.

### OmegaRos2SensorSubscription

<!-- fields: @omega/robotics-ros2-provider#OmegaRos2SensorSubscription -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | Yes | — | — |
| `topic` | `string` | Yes | — | — |
| `modality` | `"text"` \| `"image"` \| `"audio"` \| `"video"` \| `"file"` \| `"event"` \| `"search_result"` | No | — | — |
| `binary` | `boolean` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |
| `read` | `() => …` | Yes | — | — |

<!-- /fields -->

- **`id`** names the probe, and **`topic`** is the ROS 2 topic it reads.
- **`read()`** returns a sample (next table). Its `payload` is required, and a `topicId` or `modality` in it replaces the subscription's `topic` or `modality` in the report.
- **`binary`** is copied to the probe, and nothing reads it. A sample's `binaryBytes` is stored in the report.
- **`metadata`** is merged with the sample's own.

#### OmegaRoboticsSensorSample

<!-- fields: OmegaRoboticsSensorSample -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `topicId` | `string` | No | — | — |
| `modality` | `"text"` \| `"image"` \| `"audio"` \| `"video"` \| `"file"` \| `"event"` \| `"search_result"` | No | — | — |
| `payload` | `JsonObject` | Yes | — | — |
| `binaryBytes` | `number` | No | — | — |
| `timestamp` | `string` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |

<!-- /fields -->

`timestamp` is accepted and not stored in the smoke output.

### OmegaRos2ServiceClient, OmegaRos2ActionClient and OmegaRos2EmergencyStopClient

<!-- fields: @omega/robotics-ros2-provider#OmegaRos2ServiceClient -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | Yes | — | — |
| `service` | `string` | Yes | — | — |
| `request` | `JsonObject` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |
| `call` | `(request?: JsonObject) => Promise<JsonObject> \| JsonObject` | Yes | — | — |

<!-- /fields -->

<!-- fields: @omega/robotics-ros2-provider#OmegaRos2ActionClient -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | Yes | — | — |
| `action` | `string` | Yes | — | — |
| `goal` | `JsonObject` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |
| `sendGoal` | `(goal?: JsonObject) => Promise<JsonObject> \| JsonObject` | Yes | — | — |

<!-- /fields -->

<!-- fields: @omega/robotics-ros2-provider#OmegaRos2EmergencyStopClient -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | No | — | — |
| `service` | `string` | No | — | — |
| `topic` | `string` | No | — | — |
| `action` | `string` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |
| `stop` | `(reason) => …` | Yes | — | — |

<!-- /fields -->

- A service client's `call(request)` receives its `request` in the kit. Keep services the kit calls free of side effects, or leave them out of the smoke.
- An action client's `sendGoal(goal)` receives its `goal`: the kit really sends it.
- An emergency-stop client's `stop(reason)` receives the smoke's reason. Its `service`, `topic` or `action`, the first one set, is recorded as the stop's route; with none, the route reads `/emergency_stop`. Its `id` defaults to `ros2-emergency-stop`, so give two stops their own ids.
- `metadata` on any client is copied to its probe.

<!-- include: examples/docs/integrations/ix2/ros2/options/ros2-clients/clients.ts#L12-L52 -->
```ts
export async function main(node: TurtleBotNode) {
  const lidar: OmegaRos2SensorSubscription = {
    id: "scan",
    topic: "/scan",
    modality: "event",
    binary: true, // (1)
    metadata: { frame: "base_scan" },
    read: () => ({ payload: { beams: 360 }, binaryBytes: 2880, topicId: "/tb4/scan" })
  };
  const battery: OmegaRos2ServiceClient = {
    id: "battery",
    service: "/battery_state",
    request: { detail: "full" }, // (2)
    call: (request) => node.callService("/battery_state", request)
  };
  const dock: OmegaRos2ActionClient = {
    id: "dock",
    action: "/dock",
    goal: { station: 1 }, // (3)
    sendGoal: (goal) => node.sendGoal("/dock", goal ?? {})
  };
  const halt: OmegaRos2EmergencyStopClient = {
    action: "/stop_motion", // (4)
    stop: (reason) => node.callService("/stop_motion", { reason: reason ?? "" })
  };

  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    id: "turtlebot4",
    bindingOptions: {
      sensorSubscriptions: [lidar],
      serviceClients: [battery],
      actionClients: [dock],
      emergencyStopClients: [halt]
    },
    smoke: { motion: true } // (5)
  });
  for (const result of kit.report.smokeResults) {
    console.log(`${result.kind} ${result.probeId}: ${JSON.stringify(result.output)}`);
  }
  return kit;
}
```

<!-- annotations -->
1. A binary topic; the sample's `topicId` and `binaryBytes` go into the report.
2. Sent as the request when the kit calls the service.
3. Sent as the goal: this run moves the robot, so run it against a simulator.
4. No `id`: the probe is `ros2-emergency-stop`, with the action as its route.
5. Run the action and emergency-stop probes too; without it the check is read-only and calls neither.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/ros2-clients/clients-output.ts -->
```text
sensor scan: {"topicId":"/tb4/scan","modality":"event","payload":{"beams":360},"binaryBytes":2880,"metadata":{"frame":"base_scan"}}
service battery: {"percent":87,"charging":false}
action dock: {"accepted":true}
emergency_stop ros2-emergency-stop: {"stopped":true}
```

<details><summary>Source</summary>

The client shapes (`packages/robotics-ros2-provider/src/index.ts:50-94`); client to probe (`packages/robotics-ros2-provider/src/index.ts:288-329`); what the smoke step calls and stores (`packages/robotics-adapter/src/index.ts:707-784`).

</details>

## OmegaRos2RoboticsProviderConformanceKitOptions

`runOmegaRos2RoboticsProviderConformanceKit(options)` builds the provider and binding from these options and runs the kit; `createOmegaRos2RoboticsProviderConformanceKitOptions(options)` returns the resolved options without running it, which is what a kit module for the CLI exports. The options are the provider config above, plus the kit fields.

<!-- fields: @omega/robotics-ros2-provider#OmegaRos2RoboticsProviderConformanceKitOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `binding` | `OmegaRoboticsAdapterBinding` | No | — | — |
| `bindingOptions` | [`OmegaRos2RoboticsBindingOptions`](#omegaros2roboticsbindingoptions) | No | — | — |
| `requiredProtocols` | `string[]` | No | — | — |
| `requiredCapabilities` | `("agent_message" \| "agent_task" \| "tool_call" \| "workflow_run" \| "workflow_resume" \| "streaming" \| "duplex" \| "interrupt" \| "handoff" \| "context_lease" \| "commitment" \| "trace_export" \| "proof_receipt" \| "ordered_delivery" \| "retry" \| "auth_binding" \| "binary_frame" \| "multimodal_input" \| "multimodal_output" \| "sandbox" \| "custom")[]` | No | — | — |
| `requiredModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | `["event", "video", "audio", "text"]` | The modalities the robot must offer, compared with its sensor, actuator and service modalities, plus `event` for a declared sensor, telemetry, service, action or actuator flag (`modality_coverage`); no sample is read. |
| `packageId` | `string` | No | — | — |
| `adapterFamily` | `string` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |
| `smoke` | `false` \| [`OmegaRoboticsAdapterSmokeOptions`](#omegaroboticsadaptersmokeoptions) | No | — | The smoke step executes the binding's probes against whatever the binding talks to. Omitted (the default) is read-only: every sensor read and service call, and no action goal or emergency stop; the action and emergency-stop smoke gates are then "skipped", so the report is not "passed". `{ motion: true }` also sends every action goal and triggers every emergency stop, which on a live robot moves and stops it. `false` runs no probe, the capability and protocol probes included. An explicit empty id list with a required count above 0 fails that smoke gate. |
| `forbiddenSubstrings` | `string[]` | No | — | Strings (tokens, credentials) that must not appear in the report. Each is replaced by `[redacted]`, and the `no_secret_values` gate fails when one appeared. Probe output is always redacted by field name (`token`, `apiKey`, `password`, ...) and by known token shapes as well, with or without this list. |
| `releaseEvidence` | [`OmegaRoboticsAdapterConformanceReleaseEvidenceOptions`](#omegaroboticsadapterconformancereleaseevidenceoptions) | No | — | — |
| `proofReceipt` | [`OmegaRoboticsAdapterConformanceProofReceiptOptions`](#omegaroboticsadapterconformanceproofreceiptoptions) | No | — | — |
| `capabilityProbes` | `OmegaRoboticsCapabilityProbes` | No | — | Executable evidence for each capability flag the descriptor declares `true`. Each declared flag gets a `capability_probe:<name>` gate: `passed` when its probe returns `ok: true`, `failed` when it returns `ok: false`, throws or times out, and `unverified` with no probe. The smoke step is not evidence: `sensorStream`, `serviceCall`, `actionGoal`, `actuatorCommand` and `emergencyStop` need a probe too, even when the smoke gate of their kind passed. Only `proofReceipt` has a fallback without a probe: converting the report to a receipt, which checks the kit's receipt, not the provider. Probes follow `smoke`: `smoke: false` runs none, and the probes of `actuatorCommand`, `actionGoal`, `interrupt` and `emergencyStop`, which can move the robot, run only with `smoke: { motion: true }`. |
| `protocolProbes` | `OmegaRoboticsProtocolProbes` | No | — | The same for each protocol the descriptor lists, such as `ros2` or `dds`: a `protocol_probe:<name>` gate each. They run unless `smoke` is false, so keep them read-only (read one topic). |
| `probeTimeoutMs` | `number` | No | `10000` | How long one probe may run before its gate fails, in milliseconds. A value that is not a positive number means the default. |
| `checkedAt` | `string` | No | — | — |
| `requireBinding` | `boolean` | No | — | — |
| `requiredSensorProbes` | `number` | No | — | — |
| `requiredServiceProbes` | `number` | No | — | — |
| `requiredActionProbes` | `number` | No | — | — |
| `requiredEmergencyStopProbes` | `number` | No | — | — |
| `id` | `string` | No | `"omega-ros2-provider"` | — |
| `name` | `string` | No | `"Omega ROS2 provider"` | — |
| `provider` | `string` | No | `"ros2"` | — |
| `robotId` | `string` | No | — | — |
| `runtime` | `string` | No | `"ros2-node"` | — |
| `namespace` | `string` | No | `"/"` | — |
| `domainId` | `string` \| `number` | No | — | — |
| `domainIdEnv` | `string` | No | `"ROS_DOMAIN_ID"` | — |
| `endpoint` | `string` | No | — | — |
| `protocols` | `string[]` | No | — | — |
| `sensorModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `actuatorModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `serviceModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `capabilities` | [`OmegaRoboticsAdapterCapabilityFlags`](#omegaroboticsadaptercapabilityflags) | No | — | — |
| `requiredEnv` | `string[]` | No | — | — |
| `requiredCredentialRefs` | `string[]` | No | — | — |
| `requiredSecretRefs` | `string[]` | No | — | — |
| `evidenceRefs` | `string[]` | No | — | — |

<!-- /fields -->

### The binding: bindingOptions, binding and requireBinding

Give the clients as `bindingOptions`, or a binding you built yourself as `binding`, which wins. With neither, the `binding_present` gate fails, because the ROS 2 kit sets `requireBinding` to `true`; with `requireBinding: false` it is only skipped, and the kit is still not ready.

### What is compared: requiredProtocols, requiredCapabilities and requiredModalities

The ROS 2 defaults are the protocols `ros2` and `dds`; the capabilities `agent_message`, `agent_task`, `tool_call`, `streaming`, `binary_frame`, `multimodal_input`, `multimodal_output`, `interrupt`, `auth_binding`, `sandbox` and `proof_receipt`; and the modalities `event`, `video`, `audio` and `text`. A list you pass replaces the default. The [coverage example](#what-the-robot-supports-protocols-sensormodalities-actuatormodalities-servicemodalities-and-capabilities) shows each one failing and passing.

`protocol_coverage`, `capability_coverage` and `modality_coverage` compare what the robot declares with these lists, and nothing more. A declared protocol or flag also needs its own probe ([below](#what-earns-a-declared-flag-or-protocol-capabilityprobes-protocolprobes-and-probetimeoutms)), and no sample is read to check a modality.

### How many probes: requiredSensorProbes, requiredServiceProbes, requiredActionProbes and requiredEmergencyStopProbes

Each is the least number of probes of its kind the binding must have, 1 each for ROS 2. A count gate fails below it. The same number also decides what a kind's smoke gate does when none of its probes ran: `failed` when it is above 0, `skipped` at 0. That is why the read-only check lowers the action and emergency-stop minimums to 0.

### What runs: smoke

`smoke` picks which probes the kit calls. Left out, the check is read-only: it reads every sensor and calls every service, and sends no goal and triggers no stop, so the motion smoke gates are skipped and the declared motion flags have no evidence: the report is `unverified`. `{ motion: true }` also sends every goal and triggers every stop, which on a live robot moves and stops it. `false` calls none. The id lists narrow each kind ([OmegaRoboticsAdapterSmokeOptions](#omegaroboticsadaptersmokeoptions)).

<!-- include: examples/docs/integrations/ix2/ros2/options/smoke-options/smoke-modes.ts#L10-L41 -->
```ts
type Mode = Partial<OmegaRos2RoboticsProviderConformanceKitOptions>;
const noMotion = { actionProbeIds: [], emergencyStopProbeIds: [] };

export const MODES: Record<string, Mode> = {
  "default": {}, // (1)
  "full check": { smoke: { motion: true } }, // (2)
  "no motion, minimums kept": { smoke: noMotion }, // (3)
  "sensor only": {
    smoke: { serviceProbeIds: [] }, // (4)
    requiredServiceProbes: 0,
    requiredActionProbes: 0,
    requiredEmergencyStopProbes: 0
  },
  "no smoke": { smoke: false }, // (5)
  "drill reason": { smoke: { motion: true, emergencyStopReason: "weekly safety drill" } } // (6)
};

export async function main(robotFor: (mode: string) => TurtleBotNode & { log: string[] }) {
  const kits: Record<string, OmegaRoboticsProviderConformanceKitResult> = {};
  for (const [label, mode] of Object.entries(MODES)) {
    const robot = robotFor(label);
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      id: "turtlebot4",
      bindingOptions: turtlebotClients(robot),
      ...mode
    });
    console.log(`${label.padEnd(25)} ${kit.status.padEnd(10)} ready ${kit.ready}`);
    console.log(`  robot received: ${robot.log.join(", ") || "nothing"}`);
    kits[label] = kit;
  }
  return kits;
}
```

<!-- annotations -->
1. The read-only default: no goal and no stop, so the motion smoke gates are skipped and the report is not `passed`.
2. Every probe runs: the robot drives to the goal and stops.
3. Goals and stops narrowed to none by name while the minimums still require one of each, so their smoke gates fail.
4. Only the sensor is read.
5. Nothing is called, and no capability or protocol probe runs either; the report cannot pass.
6. Every probe runs, and each stop receives this reason.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/smoke-options/smoke-modes-output.ts -->
```text
default                   unverified ready false
  robot received: read /odom, call /battery_state
full check                unverified ready false
  robot received: read /odom, call /battery_state, goal /navigate_to_pose {"x":2,"y":3}, call /emergency_stop {"reason":"omega-robotics-conformance"}
no motion, minimums kept  failed     ready false
  robot received: read /odom, call /battery_state
sensor only               unverified ready false
  robot received: read /odom
no smoke                  unverified ready false
  robot received: nothing
drill reason              unverified ready false
  robot received: read /odom, call /battery_state, goal /navigate_to_pose {"x":2,"y":3}, call /emergency_stop {"reason":"weekly safety drill"}
```

No run here passes, the full check included: the stand-in robot's provider declares every capability flag and the `ros2` and `dds` protocols, and these runs pass no probe. The smoke step calls the clients, but it is evidence for no flag. [Read-only and full checks](ros2.md#read-only-and-full-checks) lists what each flag needs.

<details><summary>Source</summary>

The ROS 2 kit defaults (`packages/robotics-ros2-provider/src/index.ts:242-280`); the binding, count and smoke gates (`packages/robotics-adapter/src/index.ts:424-498`); the status and `ready` (`packages/robotics-adapter/src/index.ts:961-974`, `packages/robotics-adapter/src/index.ts:672`).

</details>

### What earns a declared flag or protocol: capabilityProbes, protocolProbes and probeTimeoutMs

A capability flag the provider declares `true` and a protocol it lists stay claims while nothing has exercised them. Each gets its own gate, `capability_probe:<name>` or `protocol_probe:<name>`, in the ROS 2 kit, the generic kit and `runOmegaRoboticsAdapterConformance` alike:

- **`capabilityProbes`** maps a flag, and **`protocolProbes`** a protocol such as `ros2` or `dds`, to a probe you write against the robot, for example one topic read through the binding's client. There are none by default. A gate passes when its probe returns `ok: true`, and fails when the probe returns `ok: false`, throws, or runs past **`probeTimeoutMs`** (10000 ms; raise it for a probe that waits on a slow robot).
- With no probe, a declared flag or listed protocol is `unverified`, and so is the report unless a gate failed. It is not ready in any case, and its release evidence scores 0, as a failed report's does, with the status `unverified`.
- That holds for `sensorStream`, `serviceCall`, `actionGoal`, `actuatorCommand` and `emergencyStop` too, even when the smoke gate of their kind passed: the smoke step passes any call that returns, and a probe judges the answer. The one fallback is `proofReceipt`, which without a probe is checked by converting the report to a receipt; that checks the kit's receipt, not the robot.
- Probes follow `smoke`: `smoke: false` runs none, and the probe of a flag that can move the robot (`actuatorCommand`, `actionGoal`, `interrupt`, `emergencyStop`) runs only with `smoke: { motion: true }`. A probe held back this way leaves its gate `unverified`.

Pass a probe for each capability the robot really has, and declare a flag `false` when it does not. [Read-only and full checks](ros2.md#read-only-and-full-checks) runs these gates against a stand-in robot.

### What must not be stored: forbiddenSubstrings

Probe output is stored in the report and summarized in the evidence. Before it is stored, a field named like a secret (`token`, `password`, `apiKey` and the like) and a value shaped like a known token (`sk-…`, `ghp_…`, `AKIA…`, a JWT, a private key) are replaced with `[redacted]`, with or without a list. `forbiddenSubstrings` lists values that must not be anywhere in the report, such as tokens a client can return inside other text. When one appears, the `no_secret_values` gate fails, and every occurrence in the report is replaced with `[redacted]`. With no list, the gate passes and checks nothing.

<!-- include: examples/docs/integrations/ix2/ros2/options/kit-options/forbidden-substrings.ts#L6-L28 -->
```ts
const fleetSession = {
  id: "fleet",
  service: "/fleet/session",
  call: () => ({ connected: true, sessionToken: "tok-7f3a91", greeting: "session tok-7f3a91 open" }) // (1)
};

export async function main() {
  for (const forbiddenSubstrings of [[], ["tok-7f3a91"]]) {
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      id: "turtlebot4",
      bindingOptions: { serviceClients: [fleetSession] },
      requiredSensorProbes: 0,
      requiredActionProbes: 0,
      requiredEmergencyStopProbes: 0,
      forbiddenSubstrings // (2)
    });
    const gate = kit.report.gates.find((item) => item.id === "no_secret_values")!;
    const stored = JSON.stringify(kit.report.smokeResults[0]?.output);
    const listed = JSON.stringify(forbiddenSubstrings);
    console.log(`forbidden ${listed}: no_secret_values ${gate.status}`);
    console.log(`  report stores ${stored}`); // (3)
  }
}
```

<!-- annotations -->
1. A service that returns a session token with its answer, once under a secret-named field and once inside a greeting.
2. First no list, then the token.
3. What the report keeps from the call.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/kit-options/forbidden-substrings.ts -->
```text
forbidden []: no_secret_values passed
  report stores {"connected":true,"sessionToken":"[redacted]","greeting":"session tok-7f3a91 open"}
forbidden ["tok-7f3a91"]: no_secret_values failed
  report stores {"connected":true,"sessionToken":"[redacted]","greeting":"session [redacted] open"}
```

<details><summary>Source</summary>

The gate and the redaction (`packages/robotics-adapter/src/index.ts:524-546`, `packages/robotics-adapter/src/index.ts:934-959`, `packages/robotics-adapter/src/index.ts:1021-1040`).

</details>

### Labels and outputs: checkedAt, releaseEvidence, proofReceipt, packageId, adapterFamily and metadata

- **`checkedAt`** is the report's time, the current time by default; the evidence fingerprint and the receipt's time derive from it.
- **`releaseEvidence`** and **`proofReceipt`** label the two outputs ([their options](#omegaroboticsadapterconformancereleaseevidenceoptions)).
- **`packageId`** (default `@omega/robotics-ros2-provider`) and **`adapterFamily`** (default `ros2`) name the package that produced the evidence, in the evidence metadata and the kit summary.
- **`metadata`** labels the report and the kit result.

<!-- include: examples/docs/integrations/ix2/ros2/options/kit-options/evidence-and-labels.ts#L9-L38 -->
```ts
export async function main(node: TurtleBotNode) {
  const provider = createOmegaRos2RoboticsProvider({ id: "turtlebot4" });
  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    id: "turtlebot4",
    binding: provider.createBinding(turtlebotClients(node)), // (1)
    checkedAt: "2026-09-25T09:00:00.000Z", // (2)
    releaseEvidence: {
      id: "tb4-01-conformance",
      uri: "s3://evidence/tb4-01/robotics.report.json",
      metadata: { ciRun: "8812" }
    },
    proofReceipt: { surface: "warehouse-robots", evidenceRefs: { ci: ["run:8812"] } }, // (3)
    packageId: "@acme/tb4-ros2",
    adapterFamily: "turtlebot",
    metadata: { site: "warehouse-3" }
  });
  const { releaseEvidence, proofReceipt } = kit;
  const { id, status, uri } = releaseEvidence;
  console.log(`evidence ${id}: ${status}, uri ${uri}`);
  console.log(`  fingerprint ${/^[0-9a-f]{64}$/.test(releaseEvidence.fingerprint ?? "") ? "a sha256 of the report" : releaseEvidence.fingerprint}`);
  const { ciRun, package: pkg } = releaseEvidence.metadata ?? {};
  console.log(`  metadata ciRun ${ciRun}, package ${pkg}`);
  console.log(`receipt surface ${proofReceipt.surface}, generated ${proofReceipt.generatedAt}`);
  console.log(`summary package ${kit.summary.package}, family ${kit.summary.adapterFamily}`);

  const unbound = await runOmegaRos2RoboticsProviderConformanceKit({ id: "turtlebot4" }); // (4)
  const present = unbound.report.gates.find((gate) => gate.id === "binding_present");
  console.log(`no binding: ${unbound.status}, binding_present ${present?.status}`);
  return { kit, unbound };
}
```

<!-- annotations -->
1. A binding you built; `bindingOptions` is then not needed.
2. A fixed time makes the fingerprint repeatable.
3. The receipt's surface and extra evidence refs.
4. No binding at all: `binding_present` fails.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/kit-options/evidence-and-labels-output.ts -->
```text
evidence tb4-01-conformance: unverified, uri s3://evidence/tb4-01/robotics.report.json
  fingerprint a sha256 of the report
  metadata ciRun 8812, package @acme/tb4-ros2
receipt surface warehouse-robots, generated 2026-09-25T09:00:00.000Z
summary package @acme/tb4-ros2, family turtlebot
no binding: failed, binding_present failed
```

<details><summary>Source</summary>

The evidence and receipt builders (`packages/robotics-adapter/src/index.ts:549-643`); the kit result and summary (`packages/robotics-adapter/src/index.ts:645-705`).

</details>

## OmegaRoboticsAdapterSmokeOptions

<!-- fields: OmegaRoboticsAdapterSmokeOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `sensorProbeIds` | `string[]` | No | — | Sensor probes to read. Omitted ⇒ every sensor probe. |
| `serviceProbeIds` | `string[]` | No | — | Service probes to call. Omitted ⇒ every service probe. |
| `actionProbeIds` | `string[]` | No | — | Action probes whose goal is SENT. Omitted ⇒ none, or every action probe when `motion` is true; `[]` ⇒ none. |
| `emergencyStopProbeIds` | `string[]` | No | — | Emergency-stop probes that are TRIGGERED. Omitted ⇒ none, or every emergency-stop probe when `motion` is true; `[]` ⇒ none. |
| `motion` | `boolean` | No | `false` | Run every action and emergency-stop probe the id lists do not narrow. On a live robot this moves and stops it: set it only for a bench or simulated robot, or a supervised run. |
| `emergencyStopReason` | `string` | No | — | Reason passed to each triggered emergency stop. Default "omega-robotics-conformance". |

<!-- /fields -->

Each list, `sensorProbeIds`, `serviceProbeIds`, `actionProbeIds` and `emergencyStopProbeIds`, is an allowlist of probe ids for its kind; `[]` runs none. A sensor or service list left out runs every probe of its kind; an action or emergency-stop list left out runs none, unless `motion` is true, which runs every one. `emergencyStopReason` is passed to every stop that runs, default `omega-robotics-conformance`. The default is read-only, and still calls every service: when a service has side effects, list only the safe ones in `serviceProbeIds`. The [smoke example](#what-runs-smoke) shows each form.

## OmegaRoboticsAdapterConformanceReleaseEvidenceOptions

<!-- fields: OmegaRoboticsAdapterConformanceReleaseEvidenceOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | No | — | — |
| `uri` | `string` | No | — | — |
| `fingerprint` | `string` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |

<!-- /fields -->

`id` is the evidence id, default the report id. `fingerprint` defaults to the sha256 of the report's canonical JSON. `uri` records where you stored the report. `metadata` is merged into the evidence metadata.

## OmegaRoboticsAdapterConformanceProofReceiptOptions

<!-- fields: OmegaRoboticsAdapterConformanceProofReceiptOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `surface` | `string` | No | `"robotics-adapter-conformance"` | — |
| `generatedAt` | `string` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |
| `evidenceRefs` | `Readonly<Record<string, string[]>>` | No | — | — |

<!-- /fields -->

`surface` names what was checked, default `robotics-adapter-conformance`. `generatedAt` defaults to the report's `checkedAt`. `evidenceRefs` adds references by group, and `metadata` is merged after the report's.

## @omega/robotics-adapter

The ROS 2 provider is `@omega/robotics-adapter` with ROS 2 defaults. For a robot that is not on ROS 2, use the adapter directly: the fields are the same, with these differences.

- **The config** has `runtimes`, a list, next to `runtime`; `provider` defaults to `omega-robotics-adapter`, `protocols` to `custom`, and every capability flag to `false` except `proofReceipt` and `traceExport`.
- **The binding** takes probes rather than clients: `sensorProbes`, `serviceProbes`, `actionProbes` and `emergencyStopProbes`, with the same fields as the ROS 2 clients, except that an emergency-stop probe has only `id`, `metadata` and `stop`.
- **The kit** takes the `provider` object, and a `binding` or a `bindingFactory` that builds one from it. It requires nothing by default: `requireBinding` is off, every probe minimum is 0, and the required protocol, capability and modality lists are empty.
- **`runOmegaRoboticsAdapterConformance`** returns the report alone, from a `descriptor` and an optional `binding` or `transportBinding`. `createOmegaRoboticsAdapterDescriptor` and `createOmegaRoboticsAdapterBinding` build those from a config.

<!-- include: examples/docs/integrations/ix2/ros2/options/neutral-adapter/neutral-adapter.ts#L12-L43 -->
```ts
const config: OmegaRoboticsAdapterConfig = {
  id: "arm-01",
  provider: "acme-arm",
  protocols: ["modbus"], // (1)
  runtimes: ["plc", "gateway"],
  capabilities: { sensorStream: true, serviceCall: true, emergencyStop: true }, // (2)
  sensorModalities: ["event"]
};

export async function main(readJoints: () => { angles: number[] }, halt: () => void) {
  const joints = { id: "joints", topic: "joint_states", read: () => ({ payload: readJoints() }) };
  const kit = await runOmegaRoboticsProviderConformanceKit({
    provider: createOmegaRoboticsProviderAdapter(config),
    bindingFactory: (provider) => // (3)
      provider.createBinding({
        sensorProbes: [joints],
        emergencyStopProbes: [{ id: "halt", stop: () => halt() }]
      }),
    requiredProtocols: ["modbus"],
    requiredSensorProbes: 1,
    smoke: { emergencyStopProbeIds: [] } // (4)
  });
  const runtimes = kit.report.descriptor.runtimes?.join(", ");
  console.log(`kit: ${kit.status}; provider ${kit.providerId}; runtimes ${runtimes}`);

  const descriptor = createOmegaRoboticsAdapterDescriptor(config); // (5)
  const binding = createOmegaRoboticsAdapterBinding(config, { sensorProbes: [joints] });
  const report = await runOmegaRoboticsAdapterConformance({ descriptor, binding, smoke: false });
  const family = binding.transportBinding.family;
  console.log(`report only: ${report.status}, ${report.gates.length} gates, family ${family}`);
  return { kit, report };
}
```

<!-- annotations -->
1. A protocol of your own, which the kit is told to require.
2. Only the flags this arm has.
3. The kit builds the binding from the provider.
4. The stop is not triggered.
5. The same checks without the kit: a report, with no evidence or receipt.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/options/neutral-adapter/neutral-adapter-output.ts -->
```text
kit: unverified; provider acme-arm; runtimes plc, gateway
report only: unverified, 21 gates, family continuous_duplex
```

<details><summary>Source</summary>

The adapter's defaults (`packages/robotics-adapter/src/index.ts:326-390`); the kit and the report-only function (`packages/robotics-adapter/src/index.ts:424-547`, `packages/robotics-adapter/src/index.ts:645-705`).

</details>

### OmegaRoboticsAdapterConfig

<!-- fields: OmegaRoboticsAdapterConfig -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | Yes | — | — |
| `name` | `string` | No | — | — |
| `provider` | `string` | No | `"omega-robotics-adapter"` | — |
| `robotId` | `string` | No | — | — |
| `runtime` | `string` | No | — | — |
| `runtimes` | `string[]` | No | — | — |
| `protocols` | `string[]` | No | — | — |
| `endpoint` | `string` | No | — | — |
| `sensorModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `actuatorModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `serviceModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | — | — |
| `capabilities` | [`OmegaRoboticsAdapterCapabilityFlags`](#omegaroboticsadaptercapabilityflags) | No | — | — |
| `requiredEnv` | `string[]` | No | — | — |
| `requiredCredentialRefs` | `string[]` | No | — | — |
| `requiredSecretRefs` | `string[]` | No | — | — |
| `evidenceRefs` | `string[]` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |

<!-- /fields -->

### OmegaRoboticsAdapterBindingOptions

<!-- fields: OmegaRoboticsAdapterBindingOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | No | — | — |
| `sensorProbes` | `OmegaRoboticsSensorProbe[]` | No | — | — |
| `serviceProbes` | `OmegaRoboticsServiceProbe[]` | No | — | — |
| `actionProbes` | `OmegaRoboticsActionProbe[]` | No | — | — |
| `emergencyStopProbes` | `OmegaRoboticsEmergencyStopProbe[]` | No | — | — |
| `supportedEncodings` | `string[]` | No | — | — |
| `evidenceRefs` | `string[]` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |

<!-- /fields -->

### OmegaRoboticsProviderConformanceKitOptions

<!-- fields: OmegaRoboticsProviderConformanceKitOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `provider` | `OmegaRoboticsProviderAdapter` | Yes | — | — |
| `binding` | `OmegaRoboticsAdapterBinding` | No | — | — |
| `bindingFactory` | `(provider) => …` | No | — | — |
| `releaseEvidence` | [`OmegaRoboticsAdapterConformanceReleaseEvidenceOptions`](#omegaroboticsadapterconformancereleaseevidenceoptions) | No | — | — |
| `proofReceipt` | [`OmegaRoboticsAdapterConformanceProofReceiptOptions`](#omegaroboticsadapterconformanceproofreceiptoptions) | No | — | — |
| `packageId` | `string` | No | — | — |
| `adapterFamily` | `string` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |
| `smoke` | `false` \| [`OmegaRoboticsAdapterSmokeOptions`](#omegaroboticsadaptersmokeoptions) | No | — | The smoke step executes the binding's probes against whatever the binding talks to. Omitted (the default) is read-only: every sensor read and service call, and no action goal or emergency stop; the action and emergency-stop smoke gates are then "skipped", so the report is not "passed". `{ motion: true }` also sends every action goal and triggers every emergency stop, which on a live robot moves and stops it. `false` runs no probe, the capability and protocol probes included. An explicit empty id list with a required count above 0 fails that smoke gate. |
| `forbiddenSubstrings` | `string[]` | No | — | Strings (tokens, credentials) that must not appear in the report. Each is replaced by `[redacted]`, and the `no_secret_values` gate fails when one appeared. Probe output is always redacted by field name (`token`, `apiKey`, `password`, ...) and by known token shapes as well, with or without this list. |
| `requiredModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | `[]` | The modalities the robot must offer. `modality_coverage` compares this list with the descriptor's sensor, actuator and service modalities, plus `event` if it declares sensorStream, telemetry, serviceCall, actionGoal or actuatorCommand, and nothing more: no sample is read or sent to check a modality. |
| `requiredProtocols` | `string[]` | No | — | — |
| `requiredCapabilities` | `("agent_message" \| "agent_task" \| "tool_call" \| "workflow_run" \| "workflow_resume" \| "streaming" \| "duplex" \| "interrupt" \| "handoff" \| "context_lease" \| "commitment" \| "trace_export" \| "proof_receipt" \| "ordered_delivery" \| "retry" \| "auth_binding" \| "binary_frame" \| "multimodal_input" \| "multimodal_output" \| "sandbox" \| "custom")[]` | No | — | — |
| `capabilityProbes` | `OmegaRoboticsCapabilityProbes` | No | — | Executable evidence for each capability flag the descriptor declares `true`. Each declared flag gets a `capability_probe:<name>` gate: `passed` when its probe returns `ok: true`, `failed` when it returns `ok: false`, throws or times out, and `unverified` with no probe. The smoke step is not evidence: `sensorStream`, `serviceCall`, `actionGoal`, `actuatorCommand` and `emergencyStop` need a probe too, even when the smoke gate of their kind passed. Only `proofReceipt` has a fallback without a probe: converting the report to a receipt, which checks the kit's receipt, not the provider. Probes follow `smoke`: `smoke: false` runs none, and the probes of `actuatorCommand`, `actionGoal`, `interrupt` and `emergencyStop`, which can move the robot, run only with `smoke: { motion: true }`. |
| `protocolProbes` | `OmegaRoboticsProtocolProbes` | No | — | The same for each protocol the descriptor lists, such as `ros2` or `dds`: a `protocol_probe:<name>` gate each. They run unless `smoke` is false, so keep them read-only (read one topic). |
| `probeTimeoutMs` | `number` | No | `10000` | How long one probe may run before its gate fails, in milliseconds. A value that is not a positive number means the default. |
| `checkedAt` | `string` | No | — | — |
| `requireBinding` | `boolean` | No | — | — |
| `requiredSensorProbes` | `number` | No | — | — |
| `requiredServiceProbes` | `number` | No | — | — |
| `requiredActionProbes` | `number` | No | — | — |
| `requiredEmergencyStopProbes` | `number` | No | — | — |

<!-- /fields -->

### OmegaRoboticsAdapterConformanceOptions

<!-- fields: OmegaRoboticsAdapterConformanceOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `descriptor` | [`OmegaRoboticsTransportDescriptorProjectionInput`](#omegaroboticstransportdescriptorprojectioninput) | Yes | — | — |
| `binding` | `OmegaRoboticsAdapterBinding` | No | — | — |
| `transportBinding` | `OmegaTransportBinding` | No | — | — |
| `requiredProtocols` | `string[]` | No | — | — |
| `requiredCapabilities` | `("agent_message" \| "agent_task" \| "tool_call" \| "workflow_run" \| "workflow_resume" \| "streaming" \| "duplex" \| "interrupt" \| "handoff" \| "context_lease" \| "commitment" \| "trace_export" \| "proof_receipt" \| "ordered_delivery" \| "retry" \| "auth_binding" \| "binary_frame" \| "multimodal_input" \| "multimodal_output" \| "sandbox" \| "custom")[]` | No | — | — |
| `requiredModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | `[]` | The modalities the robot must offer. `modality_coverage` compares this list with the descriptor's sensor, actuator and service modalities, plus `event` if it declares sensorStream, telemetry, serviceCall, actionGoal or actuatorCommand, and nothing more: no sample is read or sent to check a modality. |
| `requireBinding` | `boolean` | No | — | — |
| `requiredSensorProbes` | `number` | No | — | — |
| `requiredServiceProbes` | `number` | No | — | — |
| `requiredActionProbes` | `number` | No | — | — |
| `requiredEmergencyStopProbes` | `number` | No | — | — |
| `smoke` | `false` \| [`OmegaRoboticsAdapterSmokeOptions`](#omegaroboticsadaptersmokeoptions) | No | — | The smoke step executes the binding's probes against whatever the binding talks to. Omitted (the default) is read-only: every sensor read and service call, and no action goal or emergency stop; the action and emergency-stop smoke gates are then "skipped", so the report is not "passed". `{ motion: true }` also sends every action goal and triggers every emergency stop, which on a live robot moves and stops it. `false` runs no probe, the capability and protocol probes included. An explicit empty id list with a required count above 0 fails that smoke gate. |
| `forbiddenSubstrings` | `string[]` | No | — | Strings (tokens, credentials) that must not appear in the report. Each is replaced by `[redacted]`, and the `no_secret_values` gate fails when one appeared. Probe output is always redacted by field name (`token`, `apiKey`, `password`, ...) and by known token shapes as well, with or without this list. |
| `capabilityProbes` | `OmegaRoboticsCapabilityProbes` | No | — | Executable evidence for each capability flag the descriptor declares `true`. Each declared flag gets a `capability_probe:<name>` gate: `passed` when its probe returns `ok: true`, `failed` when it returns `ok: false`, throws or times out, and `unverified` with no probe. The smoke step is not evidence: `sensorStream`, `serviceCall`, `actionGoal`, `actuatorCommand` and `emergencyStop` need a probe too, even when the smoke gate of their kind passed. Only `proofReceipt` has a fallback without a probe: converting the report to a receipt, which checks the kit's receipt, not the provider. Probes follow `smoke`: `smoke: false` runs none, and the probes of `actuatorCommand`, `actionGoal`, `interrupt` and `emergencyStop`, which can move the robot, run only with `smoke: { motion: true }`. |
| `protocolProbes` | `OmegaRoboticsProtocolProbes` | No | — | The same for each protocol the descriptor lists, such as `ros2` or `dds`: a `protocol_probe:<name>` gate each. They run unless `smoke` is false, so keep them read-only (read one topic). |
| `probeTimeoutMs` | `number` | No | `10000` | How long one probe may run before its gate fails, in milliseconds. A value that is not a positive number means the default. |
| `checkedAt` | `string` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |

<!-- /fields -->

`descriptor` is the only required field. `transportBinding` replaces the binding projected from the descriptor, and the projection gate fails unless it came from that descriptor.

### OmegaRoboticsTransportDescriptorProjectionInput

This is the robot's descriptor, which `runOmegaRoboticsAdapterConformance` checks and a provider adapter exposes as `descriptor`. `createOmegaRoboticsAdapterDescriptor(config)` and the ROS 2 provider build one from their config. Write one yourself only for a robot that uses neither.

`createOmegaTransportBindingFromRoboticsDescriptor(descriptor)` projects it into a portable transport binding. The capability and modality gates compare that binding with what you require.

<!-- fields: OmegaRoboticsTransportDescriptorProjectionInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | Yes | — | — |
| `name` | `string` | No | — | — |
| `provider` | `string` | No | — | — |
| `robotId` | `string` | No | — | — |
| `runtime` | `string` | No | — | — |
| `runtimes` | `string[]` | No | `[]` | — |
| `protocols` | `string[]` | No | `[]` | — |
| `endpoint` | `string` | No | — | — |
| `sensorModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | `[]` | — |
| `actuatorModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | `[]` | — |
| `serviceModalities` | `("text" \| "image" \| "audio" \| "video" \| "file" \| "event" \| "search_result")[]` | No | `[]` | — |
| `capabilities` | `{ sensorStream, actuatorCommand, serviceCall, … }` | Yes | — | — |
| `requiredEnv` | `string[]` | No | `[]` | — |
| `requiredCredentialRefs` | `string[]` | No | `[]` | — |
| `requiredSecretRefs` | `string[]` | No | `[]` | — |
| `evidenceRefs` | `string[]` | No | — | — |
| `metadata` | `JsonObject` | No | — | — |

<!-- /fields -->

- **`id`**, **`provider`** and **`protocols`** are what `descriptor_shape` requires. A blank `id` or `provider`, or no protocol, fails it. The `id` also names the report and the binding, `<id>.transport-binding`.
- **`name`**, **`robotId`** and **`metadata`** label the robot. They are recorded in the binding's metadata, `metadata` as `descriptorMetadata`, and change no gate.
- The first of the **`protocols`** becomes the binding's `transportProtocol`, or `custom` when there is none. `requiredProtocols` is compared with the whole list.
- **`runtime`** is the binding's runtime; without it, the first of the **`runtimes`**. The list is recorded in the metadata.
- **`endpoint`** is copied to the binding. Nothing connects to it.
- **`sensorModalities`**, **`actuatorModalities`** and **`serviceModalities`** become the binding's modalities, with `event` added when a sensor, telemetry, service, action or actuator flag is on. `requiredModalities` is compared with them.
- **`requiredEnv`**, **`requiredCredentialRefs`** and **`requiredSecretRefs`** name what the robot needs. They are recorded and resolve nothing; any of them adds the `auth_binding` capability.
- **`evidenceRefs`** are copied to the binding, and any of them adds `proof_receipt`.

**`capabilities`** is required: its [flags](#omegaroboticsadaptercapabilityflags) decide the binding's family and portable capabilities.

- Any of `sensorStream`, `telemetry`, `serviceCall`, `actionGoal` or `actuatorCommand` adds `agent_message`.
- `sensorStream` or `telemetry` make the family `continuous_duplex`, and add `streaming`, `ordered_delivery`, `trace_export` and `multimodal_input`.
- Without those, `serviceCall`, `actionGoal` or `actuatorCommand` make it `discrete_invocation`; with none of the five, it is `custom`.
- `serviceCall`, `actionGoal` and `actuatorCommand` add `agent_task` and `tool_call`. `actionGoal` and `actuatorCommand` add `multimodal_output`, and with a sensor flag, `duplex`.
- `interrupt` or `emergencyStop` add `interrupt`; `sandbox` or `safetyEnvelope` add `sandbox`; `auth` adds `auth_binding`.
- `orderedDelivery`, `traceExport`, `multimodalInput`, `multimodalOutput`, `duplex` and `proofReceipt` add the capability of the same name in snake case, such as `ordered_delivery`. `binaryFrames` adds `binary_frame`.

A capability you require and no flag gives fails `capability_coverage`. Declare only what the robot does: the flags are claims the kit compares, and the smoke step is what tests them.

<!-- include: examples/docs/options-rem/ot5/robotics-descriptor/descriptor.ts#L4-L55 -->
```ts
import {
  createOmegaTransportBindingFromRoboticsDescriptor,
  type OmegaRoboticsTransportDescriptorProjectionInput as RobotDescriptor
} from "@omega/core";
import { runOmegaRoboticsAdapterConformance } from "@omega/robotics-adapter";

const arm: RobotDescriptor = {
  id: "arm-01",
  name: "Packing arm",
  provider: "acme-arm", // (1)
  robotId: "cell-4/arm-01",
  runtime: "plc", // (2)
  runtimes: ["gateway", "plc"],
  protocols: ["modbus", "http"], // (3)
  endpoint: "tcp://10.0.4.21:502",
  sensorModalities: ["event"],
  actuatorModalities: ["event"],
  serviceModalities: ["text"], // (4)
  capabilities: { sensorStream: true, actuatorCommand: true, emergencyStop: true }, // (5)
  requiredSecretRefs: ["secret:arm-gateway"], // (6)
  evidenceRefs: ["fat:arm-01"],
  metadata: { cell: 4 }
};

export async function main() {
  const binding = createOmegaTransportBindingFromRoboticsDescriptor(arm);
  const { family, transportProtocol, runtime } = binding;
  console.log(`family ${family}; protocol ${transportProtocol}; runtime ${runtime}`);
  console.log(`capabilities ${binding.capabilities.join(", ")}`);
  console.log(`modalities ${binding.modalities.join(", ")}`);

  const report = await runOmegaRoboticsAdapterConformance({
    descriptor: arm,
    requiredProtocols: ["modbus"],
    requiredCapabilities: ["interrupt", "sandbox"], // (7)
    requiredModalities: ["text"],
    smoke: false
  });
  const shown = [
    "descriptor_shape", "protocol_coverage", "capability_coverage", "modality_coverage"
  ];
  for (const gate of report.gates.filter((item) => shown.includes(item.id))) {
    console.log(`${gate.id.padEnd(20)} ${gate.status}`);
  }

  const bare = await runOmegaRoboticsAdapterConformance({
    descriptor: { id: "arm-02", capabilities: {} } // (8)
  });
  const shape = bare.gates.find((gate) => gate.id === "descriptor_shape");
  console.log(`bare descriptor: ${shape?.status}, ${shape?.summary}`);
  return { binding, report, bare };
}
```

<!-- annotations -->
1. Required by `descriptor_shape`, with the id and a protocol.
2. The binding's runtime; `runtimes` is recorded.
3. `modbus` becomes the transport protocol.
4. With the `event` the flags add, the binding's modalities.
5. A sensor and an actuator: a duplex stream, with tasks and tool calls.
6. Adds `auth_binding`.
7. `sandbox` needs `sandbox` or `safetyEnvelope`, which the arm does not declare.
8. No provider and no protocol.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/options-rem/ot5/robotics-descriptor/descriptor.ts -->
```text
family continuous_duplex; protocol modbus; runtime plc
capabilities agent_message, agent_task, tool_call, streaming, ordered_delivery, trace_export, multimodal_input, multimodal_output, duplex, interrupt, proof_receipt, auth_binding
modalities event, text
descriptor_shape     passed
protocol_coverage    passed
capability_coverage  failed
modality_coverage    passed
bare descriptor: failed, Robotics adapter descriptor arm-02 is missing provider, protocols.
```

<details><summary>Source</summary>

The descriptor (`packages/core/src/transport-common.ts:127-163`) and its projection (`packages/core/src/transport-common.ts:468-504`, `packages/core/src/transport-common.ts:1555-1610`); the gates that read it (`packages/robotics-adapter/src/index.ts:424-436`, `packages/robotics-adapter/src/index.ts:786-844`).

</details>
