# Three replicas on a real Kubernetes cluster, and the pod kills that move their tenants

`kubectl apply -f examples/multinode/deploy/k8s/` brings up one Postgres and a **Deployment with
`replicas: 3`** of the Omega multi-node reference node. Each replica owns a *disjoint* set of
tenants. A request that lands on the wrong replica is refused with a `409` that **names the true
owner**. A replica that dies loses its tenants after the TTL, and is **refused by the store** if it
comes back thinking it still owns them.

Executed 2026-08-23 on a `kind` cluster: **59/59 assertions**, run `4c80e8d4`, from `kind create
cluster` to `kind delete cluster`, exit 0. (An earlier run the same day passed 47/47 before the
Helm leg grew its template-validation, pod-kill, upgrade and uninstall assertions.)

> ## This is a reference node. It is NOT the hosted product's os-daemon.
>
> What runs in these pods is `examples/multinode/node.mjs`: a small HTTP server whose only "work" is
> appending to a tenant's fenced journal. It exists to make the ownership plane
> (`@omega/core`'s `harness-os/tenant-lease`) runnable and falsifiable, not to serve agents.
>
> How the hosted daemon relates to this plane:
>
> - The hosted daemon consumes the plane. It resolves the whole `OMEGA_TENANT_LEASE*` set,
>   default-off and byte-identical when unset.
> - Its Helm chart admits `replicaCount > 1` behind a named precondition set and fails the render
>   listing whichever precondition is missing.
> - Only the render above 1 replica has been proven. No multi-replica daemon has been run on a real
>   cluster, and the daemon does not yet emit the `409 lease_held` refusal the routing half of this
>   plane is built to read.

| File | What it is |
| --- | --- |
| `00-namespace.yaml` | One namespace, so `kubectl delete namespace omega-multinode` is a complete teardown. |
| `10-postgres.yaml` | The single shared lease store: Secret + headless Service + StatefulSet with a PVC. |
| `20-lease-schema-job.yaml` | One-shot schema migration, run **before** any replica starts. |
| `30-node-deployment.yaml` | `replicas: 3`, `OMEGA_NODE_ID` from the downward API, headless + ClusterIP Services. |
| `40-proof-client.yaml` | The client the proof makes its requests from. Evidence, not deployment. |
| `prove-kind-failover.mjs` | Creates its own kind cluster, asserts everything below, tears it down. |
| `../helm/omega-multinode-node/` | The same workload as a chart that **allows `replicaCount > 1`**. |

## Reproduce

```sh
node examples/multinode/deploy/k8s/prove-kind-failover.mjs
```

Needs `docker`, `kind`, `kubectl` and `helm`. Roughly 15 minutes on a warm image cache. It builds
the image, creates a cluster named `omega-multinode-<runid>`, side-loads the image, applies these
manifests, asserts, then puts the Helm chart through lint / template / server-side dry-run /
install / pod-kill failover / upgrade-to-five / uninstall in a second namespace, then deletes
**only** the cluster it created and exits non-zero on any failure. `--keep-up` leaves the cluster running,
`--skip-helm` skips the chart leg.

To drive it by hand instead:

```sh
CLUSTER=omega-multinode-manual
KUBECONFIG_FILE=/tmp/$CLUSTER.kubeconfig       # never the caller's ~/.kube/config

docker build -f examples/multinode/deploy/Dockerfile -t omega-multinode-node:k8s .
kind create cluster --name $CLUSTER --kubeconfig $KUBECONFIG_FILE
kind load docker-image omega-multinode-node:k8s --name $CLUSTER

export KUBECONFIG=$KUBECONFIG_FILE
kubectl --context kind-$CLUSTER apply -f examples/multinode/deploy/k8s/
kubectl --context kind-$CLUSTER -n omega-multinode rollout status deploy/omega-node

# who owns what (from the proof client, aimed at ONE replica's pod IP)
kubectl --context kind-$CLUSTER -n omega-multinode get pods -o wide
IP=$(kubectl --context kind-$CLUSTER -n omega-multinode get pod <a-node-pod> -o jsonpath='{.status.podIP}')
kubectl --context kind-$CLUSTER -n omega-multinode exec omega-proof-client -- \
  node -e "fetch('http://$IP:8080/owned').then(r=>r.text()).then(console.log)"

# teardown
kind delete cluster --name $CLUSTER --kubeconfig $KUBECONFIG_FILE
```

### Two things this script does to the host, stated plainly

1. **It never touches your kubeconfig.** `kind create cluster --kubeconfig <scratch file>`, and
   every `kubectl`/`helm` call carries `--kubeconfig` and `--context`. `kubectl config use-context`
   is never called, and `assertContextIsOurs()` refuses to run a command whose context is not the
   kind cluster the run created. This matters more than it sounds: the host this was developed on
   had a **production GKE cluster as its current context**, and a single bare `kubectl delete pod`
   would have aimed there. Assertion `z4` re-reads the caller's default context after teardown and
   asserts it is unchanged.
2. **It raises one host sysctl, and says so.** `kind` on a host already running many containers
   hits `fs.inotify.max_user_instances` (default **128**, shared by every container on the shared
   kernel). kube-proxy then dies with `failed complete: too many open files`, taking CoreDNS and the
   storage provisioner with it — measured here, with 29 unrelated containers running. The script
   raises it to 1024 in a throwaway `--rm` container. That is strictly **additive**: it increases a
   quota those containers are already competing for and cannot break any of them. If the limit is
   already ≥ 512 it changes nothing.

## What the executed run establishes

Every line below is an assertion made **from a pod inside the cluster**, aimed at **one replica's
pod IP** — because ownership refusals are only visible if you can address a specific replica, and a
load-balanced Service cannot.

| | |
| --- | --- |
| `i1` | Three replica pods `Running` and `Ready`: `omega-node-59dcf547bd-7tlx9` / `-p9bpm` / `-zh27f`, on pod IPs `10.244.0.10` / `.12` / `.13`. |
| `i2` | Every replica's `OMEGA_NODE_ID` is **distinct and equal to its pod name**. Not a convention the operator has to keep — see `i3`. |
| `i3` | Read back from the **API server's own copy of the PodSpec**: `{"name":"OMEGA_NODE_ID","valueFrom":{"fieldRef":{"apiVersion":"v1","fieldPath":"metadata.name"}}}`, with no literal `value`. Two pods cannot share an ownerId because two pods cannot share a name. |
| `i4` | All three are **pid 1** of their container (so `SIGTERM` reaches the node directly) and report `postgres via psql(psql)` — one control plane, reached from each pod's **own network namespace**. |
| `i6` | The one-shot schema Job logged `OMEGA_LEASE_SCHEMA_READY {"tables":2}`, and **zero of three replicas** logged the in-process DDL retry. The race the docker lane found is *unreachable* here, not merely survived. |
| `t1` `t2` | Six tenants placed round-robin land 2/2/2: `["acme","umbrella"] / ["globex","hooli"] / ["initech","soylent"]` — **pairwise disjoint, covering exactly the six**. |
| `t3` | The **store's** verdict agrees, read from a single witness pod for all six tenants. Ownership is not any node's opinion. |
| `r1` `r2` `r3` | A write to a non-owner returns `409 {"error":"lease_held","currentOwnerId":"omega-node-...-7tlx9","currentToken":1}`. Following that name writes successfully. A *third* replica gives the same answer. |
| `r4` | Nine writes for one tenant pushed through the **round-robin ClusterIP Service**: exactly **one pod ever wrote**; every other response was a `409` naming it. A Service is not a router — but the refusal is routable. |
| `k1`–`k3` | `kubectl delete pod --force --grace-period=0` → pod gone in 89 ms, and the survivor is admitted **162 ms later, on its first attempt**, against a lease with ≥ 4 000 ms left. **The lease was released, not expired: this flag is not a crash.** See below. |
| `k4` | **No double-write.** The journal is linear, tokens never decrease, and the deleted pod has no entry after the takeover: `[7tlx9/1 ×6, p9bpm/2:force-delete-takeover]`. |
| `k5` `k6` | A third pod agrees on owner and token. The Deployment restores three replicas in 2 082 ms, and the replacement is `-qtmq9` — a **new pod name, therefore a new node id**. |
| `x1` | `kubectl exec -- kill -KILL 1` **does nothing**: exit 0, same uid, restart count `0 -> 0`. The kernel discards it (`pid_namespaces(7)`). Measured, then worked around. |
| `x2` | `docker exec <k8s-node> kill -9 <host pid of the container>` → **210 ms later the survivor is still refused** `409 lease_held`. A TTL is not a heartbeat; nothing is stolen early. |
| `x3` | **5 306 ms** after the crash (TTL 6 000 ms) the survivor takes `acme` over and writes under token **3**, up from **2**. |
| `x4` `x5` | The container died `exit 137 / Error` and restarted **in place** — same pod, restart count `0 -> 1` — and its final log contains **no `OMEGA_NODE_STOPPED` line**. A crash announces nothing. |
| `x6` | The restarted node resumed its claims ledger from its own `emptyDir` as `unverifiedClaims=["acme","globex","hooli","umbrella"]` with `owned=[]`. Claimed is not owned. |
| `x7` | Its late write: `409 {"error":"fenced_out","staleToken":2,"currentOwnerId":"omega-node-...-qtmq9","currentToken":3}`. Refused **by the store**, atomically with the append — not by the node's opinion of itself. |
| `x8` | The journal holds `.../p9bpm/2:re-placed, qtmq9/3:takeover-write-...` — the takeover is there and **the late write is not**. |
| `x9` | The crashed node's *other* tenant, which nobody took, resumes: `200 {"resumed":true,"reacquiredToken":2}`. Being fenced is a verdict on the facts, not a penalty for having crashed. |
| `g1`–`g3` | A graceful `kubectl delete pod` → the pod's own log says `OMEGA_NODE_STOPPED {"signal":"SIGTERM","releasedInMs":49}`, and the successor takes the tenant **on its first attempt, 77 ms later**. Total ~862 ms against a 6 000 ms TTL: a rolling deploy hands over, it does not stall. |
| `s1` `s2` | `kubectl scale --replicas=5` → five Ready replicas in 2 114 ms, **five distinct node ids, each equal to its pod name**. The downward API scales with the Deployment at no extra cost. |
| `s3`–`s5` | Five new tenants, one per replica: `/owned` stays pairwise disjoint, **both brand-new pods own and serve tenants**, and all five replicas own at least one. |
| `s6` | Scaling out moved **zero** already-owned tenants. This is a shard set widening, not a rebalance — there is no placement policy, and `s6` is what makes that visible instead of implied. |
| `h1` `h2` | `helm lint` clean; `--set replicaCount=0` is **refused** by the chart's guard. |
| `h3` `h4` | `helm template --set replicaCount=3` renders a Deployment with `replicas: 3` and the downward-API `OMEGA_NODE_ID` -- and all **7 rendered objects are accepted by the real API server** (`kubectl apply --dry-run=server`, nothing persisted), run *before* the install because the schema Job's spec is immutable once persisted. |
| `h5`--`h7` | `helm install --set replicaCount=3 --wait` succeeds into a second namespace; its three pods carry three distinct downward-API ids and own disjoint tenants against their own control plane. |
| `h8`--`h11` | **Pod-kill failover on the helm release**: the owner of `chart-one` (asserted to be a helm pod, not a neighbour) is force-deleted -> a surviving helm pod takes the tenant **122 ms** later under token 2 (released -- the same finding as leg `k`); the journal is linear with **no entry from the killed pod after the takeover**; the chart's Deployment restores three replicas in 2 090 ms under a new pod name. |
| `h12` `h13` | `helm upgrade --set replicaCount=5 --wait` -> `REVISION: 2`, **five** Ready pods, five distinct downward-API ids. Only the replica count changed, so the rollout added two pods and replaced none. |
| `h14` `h15` | The **two pods the upgrade added own and serve new tenants** (`chart-scale-1/2`), the five `/owned` sets stay pairwise disjoint, and **zero pre-existing helm tenants moved** -- ownership is sticky through a `helm upgrade`. |
| `h16` `h17` | `helm uninstall` removes the release: absent from `helm list`, pods drained in 2 098 ms, **zero** labelled workloads/services/jobs/configmaps/secrets remain. The **only survivor is the Postgres PVC** (`pgdata-...-postgres-0`) -- kept by Kubernetes design so an uninstall cannot destroy the token counter -- and the namespace is then deleted. |
| `z1`–`z4` | Teardown removed **only** this run's cluster (`omega-alpha-rc` still listed), sent no `docker` command naming a container that was running before it started (`z2`; that recorded run also had 29 running before and after), left no container carrying the run label, and the caller's default kubectl context is still the production GKE one it started as. |

## The three kills are three different events, and only measurement separates them

This is the finding the Kubernetes lane produced, and it changed how the proof is written.

### `kubectl delete pod --force --grace-period=0` is **not** a crash

The obvious way to simulate a node loss is a force delete. It isn't one. `--force
--grace-period=0` removes the pod object from the **API server**; it does not stop the kubelet from
stopping the container the ordinary way. The node caught `SIGTERM`, ran its shutdown handler,
**released every lease**, and the successor took the tenant over in **162 ms** — against a
6 000 ms TTL that had at least 4 000 ms left to run.

The proof does not assume either way. It measures the interval and classifies it:

- takeover well inside `TTL − renewInterval` ⇒ the lease was **released** (the container got
  SIGTERM);
- takeover at ~TTL, having been **refused** first ⇒ the lease **expired** (a real crash).

Assertion `k3` reports which happened. On this cluster it is consistently the first. Note that the
safety property holds either way — `k4` shows the journal is linear and the deleted pod has no entry
after the takeover — but the *TTL path* is simply not what this command exercises.

### `kubectl exec -- kill -KILL 1` does nothing at all

The next idea is to kill the process from inside its own container. That is also not a crash: the
command exits 0, the uid matches (both are `node`, uid 1000), and the restart count does not move.
The kernel **discards** signals sent to the init process of a PID namespace by a member of that
namespace unless init has installed a handler, and `SIGKILL` cannot be handled
(`pid_namespaces(7)`). **You cannot crash a container from inside it.** Assertion `x1` measures this
rather than asserting it.

### SIGKILL from outside the PID namespace is a crash

So the crash leg looks up the container's **host-side pid** through `crictl` on the Kubernetes node
and sends `SIGKILL` from there. That is what an OOM kill, a segfault or a power loss looks like to
the cluster: `exit 137`, nothing announced, and the tenant moves only when the lease expires.

Because only the *container* died, the kubelet restarts it **in place** — same pod name, therefore
the **same `OMEGA_NODE_ID`**, and the same `emptyDir`, therefore the same claims ledger. That is the
only shape in which a node can come back still believing it owns something that has since moved, and
therefore the only shape in which the fenced-out refusal is reachable under a Deployment. `x7` is
that refusal, issued by the store, atomically with the write.

## What is deliberately in these manifests, and why

**`OMEGA_NODE_ID` comes from `fieldRef: metadata.name`.** Two live nodes sharing an ownerId is the
one failure this plane cannot defend against: the store would consider them the same owner and hand
both the same authority under the same fencing token. The docker lane had to spell out three
separately-named services to give three replicas three identities. A Deployment cannot do that —
every replica is stamped from one PodSpec — so the identity has to come from something Kubernetes
guarantees is unique. `metadata.name` is exactly that, at *any* replica count. This is what makes
`kubectl scale --replicas=5` safe by construction rather than by convention, and `s2` is the
evidence: five pods, five distinct ids, each equal to its pod name.

**A one-shot schema Job, not the app's retry.** `CREATE TABLE IF NOT EXISTS` is not
concurrency-safe in Postgres — it checks the catalog and *then* creates — and three replicas
starting at the same instant against an empty database means one comes up and the others exit 1.
That defect was found by the docker lane, and `examples/multinode/deploy/README.md` says the real fix is a
migration before any replica starts. This is that migration: a Job that runs the **store's own
`setup()`** (so the schema cannot drift from the code that reads it), plus an initContainer in every
replica that blocks until the tables exist. The in-process retry in `examples/multinode/node.mjs` is
still there as a backstop, and `i6` asserts that **no replica ever needed it** — the race is
unreachable here, not merely survivable.

**One shared Postgres on a PVC; per-pod `emptyDir` for node state.** Ownership is shared; durable
state is not. The lease store gets a PVC because the *durability of the token counter* is a
correctness property: if it restarted from 1, a stale writer's token would compare equal to a fresh
owner's. Node state is an `emptyDir` because under a Deployment a replacement pod is a **different
node id** and must not inherit another identity's claims ledger — `node.mjs` refuses a ledger
written by a different ownerId, and an `emptyDir` means it never sees one.

**A headless Service *and* a ClusterIP Service.** The headless one is for addressing a specific
replica. The ClusterIP one is there to be used wrongly, on purpose: `r4` sends nine writes for one
tenant through it and asserts that **exactly one pod ever wrote** and every other response was a
`409` naming that pod. A round-robin Service is not a router; the refusal is what a router would
route on, and **no router ships here**.

**`imagePullPolicy: Never`.** The image is side-loaded with `kind load docker-image`. A typo in the
tag must fail loudly as `ErrImageNeverPull`, not silently reach out to Docker Hub for something that
is not there.

**`fsGroup: 1000`.** The image runs as `USER node` and pre-chowns `/var/lib/omega-node`, but a
volume mounted there *shadows* that directory and takes its ownership from Kubernetes instead.

**A short TTL (6 s).** The TTL is a liveness *guess* — how long you are willing to leave a crashed
replica's tenants unserved. The fencing token is the safety. A 30 s TTL would make the crash leg a
30 s stare at a terminal and prove nothing extra. The chart's default is 30 s, which is a more
sensible production starting point.

**Preferred, not required, pod anti-affinity.** On a single-node kind cluster a hard spread rule
leaves two of three replicas `Pending` forever.

## The Helm chart

`examples/multinode/deploy/helm/omega-multinode-node/` deploys the same workload with a configurable
`replicaCount`, defaulting to **3**. The proof does not merely render it: on the same cluster, in a
second namespace, the chart is **linted, templated and server-side dry-run validated** (`h1`–`h4`),
**installed at `replicaCount=3`** (`h5`–`h7`), subjected to the **same pod-kill failover** the plain
manifests went through (`h8`–`h11`), **upgraded to `replicaCount=5`** with the two new pods taking
new tenants and zero existing tenants moving (`h12`–`h15`), and **uninstalled**, with the removal
audited down to the one PVC Kubernetes deliberately keeps (`h16`–`h17`).

Its guard runs in the **opposite direction** to the hosted product's chart: `replicaCount < 1` is refused, because a
chart whose entire subject is multi-replica ownership should not be able to render zero replicas
silently. It also refuses a configuration with no shared lease store (N replicas with no shared
store are N unrelated servers) and one whose renew interval is not well under its TTL.

**None of that is an argument about the hosted product's chart.** That chart pins `replicaCount: 1` and guards
it because the EE os-daemon holds a single-writer lockfile per state root and does **not** consume
the tenant-lease plane — a second EE replica would be a second writer with no fence between them.
The permission here is a consequence of *this* workload's fencing token, not a policy difference,
and nothing in this chart should be copied into that one.

## What this does NOT demonstrate

- **More than one machine.** One `kind` cluster, one Kubernetes node, all pods on one Docker host.
  The Postgres backend is the multi-host one and the ownership statements would be identical across
  hosts, but **nothing here crossed a physical network.** The manifests are written so a multi-node
  cluster needs no change (the anti-affinity is already there, and the crash leg resolves the pod's
  own `spec.nodeName` before signalling), but that is an untested claim, not a measured one.
- **A cloud provider.** kind is a real Kubernetes API server, scheduler, kubelet and CRI runtime;
  it is not EKS/GKE/AKS, and nothing here says anything about cloud load balancers, real
  PersistentVolumes, or node autoscaling.
- **An in-process database socket.** Each replica reaches Postgres from its own network namespace
  using a `psql` in its own image — but that is still a `psql` child process per query, because
  `TenantLeaseStore` is synchronous by construction and no async Node driver can satisfy it.
- **A router.** The proof implements the redirect-following client itself. Nothing ships one.
- **A tenant → replica placement policy.** Placement is round-robin *from the client*.
  `placement.ts` is in the PRD's "not built" list and is still not built. `s6` makes the consequence
  explicit: scaling out does not move a single already-owned tenant. It widens the shard set; it
  does not rebalance.
- **Scale or throughput.** Three replicas, then five; a handful of tenants; one request at a time.
  Nothing here says anything about request rates, tenant counts, or the per-node `runExclusive` FIFO
  ceiling that the PRD says sharding relieves but does not remove.
- **Mid-run failover.** A taken-over tenant is *re-owned*, not *resumed*: a new owner writes under a
  new token; work does not continue where it stopped. Transparent mid-run migration is explicitly
  out of scope for v1.
- **A production-grade Postgres.** One replica, no backups, no failover, a demo password in a
  Secret. Point `lease.existingSecret` at a managed database for anything real.
- **The EE daemon, in any respect.** See the box at the top.
