import type { Request, Response, NextFunction } from "express";
import { getSocket } from "../configs/socket.config";
import prisma from "../configs/prisma.client";

/**
 * Simple validation middlewares to keep controllers focused on logic.
 */
export const validateInitiate = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const { callerId, receiverId } = req.body;
  const inferredCaller = (req as any).userId;
  if (!callerId && !inferredCaller) {
    return res
      .status(400)
      .json({ message: "Missing callerId (or authenticate to infer it)" });
  }
  if (!receiverId) {
    return res.status(400).json({ message: "Missing receiverId" });
  }
  next();
};

export const validateAnswer = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const { callId, answer, callerId } = req.body;
  if (!callId || !callerId || !answer) {
    return res
      .status(400)
      .json({ message: "Missing required fields: callId, callerId, answer" });
  }
  next();
};

export const validateEnd = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const { fromUser, toUser } = req.body;
  if (!fromUser || !toUser) {
    return res.status(400).json({ message: "Missing fromUser or toUser" });
  }
  next();
};

/**
 * Controllers
 */

/**
 * Initiate a call.
 * Body: { callerId?, receiverId, offer? }
 * If the request is authenticated, the middleware `requireAuth` may have set req.userId
 */
export const initiateCall = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { callerId: bodyCallerId, receiverId, offer } = req.body;
    const callerId = (req as any).userId || bodyCallerId;

    if (!callerId || !receiverId) {
      return res
        .status(400)
        .json({ message: "Missing callerId or receiverId" });
    }

    const callId = `${callerId}-${receiverId}-${Date.now()}`;
    const callRoom = `call_${callId}`;

    // Notify receiver (they should be joined to a personal room with their userId)
    getSocket().to(receiverId).emit("incoming-call", {
      callId,
      from: callerId,
      offer,
      room: callRoom,
    });

    return res
      .status(200)
      .json({ message: "Call initiated", callId, callRoom });
  } catch (error) {
    next(error);
  }
};

/**
 * Answer a call.
 * Body: { callId, answer, room, callerId }
 */
export const answerCall = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { callId, answer, room, callerId } = req.body;
    if (!callId || !callerId) {
      return res.status(400).json({ message: "Missing callId or callerId" });
    }

    getSocket().to(callerId).emit("call-answered", { callId, answer, room });
    return res.status(200).json({ message: "Call answered", callId });
  } catch (error) {
    next(error);
  }
};

/**
 * Reject a call.
 * Body: { callId, callerId?, receiverId? }
 */
export const rejectCall = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { callId, callerId, receiverId } = req.body;
    if (!callId) {
      return res.status(400).json({ message: "Missing callId" });
    }

    if (callerId) getSocket().to(callerId).emit("call-rejected", { callId });
    if (receiverId)
      getSocket().to(receiverId).emit("call-rejected", { callId });

    return res.status(200).json({ message: "Call rejected", callId });
  } catch (error) {
    next(error);
  }
};

/**
 * End a call and persist a CallLog.
 * Body: { callId?, room?, fromUser, toUser, durationSeconds? }
 */
export const endCall = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { callId, room, fromUser, toUser, durationSeconds } = req.body;
    if (!fromUser || !toUser) {
      return res.status(400).json({ message: "Missing fromUser or toUser" });
    }

    // Persist call log (schema: CallLog with fromUser, toUser, durationSeconds)
    const record = await prisma.callLog.create({
      data: {
        fromUser,
        toUser,
        durationSeconds:
          typeof durationSeconds === "number" ? durationSeconds : null,
      },
    });

    if (room) {
      getSocket().to(room).emit("call-ended", { callId, record });
    }

    return res.status(200).json({ message: "Call ended", callId, record });
  } catch (error) {
    next(error);
  }
};

/**
 * Get call logs (paginated).
 * Query: ?page=1&limit=50
 */
export const getCallLogs = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const page = Math.max(Number(req.query.page) || 1, 1);

    const logs = await prisma.callLog.findMany({
      take: limit,
      skip: (page - 1) * limit,
      orderBy: { createdAt: "desc" },
    });

    return res.status(200).json({ page, limit, logs });
  } catch (error) {
    next(error);
  }
};
