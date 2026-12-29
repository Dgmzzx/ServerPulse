FROM rust:1.101-alpine3.25 AS builder

RUN apk add --no-cache build-base

WORKDIR /src

COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY static ./static

RUN cargo build --release --locked

FROM alpine:3.25

RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -S serverpulse \
    && adduser -S -G serverpulse -H -s /sbin/nologin serverpulse

WORKDIR /app

COPY --from=builder /src/target/release/serverpulse /usr/local/bin/serverpulse

USER serverpulse

EXPOSE 3000

ENV PORT=3000 \
    HOST_ROOT=/hostfs \
    BACKUP_LOG_PATH=/host/backup.log \
    SERVICES_FILE=/app/services.json \
    DOCKER_PROXY_URL=http://dockerproxy:2375 \
    RUST_LOG=info,serverpulse=info

ENTRYPOINT ["/usr/local/bin/serverpulse"]
