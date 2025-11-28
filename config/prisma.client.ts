import { PrismaClient } from "@prisma/client";
import getPrismaConfig from "../prisma/prisma.config";

type MaybeRedis =
  | {
      disconnect?: (...args: any[]) => Promise<any> | any;
      quit?: (...args: any[]) => Promise<any> | any;
    }
  | undefined;

declare global {
  // Allow attaching to globalThis to avoid multiple instances in dev mode
  // eslint-disable-next-line @typescript-eslint/naming-convention
  var __prismaClient: PrismaClient | undefined;
}

// Create or reuse Prisma client
// Prefer an existing client if present (useful during hot-reload)
const prisma: PrismaClient =
  (globalThis as any).__prismaClient ??
  // Use the runtime config helper and cast to `any` to avoid strict PrismaClient option typing issues
  // (e.g., when datasources have narrow inferred types). `getPrismaConfig()` builds the expected
  // runtime configuration including datasources and other optional settings.
  new PrismaClient(getPrismaConfig() as any);

// Attach to global to avoid duplicates in dev
if (process.env.NODE_ENV !== "production") {
  (globalThis as any).__prismaClient = prisma;
}

/**
 * Disconnects the Prisma client.
 */
export async function shutdownPrisma(): Promise<void> {
  try {
    await prisma.$disconnect();
    // Clear the global reference in non-production so a new client can be created on next import
    if (process.env.NODE_ENV !== "production") {
      (globalThis as any).__prismaClient = undefined;
    }
    // eslint-disable-next-line no-console
    console.info("Prisma client disconnected");
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("Error while disconnecting Prisma client:", err);
  }
}

/**
 * Gracefully shutdown Prisma and optional Redis clients.
 *
 * @param options.redisClients - array of Redis-like clients (ioredis instances)
 * @param options.exitCode - optional exit code to use when exiting process (default 0)
 * @param options.timeoutMs - milliseconds to wait before forcing exit (default 5000)
 */
export async function shutdownAll(options?: {
  redisClients?: MaybeRedis[] | MaybeRedis;
  exitCode?: number;
  timeoutMs?: number;
}): Promise<void> {
  const redisClients = options?.redisClients
    ? Array.isArray(options.redisClients)
      ? options.redisClients
      : [options.redisClients]
    : [];

  const exitCode = typeof options?.exitCode === "number" ? options.exitCode : 0;
  const timeoutMs =
    typeof options?.timeoutMs === "number" ? options.timeoutMs : 5000;

  let finished = false;

  const forceExit = () => {
    if (finished) return;
    finished = true;
    // eslint-disable-next-line no-console
    console.warn(`Forcing process exit with code ${exitCode}`);
    // eslint-disable-next-line no-process-exit
    process.exit(exitCode);
  };

  // Set a timeout to force exit if shutdown hangs
  const timer =
    setTimeout(forceExit, timeoutMs).unref?.() ??
    setTimeout(forceExit, timeoutMs);

  try {
    // Close Redis clients first (best-effort)
    for (const client of redisClients) {
      if (!client) continue;
      try {
        if (typeof client.disconnect === "function") {
          await client.disconnect();
        } else if (typeof client.quit === "function") {
          // ioredis supports quit()
          await client.quit();
        } else {
          // Unknown API - try generic close
          // eslint-disable-next-line no-await-in-loop
          // @ts-ignore
          if (typeof client.close === "function") await client.close();
        }
        // eslint-disable-next-line no-console
        console.info("Redis client disconnected");
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn("Failed to disconnect Redis client:", err);
      }
    }

    // Disconnect Prisma
    await shutdownPrisma();

    finished = true;
    clearTimeout(timer);
    // eslint-disable-next-line no-console
    console.info("Graceful shutdown complete. Exiting.");
    // eslint-disable-next-line no-process-exit
    process.exit(exitCode);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("Error during graceful shutdown:", err);
    clearTimeout(timer);
    forceExit();
  }
}

/**
 * Install basic signal handlers to ensure graceful shutdown runs on SIGINT / SIGTERM.
 * This is convenient for simple deployments. If you need to customize shutdown behavior
 * (e.g., to include additional resources), call `shutdownAll(...)` directly instead of
 * relying on these handlers.
 *
 * The handlers will call shutdownAll if GRACEFUL_SHUTDOWN is not explicitly "false".
 */
if (process.env.GRACEFUL_SHUTDOWN !== "false") {
  const onSignal = (signal: NodeJS.Signals) => {
    // eslint-disable-next-line no-console
    console.info(`Received ${signal}. Starting graceful shutdown...`);
    // Don't import Redis clients here to avoid circular dependencies.
    // Instead, users of shutdownAll can pass Redis clients explicitly.
    shutdownAll().catch((err) => {
      // eslint-disable-next-line no-console
      console.error("Error during automatic shutdown:", err);
      // eslint-disable-next-line no-process-exit
      process.exit(1);
    });
  };

  // Only attach once
  if (!process.env.__PRISMA_SHUTDOWN_HOOKS_ATTACHED) {
    process.on("SIGINT", () => onSignal("SIGINT"));
    process.on("SIGTERM", () => onSignal("SIGTERM"));
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore - using env to guard attachment flag
    process.env.__PRISMA_SHUTDOWN_HOOKS_ATTACHED = "1";
  }
}

export default prisma;
