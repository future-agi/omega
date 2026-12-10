# =================================================================================================
# The reference multi-node server, as a deployable image.
#
# This packages `examples/multinode/node.mjs` - a small HTTP server over `@omega/core`'s
# `harness-os/tenant-lease` plane - so that N replicas can be run against ONE shared Postgres and
# each replica serves a DISJOINT set of tenants.
#
# THIS IS NOT THE EE os-daemon. It is a reference node for the ownership plane. The EE daemon does
# not consume this plane yet, and its `replicaCount=1` guard is correct as it stands. See
# examples/multinode/deploy/README.md, which says so at length.
#
# ## Two things this image has to get right
#
# 1. `psql` MUST be installed. `TenantLeaseStore` is synchronous by construction, which rules out
#    every async Node Postgres driver, so the store's client is `psql` under `execFileSync`. On a
#    dev host without psql the example borrows one from inside a container
#    (`OMEGA_LEASE_PG_PSQL_DOCKER`); that shim exists precisely so a laptop can run the demo, and
#    it is NOT used here. Here psql is in the image and connects from the node container's own
#    network namespace.
#
# 2. The build context is trimmed by `Dockerfile.dockerignore` next to this file. The repo root is
#    ~7 GB; that file denies everything and re-admits only the two packages that get compiled, the
#    workspace manifests pnpm needs, and the example itself (~28 MB transferred). BuildKit prefers
#    a `<dockerfile>.dockerignore` over the repo-root `.dockerignore` and REPLACES it, so the root
#    file's rules are restated there rather than inherited.
# =================================================================================================

# ---- build ---------------------------------------------------------------------------------
# A real build with declaration emit, not a --noEmit typecheck: in this repo those are different
# things and only the former proves the package can be consumed.
FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

COPY . .

# Every workspace importer's package.json is in the context (source for only two of them), which is
# what --frozen-lockfile needs. The "Failed to create bin" warnings for the 20 unbuilt packages are
# expected and harmless - their dist/ does not exist because their source was never sent.
RUN pnpm install --frozen-lockfile

# "@omega/core..." = core AND its workspace dependencies, so @omega/memory is built first.
RUN pnpm --filter "@omega/core..." build \
 && test -f /app/packages/core/dist/index.js \
 && test -f /app/packages/core/dist/index.d.ts

# ---- runtime -------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime
LABEL omega.multinode.demo="1"
LABEL org.opencontainers.image.title="omega multinode reference node"
LABEL org.opencontainers.image.description="Reference node over harness-os/tenant-lease. NOT the hosted product's OS daemon."

# The synchronous Postgres client. Without this the image can only run the SQLite control plane,
# which is single-host by nature and therefore not what a replica set needs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

# The whole tree, because node.mjs imports `../../packages/core/dist/index.js` by relative path and
# that dist re-exports @omega/memory through pnpm's node_modules symlinks. Copying /app wholesale
# keeps both intact; carving it up would silently break one or the other.
COPY --from=build /app ./
RUN chmod -R a+rX,go-w /app

# The durable state root. Mount a volume here, one PER REPLICA: a node's claims ledger is its own,
# and two nodes sharing a state root would be two nodes sharing an identity's worth of bookkeeping.
# Pre-created and chowned so a named volume mounted here inherits an ownership the `node` user can
# write to.
RUN mkdir -p /var/lib/omega-node && chown -R node:node /var/lib/omega-node
ENV OMEGA_STATE_DIR=/var/lib/omega-node

# A published port DNATs to the container's IP, so a loopback-only listener would refuse every
# request from outside. Overridable, but this is the only sane default INSIDE a container.
ENV OMEGA_BIND_HOST=0.0.0.0
ENV OMEGA_PORT=8080
EXPOSE 8080

USER node

# Fail the BUILD, not the first request, if the barrel does not carry the lease plane.
RUN node -e "import('/app/packages/core/dist/index.js').then((m) => { \
      for (const name of ['createTenantLeasePostgresStore','createTenantLeaseSqliteStore','createTenantLeaseManager','createTenantAdmission','renderSql','parseRows','TenantLeaseError']) { \
        if (m[name] === undefined) { throw new Error('missing export: ' + name); } \
      } \
      console.log('barrel exports the tenant-lease plane'); \
    })"

# /healthz never touches the store, so a healthy replica means "this process is serving", not
# "the control plane is reachable". Those are different facts and conflating them would make a
# database blip look like three dead replicas.
HEALTHCHECK --interval=2s --timeout=3s --start-period=3s --retries=30 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.OMEGA_PORT||'8080')+'/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# exec form, so the node process is PID 1 and receives SIGTERM directly. That matters: SIGTERM is
# what releases every lease before exit, and a shell wrapper swallowing it would turn every
# graceful stop into a TTL wait.
ENTRYPOINT ["node", "/app/examples/multinode/node.mjs"]
