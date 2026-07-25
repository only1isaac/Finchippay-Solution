/**
 * hooks/useMultiSigSocket.ts
 *
 * React hook for real-time collaborative multi-sig proposal editing (Issue #84).
 *
 * Connects to the WebSocket at
 *   ws(s)://…/api/multisig/ws?proposalId=<id>&publicKey=<G…>
 *
 * Returns:
 *  • onlineSigners   — array of public keys currently in this proposal room
 *  • approvals       — map of publicKey → { signedAt }
 *  • chatMessages    — last-50 chat messages for this proposal
 *  • isConnected     — whether the WebSocket is currently open
 *  • sendChat        — send a chat message
 *  • sendApproval    — broadcast that the local signer has signed
 */

import { useCallback, useEffect, useRef, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ChatMessage {
  id: string;
  proposalId: string;
  publicKey: string;
  text: string;
  timestamp: number;
}

export interface ApprovalRecord {
  signedAt: number;
}

export interface MultiSigSocketState {
  onlineSigners: string[];
  approvals: Record<string, ApprovalRecord>;
  chatMessages: ChatMessage[];
  isConnected: boolean;
  sendChat: (text: string) => void;
  sendApproval: () => void;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_CHAT_MESSAGES = 50;

function backoff(attempt: number) {
  return Math.min(INITIAL_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

/**
 * @param proposalId — unique identifier for the multi-sig proposal room.
 *   Use the unsigned XDR hash or any stable string derived from the proposal.
 * @param publicKey  — the local signer's Stellar public key.
 * @param enabled    — set to false to skip connecting (e.g. when proposal ID
 *   is not yet known).
 */
export function useMultiSigSocket(
  proposalId: string | null,
  publicKey: string | null,
  enabled = true,
): MultiSigSocketState {
  const [onlineSigners, setOnlineSigners] = useState<string[]>([]);
  const [approvals, setApprovals] = useState<Record<string, ApprovalRecord>>({});
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [isConnected, setIsConnected] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const attemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Incremented whenever the proposalId/publicKey changes so stale callbacks
   *  don't update state from a previous connection lifecycle. */
  const generationRef = useRef(0);

  // ── Internal send ────────────────────────────────────────────────────────

  const sendRaw = useCallback((payload: object) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  // ── Public API ───────────────────────────────────────────────────────────

  const sendChat = useCallback(
    (text: string) => {
      if (!text.trim()) return;
      sendRaw({ type: "chat_message", text });
    },
    [sendRaw],
  );

  const sendApproval = useCallback(() => {
    sendRaw({ type: "approval_update" });
  }, [sendRaw]);

  // ── Connection lifecycle ──────────────────────────────────────────────────

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;

    if (!enabled || !proposalId || !publicKey || typeof WebSocket === "undefined") {
      return;
    }

    const clearReconnect = () => {
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    const connect = () => {
      if (generationRef.current !== generation) return;

      const API_URL = (
        process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000"
      ).replace(/\/+$/, "");

      // Convert http(s) → ws(s)
      const wsUrl = API_URL.replace(/^http/, "ws");
      const url = `${wsUrl}/api/multisig/ws?proposalId=${encodeURIComponent(
        proposalId,
      )}&publicKey=${encodeURIComponent(publicKey)}`;

      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        // WebSocket construction can throw in some environments (e.g. invalid URL)
        scheduleReconnect();
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (generationRef.current !== generation) { ws.close(); return; }
        attemptRef.current = 0;
        setIsConnected(true);
      };

      ws.onclose = () => {
        if (generationRef.current !== generation) return;
        setIsConnected(false);
        scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose fires right after onerror; reconnect logic lives there
      };

      ws.onmessage = (event: MessageEvent) => {
        if (generationRef.current !== generation) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(event.data as string);
        } catch {
          return;
        }
        handleMessage(msg);
      };
    };

    const scheduleReconnect = () => {
      if (generationRef.current !== generation) return;
      clearReconnect();
      const delay = backoff(attemptRef.current);
      attemptRef.current += 1;
      reconnectTimerRef.current = setTimeout(connect, delay);
    };

    const handleMessage = (msg: Record<string, unknown>) => {
      switch (msg.type) {
        case "presence":
          setOnlineSigners(
            Array.isArray(msg.onlineSigners)
              ? (msg.onlineSigners as string[])
              : [],
          );
          break;

        case "signer_joined":
          setOnlineSigners((prev) =>
            prev.includes(msg.publicKey as string)
              ? prev
              : [...prev, msg.publicKey as string],
          );
          break;

        case "signer_left":
          setOnlineSigners((prev) =>
            prev.filter((k) => k !== (msg.publicKey as string)),
          );
          break;

        case "approval_update":
          setApprovals((prev) => ({
            ...prev,
            [msg.publicKey as string]: { signedAt: msg.signedAt as number },
          }));
          break;

        case "approval_snapshot":
          if (msg.approvals && typeof msg.approvals === "object") {
            setApprovals(msg.approvals as Record<string, ApprovalRecord>);
          }
          break;

        case "chat_history":
          if (Array.isArray(msg.messages)) {
            setChatMessages(msg.messages as ChatMessage[]);
          }
          break;

        case "chat_message": {
          const incoming = msg as unknown as ChatMessage;
          setChatMessages((prev) => {
            const next = [...prev, incoming];
            return next.length > MAX_CHAT_MESSAGES
              ? next.slice(next.length - MAX_CHAT_MESSAGES)
              : next;
          });
          break;
        }

        default:
          break;
      }
    };

    connect();

    return () => {
      generationRef.current += 1;
      clearReconnect();
      wsRef.current?.close();
      wsRef.current = null;
      setIsConnected(false);
    };
  }, [enabled, proposalId, publicKey]);

  return {
    onlineSigners,
    approvals,
    chatMessages,
    isConnected,
    sendChat,
    sendApproval,
  };
}

export default useMultiSigSocket;
