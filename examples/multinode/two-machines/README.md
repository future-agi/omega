# Multinode on two machines

The reference node, the router and a Postgres lease store run on **two separate VMs**, with only `tcp:7419` open between them.
`PROOF.txt` is the value-free log of the run (statuses, node ids, counts, exit codes; no token or address).

| File | Role |
| --- | --- |
| `role-a.sh` | Host A: Postgres (the lease store) on `tcp:7419`, `node-a` on loopback, the router, and the proof driver |
| `role-b.sh` | Host B: `node-b` on `0.0.0.0:7419` with a bearer token, using A's Postgres across the network; obeys control rows from A (SIGKILL, restart, stop) |
| `client.mjs` | The driver: cross-node join, task dispatch, result return, one node loss and its recovery |
| `common.sh`, `ctl.sh` | Shared helpers and the control-row helper |

## What was run

- Both hosts had no route out (the rig's `host --role mnode --no-egress --peer`, with `tcp:7419` between the two hosts only). Postgres 16 came from a digest-pinned preload, and `node.mjs` and `router.mjs` were bundled into single files.
- Each host first checked that egress to the internet and to the peer on `22`, `7420` and `8080` is refused; both passed. (The GCE metadata address is link-local and outside VPC firewall rules; it answered and is not counted.)
- `node-a` and `node-b` shared one lease store over the network. The nodes use a bearer token (`OMEGA_NODE_TOKEN`) and the lease TTL is 8 s.

## Result

17 checks, 0 failures: both nodes joined one store; 24 tasks went through the router and split 12 / 12 across the two machines with disjoint ownership; a journal written on B was read back through A; a write to the non-owner was refused `409 lease_held` naming the owner (both directions); B was killed with SIGKILL, its tenant was refused at once and taken over by A after the lease ran out under a higher fencing token (7 s), with B's earlier journal entries kept; B restarted, answered again, had its late write for the lost tenant refused (`fenced_out`), and took a new tenant.

## Not covered

- Three or more machines, a network partition (as opposed to a killed node), and TLS between the machines.
- Failover of the Postgres lease store itself: it ran on host A.
- The reference node's work is a journal append, not an agent run.

## Example only

- **Example only: restrict `pg_hba` to the peer address and use a non-superuser role.** The proof's Postgres uses the image's default superuser and its default `pg_hba` (any address with a password), on a network where only the peer can reach tcp:7419.
- **Secrets.** The Postgres password and the node bearer token are two separate secrets, derived under different labels from the pair seed the rig installs (`~/.omega-mnode-token`), written to `0600` files in a `0700` directory and read by file: the password through `POSTGRES_PASSWORD_FILE` and `PGPASSFILE` (never in the DSN, an environment variable or argv), the token from its file into `OMEGA_NODE_TOKEN` (the only way the node reads it). Real deployments should generate each secret independently.
- **TLS.** `node-b` listens on `0.0.0.0` over plain HTTP with a bearer token. Off a closed lab network, put a TLS-terminating proxy in front of it (or serve HTTPS with `--tls-cert/--tls-key`); the token and the request bodies are otherwise sent in the clear.
