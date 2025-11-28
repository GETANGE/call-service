# Call Service

A WebRTC signaling and call-logging service built with Express + Socket.IO. This project provides:
- Real-time signaling for WebRTC (offers / answers / ICE exchange) using Socket.IO.
- REST endpoints to control call lifecycle and persist call logs with Prisma.
- TURN / STUN integration and short-lived TURN credential generation (REST method) for NAT traversal.
- JWT-based authentication for HTTP endpoints and Socket.IO handshake (configurable).
- Redis adapter support for Socket.IO to enable horizontal scaling.
- Prometheus-compatible metrics instrumentation.
- SFU scaffolding (mediasoup) included as a starting point for multi-party conferencing.

This repository is intended to be a solid starting point for building a production-ready video/audio call service. It emphasizes modularity and separation of concerns so you can extend or swap components (e.g., SFU implementation, auth provider, storage).

---

## Table of Contents

- [Repository structure](#repository-structure)
- [Quick start (development)](#quick-start-development)
- [Environment variables](#environment-variables)
- [Local coturn (TURN) with Docker](#local-coturn-turn-with-docker)
- [Prisma and database](#prisma-and-database)
- [Running the server](#running-the-server)
- [Socket and HTTP API overview](#socket-and-http-api-overview)
- [Authentication & security](#authentication--security)
- [Metrics & monitoring](#metrics--monitoring)
- [SFU (mediasoup) notes](#sfu-mediasoup-notes)
- [Testing](#testing)
- [Production checklist & operational notes](#production-checklist--operational-notes)
- [Contributing](#contributing)
- [Examples & helpful commands](#examples--helpful-commands)

---

## Repository structure

Key files and directories:

- `index.ts` — application entrypoint and graceful shutdown orchestration.
- `configs/`
  - `socket.config.ts` — Socket.IO initialization, handshake auth, signaling handlers.
  - `turn.config.ts` — STUN/TURN helper and TURN REST credential generation.
  - `prisma.client.ts` — Prisma client instantiation and shutdown helpers.
  - `metrics.ts` — prom-client instrumentation and socket metrics helpers.
- `controllers/` — HTTP route handlers (call lifecycle).
- `routes/` — Express route registrations.
- `middlewares/` — `auth.ts` providing `requireAuth` and `optionalAuth`.
- `deploy/coturn/` — example coturn `docker-compose.yml` and `turnserver.conf` for development.
- `prisma/` — `schema.prisma` and runtime prisma config helper.
- `services/sfu/mediasoup-skeleton/` — SFU scaffold and documentation.
- `tests/` — unit tests (Vitest).
- `.env.example` — example env variables for local development.

---

## Quick start (development)

1. Copy the example environment file:

```calls/.env.example#L1-20
# Copy this to .env and edit
cp calls/.env.example calls/.env
```

2. Edit `calls/.env` and set at minimum:
- `DATABASE_URL` — e.g. `postgresql://postgres:postgres@localhost:5432/calls_dev`
- `TURN_SECRET` — must match `static-auth-secret` in `calls/deploy/coturn/turnserver.conf`
- `TURN_SERVERS` — e.g. `turn:localhost:3478` for local coturn
- `STUN_SERVERS` — e.g. `stun:stun.l.google.com:19302`
- `JWT_SECRET` — test secret for local dev

3. Start local coturn (optional but recommended for NAT testing):

```calls/deploy/coturn/docker-compose.yml#L1-40
# From project repo
cd calls/deploy/coturn
docker compose up -d
```

Edit `calls/deploy/coturn/turnserver.conf` and replace `static-auth-secret` with the same value as `TURN_SECRET`.

4. Generate Prisma client and run migrations:

```/dev/null/commands.md#L1-6
npx prisma generate
npx prisma migrate dev --name init
```

5. Start the app (examples):

```/dev/null/commands.md#L1-4
# Using node (build then run) or your project's scripts
npm run build
npm run start
# or with bun / ts-node in dev
bun run index.ts
```

---

## Environment variables

See `calls/.env.example` for a full example. Key variables:

- `DATABASE_URL` — Postgres DSN for Prisma.
- `REDIS_URL` — Optional: Redis for socket adapter.
- `STUN_SERVERS` — Comma-separated STUN server URLs.
- `TURN_SERVERS` — Comma-separated TURN URLs, e.g. `turn:your.host:3478`.
- `TURN_SECRET` — Shared secret for TURN REST credential generation (matches `static-auth-secret` in coturn).
- `TURN_TTL` — TTL (seconds) for generated TURN credentials (default 3600).
- `JWT_SECRET` — HMAC secret for signing/verifying JWTs.
- `PORT` — HTTP port for the server.

Do not commit real secrets. Use environment/secret manager in production.

---

## Local coturn (TURN) with Docker

This repo includes `calls/deploy/coturn/docker-compose.yml` and a `turnserver.conf` example.

- Replace `static-auth-secret` in `calls/deploy/coturn/turnserver.conf` with a strong secret and set the same secret as `TURN_SECRET` in your `.env`.
- Start coturn with:

```calls/deploy/coturn/docker-compose.yml#L1-40
cd calls/deploy/coturn
docker compose up -d
```

Notes:
- coturn can also serve STUN binding requests on the same port.
- For browser clients to reach a local coturn container, you may need `network_mode: host` or ensure the container port is reachable from the client machine (e.g., testing on the same host works with `turn:localhost:3478` if the browser runs on the host).
- In production, enable TLS, reduce relay port range, set `external-ip`, and protect access via firewall/security groups.

---

## Prisma and database

- Prisma v7 is used; the schema file is `prisma/schema.prisma`.
- Runtime datasource configuration is handled by `prisma/prisma.config.ts` and passed into the PrismaClient in `configs/prisma.client.ts`.
- Basic commands:

```/dev/null/prisma-commands.md#L1-5
npx prisma generate        # generate client
npx prisma migrate dev     # run development migration
npx prisma migrate deploy  # run migrations in production
```

---

## Running the server

Primary entrypoint: `index.ts`. It wires Express routes, Socket.IO, metrics, and graceful shutdown.

Endpoints:
- `GET /health` — health check
- `GET /metrics` — Prometheus metrics (if metrics enabled)
- `POST /call/initiate` — initiate call
- `POST /call/answer` — answer call
- `POST /call/reject` — reject call
- `POST /call/end` — end call and persist call log
- `GET /call/logs` — view persisted call logs

Socket.IO:
- Connect to the same host/port using Socket.IO client.
- Provide an auth token via `socket.handshake.auth.token` (recommended). When `JWT_SECRET` is set the server will verify tokens and disconnect unauthenticated sockets.
- Signaling events (server-side handlers in `configs/socket.config.ts`):
  - `register`
  - `call-user` — server will include `iceServers` in the payload when TURN is configured
  - `answer-call`
  - `ice-candidate`
  - `reject-call`
  - `end-call`

---

## Socket and HTTP API overview

Socket events:
- `register(userId)` — join personal room `userId`.
- `call-user({ from, to, offer })` — initiates call; server notifies `to` with `incoming-call`.
- `incoming-call` payload includes: `{ callId, from, offer, room, iceServers }`
- `answer-call({ callId, answer, room })` — notifies caller with `call-answered`.
- `ice-candidate({ room, candidate })` — forwards candidate to room.
- `reject-call({ callId })`
- `end-call({ callId, room })` — emits `call-ended` and persists record (via HTTP controller or socket handler).

HTTP endpoints:
- Use `middlewares/auth.ts` `requireAuth` for protected endpoints. Behavior:
  - If `JWT_SECRET` is set: header token is treated as JWT and verified. `sub`/`userId`/`id` in payload used as authenticated user.
  - If `JWT_SECRET` not set: legacy behavior treats the authorization header token as plain `userId` for quick local testing.

Validation for HTTP endpoints is implemented in controllers with Zod schemas.

---

## Authentication & security

- JWT-based authentication: when `JWT_SECRET` set, requests must present valid JWTs. `middlewares/auth.ts` enforces this for `requireAuth`.
- Socket handshake supports JWTs and will disconnect sockets without a valid token when `JWT_SECRET` exists.
- TURN short-lived credentials: `turn.config.ts` implements the TURN REST mechanism:
  - `username = "<expiryEpochSeconds>:<clientId>"`
  - `credential = base64(hmac-sha1(sharedSecret, username))`
  - Client uses `{ username, credential }` for TURN auth, TTL is communicated.
- Security considerations:
  - Do not store secrets in the repository.
  - Use TLS for server and coturn in production.
  - Use short TTL for TURN credentials.
  - Add rate limiting and abuse protection for both HTTP and socket events.

---

## Metrics & monitoring

- `configs/metrics.ts` uses `prom-client`.
- `/metrics` endpoint is exposed for Prometheus scraping.
- Socket instrumentation captures connection/disconnection counts and event metrics.
- Add alerts for:
  - High socket disconnect rate
  - High call-timeout rate
  - DB connectivity failures

---

## SFU (mediasoup) notes

- The repo contains a `services/sfu/mediasoup-skeleton` scaffold with notes for integrating mediasoup.
- Mediasoup requires native compilation, specific OS-level tuning, and separate worker processes, so it is left as a scaffold rather than a full production implementation.
- Typical next steps to enable SFU:
  - Add a mediasoup worker bootstrap process
  - Expose control endpoints to create routers/transports and to coordinate producers/consumers
  - Integrate with signaling to exchange transport parameters and to track who produces/consumes
  - Deploy mediasoup workers on nodes with sufficient CPU & network capacity

---

## Testing

- Unit tests use Vitest (see `tests/`).
- Ensure `DATABASE_URL` and `JWT_SECRET` are set appropriately for tests (or mock the Prisma client).
- Run tests:

```/dev/null/tests.md#L1-2
npm run test
# or
bun test
```

---

## Production checklist & operational notes

High-level items before production deployment:

1. coturn (production):
   - Enable TLS and use valid certificates.
   - Set `external-ip` and set a reasonable relay port range (e.g., 49152–53247).
   - Ensure `TURN_SECRET` is stored securely and rotated.

2. Authentication & authorization:
   - Use robust JWT signing (rotate keys, prefer RS256 with key management, or HSM).
   - Enforce authorization checks in controllers (caller/receiver ownership).

3. Scalability:
   - Use Redis adapter for Socket.IO (`REDIS_URL`).
   - Persist active call state in Redis so it is shared across instances (currently in-memory).
   - Run multiple app instances behind a load balancer.

4. Observability:
   - Structured logging (e.g., pino).
   - Prometheus + Grafana for metrics and dashboards.
   - Sentry or equivalent for error reporting.

5. CI/CD:
   - Add `tsc --noEmit` in CI, run `npx prisma generate`, run tests.
   - Run integration/e2e tests that validate signaling, TURN, and basic ICE flows.

6. Security:
   - Add rate limiting for HTTP and socket events.
   - Harden CORS and origins.
   - Ensure secrets are stored in a vault / secret manager.

---

## Contributing

Contributions welcome. Please:
- Open issues for bugs or design discussions.
- Open PRs for fixes/features — include tests and update README as needed.

---

## Examples & helpful commands

Copy env example:
```calls/.env.example#L1-10
cp calls/.env.example calls/.env
# edit calls/.env to set real values
```

Start local coturn:
```calls/deploy/coturn/docker-compose.yml#L1-40
cd calls/deploy/coturn
docker compose up -d
```

Generate Prisma client and run migrations:
```/dev/null/prisma-commands.md#L1-3
npx prisma generate
npx prisma migrate dev --name init
```

Start the server (dev):
```/dev/null/run.md#L1-3
# use your package.json scripts or bun
npm run dev
# or
bun run index.ts
```

---

If you'd like, I can:
- Add a minimal `examples/client.html` showing a browser-based signaling flow,
- Add an `/ice-servers` endpoint that returns ICE servers for authenticated clients,
- Create a CI workflow (GitHub Actions) that runs `tsc` + tests + prisma generate.

Pick one and I'll add it to the repo.