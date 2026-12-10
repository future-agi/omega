import type {
  ChatTaskTreeReceiptRecord,
  TaskTreeReceiptSelector,
} from "./types.js";

export function selectTaskTreeReceipt(
  receipts: readonly ChatTaskTreeReceiptRecord[],
  selector: TaskTreeReceiptSelector,
): ChatTaskTreeReceiptRecord | undefined {
  if (selector.id !== undefined) {
    return receipts.find((receipt) => receipt.id === selector.id);
  }
  if (selector.latest === true) {
    return receipts.at(-1);
  }
  return undefined;
}
