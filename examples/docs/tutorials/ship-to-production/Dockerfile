# The support desk service, built from a clean checkout of the repository. From its root:
#   docker build -t support-desk -f examples/docs/tutorials/ship-to-production/Dockerfile .
# The CLI image holds only the deployed CLI, so the service has its own build stage: the packages
# it imports, built, and tsx, which runs server.ts as TypeScript.
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter "./packages/core..." build

FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /app ./
RUN chmod -R a+rX,go-w /app
ENV NODE_ENV=production NODE_NO_WARNINGS=1 HOST=0.0.0.0 PORT=8787
EXPOSE 8787
USER node
HEALTHCHECK --interval=30s --timeout=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/health').then((r) => process.exit(+!r.ok))"]
ENTRYPOINT ["node", "--import", "tsx", "examples/docs/tutorials/ship-to-production/server.ts"]
