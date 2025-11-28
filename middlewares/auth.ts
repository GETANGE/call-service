import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

/**
 * Extend Express Request to carry a resolved userId when authenticated.
 */
export interface AuthenticatedRequest extends Request {
  userId?: string;
}

/**
 * Extracts a user identifier from the Authorization header.
 *
 * Supported header formats:
 * - Authorization: Bearer <token>    (when JWT_SECRET configured, token is treated as a JWT)
 * - Authorization: <token>           (when no JWT_SECRET, token is treated as userId)
 *
 * Returns null when no suitable value is found or when JWT verification fails.
 */
export function getUserIdFromHeader(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth) return null;

  // Accept either "Bearer <token>" or just "<token>"
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : auth.trim();

  // Basic sanity checks
  if (!token) return null;

  const secret = process.env.JWT_SECRET;
  if (secret) {
    // When a JWT_SECRET is provided, treat the header token as a JWT and verify it.
    try {
      const payload = jwt.verify(token, secret) as any;
      // Prefer standard `sub` claim, fallback to common fields.
      const userId = payload?.sub || payload?.userId || payload?.id;
      if (!userId) {
        // Verified token but no recognizable user identifier inside
        return null;
      }
      return String(userId);
    } catch (err: any) {
      // Invalid JWT -> treat as unauthenticated
      // eslint-disable-next-line no-console
      console.warn?.(`JWT verification failed: ${err?.message || err}`);
      return null;
    }
  }

  // Fallback behavior (legacy): treat raw token as userId
  return token;
}

/**
 * Require authentication middleware.
 *
 * Attaches `userId` to the request (`(req as AuthenticatedRequest).userId`) when present,
 * otherwise responds with HTTP 401.
 *
 * NOTE: This middleware will honour JWT verification when `JWT_SECRET` is configured.
 */
export function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Response | void {
  const userId = getUserIdFromHeader(req);
  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  // Attach to request for downstream handlers
  (req as AuthenticatedRequest).userId = userId;

  // Optionally log the authenticated user for audit/debug
  // Keep logging minimal to avoid sensitive data exposure in production
  // eslint-disable-next-line no-console
  console.debug?.(`Authenticated request for userId=${userId}`);

  return next();
}

/**
 * Optional authentication middleware.
 *
 * If an Authorization header is present and valid, attaches `userId` to request.
 * Otherwise proceeds without failing (useful for public endpoints that behave differently for
 * authenticated users).
 *
 * This will attempt JWT verification when `JWT_SECRET` is set; if verification fails, no userId is attached.
 */
export function optionalAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const userId = getUserIdFromHeader(req);
  if (userId) {
    (req as AuthenticatedRequest).userId = userId;
    // eslint-disable-next-line no-console
    console.debug?.(`Optional auth attached userId=${userId}`);
  }
  return next();
}

export default requireAuth;
