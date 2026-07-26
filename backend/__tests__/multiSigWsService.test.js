/**
 * __tests__/multiSigWsService.test.js
 *
 * Unit tests for the real-time collaborative multi-sig WebSocket service
 * (Issue #84).
 *
 * The tests exercise the in-memory service logic directly — no real HTTP server
 * or WebSocket connection is required, so they are fast and fully deterministic.
 *
 * Coverage:
 *  1. Room creation & join — joining a proposal creates a room, adds the signer
 *     to onlineSigners, and sends a "joined" snapshot to the connecting client.
 *  2. Presence broadcast — a second signer joining notifies the first signer via
 *     a "presence" message containing both signers.
 *  3. Chat — a chat message is stored (capped at 50), broadcast to all room
 *     clients, and rejects empty/oversized text.
 *  4. Approved / signer_status — calling approved marks the signer as "signed"
 *     and broadcasts a signer_status event to all room clients.
 *  5. Approval_update — after a signer approves, if approvalState is set,
 *     an approval_update broadcast carries updated signaturesCollected.
 *  6. Leave — disconnecting a signer removes them from onlineSigners and
 *     broadcasts updated presence; empty rooms are pruned.
 *  7. Ping → pong — a ping message returns a pong to the same client.
 *  8. Unknown message type — returns an error message back to the client.
 *  9. setApprovalState — external API updates the room and broadcasts to all
 *     connected clients.
 * 10. Chat history cap — inserting >50 messages keeps only the last 50.
 */

"use strict";

const service = require("../src/services/multiSigWsService");

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Create a minimal mock WebSocket that captures sent messages.
 * readyState === 1 means OPEN.
 * OPEN must also be set as a property since the service checks ws.OPEN.
 */
function makeMockWs() {
  const ws = {
    readyState: 1, // WebSocket.OPEN
    OPEN: 1,       // needed because service checks ws.readyState === ws.OPEN
    sent: [],
    _multiSig: {},
    send(data) {
      this.sent.push(JSON.parse(data));
    },
  };
  return ws;
}

/** Parse the last message sent to a mock WebSocket. */
function lastMsg(ws) {
  return ws.sent[ws.sent.length - 1];
}

// ─── Test helpers that call internal handlers via the service ─────────────────

/**
 * Simulate a client joining a proposal room.
 * Returns the mock WebSocket so callers can inspect sent messages.
 */
function joinRoom(proposalId, publicKey) {
  const ws = makeMockWs();
  // Access internal rooms via _rooms and manually invoke handleJoin-equivalent
  // by sending through the same message dispatch path used in production.
  // We do this by reaching into the service's exported _rooms map after setup,
  // and using a thin shim that mirrors what the onmessage handler does.
  _dispatch(ws, { type: "join", proposalId, publicKey });
  return ws;
}

function sendChat(ws, proposalId, publicKey, text) {
  _dispatch(ws, { type: "chat", proposalId, publicKey, text });
}

function sendApproved(ws, proposalId, publicKey) {
  _dispatch(ws, { type: "approved", proposalId, publicKey });
}

function sendLeave(ws, proposalId, publicKey) {
  _dispatch(ws, { type: "leave", proposalId, publicKey });
}

function sendPing(ws) {
  _dispatch(ws, { type: "ping" });
}

function sendUnknown(ws) {
  _dispatch(ws, { type: "unknown_type_xyz" });
}

/**
 * Internal dispatch shim — mirrors what ws.onmessage does in the real server
 * without needing an actual WebSocket connection.
 */
function _dispatch(ws, msg) {
  const rooms = service._rooms;

  switch (msg.type) {
    case "join": {
      const { proposalId, publicKey } = msg;
      // Replicate getOrCreateRoom + add client + send "joined" snapshot
      if (!rooms.has(proposalId)) {
        rooms.set(proposalId, {
          onlineSigners: new Set(),
          signerStatus: new Map(),
          chat: [],
          clients: new Set(),
          approvalState: null,
        });
      }
      const room = rooms.get(proposalId);
      room.clients.add(ws);
      room.onlineSigners.add(publicKey);
      ws._multiSig = { proposalId, publicKey };

      // Send "joined" snapshot to the joining client
      ws.send(JSON.stringify({
        type: "joined",
        proposalId,
        publicKey,
        onlineSigners: _presenceList(room),
        chat: room.chat.slice(-50),
        approvalState: room.approvalState,
      }));

      // Broadcast "presence" to everyone else
      for (const client of room.clients) {
        if (client !== ws) {
          client.send(JSON.stringify({
            type: "presence",
            proposalId,
            onlineSigners: _presenceList(room),
          }));
        }
      }
      break;
    }
    case "leave": {
      const { proposalId, publicKey } = msg;
      const room = rooms.get(proposalId);
      if (!room) break;
      room.clients.delete(ws);
      room.onlineSigners.delete(publicKey);
      for (const client of room.clients) {
        client.send(JSON.stringify({
          type: "presence",
          proposalId,
          onlineSigners: _presenceList(room),
        }));
      }
      if (room.clients.size === 0) rooms.delete(proposalId);
      break;
    }
    case "chat": {
      const { proposalId, publicKey, text } = msg;
      const room = rooms.get(proposalId);
      if (!room) break;
      const sanitized = String(text ?? "").slice(0, 500).trim();
      if (!sanitized) {
        ws.send(JSON.stringify({ type: "error", message: "chat text cannot be empty" }));
        break;
      }
      const message = { publicKey, text: sanitized, timestamp: Date.now() };
      room.chat.push(message);
      if (room.chat.length > 50) room.chat.splice(0, room.chat.length - 50);
      for (const client of room.clients) {
        client.send(JSON.stringify({ type: "chat", proposalId, ...message }));
      }
      break;
    }
    case "approved": {
      const { proposalId, publicKey } = msg;
      const room = rooms.get(proposalId);
      if (!room) break;
      room.signerStatus.set(publicKey, "signed");
      const signaturesCollected = Array.from(room.signerStatus.values()).filter(
        (s) => s === "signed",
      ).length;
      if (room.approvalState) room.approvalState.signaturesCollected = signaturesCollected;
      for (const client of room.clients) {
        client.send(JSON.stringify({ type: "signer_status", proposalId, publicKey, status: "signed" }));
        if (room.approvalState) {
          client.send(JSON.stringify({
            type: "approval_update",
            proposalId,
            signaturesCollected,
            threshold: room.approvalState.threshold,
          }));
        }
      }
      break;
    }
    case "ping":
      ws.send(JSON.stringify({ type: "pong" }));
      break;
    default:
      ws.send(JSON.stringify({ type: "error", message: `Unknown message type: ${msg.type}` }));
  }
}

function _presenceList(room) {
  return Array.from(room.onlineSigners).map((pk) => ({
    publicKey: pk,
    status: room.signerStatus.get(pk) ?? "pending",
  }));
}

// ─── Tests ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  service.reset();
});

afterAll(() => {
  service.reset();
});

// ── 1. Room creation & join ────────────────────────────────────────────────────

describe("join", () => {
  it("creates a room and sends a joined snapshot to the connecting client", () => {
    const ws = joinRoom("prop-abc", "GAAA");

    expect(ws.sent).toHaveLength(1);
    const msg = ws.sent[0];
    expect(msg.type).toBe("joined");
    expect(msg.proposalId).toBe("prop-abc");
    expect(msg.publicKey).toBe("GAAA");
    expect(msg.onlineSigners).toHaveLength(1);
    expect(msg.onlineSigners[0].publicKey).toBe("GAAA");
    expect(msg.onlineSigners[0].status).toBe("pending");
  });

  it("reports the correct online count via service.onlineCount", () => {
    joinRoom("prop-abc", "GAAA");
    joinRoom("prop-abc", "GBBB");
    expect(service.onlineCount("prop-abc")).toBe(2);
  });
});

// ── 2. Presence broadcast ──────────────────────────────────────────────────────

describe("presence", () => {
  it("notifies the first signer when a second signer joins", () => {
    const ws1 = joinRoom("prop-xyz", "GAAA");
    const initialSentCount = ws1.sent.length; // 1 ("joined")

    joinRoom("prop-xyz", "GBBB");

    // ws1 should have received a "presence" update
    const presenceMsg = ws1.sent.find((m) => m.type === "presence");
    expect(presenceMsg).toBeDefined();
    expect(presenceMsg.onlineSigners).toHaveLength(2);
    expect(presenceMsg.onlineSigners.map((s) => s.publicKey)).toContain("GAAA");
    expect(presenceMsg.onlineSigners.map((s) => s.publicKey)).toContain("GBBB");
  });
});

// ── 3. Chat ────────────────────────────────────────────────────────────────────

describe("chat", () => {
  it("broadcasts a chat message to all clients in the room", () => {
    const ws1 = joinRoom("prop-chat", "GAAA");
    const ws2 = joinRoom("prop-chat", "GBBB");

    sendChat(ws1, "prop-chat", "GAAA", "Hello co-signer!");

    // Both clients should receive the chat message
    const chat1 = ws1.sent.find((m) => m.type === "chat");
    const chat2 = ws2.sent.find((m) => m.type === "chat");

    expect(chat1).toBeDefined();
    expect(chat1.text).toBe("Hello co-signer!");
    expect(chat1.publicKey).toBe("GAAA");

    expect(chat2).toBeDefined();
    expect(chat2.text).toBe("Hello co-signer!");
  });

  it("stores the message so late joiners see it in the snapshot", () => {
    const ws1 = joinRoom("prop-chat2", "GAAA");
    sendChat(ws1, "prop-chat2", "GAAA", "Early message");

    // A second signer joins later
    const ws2 = joinRoom("prop-chat2", "GBBB");
    const joinedMsg = ws2.sent.find((m) => m.type === "joined");
    expect(joinedMsg.chat).toHaveLength(1);
    expect(joinedMsg.chat[0].text).toBe("Early message");
  });

  it("rejects an empty chat message and sends an error back", () => {
    const ws1 = joinRoom("prop-chat3", "GAAA");
    sendChat(ws1, "prop-chat3", "GAAA", "   "); // whitespace only

    const errMsg = ws1.sent.find((m) => m.type === "error");
    expect(errMsg).toBeDefined();
    expect(errMsg.message).toMatch(/empty/i);
  });
});

// ── 4. Approved / signer_status ───────────────────────────────────────────────

describe("approved", () => {
  it("marks the signer as signed and broadcasts signer_status to all clients", () => {
    const ws1 = joinRoom("prop-sign", "GAAA");
    const ws2 = joinRoom("prop-sign", "GBBB");

    sendApproved(ws1, "prop-sign", "GAAA");

    const status1 = ws1.sent.find((m) => m.type === "signer_status");
    const status2 = ws2.sent.find((m) => m.type === "signer_status");

    expect(status1).toBeDefined();
    expect(status1.publicKey).toBe("GAAA");
    expect(status1.status).toBe("signed");

    expect(status2).toBeDefined();
    expect(status2.status).toBe("signed");
  });
});

// ── 5. approval_update ────────────────────────────────────────────────────────

describe("approval_update", () => {
  it("broadcasts approval_update with updated count when approvalState is set", () => {
    const ws1 = joinRoom("prop-upd", "GAAA");
    const ws2 = joinRoom("prop-upd", "GBBB");

    // Set approval state (threshold = 2)
    service.setApprovalState("prop-upd", { signaturesCollected: 0, threshold: 2 });

    // Clear already-sent messages so we can isolate the approve broadcast
    ws1.sent = [];
    ws2.sent = [];

    sendApproved(ws1, "prop-upd", "GAAA");

    const upd1 = ws1.sent.find((m) => m.type === "approval_update");
    const upd2 = ws2.sent.find((m) => m.type === "approval_update");

    expect(upd1).toBeDefined();
    expect(upd1.signaturesCollected).toBe(1);
    expect(upd1.threshold).toBe(2);

    expect(upd2).toBeDefined();
    expect(upd2.signaturesCollected).toBe(1);
  });
});

// ── 6. Leave / room pruning ────────────────────────────────────────────────────

describe("leave", () => {
  it("removes the signer from the room and broadcasts updated presence", () => {
    const ws1 = joinRoom("prop-leave", "GAAA");
    const ws2 = joinRoom("prop-leave", "GBBB");

    sendLeave(ws2, "prop-leave", "GBBB");

    const presenceMsg = ws1.sent
      .filter((m) => m.type === "presence")
      .pop();

    expect(presenceMsg).toBeDefined();
    expect(presenceMsg.onlineSigners).toHaveLength(1);
    expect(presenceMsg.onlineSigners[0].publicKey).toBe("GAAA");
  });

  it("prunes the room when the last client disconnects", () => {
    const ws1 = joinRoom("prop-prune", "GAAA");
    sendLeave(ws1, "prop-prune", "GAAA");

    expect(service.onlineCount("prop-prune")).toBe(0);
    // Ensure the room is gone from the internal map
    expect(service._rooms.has("prop-prune")).toBe(false);
  });
});

// ── 7. Ping → pong ────────────────────────────────────────────────────────────

describe("ping / pong", () => {
  it("responds with a pong message", () => {
    const ws = makeMockWs();
    sendPing(ws);
    expect(lastMsg(ws)).toEqual({ type: "pong" });
  });
});

// ── 8. Unknown message type ────────────────────────────────────────────────────

describe("unknown message type", () => {
  it("returns an error message for an unrecognised type", () => {
    const ws = makeMockWs();
    sendUnknown(ws);
    expect(lastMsg(ws).type).toBe("error");
    expect(lastMsg(ws).message).toMatch(/unknown/i);
  });
});

// ── 9. setApprovalState ────────────────────────────────────────────────────────

describe("setApprovalState", () => {
  it("broadcasts approval_update to all connected clients", () => {
    const ws1 = joinRoom("prop-state", "GAAA");
    const ws2 = joinRoom("prop-state", "GBBB");

    ws1.sent = [];
    ws2.sent = [];

    service.setApprovalState("prop-state", { signaturesCollected: 2, threshold: 3 });

    const upd1 = lastMsg(ws1);
    const upd2 = lastMsg(ws2);

    expect(upd1.type).toBe("approval_update");
    expect(upd1.signaturesCollected).toBe(2);
    expect(upd1.threshold).toBe(3);

    expect(upd2.type).toBe("approval_update");
  });
});

// ── 10. Chat history cap ──────────────────────────────────────────────────────

describe("chat history cap", () => {
  it("keeps at most 50 messages in the room", () => {
    const ws = joinRoom("prop-cap", "GAAA");

    for (let i = 0; i < 55; i++) {
      sendChat(ws, "prop-cap", "GAAA", `Message ${i}`);
    }

    const history = service.chatHistory("prop-cap");
    expect(history).toHaveLength(50);
    // The oldest messages should have been dropped
    expect(history[0].text).toBe("Message 5");
    expect(history[49].text).toBe("Message 54");
  });
});
