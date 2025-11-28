# mediasoup SFU scaffold (calls/services/sfu/mediasoup-skeleton)

This directory is a scaffold and design guide for integrating an SFU (Selective Forwarding Unit)
— typically `mediasoup` — into the calls service. The repository already contains a signaling
service (Socket.IO), persistence (Prisma), and graceful shutdown helpers; this scaffold shows
how to wire a mediasoup worker process, the signaling API endpoints, and the expected
call / transport lifecycle.

I wrote this README so you can quickly understand the design, configuration, and the minimal
set of endpoints and socket flows required to integrate an SFU. Use it as a checklist and
reference while I (or you) implement the SFU code.

> Note: this scaffold intentionally keeps mediasoup as an optional dependency. Mediasoup
> requires native dependencies and specific OS tuning; treat the SFU as a separate process
> (or set of processes) from the signaling nodes.

Contents
- Overview
- Architecture & responsibilities
- Environment variables
- Deployment / runtime notes
- Socket & HTTP signaling flows (what to implement)
- Example resource lifecycle (room → router → transport → producer → consumer)
- Testing and local development
- Production considerations and next steps

---

## Overview

An SFU handles the media plane: it receives media from producers (clients), and forwards
selected streams to consumers (other clients). Your signaling server (Socket.IO) will continue
to manage room membership, call lifecycle, and SDP exchange, but it will delegate media setup
to the SFU. Typical mediasoup integration requires you to:

1. Start mediasoup Workers on servers configured with the right CPU and network tuning.
2. For each conference/room, create a mediasoup `Router` on a Worker.
3. When a participant wants to send media, create a `WebRtcTransport` on the Router, have the
   client connect the transport, then call `produce`.
4. To receive media, create consumer transports and call `consume` on the SFU side.

This isolates heavy media work to the SFU and lets your signaling nodes remain lightweight and
easily scalable.

---

## Architecture & responsibilities

- Signaling Node (existing project code)
  - Handles Socket.IO connections and user authentication.
  - Orchestrates call/room lifecycle and persists call metadata to PostgreSQL (via Prisma).
  - Requests SFU actions (create router/transport/produce/consume) via RPC or direct HTTP to the media service.
  - Optionally proxies or broadcasts SDP/ICE to clients when the SFU is used.

- SFU / Media Service (new)
  - Runs mediasoup Workers and Routers.
  - Exposes a small control API (HTTP or socket) for the signaling nodes to request resources.
  - Handles production/consumption of tracks, recording (optional), and reporting metrics.

- Redis (optional)
  - Shared state for signaling nodes (already used by socket.io-redis adapter).
  - Can be used to coordinate which mediasoup Worker holds the Router for a given room.

---

## Environment variables

Add these to your deployment and `.env` for local dev as appropriate:

- CORE / SIGNALLING
  - `PORT` — existing HTTP port for signaling.
  - `REDIS_URL` — for socket.io adapter and shared state.
  - `DATABASE_URL` — for Prisma client (already used).
  - `JWT_SECRET` — used for socket and HTTP token verification.

- TURN / NAT traversal
  - `STUN_SERVERS` — comma-separated STUN server locations (e.g. `stun:stun.l.google.com:19302`).
  - `TURN_SERVERS` — comma-separated TURN server locations (e.g. `turn:turn.example.com:3478`).
  - `TURN_SECRET` — coturn `--static-auth-secret` for generating time-limited credentials (recommended).
  - `TURN_TTL` — TTL in seconds for generated TURN credentials.

- SFU / mediasoup (media service)
  - `SFU_ENABLED=true` — enable the media service.
  - `MEDIASOUP_WORKER_COUNT` — recommended `numCPUs` or tuned value.
  - `MEDIASOUP_LOG_LEVEL` — log level for mediasoup.
  - `SFU_PUBLIC_URL` — URL for signaling nodes to call SFU control API (if SFU exposed via HTTP).
  - `SFU_RTC_MIN_PORT` / `SFU_RTC_MAX_PORT` — UDP port range for mediasoup RTP/RTCP.

- Observability
  - `PROMETHEUS_SCRAPE=true` — if metrics are enabled.
  - `SENTRY_DSN` — optional error reporting.

---

## Deployment / runtime notes

- Run the SFU (mediasoup processes) on servers with predictable network E2E performance and with
  enough CPU cores — mediasoup uses worker processes mapped to CPU cores.
- Mediasoup's UDP ports need to be open and reachable by clients for RTP. Configure NAT/firewall.
- Consider deploying SFU in the same region/zone as signaling nodes closest to clients to minimize latency.
- Use Redis or an orchestration layer to route signaling requests for a room to the node that
  owns the SFU Router for that room.

---

## Socket & HTTP signaling flows

I recommend minimal splitting of responsibilities:

- Signaling node:
  - Authenticates socket connections (handshake token).
  - When a user wants to join a room:
    - Ensure a Router exists for the room (call SFU control API or create a Router via shared manager).
    - Request the SFU create a `WebRtcTransport` and return the transport params (iceParameters, dtlsParameters, port info).
    - Send transport params to the client; the client uses them to call `pc.setRemoteDescription()` or `pc.createOffer()` as needed, then `transport.connect()`.

- SFU control endpoints (examples you should implement):
  - `POST /sfu/rooms` — create a room/router (body: { roomId }) → returns routerId or room metadata.
  - `POST /sfu/rooms/:roomId/transports` — create a transport for a participant → returns transport parameters.
  - `POST /sfu/rooms/:roomId/transports/:transportId/connect` — accept DTLS params to connect transport.
  - `POST /sfu/rooms/:roomId/producers` — create a producer (server-side trigger after client produced).
  - `POST /sfu/rooms/:roomId/consumers` — create a consumer for a given producer.
  - `POST /sfu/rooms/:roomId/close` — close router and cleanup.

- Socket events (high-level)
  - `join-room` — client asks to join a room; signaling server ensures SFU Router and returns ICE servers + transport params.
  - `create-transport` — request server to create transport for this client.
  - `connect-transport` — client sends DTLS params to SFU via signaling node.
  - `produce` — client notifies server it will produce; server calls SFU to `produce` and returns producerId.
  - `consume` — client requests to consume a producer; server calls SFU to `consume` and returns consumer params.
  - `ice-candidate` — clients may still exchange ICE candidates if required (SFU transports use ICE).

---

## Example resource lifecycle

1. Client A joins room `room123`:
   - Signaling node ensures SFU Router exists (call `POST /sfu/rooms`, or create router manager entry).
2. Signaling node calls SFU: `POST /sfu/rooms/room123/transports` → returns `transportOptions` (iceParameters, iceCandidates, dtlsParameters, id).
3. Signaling node returns `transportOptions` to Client A (socket event or HTTP).
4. Client A creates `RTCPeerConnection({ iceServers })`, attaches local tracks, and calls `createOffer()` → sends SDP offer to SFU or to signaling which instructs SFU to create a transport and accept the offer.
5. Client A calls `connect-transport` (server validates DTLS params) → SFU connects the transport to the Router.
6. Client A calls `produce` (send track). SFU returns a `producerId`.
7. Client B wants to receive A's track:
   - Signaling node instructs SFU to create a consumer for `producerId` for B's router.
   - SFU returns consumer params, B uses those to setup local `RTCPeerConnection` and starts receiving.
8. On call end, cleanup producers, consumers, transports, and router.

---

## Testing and local development

- Local TURN: use `coturn` in a local VM (or on a public test host) and set `TURN_SERVERS` and `TURN_SECRET` appropriately.
- Local SFU: install `mediasoup` and run a small mediasoup worker script. You can run it as a separate process and use HTTP to call into it.
- Unit testing: mock SFU control API in tests; do not run real RTP traffic in unit tests.
- Integration testing:
  - Use headless browsers (`puppeteer`) or Node WebRTC stacks to create end-to-end flows.
  - Validate audio/video are forwarded by the SFU (measure the presence of RTP packets).

---

## Production considerations

- Horizontal scaling:
  - Signaling nodes remain stateless (use Redis adapter for Socket.IO).
  - SFU processes are stateful; route room requests to the node owning the Router. For high scale, use a pool of SFU nodes and a placement service.
- Health and metrics:
  - Collect metrics from SFU and signaling nodes (latency, CPU, active producers/consumers).
  - Alert on high retransmits, packet loss, or worker crashes.
- Security:
  - Use short-lived TURN credentials.
  - Validate tokens on socket and HTTP endpoints.
  - Use TLS everywhere.
- Recording:
  - Implement server-side recording in the SFU (mediasoup supports piping RTP to a recorder).
- Cost & capacity:
  - SFU resource usage is roughly proportional to number of forwarded streams and audio/video resolution.
  - Consider simulcast and SVC to reduce bandwidth.

---

## Next implementation steps (concrete)

1. Create a small `calls/services/sfu` service:
   - `index.ts` — worker bootstrap, process lifecycle, health endpoints.
   - `control-api.ts` — small HTTP API to create routers/transports/producers/consumers.
   - `placement.ts` — optional: map roomId → Worker instance / Node.
2. Wire the signaling node to call the SFU control API:
   - Update `calls/configs/socket.config.ts` to call SFU endpoints instead of returning raw SDP when using SFU mode.
3. Add client examples:
   - JS sample for how to join room, create transport, produce and consume using the SFU flow.
4. Reintroduce metrics (`prom-client`) for both signaling and SFU processes.
5. Add E2E integration tests using headless browsers.

---

## Useful references

- mediasoup official guide and examples: https://mediasoup.org/
- coturn long-term credential docs for short-lived TURN credentials
- WebRTC RFCs (ICE, DTLS, RTP)

---

If you want, I can:
- Scaffold the mediasoup worker and control API files (`index.ts`, `control-api.ts`) with minimal working code (noting that mediasoup requires native deps), or
- Add sample client code for the SFU workflow, or
- Implement the short-lived TURN credential flow into the existing `turn.config` and signal those credentials through `incoming-call`.

Tell me which one you want me to implement first and I’ll generate the code in this repo.