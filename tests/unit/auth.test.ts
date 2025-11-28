import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createResponse } from "node-mocks-http";

//
// Mocks
//
const mockEmit = vi.fn();
const mockTo = vi.fn().mockImplementation((room: string) => ({ emit: mockEmit }));
const mockSocket = { to: mockTo };

vi.mock("../../configs/socket.config", () => {
  return {
    getSocket: () => mockSocket,
  };
});

// Mock Prisma client (default export)
const mockCallLogCreate = vi.fn().mockResolvedValue({
  id: 1,
  fromUser: "alice",
  toUser: "bob",
  durationSeconds: 42,
});
const mockFindMany = vi.fn().mockResolvedValue([
  { id: 1, fromUser: "alice", toUser: "bob", durationSeconds: 42 },
]);

vi.mock("../../configs/prisma.client", () => {
  return {
    default: {
      callLog: {
        create: mockCallLogCreate,
        findMany: mockFindMany,
      },
    },
  };
});

//
// Imports under test (after mocks)
//
import {
  validateInitiate,
  validateAnswer,
  validateEnd,
  initiateCall,
  answerCall,
  endCall,
  getCallLogs,
} from "../../controllers/call.controller";
import { requireAuth, getUserIdFromHeader } from "../../middlewares/auth";

beforeEach(() => {
  vi.resetAllMocks();
});

function getJsonFromRes(res: any) {
  const data = res._getData?.() ?? (res as any)._getJSON?.() ?? (res as any)._getBody?.();
  if (!data) return null;
  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch {
      return data;
    }
  }
  return data;
}

describe("auth middleware", () => {
  it("rejects requests without Authorization header", () => {
    const req = createRequest({
      method: "GET",
      url: "/",
    });
    const res: any = createResponse();
    const next = vi.fn();

    requireAuth(req as any, res, next);

    expect(res._getStatusCode()).toBe(401);
    const body = getJsonFromRes(res);
    expect(body).toMatchObject({ message: "Unauthorized" });
    expect(next).not.toHaveBeenCalled();
  });

  it("accepts requests with Bearer token and attaches userId", () => {
    const req: any = createRequest({
      method: "GET",
      url: "/",
      headers: { authorization: "Bearer user-123" },
    });
    const res: any = createResponse();
    const next = vi.fn();

    requireAuth(req, res, next);

    expect(next).toHaveBeenCalled();
    expect((req as any).userId).toBe("user-123");
  });

  it("parses plain token header (no Bearer)", () => {
    const req: any = createRequest({
      method: "GET",
      url: "/",
      headers: { authorization: "user-plain" },
    });
    const res: any = createResponse();
    const next = vi.fn();

    requireAuth(req, res, next);

    expect(next).toHaveBeenCalled();
    expect((req as any).userId).toBe("user-plain");
  });

  it("getUserIdFromHeader returns null when header missing", () => {
    const req = createRequest({});
    expect(getUserIdFromHeader(req as any)).toBeNull();
  });

  it("getUserIdFromHeader extracts token correctly", () => {
    const req = createRequest({ headers: { authorization: "Bearer X" } });
    expect(getUserIdFromHeader(req as any)).toBe("X");
  });
});

describe("validation middlewares (Zod)", () => {
  it("validateInitiate rejects missing receiverId", () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/initiate",
      body: { callerId: "alice" }, // missing receiverId
    });
    const res: any = createResponse();
    const next = vi.fn();

    validateInitiate(req, res, next);

    expect(res._getStatusCode()).toBe(400);
    const body = getJsonFromRes(res);
    expect(body).toHaveProperty("error");
    expect(next).not.toHaveBeenCalled();
  });

  it("validateInitiate accepts valid body and sets validatedBody", () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/initiate",
      body: { callerId: "alice", receiverId: "bob", offer: { sdp: "x" } },
    });
    const res: any = createResponse();
    const next = vi.fn();

    validateInitiate(req, res, next);

    expect(next).toHaveBeenCalled();
    expect((req as any).validatedBody).toMatchObject({
      callerId: "alice",
      receiverId: "bob",
      offer: { sdp: "x" },
    });
  });

  it("validateAnswer rejects missing fields", () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/answer",
      body: { callId: "c1", answer: {} }, // missing callerId
    });
    const res: any = createResponse();
    const next = vi.fn();

    validateAnswer(req, res, next);

    expect(res._getStatusCode()).toBe(400);
    expect(next).not.toHaveBeenCalled();
  });

  it("validateAnswer accepts valid body", () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/answer",
      body: { callId: "c1", answer: { sdp: "s" }, callerId: "alice" },
    });
    const res: any = createResponse();
    const next = vi.fn();

    validateAnswer(req, res, next);

    expect(next).toHaveBeenCalled();
    expect((req as any).validatedBody).toMatchObject({
      callId: "c1",
      answer: { sdp: "s" },
      callerId: "alice",
    });
  });

  it("validateEnd rejects missing fromUser/toUser", () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/end",
      body: { fromUser: "alice" }, // missing toUser
    });
    const res: any = createResponse();
    const next = vi.fn();

    validateEnd(req, res, next);

    expect(res._getStatusCode()).toBe(400);
    expect(next).not.toHaveBeenCalled();
  });

  it("validateEnd accepts valid body", () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/end",
      body: { fromUser: "alice", toUser: "bob", durationSeconds: 10 },
    });
    const res: any = createResponse();
    const next = vi.fn();

    validateEnd(req, res, next);

    expect(next).toHaveBeenCalled();
    expect((req as any).validatedBody).toMatchObject({
      fromUser: "alice",
      toUser: "bob",
      durationSeconds: 10,
    });
  });
});

describe("controllers (emit + persistence)", () => {
  it("initiateCall emits incoming-call and returns 200", async () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/initiate",
      body: { callerId: "alice", receiverId: "bob", offer: { sdp: "o" } },
    });
    const res: any = createResponse();
    const next = vi.fn();

    await initiateCall(req, res, next);

    expect(mockTo).toHaveBeenCalledWith("bob");
    expect(mockEmit).toHaveBeenCalled();
    const emitArgs = mockEmit.mock.calls[0];
    expect(emitArgs[0]).toBe("incoming-call");
    const payload = emitArgs[1];
    expect(payload).toHaveProperty("callId");
    expect(payload.from).toBe("alice");
    expect(payload.offer).toEqual({ sdp: "o" });
    expect(res._getStatusCode()).toBe(200);
    const body = getJsonFromRes(res);
    expect(body).toMatchObject({ message: "Call initiated" });
  });

  it("answerCall emits call-answered to caller and returns 200", async () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/answer",
      body: { callId: "c1", answer: { sdp: "a" }, callerId: "alice", room: "room1" },
    });
    const res: any = createResponse();
    const next = vi.fn();

    await answerCall(req, res, next);

    expect(mockTo).toHaveBeenCalledWith("alice");
    expect(mockEmit).toHaveBeenCalledWith("call-answered", {
      callId: "c1",
      answer: { sdp: "a" },
      room: "room1",
    });
    expect(res._getStatusCode()).toBe(200);
    const body = getJsonFromRes(res);
    expect(body).toMatchObject({ message: "Call answered" });
  });

  it("endCall persists callLog and emits call-ended when room provided", async () => {
    const req: any = createRequest({
      method: "POST",
      url: "/call/end",
      body: {
        callId: "c1",
        room: "call_c1",
        fromUser: "alice",
        toUser: "bob",
        durationSeconds: 42,
      },
    });
    const res: any = createResponse();
    const next = vi.fn();

    await endCall(req, res, next);

    expect(mockCallLogCreate).toHaveBeenCalledWith({
      data: {
        fromUser: "alice",
        toUser: "bob",
        durationSeconds: 42,
      },
    });

    expect(mockTo).toHaveBeenCalledWith("call_c1");
    expect(mockEmit).toHaveBeenCalledWith("call-ended", {
      callId: "c1",
      record: {
        id: 1,
        fromUser: "alice",
        toUser: "bob",
        durationSeconds: 42,
      },
    });

    expect(res._getStatusCode()).toBe(200);
    const body = getJsonFromRes(res);
    expect(body).toMatchObject({ message: "Call ended" });
    expect(body.record).toBeDefined();
    expect(body.record).toMatchObject({ fromUser: "alice", toUser: "bob" });
  });

  it("getCallLogs returns paginated logs", async () => {
    const req: any = createRequest({
      method: "GET",
      url: "/call/logs",
      query: { page: "1", limit: "10" },
    });
    const res: any = createResponse();
    const next = vi.fn();

    await getCallLogs(req, res, next);

    expect(mockFindMany).toHaveBeenCalled();
    expect(res._getStatusCode()).toBe(200);
    const body = getJsonFromRes(res);
    expect(body).toHaveProperty("logs");
    expect(Array.isArray(body.logs)).toBe(true);
  });
});
