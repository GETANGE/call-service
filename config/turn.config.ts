/**
 * calls/configs/turn.config.ts
 *
 * Helper for TURN/STUN configuration and short-lived TURN credential generation.
 *
 * Purpose:
 * - Provide a simple programmatic way to expose ICE servers (STUN/TURN) to clients.
 * - Support both static TURN credentials (TURN_USERNAME + TURN_PASSWORD) and
 *   time-limited TURN REST credentials using a shared secret (TURN_SECRET).
 *
 * Environment variables:
 * - STUN_SERVERS
 *    Comma-separated list of STUN server URLs (e.g. "stun:stun.l.google.com:19302").
 *
 * - TURN_SERVERS
 *    Comma-separated list of TURN server URLs (e.g. "turn:turn.example.com:3478").
 *    Each entry may optionally include transport query (e.g. "turn:turn.example.com:3478?transport=tcp").
 *
 * - TURN_USERNAME, TURN_PASSWORD
 *    If set, these static credentials will be provided to clients as-is.
 *
 * - TURN_SECRET
 *    If set, this module can generate time-limited REST credentials for the TURN server
 *    using the "long-term credential" mechanism (timestamp-based username + HMAC-SHA1).
 *    Use this when your coturn (or other TURN) is configured with `--static-auth-secret`.
 *
 * - TURN_TTL
 *    Time-to-live (seconds) for generated TURN credentials. Default: 3600 (1 hour).
 *
 * Notes:
 * - If both TURN_SECRET and TURN_USERNAME/PASSWORD are set, TURN_SECRET takes precedence
 *   for credential generation when you call `getIceServersForClient(...)`.
 * - This module does not expose any network operations. It only creates and returns
 *   the ICE server configuration that you should send to clients during signaling
 *   (e.g. in `incoming-call` payload or via an HTTP endpoint like `/ice-servers`).
 *
 * Docker example:
 * - A docker-compose example and sample config are included with the repository at:
 *   `calls/deploy/coturn/docker-compose.yml`
 *   `calls/deploy/coturn/turnserver.conf`
 * - These files illustrate a minimal coturn deployment using `instrumentisto/coturn`.
 * - The helper below exposes a constant path pointing at that file so other modules
 *   or documentation renderers can reference it programmatically.
 *
 * Usage examples:
 * - On client connect / before creating PeerConnection:
 *    const iceServers = await getIceServersForClient(userId);
 *    const pc = new RTCPeerConnection({ iceServers });
 *
 * - As HTTP endpoint:
 *    app.get("/ice-servers", requireAuth, attachIceServers(), (req, res) => {
 *      const servers = await getIceServersForClient((req as any).userId);
 *      res.json({ iceServers: servers });
 *    });
 *
 * Implementation details:
 * - For TURN_SECRET (short-term credentials), we implement the TURN REST mechanism:
 *    username = `${expiryTimestamp}:${optionalClientId}`
 *    credential = base64(HMAC-SHA1(username, TURN_SECRET))
 *
 * - expiryTimestamp = Math.floor(currentUnixSeconds + ttl)
 *
 * Security:
 * - Keep TURN_SECRET private and rotate it periodically.
 * - TTL should be short for public deployments (e.g., 1 hour or less).
 */

import { createHmac } from "crypto";

export const COTURN_DOCKER_COMPOSE_PATH =
  "calls/deploy/coturn/docker-compose.yml";

type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
  // optional TTL for generated credentials (informational)
  ttl?: number;
};

const env = process.env;

/**
 * Parse a comma-separated env var into trimmed, non-empty array entries.
 */
function parseList(envVar?: string): string[] {
  if (!envVar) return [];
  return envVar
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Generate time-limited TURN REST credentials using TURN_SHARED_SECRET.
 *
 * This follows the typical scheme:
 *   username = `${expiryTimestamp}:${clientId}`
 *   credential = base64(hmac-sha1(sharedSecret, username))
 *
 * - sharedSecret: secret configured on the TURN server (coturn `--static-auth-secret`)
 * - clientId: optional identifier (e.g., userId or socket id) to include in the username
 * - ttlSeconds: how long the credential will be valid
 */
function generateTurnRestCredentials(
  sharedSecret: string,
  clientId = "client",
  ttlSeconds = 3600,
) {
  const now = Math.floor(Date.now() / 1000);
  const expiry = now + Math.max(1, Math.floor(ttlSeconds));
  const username = `${expiry}:${clientId}`;

  // HMAC-SHA1 (per typical TURN REST spec)
  const hmac = createHmac("sha1", sharedSecret)
    .update(username)
    .digest("base64");

  return { username, credential: hmac, ttl: ttlSeconds };
}

/**
 * Build ICE servers list for clients.
 *
 * Behavior:
 * - Collect STUN servers from STUN_SERVERS env var.
 * - Collect TURN servers from TURN_SERVERS env var.
 * - If TURN_SECRET is set, generate short-lived credentials per client.
 * - Else if TURN_USERNAME and TURN_PASSWORD are set, use static credentials.
 * - Else expose TURN servers without credentials (usually not useful except for anonymous setups).
 *
 * Returns an array compatible with RTCPeerConnection constructor { urls, username?, credential? }.
 *
 * @param clientId Optional string to uniquely identify the client (used in generated TURN username).
 */
export async function getIceServersForClient(
  clientId?: string,
): Promise<IceServer[]> {
  const stunServers = parseList(env.STUN_SERVERS);
  const turnServers = parseList(env.TURN_SERVERS);

  const iceServers: IceServer[] = [];

  // Add STUN entries first (no credentials)
  for (const s of stunServers) {
    iceServers.push({ urls: s });
  }

  // Determine TURN credential strategy
  const turnSecret = env.TURN_SECRET;
  const staticUser = env.TURN_USERNAME;
  const staticPass = env.TURN_PASSWORD;
  const ttl = Number(env.TURN_TTL || "3600");

  if (turnServers.length > 0) {
    if (turnSecret) {
      // Generate short-lived credentials
      const { username, credential } = generateTurnRestCredentials(
        turnSecret,
        clientId ?? "anonymous",
        ttl,
      );
      for (const turnUrl of turnServers) {
        iceServers.push({ urls: turnUrl, username, credential, ttl });
      }
      return iceServers;
    }

    if (staticUser && staticPass) {
      // Use static credentials for all TURN servers
      for (const turnUrl of turnServers) {
        iceServers.push({
          urls: turnUrl,
          username: staticUser,
          credential: staticPass,
        });
      }
      return iceServers;
    }

    // No credentials available; include TURN servers without credentials
    for (const turnUrl of turnServers) {
      iceServers.push({ urls: turnUrl });
    }
    return iceServers;
  }

  // If no TURN servers configured, return STUN-only (or empty) list
  return iceServers;
}

/**
 * Convenience Express middleware factory that attaches ICE servers to the response.
 *
 * Usage:
 *   app.get("/ice-servers", requireAuth, attachIceServers(), (req, res) => {
 *     res.json({ iceServers: res.locals.iceServers });
 *   });
 *
 * If you use this middleware, ensure `requireAuth` or equivalent runs before it
 * so a `userId` may be available on the request for per-client credentials.
 */
export function attachIceServersMiddleware(options?: {
  clientIdFromReq?: (req: any) => string | undefined;
}) {
  return async (req: any, res: any, next: any) => {
    try {
      const clientId = options?.clientIdFromReq
        ? options.clientIdFromReq(req)
        : req.userId || req.user || undefined;
      const ice = await getIceServersForClient(clientId);
      res.locals = res.locals || {};
      res.locals.iceServers = ice;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Simple helper to expose ICE servers synchronously if you don't need per-request generation.
 * This will use static env credentials or, if TURN_SECRET is set, will generate a credential
 * using clientId = 'anonymous' and configured TTL.
 */
export function getIceServersSync(): IceServer[] {
  // intentionally synchronous wrapper around async function for simple usage
  const clientId = "anonymous";
  // NOTE: internal use only; for per-client credentials prefer getIceServersForClient(clientId)
  // Use the async function to compute values then return cached result synchronously is not implemented.
  // So here we will compute by calling the generator synchronously when possible.
  // If TURN_SECRET exists we generate using current time synchronously.
  const stunServers = parseList(env.STUN_SERVERS);
  const turnServers = parseList(env.TURN_SERVERS);
  const iceServers: IceServer[] = [];

  for (const s of stunServers) iceServers.push({ urls: s });

  const turnSecret = env.TURN_SECRET;
  const staticUser = env.TURN_USERNAME;
  const staticPass = env.TURN_PASSWORD;
  const ttl = Number(env.TURN_TTL || "3600");

  if (turnServers.length > 0) {
    if (turnSecret) {
      const { username, credential } = generateTurnRestCredentials(
        turnSecret,
        clientId,
        ttl,
      );
      for (const turnUrl of turnServers) {
        iceServers.push({ urls: turnUrl, username, credential, ttl });
      }
      return iceServers;
    }

    if (staticUser && staticPass) {
      for (const turnUrl of turnServers) {
        iceServers.push({
          urls: turnUrl,
          username: staticUser,
          credential: staticPass,
        });
      }
      return iceServers;
    }

    for (const turnUrl of turnServers) {
      iceServers.push({ urls: turnUrl });
    }
  }

  return iceServers;
}

export default {
  getIceServersForClient,
  getIceServersSync,
  attachIceServersMiddleware,
  // for testing or debugging:
  generateTurnRestCredentials,
};
