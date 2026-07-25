/**
 * components/ProposalChat.tsx
 *
 * Minimal chat sidebar for a multi-sig proposal room (Issue #84).
 *
 * Props
 * ─────
 *  messages      — array of ChatMessage objects from useMultiSigSocket
 *  publicKey     — the local signer's key (highlights their messages)
 *  isConnected   — whether the WebSocket is live
 *  onSend        — callback to send a new message
 */

import { useEffect, useRef, useState, KeyboardEvent } from "react";
import clsx from "clsx";
import type { ChatMessage } from "@/hooks/useMultiSigSocket";

interface ProposalChatProps {
  messages: ChatMessage[];
  publicKey: string;
  isConnected: boolean;
  onSend: (text: string) => void;
  /** Optional CSS class to merge onto the root element. */
  className?: string;
}

/** Shorten a Stellar public key to G…XXXX for display. */
function shortenKey(key: string): string {
  if (key.length <= 10) return key;
  return `${key.slice(0, 5)}…${key.slice(-4)}`;
}

/** Format a Unix-millisecond timestamp as HH:MM. */
function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ProposalChat({
  messages,
  publicKey,
  isConnected,
  onSend,
  className,
}: ProposalChatProps) {
  const [draft, setDraft] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to the latest message whenever the list grows
  useEffect(() => {
    if (bottomRef.current && typeof bottomRef.current.scrollIntoView === "function") {
      bottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages.length]);

  const handleSend = () => {
    const text = draft.trim();
    if (!text || !isConnected) return;
    onSend(text);
    setDraft("");
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div
      className={clsx(
        "flex flex-col rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-white/5",
        "overflow-hidden",
        className,
      )}
      data-testid="proposal-chat"
    >
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-slate-100 dark:border-white/10">
        <span className="text-xs font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-wider">
          Proposal Chat
        </span>
        <span
          className={clsx(
            "flex items-center gap-1 text-xs",
            isConnected
              ? "text-green-600 dark:text-green-400"
              : "text-slate-400",
          )}
          data-testid="chat-connection-status"
        >
          <span
            className={clsx(
              "w-1.5 h-1.5 rounded-full",
              isConnected ? "bg-green-500 animate-pulse" : "bg-slate-400",
            )}
          />
          {isConnected ? "Live" : "Connecting…"}
        </span>
      </div>

      {/* Message list */}
      <div
        className="flex-1 overflow-y-auto px-3 py-2 space-y-2 min-h-[12rem] max-h-64 scroll-smooth"
        data-testid="chat-messages"
      >
        {messages.length === 0 ? (
          <p
            className="text-xs text-center text-slate-400 dark:text-slate-500 mt-4"
            data-testid="chat-empty"
          >
            No messages yet. Start the conversation!
          </p>
        ) : (
          messages.map((msg) => {
            const isOwn = msg.publicKey === publicKey;
            return (
              <div
                key={msg.id}
                className={clsx(
                  "flex flex-col max-w-[85%]",
                  isOwn ? "items-end self-end ml-auto" : "items-start",
                )}
                data-testid={`chat-msg-${msg.id}`}
              >
                {/* Sender label */}
                <span className="text-[10px] text-slate-400 dark:text-slate-500 mb-0.5 px-1">
                  {isOwn ? "You" : shortenKey(msg.publicKey)}
                </span>
                {/* Bubble */}
                <div
                  className={clsx(
                    "rounded-xl px-3 py-1.5 text-sm break-words",
                    isOwn
                      ? "bg-stellar-500 text-black"
                      : "bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-200",
                  )}
                >
                  {msg.text}
                </div>
                {/* Timestamp */}
                <span className="text-[10px] text-slate-400 dark:text-slate-500 mt-0.5 px-1">
                  {formatTime(msg.timestamp)}
                </span>
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>

      {/* Input area */}
      <div className="border-t border-slate-100 dark:border-white/10 p-2 flex gap-2 items-end">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={!isConnected}
          placeholder={isConnected ? "Message co-signers… (Enter to send)" : "Connecting…"}
          rows={1}
          maxLength={500}
          className={clsx(
            "flex-1 resize-none rounded-lg border border-slate-200 dark:border-white/20",
            "bg-white dark:bg-white/5 text-sm text-slate-800 dark:text-slate-200",
            "placeholder:text-slate-400 px-2.5 py-1.5 outline-none",
            "focus:ring-2 focus:ring-stellar-400/50",
            "disabled:opacity-50 disabled:cursor-not-allowed",
          )}
          data-testid="chat-input"
          aria-label="Chat message"
        />
        <button
          onClick={handleSend}
          disabled={!draft.trim() || !isConnected}
          className={clsx(
            "flex-shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
            "bg-stellar-500 text-black hover:bg-stellar-400",
            "disabled:opacity-50 disabled:cursor-not-allowed",
          )}
          data-testid="chat-send-btn"
          aria-label="Send message"
        >
          Send
        </button>
      </div>
    </div>
  );
}
