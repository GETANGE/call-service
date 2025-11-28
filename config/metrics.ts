/**
 * calls/configs/metrics.ts
 *
 * Prometheus metrics integration for the calls service.
 *
 * - Exports `register` so the app can expose `/metrics`.
 * - Exposes counters/histogram and helper functions to increment/observe them.
 * - Provides `metricsMiddleware` to expose metrics over HTTP.
 * - Provides `instrumentSocket` helper to wire Socket.IO events to metrics counters.
 *
 * Usage (index.ts):
 *  import { metricsMiddleware, instrumentSocket } from "./configs/metrics";
 *  app.get("/metrics", metricsMiddleware);
 *  const io = initSocket(server);
 *  instrumentSocket(io);
 *
 * Note: requires `prom-client` installed.
 */

import client from "prom-client";
import type { Server as IOServer, Socket } from "socket.io";
import type { Request, Response, NextFunction } from "express";

// Registry and default node metrics
export const register = new client.Registry();
client.collectDefaultMetrics({ register });

// Counters
export const socketConnectionsTotal = new client.Counter({
  name: "socket_connections_total",
  help: "Total number of socket connections established",
  registers: [register],
});

export const socketDisconnectionsTotal = new client.Counter({
  name: "socket_disconnections_total",
  help: "Total number of socket disconnections",
  registers: [register],
});

export const callsInitiatedTotal = new client.Counter({
  name: "calls_initiated_total",
  help: "Total number of initiated calls (signaling)",
  registers: [register],
});

export const callsAnsweredTotal = new client.Counter({
  name: "calls_answered_total",
  help: "Total number of answered calls",
  registers: [register],
});

export const callsRejectedTotal = new client.Counter({
  name: "calls_rejected_total",
  help: "Total number of rejected calls",
  registers: [register],
});

export const callsEndedTotal = new client.Counter({
  name: "calls_ended_total",
  help: "Total number of ended calls",
  registers: [register],
});

export const callsMissedTotal = new client.Counter({
  name: "calls_missed_total",
  help: "Total number of missed calls (timeouts / unattended)",
  registers: [register],
});

// Histogram for call durations (seconds)
export const callDurationSeconds = new client.Histogram({
  name: "call_duration_seconds",
  help: "Histogram of call duration in seconds",
  // buckets in seconds: short -> long
  buckets: [15, 30, 60, 120, 300, 900],
  registers: [register],
});

// Gauge for Redis / DB health (0 or 1)
export const redisUp = new client.Gauge({
  name: "redis_up",
  help: "Redis availability (1 = up, 0 = down)",
  registers: [register],
});

export const dbUp = new client.Gauge({
  name: "db_up",
  help: "Database availability (1 = up, 0 = down)",
  registers: [register],
});

/**
 * Express middleware to expose metrics for Prometheus scraping.
 */
export async function metricsMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    const metrics = await register.metrics();
    res.setHeader("Content-Type", "text/plain; version=0.0.4");
    res.send(metrics);
  } catch (err) {
    next(err);
  }
}

/**
 * Convenience helpers to change metric values from application code.
 */
export function incSocketConnections(v = 1) {
  socketConnectionsTotal.inc(v);
}
export function incSocketDisconnections(v = 1) {
  socketDisconnectionsTotal.inc(v);
}
export function incCallsInitiated(v = 1) {
  callsInitiatedTotal.inc(v);
}
export function incCallsAnswered(v = 1) {
  callsAnsweredTotal.inc(v);
}
export function incCallsRejected(v = 1) {
  callsRejectedTotal.inc(v);
}
export function incCallsEnded(v = 1) {
  callsEndedTotal.inc(v);
}
export function incCallsMissed(v = 1) {
  callsMissedTotal.inc(v);
}
export function observeCallDuration(seconds: number) {
  if (typeof seconds === "number" && !Number.isNaN(seconds) && seconds >= 0) {
    callDurationSeconds.observe(seconds);
  }
}
export function setRedisUp(value: 0 | 1) {
  redisUp.set(value);
}
export function setDbUp(value: 0 | 1) {
  dbUp.set(value);
}

/**
 * Wire Socket.IO event names to metrics counters.
 *
 * This helper is optional and pragmatic: it attaches a small set of listeners
 * to increment counters for common signaling events. It assumes your socket
 * server emits/receives the standard events:
 *  - connection / disconnect
 *  - call-user (initiate)
 *  - answer-call
 *  - reject-call
 *  - end-call
 *
 * Call this after Socket.IO server is initialized:
 *   instrumentSocket(io);
 */
export function instrumentSocket(io: IOServer) {
  if (!io) return;

  io.on("connection", (socket: Socket) => {
    incSocketConnections(1);

    socket.on("disconnect", () => {
      incSocketDisconnections(1);
    });

    // Signaling events (best-effort; actual payloads may vary)
    socket.on("call-user", () => {
      incCallsInitiated(1);
    });

    socket.on("answer-call", () => {
      incCallsAnswered(1);
    });

    socket.on("reject-call", () => {
      incCallsRejected(1);
    });

    // expect payload { callId?, room?, fromUser?, toUser?, durationSeconds? }
    socket.on("end-call", (payload: any) => {
      incCallsEnded(1);
      if (payload && typeof payload.durationSeconds === "number") {
        observeCallDuration(payload.durationSeconds);
      }
    });

    // If your socket emits a 'call-timeout' or 'call-missed' event, capture it:
    socket.on("call-timeout", () => {
      incCallsMissed(1);
    });
    socket.on("call-missed", () => {
      incCallsMissed(1);
    });
  });
}

/**
 * Initialize some sensible defaults or bootstrap checks if required.
 * Calling this is optional because the module already calls collectDefaultMetrics
 * and registers metric objects. Use it to perform startup checks (DB/Redis ping)
 * and set initial health gauges.
 */
export async function initializeMetricsChecks(opts?: { redisPing?: () => Promise<boolean>; dbPing?: () => Promise<boolean> }) {
  try {
    if (opts?.redisPing) {
      try {
        const r = await opts.redisPing();
        setRedisUp(r ? 1 : 0);
      } catch {
        setRedisUp(0);
      }
    }
    if (opts?.dbPing) {
      try {
        const d = await opts.dbPing();
        setDbUp(d ? 1 : 0);
      } catch {
        setDbUp(0);
      }
    }
  } catch (err) {
    // don't throw during metrics initialization
    console.warn("initializeMetricsChecks error:", err);
  }
}

export default {
  register,
  metricsMiddleware,
  instrumentSocket,
  initializeMetricsChecks,
  incSocketConnections,
  incSocketDisconnections,
  incCallsInitiated,
  incCallsAnswered,
  incCallsRejected,
  incCallsEnded,
  incCallsMissed,
  observeCallDuration,
  setRedisUp,
  setDbUp,
};
