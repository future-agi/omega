ARG NODE_IMAGE=node:22.18.0-bookworm-slim
FROM ${NODE_IMAGE}
WORKDIR /opt
# Dependency acquisition occurs ONLY in the image build, not test execution.
RUN npm install --prefix /opt --save-exact --ignore-scripts ai@7.0.173 zod@4.1.12 \
    && npm ls --prefix /opt --all --json > /opt/dependency-inventory.json
# Actual package sources from the selected kit arm, never a fixture runtime.
COPY packages/bridge-runtime-node/src/ /opt/bridge-runtime-node/src/
COPY packages/bridge-runtime-node/fixtures/vercel-ai/ /opt/fixture/
ENV HOME=/tmp/p58-home
USER 1000:1000
WORKDIR /opt/fixture
CMD ["node", "/opt/fixture/p58.test.mjs"]
