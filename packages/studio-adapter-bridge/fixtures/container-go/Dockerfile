# Fixture only: the cloud proof records both resolved builder/base IDs and the final registry digest.
ARG GO_BUILDER=golang:1.24-bookworm
ARG BASE_IMAGE=debian:bookworm-slim
FROM ${GO_BUILDER} AS build
WORKDIR /src
COPY main.go ./main.go
RUN CGO_ENABLED=0 go build -trimpath -o /out/bridge ./main.go
RUN CGO_ENABLED=0 go build -trimpath -ldflags '-X main.requiresRoot=true' -o /out/root-only ./main.go

FROM ${BASE_IMAGE} AS smoke
COPY --from=build /out/bridge /opt/container-go/bridge
USER 10001:10001
ENTRYPOINT ["/opt/container-go/bridge"]

FROM ${BASE_IMAGE} AS root-only
COPY --from=build /out/root-only /opt/container-go/bridge
USER 0:0
ENTRYPOINT ["/opt/container-go/bridge"]
