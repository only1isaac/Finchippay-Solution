/**
 * src/services/multiSigSocketService.js
 *
 * WebSocket service for real-time collaborative multi-sig proposal editing
 * (Issue #84).
 *
 * Architecture
 * ────────────
 * Each proposal XDR hash maps to a "room".  When a signer opens
 * /multi-sig-sign they connect to the WebSocket endpoint at
 *   ws://…/api/multisig/ws?proposalId=<id>&publicKey=<G…>
 *
 * The server keeps an in-memory room per proposal (no persistence) and
 * fans out events to every connected client:
 *
 *   • signer_joined    — someone came online
 *   • signer_left      — someone went offline
 *   • approval_update  — a new signature was added
 *   • chat_message     — in-proposal chat (last 50 stored per room)
 *   • presence         — periodic heartbeat listing online signers
 *
 * Security
 * ────────
 * The publicKey parameter is treated as an opaque display identifier only —
 * Freighter wallet signing is the actual trust anchor.  No auth token is
 * required for the WebSocket because no on-chain mutation happens here.
 */

"use strict";

const { WebSocketServer } = require("ws");
const logger = require("../utils/logger");

// ─── Constants ────────────────────────────────────────────────────────────────

const PING_INTERVAL_MS = 25_000;
const MAX_CHAT_MESSAGES = 50;
const MAX_MESSAGE_LENGTH = 500;

// ─── In-memory room store ─────────────────────────────────────────────────────

/**
 * proposalId → {
 *   clients: Map<ws, { publicKey, joinedAt }>,
 *   chatHistory: Array<ChatMessage>,
 *   approvals: Map<publicKey, { signedAt }>,
 * }
 */
const rooms = new Map();

function getOrCreateRoom(proposalId) {
  if (!rooms.has(proposalId)) {
    rooms.set(proposalId, {
      clients: new Map(),
      chatHistory: [],
      approvals: new Map(),
    });
  }
  return rooms.get(proposalId);
}

function deleteRoomIfEmpty(proposalId) {
  const room = rooms.get(proposalId);
  if (room && room.clients.size === 0) {
    rooms.delete(proposalId);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Sanitize any user-supplied string. Strip CR/LF and HTML-risky characters. */
function sanitize(str) {
  if (typeof str !== "string") return "";
  return str
    .replace(/[\r\n]/g, " ")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, MAX_MESSAGE_LENGTH);
}

function send(ws, payload) {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    logger.warn({ err }, "multiSigSocket: failed to send message");
  }
}

function broadcastToRoom(room, payload, excludeWs = null) {
  for (const [client] of room.clients) {
    if (client !== excludeWs) {
      send(client, payload);
    }
  }
}

function broadcastPresence(proposalId) {
  const room = rooms.get(proposalId);
  if (!room) return;
  const signers = Array.from(room.clients.values()).map((c) => c.publicKey);
  const payload = {
    type: "presence",
    proposalId,
    onlineSigners: signers,
    onlineCount: signers.length,
  };
  broadcastToRoom(room, payload);
}

// ─── Exported API ─────────────────────────────────────────────────────────────

/**
 * Record a newly collected approval from within the HTTP layer (e.g. when
 * a co-signer submits their XDR via REST) and broadcast to all room clients.
 */
function notifyApproval(proposalId, publicKey) {
  const room = rooms.get(proposalId);
  if (!room) return;
  room.approvals.set(publicKey, { signedAt: Date.now() });
  broadcastToRoom(room, {
    type: "approval_update",
    proposalId,
    publicKey: sanitize(publicKey),
    signedAt: Date.now(),
    signerCount: room.approvals.size,
  });
}

/** Number of connected clients across all rooms (useful for metrics). */
function totalConnections() {
  let total = 0;
  for (const room of rooms.values()) total += room.clients.size;
  return total;
}

/** Number of active rooms. */
function activeRoomCount() {
  return rooms.size;
}

// ─── WebSocket server setup ───────────────────────────────────────────────────

/**
 * Attach the WebSocket server to the existing Node `http.Server` instance that
 * Express is using.  All WS connections come in on the same port as REST.
 *
 * @param {import('http').Server} httpServer — the value returned by app.listen()
 */
function attach(httpServer) {
  const wss = new WebSocketServer({
    server: httpServer,
    path: "/api/multisig/ws",
    // Limit frame size to 16 KB to prevent memory exhaustion
    maxPayload: 16 * 1024,
  });

  // Ping all clients every 25 s to detect stale connections
  const pingInterval = setInterval(() => {
    for (const room of rooms.values()) {
      for (const [client] of room.clients) {
        if (!client.isAlive) {
          client.terminate();
          continue;
        }
        client.isAlive = false;
        client.ping();
      }
    }
  }, PING_INTERVAL_MS);

  wss.on("close", () => clearInterval(pingInterval));

  wss.on("connection", (ws, req) => {
    // Parse query params: ?proposalId=…&publicKey=G…
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const proposalId = sanitize(url.searchParams.get("proposalId") || "");
    const publicKey = sanitize(url.searchParams.get("publicKey") || "anonymous");

    if (!proposalId) {
      ws.close(1008, "proposalId required");
      return;
    }

    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });

    const room = getOrCreateRoom(proposalId);
    room.clients.set(ws, { publicKey, joinedAt: Date.now() });

    logger.info(
      { proposalId, publicKey },
      "multiSigSocket: client joined room",
    );

    // ── Welcome the new client ──────────────────────────────────────────────

    // 1. Send existing chat history
    send(ws, {
      type: "chat_history",
      proposalId,
      messages: room.chatHistory,
    });

    // 2. Send current approval map
    send(ws, {
      type: "approval_snapshot",
      proposalId,
      approvals: Object.fromEntries(room.approvals),
    });

    // 3. Tell everyone (including the new client) the updated presence
    broadcastPresence(proposalId);

    // 4. Tell others a new signer joined
    broadcastToRoom(
      room,
      { type: "signer_joined", proposalId, publicKey, joinedAt: Date.now() },
      ws, // exclude the joiner from this notification
    );

    // ── Message handler ─────────────────────────────────────────────────────

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        send(ws, { type: "error", message: "Invalid JSON" });
        return;
      }

      switch (msg.type) {
        case "chat_message": {
          const text = sanitize(msg.text);
          if (!text) return;

          const chatMsg = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            proposalId,
            publicKey,
            text,
            timestamp: Date.now(),
          };

          // Rotate: keep at most MAX_CHAT_MESSAGES
          room.chatHistory.push(chatMsg);
          if (room.chatHistory.length > MAX_CHAT_MESSAGES) {
            room.chatHistory.shift();
          }

          broadcastToRoom(room, { type: "chat_message", ...chatMsg });
          break;
        }

        case "approval_update": {
          // A signer reports they have signed; broadcast to all in room
          room.approvals.set(publicKey, { signedAt: Date.now() });
          const payload = {
            type: "approval_update",
            proposalId,
            publicKey,
            signedAt: Date.now(),
            signerCount: room.approvals.size,
          };
          broadcastToRoom(room, payload);
          break;
        }

        case "ping":
          send(ws, { type: "pong" });
          break;

        default:
          send(ws, { type: "error", message: "Unknown message type" });
      }
    });

    // ── Cleanup on disconnect ───────────────────────────────────────────────

    ws.on("close", () => {
      room.clients.delete(ws);
      broadcastToRoom(room, {
        type: "signer_left",
        proposalId,
        publicKey,
        leftAt: Date.now(),
      });
      broadcastPresence(proposalId);
      deleteRoomIfEmpty(proposalId);
      logger.info({ proposalId, publicKey }, "multiSigSocket: client left room");
    });

    ws.on("error", (err) => {
      logger.warn({ err, proposalId, publicKey }, "multiSigSocket: client error");
      room.clients.delete(ws);
      deleteRoomIfEmpty(proposalId);
    });
  });

  logger.info("multiSigSocket: WebSocket server attached at /api/multisig/ws");
  return wss;
}

module.exports = {
  attach,
  notifyApproval,
  totalConnections,
  activeRoomCount,
  // Exposed for testing
  _rooms: rooms,
};
