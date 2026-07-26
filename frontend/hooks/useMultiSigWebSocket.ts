/**
 * hooks/useMultiSigWebSocket.ts
 *
 * React hook that manages a WebSocket connection to the multi-sig proposal room.
 *
 * Features:
 *  - Auto-connects on mount when proposalId and publicKey are provided.
 *  - Auto-reconnects with exponential back-off (up to 30 s) on unexpected
 *    disconnects.
 *  - Joins the proposal room immediately after connection is established.
 *  - Exposes online signers, per-signer status, chat messages, approval state,
 *    and send helpers to calling components.
 *  - Cleans up (closes socket, cancels timers) on unmount.
 */

import { useCallback, useEffect, useRef, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SignerInfo {
  publicKey: string;
  status: "signed" | "pending";
}

export interface ChatMessage {
  publicKey: string;
  text: string;
  timestamp: number;
}

export interface ApprovalState {
  signaturesCollected: number;
  threshold: number;
}

export type ConnectionStatus = "connecting" | "connected" | "disconnected" | "error";

export interface UseMultiSigWebSocketResult {
  /** Current WebSocket connection status. */
  connectionStatus: ConnectionStatus;
  /** List of signers currently viewing this proposal. */
  onlineSigners: SignerInfo[];
  /** In-proposal chat messages (last 50). */
  chatMessages: ChatMessage[];
  /** Latest approval counters pushed from the server. */
  approvalState: ApprovalState | null;
  /** Send a chat message to all connected signers. */
  sendChat: (text: string) => void;
  /** Broadcast that the current user has approved/signed. */
  sendApproved: () => void;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const PING_INTERVAL_MS = 25_000;

function getWsUrl(): string {
  if (typeof window === "undefined") return "";
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host =
    process.env.NEXT_PUBLIC_WS_URL ||
    `${proto}//${window.location.hostname}:4000`;
  return `${host}/ws/multi-sig`;
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useMultiSigWebSocket(
  proposalId: string | null | undefined,
  publicKey: string | null | undefined,
): UseMultiSigWebSocketResult {
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("disconnected");
  const [onlineSigners, setOnlineSigners] = useState<SignerInfo[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [approvalState, setApprovalState] = useState<ApprovalState | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const unmountedRef = useRef(false);

  const clearTimers = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (pingTimerRef.current) {
      clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
  }, []);

  const sendRaw = useCallback((payload: object) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  const connect = useCallback(() => {
    if (!proposalId || !publicKey) return;
    if (unmountedRef.current) return;

    const url = getWsUrl();
    if (!url) return;

    setConnectionStatus("connecting");

    const ws = new WebSocket(url);
    wsRef.current = ws;

    ws.onopen = () => {
      if (unmountedRef.current) {
        ws.close();
        return;
      }
      reconnectAttemptRef.current = 0;
      setConnectionStatus("connected");

      // Join the proposal room.
      ws.send(JSON.stringify({ type: "join", proposalId, publicKey }));

      // Heartbeat to keep the connection alive through idle proxies.
      pingTimerRef.current = setInterval(() => {
        ws.send(JSON.stringify({ type: "ping" }));
      }, PING_INTERVAL_MS);
    };

    ws.onmessage = (event) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data as string) as Record<string, unknown>;
      } catch {
        return;
      }

      switch (msg.type) {
        case "joined": {
          const signers = (msg.onlineSigners as SignerInfo[]) ?? [];
          setOnlineSigners(signers);
          setChatMessages((msg.chat as ChatMessage[]) ?? []);
          if (msg.approvalState) {
            setApprovalState(msg.approvalState as ApprovalState);
          }
          break;
        }
        case "presence":
          setOnlineSigners((msg.onlineSigners as SignerInfo[]) ?? []);
          break;
        case "chat":
          setChatMessages((prev) => [
            ...prev.slice(-49),
            {
              publicKey: msg.publicKey as string,
              text: msg.text as string,
              timestamp: msg.timestamp as number,
            },
          ]);
          break;
        case "signer_status":
          setOnlineSigners((prev) =>
            prev.map((s) =>
              s.publicKey === msg.publicKey
                ? { ...s, status: msg.status as "signed" | "pending" }
                : s,
            ),
          );
          break;
        case "approval_update":
          setApprovalState({
            signaturesCollected: msg.signaturesCollected as number,
            threshold: msg.threshold as number,
          });
          break;
        case "pong":
          // Heartbeat acknowledged — nothing to do.
          break;
        case "error":
          // Server-side validation error; surface only in dev.
          if (process.env.NODE_ENV !== "production") {
            console.warn("[multiSigWs] server error:", msg.message);
          }
          break;
        default:
          break;
      }
    };

    ws.onclose = () => {
      clearTimers();
      if (unmountedRef.current) return;

      setConnectionStatus("disconnected");

      // Exponential back-off reconnect.
      const delay = Math.min(
        BASE_RECONNECT_MS * 2 ** reconnectAttemptRef.current,
        MAX_RECONNECT_MS,
      );
      reconnectAttemptRef.current += 1;
      reconnectTimerRef.current = setTimeout(connect, delay);
    };

    ws.onerror = () => {
      setConnectionStatus("error");
      ws.close();
    };
  }, [proposalId, publicKey, clearTimers]);

  // Connect / reconnect when proposalId or publicKey changes.
  useEffect(() => {
    unmountedRef.current = false;

    if (!proposalId || !publicKey) return;

    connect();

    return () => {
      unmountedRef.current = true;
      clearTimers();

      const ws = wsRef.current;
      if (ws) {
        // Gracefully leave the room before closing.
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "leave", proposalId, publicKey }));
        }
        ws.close();
        wsRef.current = null;
      }

      setConnectionStatus("disconnected");
      setOnlineSigners([]);
      setChatMessages([]);
      setApprovalState(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposalId, publicKey]);

  // ── Public send helpers ────────────────────────────────────────────────────

  const sendChat = useCallback(
    (text: string) => {
      if (!proposalId || !publicKey) return;
      sendRaw({ type: "chat", proposalId, publicKey, text });
    },
    [proposalId, publicKey, sendRaw],
  );

  const sendApproved = useCallback(() => {
    if (!proposalId || !publicKey) return;
    sendRaw({ type: "approved", proposalId, publicKey });
  }, [proposalId, publicKey, sendRaw]);

  return {
    connectionStatus,
    onlineSigners,
    chatMessages,
    approvalState,
    sendChat,
    sendApproved,
  };
}
