/**
 * components/ProposalChat.tsx
 *
 * Chat sidebar for real-time in-proposal communication between signers.
 *
 * Features:
 *  - Displays all chat messages scoped to the current proposal.
 *  - Auto-scrolls to the latest message on every new arrival.
 *  - Highlights the current user's messages on the right.
 *  - Shows a compact "N signers online" badge.
 *  - Renders signer status pills: ✅ Signed / ⏳ Pending.
 *  - Accessible: keyboard-submit (Enter), ARIA labels on key elements.
 */

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import type { ChatMessage, SignerInfo, ConnectionStatus } from "@/hooks/useMultiSigWebSocket";

// ─── Types ────────────────────────────────────────────────────────────────────

interface ProposalChatProps {
  /** Public key of the currently connected user (for right-aligning own messages). */
  publicKey: string;
  /** Messages from useMultiSigWebSocket. */
  messages: ChatMessage[];
  /** Online signer list from useMultiSigWebSocket. */
  onlineSigners: SignerInfo[];
  /** WebSocket connection status. */
  connectionStatus: ConnectionStatus;
  /** Callback to send a chat message. */
  onSendMessage: (text: string) => void;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Shorten a Stellar public key for display: GABCD…XYZ */
function shortKey(pk: string) {
  if (!pk || pk.length < 8) return pk;
  return `${pk.slice(0, 5)}…${pk.slice(-4)}`;
}

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function ProposalChat({
  publicKey,
  messages,
  onlineSigners,
  connectionStatus,
  onSendMessage,
}: ProposalChatProps) {
  const [inputText, setInputText] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Auto-scroll to latest message whenever messages change.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const handleSend = () => {
    const trimmed = inputText.trim();
    if (!trimmed || connectionStatus !== "connected") return;
    onSendMessage(trimmed);
    setInputText("");
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const isConnected = connectionStatus === "connected";

  return (
    <aside
      aria-label="Proposal chat"
      className="flex flex-col h-full min-h-0 bg-slate-50 dark:bg-white/5 rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden"
    >
      {/* ── Header ── */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-slate-200 dark:border-white/10 flex-shrink-0">
        <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wide">
          Proposal Chat
        </span>
        <ConnectionBadge status={connectionStatus} />
      </div>

      {/* ── Online signers ── */}
      {onlineSigners.length > 0 && (
        <div className="px-3 py-2 border-b border-slate-200 dark:border-white/10 flex-shrink-0">
          <p className="text-xs text-slate-500 mb-1.5">
            {onlineSigners.length} signer{onlineSigners.length !== 1 ? "s" : ""} online
          </p>
          <div className="flex flex-wrap gap-1.5" role="list" aria-label="Online signers">
            {onlineSigners.map((signer) => (
              <SignerPill
                key={signer.publicKey}
                signer={signer}
                isSelf={signer.publicKey === publicKey}
              />
            ))}
          </div>
        </div>
      )}

      {/* ── Messages ── */}
      <div
        className="flex-1 overflow-y-auto px-3 py-2 space-y-2 min-h-0"
        aria-live="polite"
        aria-label="Chat messages"
      >
        {messages.length === 0 && (
          <p className="text-xs text-slate-400 text-center py-6 italic">
            No messages yet. Start the conversation!
          </p>
        )}
        {messages.map((msg, i) => {
          const isOwn = msg.publicKey === publicKey;
          return (
            <div
              key={`${msg.timestamp}-${i}`}
              className={clsx("flex flex-col max-w-[90%]", isOwn ? "ml-auto items-end" : "items-start")}
            >
              {!isOwn && (
                <span className="text-[10px] text-slate-400 mb-0.5 font-mono">
                  {shortKey(msg.publicKey)}
                </span>
              )}
              <div
                className={clsx(
                  "px-2.5 py-1.5 rounded-xl text-xs leading-relaxed break-words",
                  isOwn
                    ? "bg-stellar-600 text-white rounded-tr-sm"
                    : "bg-white dark:bg-white/10 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-white/10 rounded-tl-sm",
                )}
              >
                {msg.text}
              </div>
              <span className="text-[10px] text-slate-400 mt-0.5">
                {formatTime(msg.timestamp)}
              </span>
            </div>
          );
        })}
        {/* Sentinel for auto-scroll */}
        <div ref={bottomRef} />
      </div>

      {/* ── Input ── */}
      <div className="flex items-center gap-2 px-3 py-2 border-t border-slate-200 dark:border-white/10 flex-shrink-0">
        <input
          ref={inputRef}
          type="text"
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={!isConnected}
          maxLength={500}
          placeholder={isConnected ? "Message signers…" : "Connecting…"}
          aria-label="Chat message input"
          className={clsx(
            "flex-1 text-xs rounded-lg px-3 py-1.5 border outline-none transition-colors",
            "bg-white dark:bg-white/10 text-slate-800 dark:text-white",
            "placeholder:text-slate-400",
            isConnected
              ? "border-slate-300 dark:border-white/20 focus:border-stellar-400"
              : "border-slate-200 dark:border-white/10 opacity-60 cursor-not-allowed",
          )}
        />
        <button
          onClick={handleSend}
          disabled={!isConnected || !inputText.trim()}
          aria-label="Send message"
          className={clsx(
            "p-1.5 rounded-lg transition-colors",
            isConnected && inputText.trim()
              ? "bg-stellar-600 hover:bg-stellar-500 text-white"
              : "bg-slate-100 dark:bg-white/10 text-slate-400 cursor-not-allowed",
          )}
        >
          <SendIcon className="w-3.5 h-3.5" />
        </button>
      </div>
    </aside>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function SignerPill({ signer, isSelf }: { signer: SignerInfo; isSelf: boolean }) {
  const signed = signer.status === "signed";
  return (
    <div
      role="listitem"
      title={signer.publicKey}
      className={clsx(
        "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium",
        signed
          ? "bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400"
          : "bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400",
      )}
    >
      {signed ? "✅" : "⏳"}
      {isSelf ? "You" : shortKey(signer.publicKey)}
    </div>
  );
}

function ConnectionBadge({ status }: { status: ConnectionStatus }) {
  const map: Record<ConnectionStatus, { label: string; color: string }> = {
    connected:    { label: "Live",        color: "bg-green-500" },
    connecting:   { label: "Connecting…", color: "bg-amber-400" },
    disconnected: { label: "Offline",     color: "bg-slate-400" },
    error:        { label: "Error",       color: "bg-red-500"   },
  };
  const { label, color } = map[status];
  return (
    <span className="inline-flex items-center gap-1 text-[10px] text-slate-500">
      <span className={clsx("w-1.5 h-1.5 rounded-full", color)} />
      {label}
    </span>
  );
}

// ─── Icons ────────────────────────────────────────────────────────────────────

function SendIcon({ className }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5" />
    </svg>
  );
}
