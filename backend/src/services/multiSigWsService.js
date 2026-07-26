/**
 * src/services/multiSigWsService.js
 *
 * WebSocket service for real-time collaborative multi-sig proposal editing.
 *
 * Features:
 *  - Proposal rooms: each proposal_id gets its own room.
 *  - Online presence: tracks which signers are currently viewing a proposal.
 *  - Signer status: broadcasts "Signed" / "Pending" state changes in real-time.
 *  - Proposal chat: in-room chat scoped to the proposal, last 50 messages kept
 *    in memory (out of scope: persistent history).
 *  - Auto-broadcasts approval events so all connected clients update without
 *    a page refresh.
 *
 * Message protocol (JSON over WebSocket):
 *
 *  Client → Server:
 *    { type: "join",     proposalId, publicKey }
 *    { type: "leave",    proposalId, publicKey }
 *    { type: "chat",     proposalId, publicKey, text }
 *    { type: "approved", proposalId, publicKey }   // broadcast after signing
 *    { type: "ping" }
 *
 *  Server → Client:
 *    { type: "joined",          proposalId, publicKey, onlineSigners, chat }
 *    { type: "presence",        proposalId, onlineSigners }
 *    { type: "chat",            proposalId, publicKey, text, timestamp }
 *    { type: "signer_status",   proposalId, publicKey, status }   // "signed"|"pending"
 *    { type: "approval_update", proposalId, signaturesCollected, threshold }
 *    { type: "pong" }
 *    { type: "error",           message }
 */

"use strict";

const { WebSocketServer } = require("ws");
const logger = require("../utils/logger");

const MAX_CHAT_MESSAGES = 50;
const MAX_TEXT_LENGTH = 500;

/**
 * In-memory store.
 *
 * rooms: Map<proposalId, {
 *   onlineSigners: Set<publicKey>,
 *   signerStatus:  Map<publicKey, "signed"|"pending">,
 *   chat:          Array<{ publicKey, text, timestamp }>,
 *   clients:       Set<WebSocket>,
 *   approvalState: { signaturesCollected: number, threshold: number } | null,
 * }>
 */
const rooms = new Map();

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Strip log-injection characters from values used in logs. */
function safe(v) {
  return String(v ?? "").replace(/[\r\n]/g, "").slice(0, 128);
}

/** Send a JSON payload to a single client (best-effort). */
function send(ws, payload) {
  try {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  } catch (err) {
    logger.error({ err }, "multiSigWs: send error");
  }
}

/** Broadcast a JSON payload to every client in a room. */
function broadcast(proposalId, payload) {
  const room = rooms.get(proposalId);
  if (!room) return;
  for (const ws of room.clients) {
    send(ws, payload);
  }
}

/** Broadcast to all clients in a room except one. */
function broadcastExcept(proposalId, excludeWs, payload) {
  const room = rooms.get(proposalId);
  if (!room) return;
  for (const ws of room.clients) {
    if (ws !== excludeWs) send(ws, payload);
  }
}

/** Return or create the room for a given proposalId. */
function getOrCreateRoom(proposalId) {
  if (!rooms.has(proposalId)) {
    rooms.set(proposalId, {
      onlineSigners: new Set(),
      signerStatus: new Map(),
      chat: [],
      clients: new Set(),
      approvalState: null,
    });
  }
  return rooms.get(proposalId);
}

/** Delete a room when it is empty (no connected clients). */
function maybePruneRoom(proposalId) {
  const room = rooms.get(proposalId);
  if (room && room.clients.size === 0) {
    rooms.delete(proposalId);
    logger.info({ proposalId: safe(proposalId) }, "multiSigWs: room pruned");
  }
}

/** Serialize room presence as an array for wire format. */
function presenceList(room) {
  return Array.from(room.onlineSigners).map((pk) => ({
    publicKey: pk,
    status: room.signerStatus.get(pk) ?? "pending",
  }));
}

// ─── Message handlers ─────────────────────────────────────────────────────────

function handleJoin(ws, { proposalId, publicKey }) {
  if (!proposalId || !publicKey) {
    return send(ws, { type: "error", message: "join requires proposalId and publicKey" });
  }

  const room = getOrCreateRoom(proposalId);
  room.clients.add(ws);
  room.onlineSigners.add(publicKey);

  // Attach metadata to the socket so we can clean up on disconnect.
  ws._multiSig = ws._multiSig || {};
  // A client can only be in one proposal room at a time.
  ws._multiSig.proposalId = proposalId;
  ws._multiSig.publicKey = publicKey;

  logger.info(
    { proposalId: safe(proposalId), publicKey: safe(publicKey) },
    "multiSigWs: signer joined",
  );

  // Welcome the joining client with the current room snapshot.
  send(ws, {
    type: "joined",
    proposalId,
    publicKey,
    onlineSigners: presenceList(room),
    chat: room.chat.slice(-MAX_CHAT_MESSAGES),
    approvalState: room.approvalState,
  });

  // Tell everyone else about the new arrival.
  broadcastExcept(proposalId, ws, {
    type: "presence",
    proposalId,
    onlineSigners: presenceList(room),
  });
}

function handleLeave(ws, { proposalId, publicKey }) {
  const room = rooms.get(proposalId);
  if (!room) return;

  room.clients.delete(ws);
  room.onlineSigners.delete(publicKey);

  broadcast(proposalId, {
    type: "presence",
    proposalId,
    onlineSigners: presenceList(room),
  });

  maybePruneRoom(proposalId);

  logger.info(
    { proposalId: safe(proposalId), publicKey: safe(publicKey) },
    "multiSigWs: signer left",
  );
}

function handleChat(ws, { proposalId, publicKey, text }) {
  if (!proposalId || !publicKey || !text) {
    return send(ws, { type: "error", message: "chat requires proposalId, publicKey, and text" });
  }

  const sanitizedText = String(text).slice(0, MAX_TEXT_LENGTH).trim();
  if (!sanitizedText) {
    return send(ws, { type: "error", message: "chat text cannot be empty" });
  }

  const room = getOrCreateRoom(proposalId);

  const message = { publicKey, text: sanitizedText, timestamp: Date.now() };
  room.chat.push(message);

  // Keep only the last MAX_CHAT_MESSAGES.
  if (room.chat.length > MAX_CHAT_MESSAGES) {
    room.chat.splice(0, room.chat.length - MAX_CHAT_MESSAGES);
  }

  broadcast(proposalId, { type: "chat", proposalId, ...message });
}

function handleApproved(ws, { proposalId, publicKey }) {
  if (!proposalId || !publicKey) {
    return send(ws, { type: "error", message: "approved requires proposalId and publicKey" });
  }

  const room = getOrCreateRoom(proposalId);
  room.signerStatus.set(publicKey, "signed");

  // Update approval counters.
  const signaturesCollected = Array.from(room.signerStatus.values()).filter(
    (s) => s === "signed",
  ).length;

  if (room.approvalState) {
    room.approvalState.signaturesCollected = signaturesCollected;
  }

  broadcast(proposalId, {
    type: "signer_status",
    proposalId,
    publicKey,
    status: "signed",
  });

  if (room.approvalState) {
    broadcast(proposalId, {
      type: "approval_update",
      proposalId,
      signaturesCollected,
      threshold: room.approvalState.threshold,
    });
  }

  logger.info(
    { proposalId: safe(proposalId), publicKey: safe(publicKey) },
    "multiSigWs: signer approved",
  );
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Attach the WebSocket server to an existing http.Server.
 * Called from server.js after app.listen().
 *
 * @param {import('http').Server} httpServer
 * @returns {WebSocketServer}
 */
function attach(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: "/ws/multi-sig" });

  wss.on("connection", (ws, req) => {
    logger.info(
      { ip: safe(req.socket?.remoteAddress) },
      "multiSigWs: client connected",
    );

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send(ws, { type: "error", message: "Invalid JSON" });
      }

      switch (msg.type) {
        case "join":
          handleJoin(ws, msg);
          break;
        case "leave":
          handleLeave(ws, msg);
          break;
        case "chat":
          handleChat(ws, msg);
          break;
        case "approved":
          handleApproved(ws, msg);
          break;
        case "ping":
          send(ws, { type: "pong" });
          break;
        default:
          send(ws, { type: "error", message: `Unknown message type: ${msg.type}` });
      }
    });

    ws.on("close", () => {
      const meta = ws._multiSig;
      if (meta?.proposalId && meta?.publicKey) {
        handleLeave(ws, meta);
      }
      logger.info("multiSigWs: client disconnected");
    });

    ws.on("error", (err) => {
      logger.error({ err }, "multiSigWs: WebSocket error");
    });
  });

  wss.on("error", (err) => {
    logger.error({ err }, "multiSigWs: WebSocketServer error");
  });

  logger.info("multiSigWs: WebSocket server listening at /ws/multi-sig");
  return wss;
}

/**
 * Set (or update) the approval state for a proposal room.
 * Called externally when a proposal is created or approved via REST.
 *
 * @param {string} proposalId
 * @param {{ signaturesCollected: number, threshold: number }} state
 */
function setApprovalState(proposalId, state) {
  const room = getOrCreateRoom(proposalId);
  room.approvalState = { ...state };
  broadcast(proposalId, {
    type: "approval_update",
    proposalId,
    ...state,
  });
}

/** Return the number of online signers for a proposal (for health checks / tests). */
function onlineCount(proposalId) {
  return rooms.get(proposalId)?.onlineSigners.size ?? 0;
}

/** Return a copy of the chat history for a proposal (for tests). */
function chatHistory(proposalId) {
  return [...(rooms.get(proposalId)?.chat ?? [])];
}

/** Clear all in-memory rooms — used between tests. */
function reset() {
  rooms.clear();
}

module.exports = {
  attach,
  setApprovalState,
  onlineCount,
  chatHistory,
  reset,
  // Exposed for unit-testing handlers without a real HTTP server.
  _rooms: rooms,
};
