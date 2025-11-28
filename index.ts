import express from "express";
import type { Request, Response, NextFunction } from "express";
import cors from "cors";
import morgan from "morgan";
import dotenv from "dotenv";
import { createServer } from "http";

import { initSocket, pubClient, subClient } from "./configs/socket.config";
import {
  metricsMiddleware,
  instrumentSocket,
  initializeMetricsChecks,
} from "./configs/metrics";
import callRouter from "./routes/call.route";
import { shutdownAll } from "./configs/prisma.client";

dotenv.config();

const app = express();

const PORT = process.env.PORT || 5000;
const server = createServer(app);

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan("dev"));

app.get("/health", (req: Request, res: Response) => {
  res.json({ status: "ok", timestamp: new Date() });
});

app.get("/metrics", metricsMiddleware);

app.use("/call", callRouter);

// Global error handler
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  console.error(err.stack);
  res.status(500).json({ error: err.message });
});

// Initialize WebSocket
const io = initSocket(server);

// Instrument Socket.IO for Prometheus metrics
try {
  instrumentSocket(io);
} catch (err) {
  console.warn("Failed to instrument socket for metrics:", err);
}

// Optionally run simple metrics health checks (non-blocking)
initializeMetricsChecks().catch((err) => {
  console.warn("initializeMetricsChecks error:", err);
});

server.listen(PORT, () => {
  console.log(`📞 Call service running on port ${PORT}`);
});

/**
 * Graceful shutdown handling
 *
 * - Stops accepting new connections (server.close)
 * - Calls `shutdownAll` to close Prisma and provided Redis clients
 * - Ensures we only run shutdown once
 */
let shuttingDown = false;

const closeServer = (): Promise<void> =>
  new Promise((resolve, reject) => {
    try {
      // If server is not listening (e.g. failed to start), resolve immediately
      if (!server.listening) return resolve();

      server.close((err) => {
        if (err) return reject(err);
        return resolve();
      });

      // In case server.close doesn't call back (very defensive), set a hard timeout
      setTimeout(() => resolve(), 5000).unref?.();
    } catch (err) {
      reject(err);
    }
  });

const gracefulShutdown = async (reason?: string, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;

  console.info(`Shutdown started${reason ? ` (reason: ${reason})` : ""}`);

  try {
    await closeServer();
    console.info("HTTP server closed");
  } catch (err) {
    console.error("Error closing HTTP server:", err);
  }

  try {
    // Pass Redis clients used by the socket adapter (if any)
    // Filter out null entries so the typed `shutdownAll` doesn't receive `null`
    const redisClients = [pubClient, subClient].filter(
      (c) => c !== null,
    ) as unknown as Array<any>;

    console.info(
      "Initiating graceful shutdown: calling shutdownAll to close Prisma and Redis clients...",
    );
    await shutdownAll({
      redisClients,
      exitCode,
      timeoutMs: 5000,
    });
    // Note: shutdownAll will call process.exit when it completes.
    console.info("shutdownAll returned (if process not already exited).");
  } catch (err) {
    console.error("Error during shutdownAll:", err);
    // If shutdownAll fails (or doesn't exit), ensure process exits eventually
    try {
      // give a brief moment then force exit
      setTimeout(() => {
        console.error("Forcing exit due to shutdown failure");
        process.exit(1);
      }, 3000).unref?.();
    } catch {
      process.exit(1);
    }
  }
};

// Wire signals and critical handlers
process.on("SIGINT", () => void gracefulShutdown("SIGINT", 0));
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM", 0));

process.on("uncaughtException", (err: Error) => {
  console.error("uncaughtException:", err);
  void gracefulShutdown("uncaughtException", 1);
});

process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection:", reason);
  void gracefulShutdown("unhandledRejection", 1);
});
