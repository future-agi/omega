// OmegaRoboticsTransportDescriptorProjectionInput: the descriptor the conformance checks read.
// createOmegaRoboticsAdapterDescriptor builds one from a config; here it is written by hand, and
// projected into the portable transport binding the capability and modality gates compare.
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

if (process.argv[1] === import.meta.filename) await main();
