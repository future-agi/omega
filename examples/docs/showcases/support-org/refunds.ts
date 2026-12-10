// Who may pay a refund. A duplicate charge is refunded by policy, once. Every other refund waits
// for a manager: the request is kept in a permission store on disk, the manager approves it from
// another process, and the approval pays that one refund, once.
import {
  FilePermissionStore,
  PermissionController,
  type ToolApprovalHandler
} from "@omega/core";
import { orderFor, refundsPaid } from "./tools.ts";

/** True while the order has more extra charges of `amount` than refunds of it already paid. */
function isUnpaidDuplicate(orderId: string, charges: readonly number[], amount: number) {
  const extraCharges = charges.filter((charge) => charge === amount).length - 1;
  const refunded = refundsPaid.filter((paid) => paid === `${orderId} ${amount}`).length; // (1)
  return extraCharges > refunded;
}

export function openRefundDesk(storePath: string) {
  const controller = new PermissionController(new FilePermissionStore(storePath)); // (2)

  const approveTool: ToolApprovalHandler = async (request, context) => {
    if (request.toolName !== "issue_refund") {
      return controller.resolveToolApproval(request, context);
    }
    const { orderId, amount } = request.arguments as { orderId: string; amount: number };
    const charges = orderFor(orderId, context.userId)?.charges ?? [];
    if (isUnpaidDuplicate(orderId, charges, amount)) {
      return { approved: true, reason: "A duplicate charge.", reviewerId: "refund-policy" }; // (3)
    }
    const metadata = { orderId, amount }; // (4)
    const decision = await controller.resolveToolApproval(request, context, { metadata }); // (5)
    const meta = decision.metadata ?? {};
    if (!decision.approved) {
      const reason = `A manager must approve this refund. It is queued as ${String(meta.permissionRequestId)}.`;
      return { ...decision, reason }; // (6)
    }
    await controller.revokeGrant(String(meta.permissionGrantId), "Spent on one refund."); // (7)
    return decision;
  };

  const pending = () => controller.store.listRequests({ status: "pending" });
  const approve = (requestId: string, reviewerId: string, reason: string) =>
    controller.approve(requestId, { reviewerId, reason });

  return { approveTool, pending, approve };
}

export type RefundDesk = ReturnType<typeof openRefundDesk>;
