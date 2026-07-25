/**
 * __tests__/multiSigCollaboration.test.tsx
 *
 * ≥ 3 collaborative multi-sig test cases covering:
 *  1. useMultiSigSocket hook — connects, handles presence, approvals, chat
 *  2. ProposalChat component — renders messages, sends on Enter, status indicator
 *  3. MultiSigFlow — WebSocket integrated, online signers visible, sendApproval on sign
 *
 * Issue #84 — real-time collaborative multi-sig proposal editing
 */

import React, { act } from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { renderHook } from "@testing-library/react";

// ─── WebSocket mock (browser API) ────────────────────────────────────────────

type MessageHandler = (event: { data: string }) => void;

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;

  readyState = MockWebSocket.OPEN;
  url: string;

  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessage: MessageHandler | null = null;

  private static instances: MockWebSocket[] = [];

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    // Trigger open asynchronously to mimic real WS behaviour
    setTimeout(() => this.onopen?.(), 0);
  }

  send = jest.fn();
  close = jest.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  });
  ping = jest.fn();

  /** Helper: push a server message to the hook under test */
  simulateMessage(data: object) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  /** Helper: simulate a server-side close */
  simulateClose() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  static getLastInstance(): MockWebSocket | undefined {
    return MockWebSocket.instances[MockWebSocket.instances.length - 1];
  }

  static reset() {
    MockWebSocket.instances = [];
  }
}

// Install mock before importing the hook
Object.defineProperty(global, "WebSocket", {
  writable: true,
  value: MockWebSocket,
});

// ─── Module mocks ─────────────────────────────────────────────────────────────

jest.mock("@/lib/stellar", () => ({
  buildPaymentTransaction: jest.fn(),
  collectSignatures: jest.fn(),
  submitTransaction: jest.fn(),
  isValidStellarAddress: jest.fn(
    (addr: string) => typeof addr === "string" && addr.startsWith("G") && addr.length >= 8,
  ),
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  STELLAR_STROOPS_PER_XLM: 10_000_000,
}));

jest.mock("@/lib/wallet", () => ({
  signTransactionWithWallet: jest.fn(),
}));

jest.mock("@/hooks/useTransactionSimulation", () => ({
  useTransactionSimulation: jest.fn(() => ({
    simulate: jest.fn(),
    result: null,
    loading: false,
    error: null,
    warning: null,
    reset: jest.fn(),
  })),
}));

jest.mock("@/components/TransactionSimulationPreview", () => ({
  __esModule: true,
  default: () => null,
}));

// ─── Import after mocks ───────────────────────────────────────────────────────

import { useMultiSigSocket } from "@/hooks/useMultiSigSocket";
import ProposalChat from "@/components/ProposalChat";
import MultiSigFlow from "@/components/MultiSigFlow";
import type { ChatMessage } from "@/hooks/useMultiSigSocket";

// ─── Constants ────────────────────────────────────────────────────────────────

const PROPOSER_KEY = "GPUBLICKEYA1111111111111111111111111111111111111111";
const COSIGNER_KEY = "GPUBLICKEYB2222222222222222222222222222222222222222";
const PROPOSAL_ID = "AAABBBCCCDDDEEEFFFFF"; // simulated XDR prefix

// ─────────────────────────────────────────────────────────────────────────────
// TEST SUITE 1 — useMultiSigSocket hook
// ─────────────────────────────────────────────────────────────────────────────

describe("useMultiSigSocket — real-time WebSocket hook", () => {
  beforeEach(() => {
    MockWebSocket.reset();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  // ── Test 1 ──────────────────────────────────────────────────────────────

  it("connects to the correct WebSocket URL and reflects isConnected", async () => {
    const { result } = renderHook(() =>
      useMultiSigSocket(PROPOSAL_ID, PROPOSER_KEY, true),
    );

    // Initially not connected
    expect(result.current.isConnected).toBe(false);

    // Advance timer so the MockWebSocket onopen fires
    act(() => { jest.runAllTimers(); });

    await waitFor(() => {
      expect(result.current.isConnected).toBe(true);
    });

    const ws = MockWebSocket.getLastInstance();
    expect(ws?.url).toContain(`proposalId=${encodeURIComponent(PROPOSAL_ID)}`);
    expect(ws?.url).toContain(`publicKey=${encodeURIComponent(PROPOSER_KEY)}`);
    expect(ws?.url).toContain("/api/multisig/ws");
  });

  // ── Test 2 ──────────────────────────────────────────────────────────────

  it("updates onlineSigners and approvals from server presence/approval events", async () => {
    const { result } = renderHook(() =>
      useMultiSigSocket(PROPOSAL_ID, PROPOSER_KEY, true),
    );

    act(() => { jest.runAllTimers(); });

    // Wait for connection
    await waitFor(() => expect(result.current.isConnected).toBe(true));

    const ws = MockWebSocket.getLastInstance()!;

    // Server sends a presence event
    act(() => {
      ws.simulateMessage({
        type: "presence",
        proposalId: PROPOSAL_ID,
        onlineSigners: [PROPOSER_KEY, COSIGNER_KEY],
        onlineCount: 2,
      });
    });

    expect(result.current.onlineSigners).toEqual([PROPOSER_KEY, COSIGNER_KEY]);

    // Server broadcasts that co-signer approved
    act(() => {
      ws.simulateMessage({
        type: "approval_update",
        proposalId: PROPOSAL_ID,
        publicKey: COSIGNER_KEY,
        signedAt: 1_700_000_000_000,
        signerCount: 1,
      });
    });

    expect(result.current.approvals[COSIGNER_KEY]).toEqual({
      signedAt: 1_700_000_000_000,
    });
  });

  // ── Test 3 ──────────────────────────────────────────────────────────────

  it("delivers chat history and new messages, then sends chat via sendChat()", async () => {
    const { result } = renderHook(() =>
      useMultiSigSocket(PROPOSAL_ID, PROPOSER_KEY, true),
    );

    act(() => { jest.runAllTimers(); });
    await waitFor(() => expect(result.current.isConnected).toBe(true));

    const ws = MockWebSocket.getLastInstance()!;

    // Server pushes historical messages
    const history: ChatMessage[] = [
      {
        id: "msg-1",
        proposalId: PROPOSAL_ID,
        publicKey: COSIGNER_KEY,
        text: "I've reviewed the amount",
        timestamp: 1_700_000_000_001,
      },
    ];

    act(() => {
      ws.simulateMessage({ type: "chat_history", proposalId: PROPOSAL_ID, messages: history });
    });

    expect(result.current.chatMessages).toHaveLength(1);
    expect(result.current.chatMessages[0].text).toBe("I've reviewed the amount");

    // Server broadcasts a new message from another signer
    act(() => {
      ws.simulateMessage({
        type: "chat_message",
        id: "msg-2",
        proposalId: PROPOSAL_ID,
        publicKey: COSIGNER_KEY,
        text: "Ready to sign",
        timestamp: 1_700_000_000_002,
      });
    });

    expect(result.current.chatMessages).toHaveLength(2);
    expect(result.current.chatMessages[1].text).toBe("Ready to sign");

    // Local user sends a message
    act(() => {
      result.current.sendChat("LGTM, will sign now");
    });

    expect(ws.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "chat_message", text: "LGTM, will sign now" }),
    );
  });

  // ── Test 4 (bonus) ───────────────────────────────────────────────────────

  it("sendApproval broadcasts an approval_update message", async () => {
    const { result } = renderHook(() =>
      useMultiSigSocket(PROPOSAL_ID, PROPOSER_KEY, true),
    );

    act(() => { jest.runAllTimers(); });
    await waitFor(() => expect(result.current.isConnected).toBe(true));

    const ws = MockWebSocket.getLastInstance()!;

    act(() => { result.current.sendApproval(); });

    expect(ws.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "approval_update" }),
    );
  });

  // ── Test 5 (bonus) ───────────────────────────────────────────────────────

  it("removes a signer from onlineSigners when signer_left is received", async () => {
    const { result } = renderHook(() =>
      useMultiSigSocket(PROPOSAL_ID, PROPOSER_KEY, true),
    );

    act(() => { jest.runAllTimers(); });
    await waitFor(() => expect(result.current.isConnected).toBe(true));

    const ws = MockWebSocket.getLastInstance()!;

    // Two signers online
    act(() => {
      ws.simulateMessage({
        type: "presence",
        proposalId: PROPOSAL_ID,
        onlineSigners: [PROPOSER_KEY, COSIGNER_KEY],
        onlineCount: 2,
      });
    });

    expect(result.current.onlineSigners).toHaveLength(2);

    // Co-signer leaves
    act(() => {
      ws.simulateMessage({
        type: "signer_left",
        proposalId: PROPOSAL_ID,
        publicKey: COSIGNER_KEY,
        leftAt: Date.now(),
      });
    });

    expect(result.current.onlineSigners).not.toContain(COSIGNER_KEY);
    expect(result.current.onlineSigners).toContain(PROPOSER_KEY);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TEST SUITE 2 — ProposalChat component
// ─────────────────────────────────────────────────────────────────────────────

describe("ProposalChat component", () => {
  const baseMessages: ChatMessage[] = [
    {
      id: "m1",
      proposalId: PROPOSAL_ID,
      publicKey: COSIGNER_KEY,
      text: "Hello, reviewing now",
      timestamp: 1_700_000_000_000,
    },
    {
      id: "m2",
      proposalId: PROPOSAL_ID,
      publicKey: PROPOSER_KEY,
      text: "Thanks, let me know",
      timestamp: 1_700_000_000_001,
    },
  ];

  it("renders existing messages and labels own messages as 'You'", () => {
    render(
      <ProposalChat
        messages={baseMessages}
        publicKey={PROPOSER_KEY}
        isConnected={true}
        onSend={jest.fn()}
      />,
    );

    expect(screen.getByTestId("proposal-chat")).toBeInTheDocument();
    expect(screen.getByText("Hello, reviewing now")).toBeInTheDocument();
    expect(screen.getByText("Thanks, let me know")).toBeInTheDocument();
    // Own messages labeled "You"
    expect(screen.getByText("You")).toBeInTheDocument();
  });

  it("shows 'Live' indicator when connected, 'Connecting…' when not", () => {
    const { rerender } = render(
      <ProposalChat
        messages={[]}
        publicKey={PROPOSER_KEY}
        isConnected={true}
        onSend={jest.fn()}
      />,
    );

    expect(screen.getByTestId("chat-connection-status")).toHaveTextContent("Live");

    rerender(
      <ProposalChat
        messages={[]}
        publicKey={PROPOSER_KEY}
        isConnected={false}
        onSend={jest.fn()}
      />,
    );

    expect(screen.getByTestId("chat-connection-status")).toHaveTextContent("Connecting…");
  });

  it("calls onSend with trimmed text when Send button is clicked", async () => {
    const user = userEvent.setup();
    const onSend = jest.fn();

    render(
      <ProposalChat
        messages={[]}
        publicKey={PROPOSER_KEY}
        isConnected={true}
        onSend={onSend}
      />,
    );

    const input = screen.getByTestId("chat-input");
    await user.type(input, "  Looks good  ");

    await user.click(screen.getByTestId("chat-send-btn"));

    expect(onSend).toHaveBeenCalledWith("Looks good");
    // Input cleared after send
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("sends on Enter key press (not Shift+Enter)", async () => {
    const user = userEvent.setup();
    const onSend = jest.fn();

    render(
      <ProposalChat
        messages={[]}
        publicKey={PROPOSER_KEY}
        isConnected={true}
        onSend={onSend}
      />,
    );

    const input = screen.getByTestId("chat-input");
    await user.type(input, "Confirm signature");
    await user.keyboard("{Enter}");

    expect(onSend).toHaveBeenCalledWith("Confirm signature");
  });

  it("disables input and send button when not connected", () => {
    render(
      <ProposalChat
        messages={[]}
        publicKey={PROPOSER_KEY}
        isConnected={false}
        onSend={jest.fn()}
      />,
    );

    expect(screen.getByTestId("chat-input")).toBeDisabled();
    expect(screen.getByTestId("chat-send-btn")).toBeDisabled();
  });

  it("shows empty state when there are no messages", () => {
    render(
      <ProposalChat
        messages={[]}
        publicKey={PROPOSER_KEY}
        isConnected={true}
        onSend={jest.fn()}
      />,
    );

    expect(screen.getByTestId("chat-empty")).toBeInTheDocument();
    expect(screen.getByText(/no messages yet/i)).toBeInTheDocument();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TEST SUITE 3 — MultiSigFlow with WebSocket integration
// ─────────────────────────────────────────────────────────────────────────────

describe("MultiSigFlow — collaborative WebSocket integration", () => {
  const mockBuildPaymentTransaction = require("@/lib/stellar").buildPaymentTransaction as jest.Mock;
  const mockSignTransactionWithWallet = require("@/lib/wallet").signTransactionWithWallet as jest.Mock;

  beforeEach(() => {
    MockWebSocket.reset();
    jest.useFakeTimers();
    jest.clearAllMocks();

    mockBuildPaymentTransaction.mockResolvedValue({
      toXDR: () => "AAABBBCCCDDDEEEFFFFF_UNSIGNED_XDR",
    });
    mockSignTransactionWithWallet.mockResolvedValue({
      signedXDR: "AAABBBCCCDDDEEEFFFFF_SIGNED_XDR",
      error: null,
    });
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it("shows online signers bar with connection status when socketEnabled (share step)", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });

    render(
      <MultiSigFlow
        publicKey={PROPOSER_KEY}
        xlmBalance="500.0"
      />,
    );

    // Fill build form
    await user.type(screen.getByPlaceholderText("G..."), "GDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    await user.type(screen.getByPlaceholderText("0.0"), "150");

    // Build
    await user.click(screen.getByRole("button", { name: /build transaction/i }));
    await waitFor(() => expect(mockBuildPaymentTransaction).toHaveBeenCalled());

    // Proceed from preview step
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /review simulation/i })).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: /review simulation/i }));

    // Sign step
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /sign with freighter/i })).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: /sign with freighter/i }));

    // Share step — WebSocket should now be enabled
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /copy link/i })).toBeInTheDocument(),
    );

    act(() => { jest.runAllTimers(); });

    // Presence bar should be visible
    await waitFor(() =>
      expect(screen.getByTestId("online-signers-bar")).toBeInTheDocument(),
    );
  });

  it("shows ProposalChat in the collect step and can send a message", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });

    render(
      <MultiSigFlow
        publicKey={PROPOSER_KEY}
        xlmBalance="500.0"
      />,
    );

    // Navigate to share step (same flow as above)
    await user.type(screen.getByPlaceholderText("G..."), "GDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    await user.type(screen.getByPlaceholderText("0.0"), "150");
    await user.click(screen.getByRole("button", { name: /build transaction/i }));
    await waitFor(() => expect(mockBuildPaymentTransaction).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /review simulation/i })).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: /review simulation/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /sign with freighter/i })).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: /sign with freighter/i }));

    // Share → Collect
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /collect co-signer/i })).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: /collect co-signer/i }));

    act(() => { jest.runAllTimers(); });

    // ProposalChat should be rendered
    await waitFor(() =>
      expect(screen.getByTestId("proposal-chat")).toBeInTheDocument(),
    );

    // Simulate WS open so chat input is enabled
    const ws = MockWebSocket.getLastInstance();
    if (ws) {
      act(() => {
        ws.onopen?.();
      });
    }

    await waitFor(() => {
      const input = screen.getByTestId("chat-input");
      expect(input).not.toBeDisabled();
    });

    const chatInput = screen.getByTestId("chat-input");
    await user.type(chatInput, "Ready to proceed");
    await user.click(screen.getByTestId("chat-send-btn"));

    // The send() call is via hook → WS mock
    const wsInstance = MockWebSocket.getLastInstance();
    expect(wsInstance?.send).toHaveBeenCalledWith(
      expect.stringContaining("chat_message"),
    );
  });

  it("broadcasts sendApproval when initiator signs (approval shows in real-time)", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });

    render(
      <MultiSigFlow
        publicKey={PROPOSER_KEY}
        xlmBalance="500.0"
      />,
    );

    await user.type(screen.getByPlaceholderText("G..."), "GDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    await user.type(screen.getByPlaceholderText("0.0"), "150");
    await user.click(screen.getByRole("button", { name: /build transaction/i }));
    await waitFor(() => expect(mockBuildPaymentTransaction).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /review simulation/i })).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: /review simulation/i }));

    // Now at sign step — WS not yet active (socketEnabled = false for sign step)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /sign with freighter/i })).toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: /sign with freighter/i }));

    // After signing we move to share step, and socket becomes enabled
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /copy link/i })).toBeInTheDocument(),
    );

    act(() => { jest.runAllTimers(); });

    // WebSocket should have been created for the share step
    const ws = MockWebSocket.getLastInstance();
    expect(ws).toBeDefined();
    expect(ws?.url).toContain("/api/multisig/ws");

    // Trigger the WS open event — this causes isConnected → true in the hook,
    // which triggers the useEffect in MultiSigFlow to broadcast the approval.
    act(() => {
      ws?.onopen?.();
    });

    // The approval_update is sent once the connection is established
    await waitFor(() => {
      expect(ws?.send).toHaveBeenCalledWith(
        JSON.stringify({ type: "approval_update" }),
      );
    });
  });
});
