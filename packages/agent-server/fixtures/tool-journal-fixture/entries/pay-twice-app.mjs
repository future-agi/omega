import { createOmega } from "@omega/core";
import { Charger, charge, payTwiceGraph } from "./lib.mjs";
export const workflow = payTwiceGraph("pay-twice-app");
export const app = createOmega({ providers: [new Charger()], tools: [charge] });
