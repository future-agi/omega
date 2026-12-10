// @omega/robotics-adapter on its own, for a robot that is not on ROS 2: describe it, bind probes,
// and run the same kit. The ROS 2 provider is this package with ROS 2 defaults.
import {
  createOmegaRoboticsAdapterBinding,
  createOmegaRoboticsAdapterDescriptor,
  createOmegaRoboticsProviderAdapter,
  runOmegaRoboticsAdapterConformance,
  runOmegaRoboticsProviderConformanceKit,
  type OmegaRoboticsAdapterConfig
} from "@omega/robotics-adapter";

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
