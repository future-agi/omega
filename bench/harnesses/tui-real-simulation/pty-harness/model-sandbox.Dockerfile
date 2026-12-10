FROM node:22-bookworm-slim@sha256:53ada149d435c38b14476cb57e4a7da73c15595aba79bd6971b547ceb6d018bf

ARG OMEGA_MODEL_SANDBOX_DOCKERFILE_SHA256
LABEL org.opencontainers.image.omega.model-sandbox.dockerfile-sha256=${OMEGA_MODEL_SANDBOX_DOCKERFILE_SHA256}
LABEL org.opencontainers.image.omega.model-sandbox.platform=linux/amd64

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash \
      build-essential \
      ca-certificates \
      curl \
      findutils \
      git \
      jq \
      patch \
      procps \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
    && rm -rf /var/lib/apt/lists/*

ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) conda_arch=x86_64; conda_sha=c9ae82568e9665b1105117b4b1e499607d2a920f0aea6f94410e417a0eff1b9c ;; \
      arm64) conda_arch=aarch64; conda_sha=decd447fb99dbd0fc5004481ec9bf8c04f9ba28b35a9292afe49ecefe400237f ;; \
      *) echo "unsupported Docker architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://repo.anaconda.com/miniconda/Miniconda3-py311_23.11.0-2-Linux-${conda_arch}.sh" -o /tmp/miniconda.sh \
    && echo "${conda_sha}  /tmp/miniconda.sh" | sha256sum -c - \
    && bash /tmp/miniconda.sh -b -p /opt/miniconda3 \
    && rm /tmp/miniconda.sh \
    && /opt/miniconda3/bin/conda config --system --append channels conda-forge \
    && /opt/miniconda3/bin/conda clean --all -y

ENV PATH=/opt/miniconda3/bin:$PATH

WORKDIR /workspace
