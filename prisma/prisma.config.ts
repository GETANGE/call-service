/**
 * Runtime Prisma configuration helper for Prisma v7+
 *
 * Purpose:
 *  - Centralize runtime configuration for PrismaClient so the schema does not
 *    include the connection URL (required in Prisma v7).
 *  - Provide a single place to customize datasources, adapters or accelerate
 *    configuration programmatically.
 *
 * Usage:
 *  import { PrismaClient } from "@prisma/client";
 *  import { getPrismaConfig } from "./prisma.config";
 *
 *  const prisma = new PrismaClient(getPrismaConfig());
 *
 * Notes:
 *  - By default this helper reads the `DATABASE_URL` environment variable and
 *    wires it into the `datasources.db.url` property expected by Prisma v7.
 *  - If you use Prisma Accelerate or an adapter, set the corresponding env vars
 *    `PRISMA_ACCELERATE_URL` or `PRISMA_ADAPTER` and adjust this helper as needed.
 *  - Keep this file lightweight and free of side-effects (no DB calls).
 */

type RuntimePrismaConfig = Record<string, any>;

/**
 * Build and return a runtime config object to pass to `new PrismaClient(config)`.
 *
 * Environment variables used (defaults are optional):
 *  - DATABASE_URL            -> primary database connection string
 *  - PRISMA_ACCELERATE_URL   -> optional Prisma Accelerate URL (if applicable)
 *  - PRISMA_ADAPTER          -> optional adapter identifier/object (not interpreted here)
 *  - PRISMA_LOG_LEVEL        -> optional comma-separated list of log levels (e.g. "query,error")
 *
 * Customize this function if you want to:
 *  - Provide different datasources in different environments
 *  - Inject pooled/managed adapters
 *  - Set additional PrismaClient options (e.g. errorFormat, rejectOnNotFound)
 */
export function getPrismaConfig(): RuntimePrismaConfig {
  const config: RuntimePrismaConfig = {};

  // 1) Datasource: wire DATABASE_URL into the client when provided
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    config.datasources = {
      db: {
        url: databaseUrl,
      },
    };
  }

  // 2) Prisma Accelerate (optional)
  // If you're using Prisma Accelerate, set PRISMA_ACCELERATE_URL in the environment.
  // Prisma v7 supports passing `accelerateUrl` to the PrismaClient constructor.
  const accelerateUrl = process.env.PRISMA_ACCELERATE_URL;
  if (accelerateUrl) {
    config.accelerateUrl = accelerateUrl;
  }

  // 3) Adapter (optional)
  // Some deployments may provide an adapter object or a module path. We simply
  // pass through the env value if present, but adapting the string to an actual
  // adapter object should be done here if required by your environment.
  const adapter = process.env.PRISMA_ADAPTER;
  if (adapter) {
    // NOTE: In many cases `adapter` must be an object (not a string). If you
    // store module paths in PRISMA_ADAPTER, resolve/require them here and assign
    // the actual adapter object. Keeping it simple means callers can extend.
    config.adapter = adapter;
  }

  // 4) Logging configuration
  // Allow setting log channels via PRISMA_LOG_LEVEL, e.g. "query,error".
  const logEnv = process.env.PRISMA_LOG_LEVEL;
  if (logEnv) {
    const levels = logEnv.split(",").map((s) => s.trim()).filter(Boolean);
    // Prisma accepts `log` array with objects { level, emit?: 'event' | 'stdout' }
    config.log = levels.map((level) => ({ level, emit: "event" }));
  }

  // 5) Additional runtime customizations (placeholders)
  // Example: config.rejectOnNotFound = true;
  // Example: config.errorFormat = "minimal";
  // Keep this area available for future tuning.

  return config;
}

export default getPrismaConfig;
