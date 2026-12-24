# Build Caddy with the HTTP, compression and telemetry fixes released after 2.11.9.
FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS build
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
WORKDIR /build
RUN go mod init gateway \
 && go get github.com/caddyserver/caddy/v2/cmd/caddy@v2.11.9 \
      github.com/go-chi/chi/v5@v5.5.0 github.com/klauspost/compress@v1.21.0 \
      go.opentelemetry.io/otel/sdk@v1.48.0 go.opentelemetry.io/otel/sdk/log@v1.48.0 \
      golang.org/x/net@v0.65.0 golang.org/x/crypto@v0.62.0 google.golang.org/grpc@v1.86.0 \
 && go build -trimpath -o /caddy github.com/caddyserver/caddy/v2/cmd/caddy

# Tailscale terminates TLS. The gateway only forwards HTTP to the Compose backend.
FROM scratch
COPY --from=build /caddy /caddy
USER 65532:65532
ENTRYPOINT ["/caddy"]
CMD ["run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
