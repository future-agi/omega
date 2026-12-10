import { createOmega } from "@omega/core";
import { Charger, charge, payAgentGraph } from "./lib.mjs";
export const workflow = payAgentGraph("pay-agent-app");
export const app = createOmega({ providers: [new Charger()], tools: [charge] });
