# @omega/robotics-ros2-provider

A ROS2 flavour of [`@omega/robotics-adapter`](../robotics-adapter/README.md): it describes a ROS2 robot
as an Omega transport (protocols `ros2` and `dds`, runtime `ros2-node`) and turns your ROS2 clients into
the probes the robotics conformance kit runs.

This package does not talk to ROS2 itself and has no `rclnodejs` dependency. You pass in plain objects
with `read()`, `call()`, `sendGoal()` and `stop()` functions, usually thin wrappers around your own
`rclnodejs` subscriptions, service clients and action clients.

**Experimental — conformance/probe evidence only.** The keyless cookbook uses fake ROS2 clients, not a
robot driver or a live ROS2 deployment. The clients and their safety controls remain caller-supplied.

## Safety: the default conformance run is read-only

`runOmegaRos2RoboticsProviderConformanceKit` runs a smoke step that calls probes on the binding. With
`smoke` left out, it calls the sensor and service probes only; `smoke: { motion: true }` calls every probe:

| Probe | Default smoke | `smoke: { motion: true }` |
| --- | --- | --- |
| `sensorSubscriptions` | calls each `read()` | calls each `read()` |
| `serviceClients` | calls each `call(request)` | calls each `call(request)` |
| `actionClients` | not called | **sends each goal** with `sendGoal(goal)` |
| `emergencyStop` / `emergencyStopClients` | not called | **triggers each emergency stop** with `stop(reason)` |

Against a live robot, `smoke: { motion: true }` drives it to the action goals and then e-stops it. Use it
only against a simulator or a robot in a safe state.

The kit also requires at least one probe of each kind by default (`requiredSensorProbes`,
`requiredServiceProbes`, `requiredActionProbes` and `requiredEmergencyStopProbes` all default to 1).
Those minimums count the probes on the binding. The default smoke leaves the action and e-stop smoke
gates `skipped`, not `failed`.

### Two ways to run the kit

From [cookbook 68](../../examples/cookbook/68-ros2-robot-safe-conformance/README.md), which its test runs
keyless against fake ROS2 clients that log every command they receive:

<!-- include: examples/cookbook/68-ros2-robot-safe-conformance/index.mjs#L111-L126 -->
```js
// 2. Two ways to run the kit. READ_ONLY runs only the sensor and service probes and stops requiring
//    action and e-stop probes; SIMULATOR adds `motion: true`, which executes every probe.
export const READ_ONLY = {
  smoke: { actionProbeIds: [], emergencyStopProbeIds: [] },
  requiredActionProbes: 0,
  requiredEmergencyStopProbes: 0
};
export const SIMULATOR = { smoke: { motion: true } };

export async function checkRobot({ mode = READ_ONLY, clients = createRobotClients() } = {}) {
  const { log, ...bindingOptions } = clients;
  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    ...ROBOT, bindingOptions, ...transportProbes(bindingOptions), ...capabilityProbes(bindingOptions), ...mode
  });
  return { kit, commands: log };
}
```

`READ_ONLY` names the read-only check explicitly: it empties the action and e-stop lists, so it also
lowers their minimums to 0. Leaving `smoke` out calls the same probes. The cookbook's test checks both
forms. In its check of the default, below, `moved` keeps the goal and e-stop commands that reached the
clients:

<!-- include: examples/cookbook/68-ros2-robot-safe-conformance/index.test.mjs#L41-L49 -->
```js
test("the kit's default smoke is read-only: no goal, no e-stop, and the motion gates are skipped", async () => {
  const { kit, commands } = await checkRobot({ mode: {} });
  assert.deepEqual(moved(commands), []);
  assert.equal(kit.status, "unverified");
  assert.equal(kit.ready, false);
  const gates = gateStatuses(kit.report);
  assert.equal(gates.action_smoke, "skipped");
  assert.equal(gates.emergency_stop_smoke, "skipped");
});
```

The default still calls every service, and service calls can have side effects too; list only safe ones
with `smoke.serviceProbeIds`.

What to expect:

- A read-only run, the default or `READ_ONLY`, reports `unverified` with `ready: false`. A kit is `ready`
  only when every gate passed; here the action and emergency-stop smoke gates are skipped and the goal and
  stop probes are held back, so the declared motion flags have no evidence.
- The provider declares every capability flag and the `ros2` and `dds` protocols by default. Each
  declared flag needs a probe in `capabilityProbes` that calls your client and judges the answer, and
  each protocol a `protocolProbes` entry (read one topic through your client); declare the rest `false`.
  The smoke step is not evidence for any flag: it passes any call that returns. Only `proofReceipt`
  falls back to the kit's own receipt. Cookbook 68's `capabilityProbes` passes four probes (`sensorStream`,
  `serviceCall`, `actionGoal`, `emergencyStop`), and its `proofReceipt` uses the kit's receipt fallback.
- If you empty the action and e-stop lists by name but keep the default `requiredActionProbes` and
  `requiredEmergencyStopProbes` of 1, those smoke gates fail and the run reports `failed`.
- `smoke: false` executes no probe at all, the capability and protocol probes included. It still checks
  the descriptor, the binding and the probe counts, and is never ready.
- `smoke: { motion: true }` runs every probe, and reports `passed` with `ready: true` when every gate
  passes.

## API

- `createOmegaRos2RoboticsProvider(config)` returns `{ id, adapter, createBinding(options) }`.
- `createOmegaRos2RoboticsBinding(config, options)` maps ROS2 clients to robotics probes.
- `createOmegaRos2RoboticsProviderConformanceKitOptions(options)` builds the kit options with the ROS2
  defaults, for example to export from a module for the `omega-robotics-provider-kit` CLI in
  `@omega/robotics-adapter`. The CLI runs whatever smoke options the module exports, so put
  `smoke` in the module.
- `runOmegaRos2RoboticsProviderConformanceKit(options)` runs the kit and returns the report, release
  evidence and proof receipt.

The source and its JSDoc are in `src/index.ts`. The `smoke` option is documented on
`OmegaRoboticsAdapterConformanceOptions` in `@omega/robotics-adapter`.
