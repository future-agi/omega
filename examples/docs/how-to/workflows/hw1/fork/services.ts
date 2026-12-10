// A stand-in for the order system that "Fork a run from a checkpoint" looks orders up in. It counts
// its calls, so the tests can show that a fork does not look the order up again.
let calls = 0;

export const orders = {
  status(orderId: string) {
    calls += 1;
    return { orderId, status: "delayed until 4 October" };
  }
};

export const orderLookups = () => calls;
