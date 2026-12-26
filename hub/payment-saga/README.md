# A payment saga that survives a crash

## What it does

A four-step checkout (reserve stock, charge the card, ship, send a receipt) where every step is journaled under an idempotency key. The demo kills the checkout process with SIGKILL while the carrier call is in flight, plans the recovery from the journal, asks a person to review, and re-drives the checkout: the charge is replayed from the journal, and the card is not charged a second time. A second order whose shipment is rejected is refunded and released, newest step first.

## Run it with no key

```bash
omega hub run payment-saga
```

Without the Omega command line, in this folder:

```bash
npm install
node main.mjs
```

A real child process runs the checkout and is killed halfway. Everything else is real too; only the reviewer agent that writes the brief for the operator is a scripted model.

It prints:

```text
crash: checkout child killed by SIGKILL while the carrier call was in flight
journal after the crash: reserve-stock=succeeded charge-card=succeeded ship-order=started
recovery plan, default stale window: resume (ready)
recovery plan, process known dead: needs_review (blocked), unsafe: ship-order
review requested: request_review applied=true; same plan again: applied=false
reviewer (succeeded): Hold the re-drive until the carrier confirms: ship-order was sent with key dtsk-4f163ba3efadde55d2e36cdf and never ...
re-drive: succeeded; replayed: reserve-stock, charge-card; ran: ship-order, receipt
bank charges for 1042: 1; carrier requests: 2 with 1 idempotency key
receipt: Order 1042: charged $249.00 (ch_1042), tracking trk_1042.
order 1043: failed at ship-order; plan needs_compensation
compensation: refund:ch_1043, release:res_1043; second pass: 0; plan after: terminal
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run payment-saga --live openai:gpt-6-luna
```

The reviewer agent runs on your model and writes its own brief. A live run makes one model call, billed to your account. Anthropic and Vertex AI work the same way with `ANTHROPIC_API_KEY` or `OMEGA_VERTEX_CREDS`.

## How it works

- `checkoutSteps` in `main.mjs` defines the four steps. An `activity` is a side effect whose result is journaled; a `compute` step re-runs and must be pure.
- `crashMidCheckout` starts the checkout in a child process with a carrier that does not answer, then kills the child process.
- `planRecovery` reads the journal: a started step with no result is an unknown, so the plan says `needs_review`.
- `requestReview` turns the plan into one paused review (applying the same plan again adds nothing); `resumeReviews` lets the reviewer agent write the brief.
- `refundRejectedOrder` compensates the succeeded steps newest first.
- Teaching version with more detail: the cookbook recipe 42 in the Omega repository.

## Make it yours

- Replace the warehouse, bank and carrier calls in `checkoutSteps` with your own systems and keep the idempotency key on the outgoing request.
- Change the order of the steps or add one, and give it `rollbackRefs` if it can be undone.

After a change, run the test and record the demo again:

```bash
omega hub check payment-saga --record
```
