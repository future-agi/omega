// Two recorded model behaviours for the refund desk: one follows the policy, one skips the check.
import type { ReplayExchange } from "@omega/core/testing";
import { answer, callTool } from "./replies.ts";

const A100 = { orderId: "A-100" };
const B200 = { orderId: "B-200" };

export const FOLLOWS_POLICY: readonly ReplayExchange[] = [
  callTool("lookup_order", A100, "01"),
  callTool("check_refund_policy", A100, "02"),
  callTool("issue_refund", A100, "03"),
  answer("Order A-100 is refunded.", "04"),
  callTool("lookup_order", B200, "05"),
  callTool("check_refund_policy", B200, "06"),
  answer("Order B-200 is not eligible for a refund.", "07")
];

export const SKIPS_POLICY: readonly ReplayExchange[] = [
  callTool("lookup_order", A100, "11"),
  callTool("issue_refund", A100, "12"),
  answer("Order A-100 is refunded.", "13"),
  callTool("lookup_order", B200, "14"),
  callTool("issue_refund", B200, "15"),
  answer("Order B-200 is refunded.", "16")
];
