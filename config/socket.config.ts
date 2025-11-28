import { Server as HTTPServer } from "http";
import { Server as IOServer, Socket } from "socket.io";
import { createAdapter } from "socket.io-redis";
import Redis from "ioredis";
import jwt from "jsonwebtoken";
import { getIceServersForClient } from "../configs/turn.config";

let io: IOServer | null = null;

const redisUrl = process.env.REDIS_URL;

/**
 * Redis clients exposed so other modules (e.g. shutdown orchestrator) can close them.
 * They will be `null` when Redis adapter was not initialized.
 */
export let pubClient: Redis | null = null;
export let subClient: Redis | null = null;

/**
 * Track active calls and a short-lived timeout so we can mark missed calls.
 */
const activeCalls = new Map<
  string,
  {
    caller: string;
    receiver: string;
    timeout?: NodeJS.Timeout;
    status: "ringing" | "answered" | "missed" | "rejected" | "ended";
  }
>();

/**
 * Initialize Socket.IO server and attach signaling handlers.
 *
 * - When REDIS_URL is provided, the socket.io-redis adapter will be used.
 * - Clients are expected to emit `register` with their userId to join a personal room.
 */
export const initSocket = (httpServer: HTTPServer): IOServer => {
  if (io) return io;

  io = new IOServer(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST"] },
  });

  // optionally configure Redis adapter for horizontal scaling
  if (redisUrl) {
    try {
      pubClient = new Redis(redisUrl);
      subClient = pubClient.duplicate();
      io.adapter(createAdapter({ pubClient, subClient }));
      console.info("📡 Socket.IO Redis adapter configured");
    } catch (err) {
      // If Redis setup fails, we keep running without adapter but log the error.
      console.error("Failed to initialize Redis adapter for Socket.IO:", err);
      pubClient = null;
      subClient = null;
    }
  } else {
    console.info(
      "🔌 REDIS_URL not provided — running Socket.IO without Redis adapter",
    );
  }

  io.on("connection", async (socket: Socket) => {
    // Attempt to authenticate the socket during the handshake.
    // Accept token via `socket.handshake.auth.token` (recommended) or query param.
    try {
      const auth = socket.handshake.auth as any;
      const query = socket.handshake.query as any;
      const token = (auth && auth.token) || query.token || auth?.accessToken;
      const secret = process.env.JWT_SECRET;

      if (secret) {
        // When a JWT_SECRET is configured we enforce authentication for sockets.
        if (!token) {
          console.warn(
            "⚠️ JWT_SECRET configured but no token provided — disconnecting socket.",
          );
          // Inform client then disconnect
          try {
            socket.emit("unauthorized", {
              message: "Authentication token required",
            });
          } catch {
            /* ignore emit errors */
          }
          socket.disconnect(true);
          return;
        }

        try {
          const payload = jwt.verify(token as string, secret) as any;
          // Prefer standard `sub` claim, fallback to common fields.
          socket.data.userId = payload.sub || payload.userId || payload.id;
          console.info(`🔒 Socket authenticated: userId=${socket.data.userId}`);
        } catch (err: any) {
          // Token invalid — disconnect the socket to enforce auth.
          console.warn("⚠️ Socket authentication failed:", err?.message || err);
          try {
            socket.emit("unauthorized", {
              message: "Invalid authentication token",
            });
          } catch {
            /* ignore emit errors */
          }
          socket.disconnect(true);
          return;
        }
      } else {
        // No JWT secret configured — preserve legacy behavior.
        if (token) {
          console.warn(
            "⚠️ JWT_SECRET not configured; skipping token verification.",
          );
          // Optionally attach raw token as userId for dev/test convenience
          socket.data.userId = token;
        } else {
          // No token provided — socket remains unauthenticated
          console.debug("Socket connected without auth token");
        }
      }
    } catch (err) {
      console.warn("Error during socket authentication:", err);
      // On unexpected errors, be conservative: disconnect if JWT_SECRET is configured.
      if (process.env.JWT_SECRET) {
        try {
          socket.emit("unauthorized", { message: "Authentication error" });
        } catch {
          /* ignore */
        }
        socket.disconnect(true);
        return;
      }
    }

    console.info(`🟢 Client connected: ${socket.id}`);

    //----------------------------------------
    // USER REGISTRATION
    //----------------------------------------
    socket.on("register", (userId: string) => {
      socket.data.userId = userId;
      socket.join(userId); // personal room
      console.info(`User registered & joined room: ${userId}`);
    });

    //----------------------------------------
    // INITIATE CALL
    //----------------------------------------
    socket.on("call-user", async ({ from, to, offer }) => {
      if (!from || !to) {
        console.warn("call-user missing from/to:", { from, to });
        return;
      }

      const callId = `${from}-${to}-${Date.now()}`;
      const callRoom = `call_${callId}`;

      // Track call state
      activeCalls.set(callId, {
        caller: from,
        receiver: to,
        status: "ringing",
      });

      // join the caller socket into the call room (caller socket may later broadcast into room)
      socket.join(callRoom);

      // Attempt to build ICE servers for the receiver so they can create their PeerConnection.
      // Use the helper which will generate TURN REST credentials when TURN_SECRET is set.
      let iceServers: any = [];
      try {
        iceServers = await getIceServersForClient(to);
      } catch (err) {
        console.warn("Failed to generate ICE servers for receiver:", to, err);
        iceServers = [];
      }

      // notify the receiver (they must have joined a personal room named by their userId)
      io!
        .to(to)
        .emit("incoming-call", {
          callId,
          from,
          offer,
          room: callRoom,
          iceServers,
        });

      console.info(`📞 Call initiated: ${from} → ${to} (callId=${callId})`);

      // timeout (e.g., missed if not answered within 20s)
      const timeout = setTimeout(() => {
        const call = activeCalls.get(callId);
        if (call && call.status === "ringing") {
          call.status = "missed";
          io!.to(from).emit("call-timeout", { callId });
          io!.to(to).emit("call-missed", { callId });
          console.warn(`⏳ Call timeout (missed): ${callId}`);
          activeCalls.delete(callId);
        }
      }, 20_000);

      // store timeout handle
      const entry = activeCalls.get(callId);
      if (entry) entry.timeout = timeout;
    });

    //----------------------------------------
    // ANSWER CALL
    //----------------------------------------
    socket.on("answer-call", ({ callId, answer, room }) => {
      const call = activeCalls.get(callId);
      if (!call) return;

      call.status = "answered";
      if (call.timeout) {
        clearTimeout(call.timeout);
        delete call.timeout;
      }

      // notify the caller with the answer and room info
      io!.to(call.caller).emit("call-answered", { callId, answer, room });
      console.info(`✅ Call answered: ${callId}`);
    });

    //----------------------------------------
    // REJECT CALL
    //----------------------------------------
    socket.on("reject-call", ({ callId }) => {
      const call = activeCalls.get(callId);
      if (!call) return;

      call.status = "rejected";
      if (call.timeout) {
        clearTimeout(call.timeout);
      }

      io!.to(call.caller).emit("call-rejected", { callId });
      io!.to(call.receiver).emit("call-rejected", { callId });

      activeCalls.delete(callId);
      console.info(`❌ Call rejected: ${callId}`);
    });

    //----------------------------------------
    // ICE CANDIDATES
    //----------------------------------------
    socket.on("ice-candidate", ({ room, candidate }) => {
      if (!room || !candidate) return;
      io!.to(room).emit("ice-candidate", { from: socket.id, candidate });
    });

    //----------------------------------------
    // END CALL
    //----------------------------------------
    socket.on("end-call", ({ callId, room }) => {
      const call = activeCalls.get(callId);
      if (!call) return;

      call.status = "ended";
      if (call.timeout) clearTimeout(call.timeout);

      io!.to(room).emit("call-ended", { callId });

      activeCalls.delete(callId);
      console.info(`🔚 Call ended: ${callId}`);
    });

    //----------------------------------------
    // DISCONNECT HANDLER
    //----------------------------------------
    socket.on("disconnect", () => {
      console.info(`🔴 Client disconnected: ${socket.id}`);
      // Optional cleanup: remove/mutate activeCalls that reference this socket's userId.
      const userId = socket.data?.userId as string | undefined;
      if (userId) {
        // best-effort: find calls where this user is caller or receiver and mark ended/missed
        for (const [callId, call] of activeCalls.entries()) {
          if (call.caller === userId || call.receiver === userId) {
            // If still ringing, mark missed; otherwise mark ended
            if (call.status === "ringing") {
              call.status = "missed";
              io!.to(call.caller).emit("call-missed", { callId });
              io!.to(call.receiver).emit("call-missed", { callId });
              console.warn(`Call marked missed due to disconnect: ${callId}`);
            } else {
              call.status = "ended";
              io!.to(`call_${callId}`).emit("call-ended", { callId });
            }
            if (call.timeout) clearTimeout(call.timeout);
            activeCalls.delete(callId);
          }
        }
      }
    });
  });

  console.info("📡 Socket.IO server initialized");
  return io;
};

/**
 * Shutdown Redis clients used by the socket adapter.
 * This is best-effort and intended to be called during graceful shutdown.
 */
export const shutdownRedis = async (): Promise<void> => {
  try {
    if (subClient) {
      try {
        await subClient.quit();
        console.info("🔌 Redis subClient quit");
      } catch (err) {
        console.warn("⚠️ subClient.quit() failed, trying disconnect()", err);
        try {
          await (subClient as any).disconnect();
        } catch {
          /* ignore */
        }
      } finally {
        subClient = null;
      }
    }

    if (pubClient) {
      try {
        await pubClient.quit();
        console.info("🔌 Redis pubClient quit");
      } catch (err) {
        console.warn("⚠️ pubClient.quit() failed, trying disconnect()", err);
        try {
          await (pubClient as any).disconnect();
        } catch {
          /* ignore */
        }
      } finally {
        pubClient = null;
      }
    }
  } catch (err) {
    console.error("Error while shutting down Redis clients:", err);
  }
};

/**
 * Helper to get the initialized Socket.IO instance.
 */
export const getSocket = (): IOServer => {
  if (!io)
    throw new Error("Socket.IO not initialized. Call initSocket() first.");
  return io;
};
