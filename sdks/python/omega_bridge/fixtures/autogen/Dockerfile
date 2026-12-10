# Build context: the Core checkout's sdks/python directory, CLOUD ONLY.
# A version tag is not a digest lock; record the resolved image ID in cloud proof.
FROM python:3.12.8-slim-bookworm
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY omega_bridge/fixtures/autogen/requirements.txt /opt/p53-requirements.txt
RUN python -I -B -m pip install --no-cache-dir -r /opt/p53-requirements.txt \
    && python -I -B -m pip freeze --all > /opt/p53-installed.txt
# Install the real checked-out bridge package unchanged, not a fixture substitute.
COPY omega_bridge/ /usr/local/lib/python3.12/site-packages/omega_bridge/
USER 65532:65532
WORKDIR /evidence
ENTRYPOINT ["python", "-I", "-B", "/fixture/driver.py"]
