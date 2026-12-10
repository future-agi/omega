# @omega/robotics-adapter

Vendor-neutral helpers for connecting a robot transport SDK to Omega. The package:

- describes a robot as an Omega transport (`createOmegaRoboticsProviderAdapter`);
- builds a binding of probes: sensor reads, service calls, action goals and emergency stops;
- runs a conformance check over the descriptor and the binding (`runOmegaRoboticsAdapterConformance`,
  `runOmegaRoboticsProviderConformanceKit`);
- turns the report into release evidence and a proof receipt;
- ships the `omega-robotics-provider-kit` CLI, which runs a kit exported by a module.

For ROS2, use [`@omega/robotics-ros2-provider`](../robotics-ros2-provider/README.md), which builds on this
package.

**Experimental — conformance/probe evidence only.** This package supplies transport descriptors and
probe bindings, not a robot driver. Supply your own transport clients; a passing kit does not establish
safe operation of a physical robot.

## Safety: the default smoke is read-only

Conformance includes a smoke step that **calls the binding's probes**. The `smoke` option decides which:

| `smoke` | What the smoke step calls | Report |
| --- | --- | --- |
| Omitted (the default) | every sensor probe's `read()` and every service probe's `call(request)`; no action goal and no emergency stop | at best `warning`: the action and emergency-stop smoke gates are `skipped`; `unverified` with the default descriptor, whose `traceExport` flag and `custom` protocol have no probe |
| `{ motion: true }` | also **every action probe's `sendGoal(goal)`** and **every emergency-stop probe's `stop(reason)`** | `passed` when every gate passes, which needs a passing probe for each declared flag and protocol the smoke step does not back |
| `false` | no probe: only the descriptor, the binding shape and the probe counts are checked | at best `warning`; `unverified` with the default descriptor |

The default sends no goal and triggers no stop even when `requiredActionProbes` or
`requiredEmergencyStopProbes` is above 0: those minimums still count the probes on the binding, and the
two motion smoke gates are `skipped`, not `failed`.

To choose which probes run, pass `smoke`. `smoke: { actionProbeIds: [], emergencyStopProbeIds: [] }` is the
read-only form: sensor reads and service calls only, no goal and no e-stop. `smoke: false` runs no probe
at all: only the descriptor, the binding shape and the probe counts are checked. Both are at best
`warning`. With the default descriptor, which declares `traceExport` and the `custom` protocol, and no
probe for them, both are `unverified`.

If the binding is connected to a real robot, `smoke: { motion: true }` commands the robot to its action
goals and then triggers its emergency stop. Use it only against a simulator, a robot in a safe state or a
supervised run.

The cookbook 68 test below runs the ROS2 kit, which builds on this package, with `smoke` left out.
`moved` keeps the goal and e-stop commands that reached its fake clients:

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

[Cookbook 68](../../examples/cookbook/68-ros2-robot-safe-conformance/README.md) ships a kit module for the
`omega-robotics-provider-kit` CLI whose default export is the read-only check, so running it without
`--export simulator` never sends a goal. Its test runs the module through the CLI keyless:

<!-- include: examples/cookbook/68-ros2-robot-safe-conformance/kit.mjs#L15-L30 -->
```js
import { READ_ONLY, ROBOT, SIMULATOR, capabilityProbes, createRobotClients, transportProbes } from "./index.mjs";

function kitOptions(mode, env) {
  const { log, ...bindingOptions } = createRobotClients({ logFile: env.ROBOT_COMMAND_LOG });
  return createOmegaRos2RoboticsProviderConformanceKitOptions({
    ...ROBOT, bindingOptions, ...transportProbes(bindingOptions), ...capabilityProbes(bindingOptions), ...mode
  });
}

export default function readOnly({ env }) {
  return kitOptions(READ_ONLY, env);
}

export function simulator({ env }) {
  return kitOptions(SIMULATOR, env);
}
```

Each `smoke` list (`sensorProbeIds`, `serviceProbeIds`, `actionProbeIds`, `emergencyStopProbeIds`) is an
allowlist of probe ids, and an empty list runs none. A sensor or service list left out runs every probe of
that kind. An action or emergency-stop list left out runs none, unless `motion` is true, which runs every
one; an id you list runs without `motion`. The default still calls every service, and service calls can
have side effects too; list only safe ones with `serviceProbeIds`.

Gates to expect:

- A skipped smoke kind reports its gate as `skipped`, which makes the whole report at best `warning`,
  and `unverified` when a declared flag or protocol has no evidence (next item). A kit result is `ready`
  only when the report `passed`, so a read-only run is never ready.
- Each capability flag and protocol the descriptor declares gets a `capability_probe:<name>` or
  `protocol_probe:<name>` gate, which needs a probe in `capabilityProbes` or `protocolProbes`. Without
  one the gate is `unverified`, and so is the report; its release evidence scores 0, as a failed one
  does. `smoke: false` runs no probe, and a motion flag's probe runs only with `motion: true`.
- The smoke step is not evidence for any flag, `sensorStream`, `serviceCall`, `actionGoal`,
  `actuatorCommand` and `emergencyStop` included: it passes any call that returns, and a probe judges
  the answer, such as `accepted: true` from a goal. Only `proofReceipt` has a fallback, the kit's
  conversion of the report to a receipt, which checks the kit rather than the robot.
- An action or emergency-stop list you pass that runs nothing, such as `[]`, fails the matching smoke gate
  when `requiredActionProbes` or `requiredEmergencyStopProbes` is above 0, and the report is `failed`.
  Set those minimums to 0 when you empty the lists by name. The ROS2 kit sets all four
  `required*Probes` to 1 by default, so cookbook 68's read-only mode lowers the two motion ones to 0.

The `omega-robotics-provider-kit` CLI runs whatever options the kit module exports, so set `smoke` in
the module.

The `smoke` option and its lists are documented in the JSDoc on `OmegaRoboticsAdapterConformanceOptions`
and `OmegaRoboticsAdapterSmokeOptions` in `src/index.ts`.
