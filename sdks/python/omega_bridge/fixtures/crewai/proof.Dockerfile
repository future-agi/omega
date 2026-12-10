# PROOF ENVIRONMENT only; not a deployed Omega image or generic installer.
# Cloud build has registry egress. Runtime wrapper requires --network none.
FROM python:3.12-slim-bookworm
ENV OTEL_SDK_DISABLED=1 \
    CREWAI_DISABLE_TELEMETRY=1 \
    CREWAI_DISABLE_TRACKING=1 \
    CREWAI_TRACING_ENABLED=false \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/work/home
WORKDIR /opt/proof
COPY proof-constraints.txt /opt/proof/proof-constraints.txt
COPY quickstart /opt/fixture
COPY PROVENANCE.json /opt/PROVENANCE.json
# Build from the unchanged official project, with external version constraints.
RUN python -I -B -m pip install --no-cache-dir \
      --constraint /opt/proof/proof-constraints.txt /opt/fixture pytest==8.3.5
# Each tested commit's real bridge is mounted read-only by run-proof.sh.
RUN mkdir -p /opt/bridge
COPY test_crewai_adapter.py /opt/proof/test_crewai_adapter.py
COPY proof.py /opt/proof/proof.py
RUN chmod -R a+rX /opt/proof /opt/fixture /opt/PROVENANCE.json
ENTRYPOINT ["python", "-I", "-B", "/opt/proof/proof.py", "parent"]
