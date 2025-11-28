import { Router } from "express";
import {
  initiateCall,
  answerCall,
  rejectCall,
  endCall,
  getCallLogs,
  validateInitiate,
  validateAnswer,
  validateEnd,
} from "../controllers/call.controller";
import { requireAuth } from "../middlewares/auth";

const router = Router();

/**
 * Routes
 *
 * - All routes require authentication (simple bearer userId-based auth).
 * - Validation middleware runs before controllers.
 */

router.post("/initiate", requireAuth, validateInitiate, initiateCall);
router.post("/answer", requireAuth, validateAnswer, answerCall);
router.post("/reject", requireAuth, rejectCall);
router.post("/end", requireAuth, validateEnd, endCall);
router.get("/logs", requireAuth, getCallLogs);

export default router;
