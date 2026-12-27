import { beforeEach, describe, expect, it, vi } from "vitest";

const getTx = vi.hoisted(() => vi.fn());
const waitForTx = vi.hoisted(() => vi.fn());
const walletEvents = vi.hoisted(() => ({
  accounts: vi.fn<(handler: (accounts: string[]) => void) => () => void>(),
  chain: vi.fn<(handler: (chainId: string) => void) => () => void>(),
  info: vi.fn(),
}));
vi.mock("./wallet", () => ({
  onAccountsChanged: walletEvents.accounts, onChainChanged: walletEvents.chain, getWalletInfo: walletEvents.info,
}));
vi.mock("./xian", () => ({
  getRpcEpoch: () => 1,
  getClient: () => ({ getTx, waitForTx, getChainId: async () => "xian-local" })
}));

import { OUT_OF_CHI_MESSAGE, UnconfirmedError } from "@xian-tech/web-kit";
import { TxNotFoundError, TxTimeoutError } from "@xian-tech/client";
import { addTx, clearTxs, listTxs, outcomeNotice, reconcilePendingTxs, track } from "./txHistory";
import { getClient } from "./xian";
import { captureTxContext } from "./txContext";
import type { SendCallResult } from "./wallet";

const scope = { chainId: "xian-local", expectedSender: "alice" };
const context = { ...scope, client: getClient(), assertCurrent: async () => {}, close: () => {} };

const STALE_MS = 10 * 60 * 1000;
const meta = { label: "Swap", contract: "con_dex", function: "swap" };

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, value)
  };
}

const NOW = Date.UTC(2026, 10, 13, 12, 0, 0);

function pending(txHash: string | undefined, ageMs: number) {
  vi.setSystemTime(NOW - ageMs);
  const record = addTx(scope, { ...meta, status: "pending", txHash });
  vi.setSystemTime(NOW);
  return record;
}

function statusOf(id: string) {
  const record = listTxs(scope).find((tx) => tx.id === id);
  return record && { status: record.status, message: record.message };
}

describe("reconcilePendingTxs", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    vi.useFakeTimers({ toFake: ["Date"] });
    getTx.mockReset();
  });

  it("isolates history, clears and receipt lookups by chain and account", async () => {
    const otherAccount = { ...scope, expectedSender: "bob" };
    const otherChain = { ...scope, chainId: "other-chain" };
    const alice = pending("ALICE", 0);
    addTx(otherAccount, { ...meta, status: "pending", txHash: "BOB" });
    addTx(otherChain, { ...meta, status: "pending", txHash: "OTHER" });

    getTx.mockResolvedValue({ txHash: "ALICE", success: true });
    await reconcilePendingTxs(otherChain, context.client);
    expect(getTx).not.toHaveBeenCalled();
    await reconcilePendingTxs(scope, context.client);
    expect(getTx).toHaveBeenCalledExactlyOnceWith("ALICE");
    expect(listTxs(scope)).toMatchObject([{ id: alice.id, status: "success" }]);
    expect(listTxs(otherAccount)).toMatchObject([{ txHash: "BOB", status: "pending" }]);
    clearTxs(scope);
    expect(listTxs(scope)).toEqual([]);
    expect(listTxs(otherChain)).toMatchObject([{ txHash: "OTHER", status: "pending" }]);
  });

  it("settles pending records from their receipts", async () => {
    const ok = pending("OK", 0);
    const outOfChi = pending("CHI", 0);
    const reverted = pending("REV", 0);
    const silent = pending("SILENT", 0);
    const messages: Record<string, string> = { CHI: "'Out of chi.'", REV: "boom", SILENT: "" };
    getTx.mockImplementation(async (hash: string) =>
      hash === "OK"
        ? { success: true, txHash: hash }
        : { success: false, txHash: hash, message: messages[hash] }
    );

    await reconcilePendingTxs(scope, context.client);

    expect(statusOf(ok.id)).toEqual({ status: "success", message: undefined });
    expect(statusOf(outOfChi.id)).toEqual({ status: "failed", message: OUT_OF_CHI_MESSAGE });
    expect(statusOf(reverted.id)).toEqual({ status: "failed", message: "boom" });
    expect(statusOf(silent.id)).toEqual({ status: "failed", message: "Transaction failed" });
  });

  it("settles a single pending record", async () => {
    const only = pending("OK", 0);
    getTx.mockResolvedValue({ success: true, txHash: "OK" });

    await reconcilePendingTxs(scope, context.client);

    expect(statusOf(only.id)?.status).toBe("success");
  });

  it("expires only stale records without a transaction hash", async () => {
    const freshMissing = pending("NEW", 0);
    const borderMissing = pending("BORDER", STALE_MS);
    const staleNoHash = pending(undefined, STALE_MS + 1);
    const borderNoHash = pending(undefined, STALE_MS);
    const freshNoHash = pending(undefined, 0);
    getTx.mockImplementation(async (hash: string) => {
      throw new TxNotFoundError(`tx (${hash}) not found`);
    });

    await reconcilePendingTxs(scope, context.client);

    expect(statusOf(freshMissing.id)?.status).toBe("pending");
    expect(statusOf(freshNoHash.id)?.status).toBe("pending");
    expect(statusOf(borderNoHash.id)?.status).toBe("pending");
    expect(statusOf(borderMissing.id)?.status).toBe("pending");
    expect(statusOf(staleNoHash.id)).toEqual({
      status: "unknown", message: "The wallet gave no answer, so it may have been sent. Check your balances before you try again."
    });
  });

  it("can settle a hashed submission after a stale lookup misses or the RPC is offline", async () => {
    const missing = pending("OLD", STALE_MS + 1);
    const offline = pending("OFFLINE", STALE_MS + 1);
    getTx.mockImplementation(async (hash: string) => {
      if (hash === "OFFLINE") throw new Error("offline");
      throw new TxNotFoundError(`tx (${hash}) not found`);
    });

    await reconcilePendingTxs(scope, context.client);
    expect(statusOf(missing.id)?.status).toBe("pending");
    expect(statusOf(offline.id)?.status).toBe("pending");

    getTx.mockImplementation(async (hash: string) => ({
      success: hash === "OLD",
      txHash: hash,
      message: hash === "OFFLINE" ? "Swap expired" : undefined
    }));

    await reconcilePendingTxs(scope, context.client);
    expect(statusOf(missing.id)).toEqual({ status: "success", message: undefined });
    expect(statusOf(offline.id)).toEqual({ status: "failed", message: "Swap expired" });
  });

  it("settles only a receipt that matches the recorded transaction hash", async () => {
    const record = pending("aabb", 0);
    getTx.mockResolvedValueOnce({ success: true });
    getTx.mockResolvedValueOnce({ success: true, txHash: "C0DE" });
    getTx.mockResolvedValueOnce({ success: true, txHash: "AABB" });

    await reconcilePendingTxs(scope, context.client);
    expect(statusOf(record.id)?.status).toBe("pending");
    await reconcilePendingTxs(scope, context.client);
    expect(statusOf(record.id)?.status).toBe("pending");
    await reconcilePendingTxs(scope, context.client);
    expect(statusOf(record.id)?.status).toBe("success");
  });
});

describe("track", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    waitForTx.mockReset().mockRejectedValue(new TxTimeoutError("receipt not yet available"));
  });

  it("stops a dependent call after the wallet switches away and back", async () => {
    const unsubscribe = vi.fn();
    walletEvents.accounts.mockReturnValue(unsubscribe);
    walletEvents.chain.mockReturnValue(unsubscribe);
    walletEvents.info.mockResolvedValue({
      connected: true, accounts: ["alice"], chainId: "xian-local",
    });
    const action = await captureTxContext("alice");
    const submit = vi.fn();
    try {
      const notify = walletEvents.accounts.mock.lastCall![0];
      notify(["bob"]);
      notify(["alice"]);
      await expect(track(action, meta, submit)).rejects.toThrow("confirmed approvals remain in effect");
      expect(submit).not.toHaveBeenCalled();
    } finally {
      action.close();
    }
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });

  it("does not submit a dependent call if the captured wallet context changed", async () => {
    const submit = vi.fn();
    const switched = { ...context, assertCurrent: async () => { throw new Error("account changed"); } };

    await expect(track(switched, meta, submit)).rejects.toThrow("account changed");
    expect(submit).not.toHaveBeenCalled();
    expect(listTxs(scope)).toEqual([]);
  });

  it("journals the admitted hash before waiting for a receipt on the same configured chain", async () => {
    let recordBeforeLookup;
    waitForTx.mockImplementationOnce(async () => {
      recordBeforeLookup = listTxs(scope)[0];
      throw new TxTimeoutError("receipt not yet available");
    });
    const submit = vi.fn(async () => ({
      submitted: true, admission: "accepted", finalized: false, txHash: "WAIT"
    }) satisfies SendCallResult);

    await expect(track(context, meta, submit)).resolves.toMatchObject({ status: "pending", txHash: "WAIT" });
    expect(submit).toHaveBeenCalledExactlyOnceWith(scope);
    expect(waitForTx).toHaveBeenCalledExactlyOnceWith("WAIT");
    expect(recordBeforeLookup).toMatchObject({ status: "pending", txHash: "WAIT" });
    expect(listTxs(scope)[0]).toMatchObject({ status: "pending", txHash: "WAIT" });
  });

  it("returns committed success before a dependent action can proceed", async () => {
    waitForTx.mockResolvedValueOnce({ success: true, txHash: "DONE" });
    await expect(track(context, meta, async () => ({
      submitted: true, admission: "accepted", finalized: false, txHash: "DONE"
    }))).resolves.toMatchObject({ status: "success", txHash: "DONE" });
    expect(listTxs(scope)[0]).toMatchObject({ status: "success", txHash: "DONE" });
  });

  it("reports a structured execution failure from the matching committed receipt", async () => {
    waitForTx.mockResolvedValueOnce({
      success: false, txHash: "DONE", message: { result: "AssertionError('Swap expired')" }
    });
    await expect(track(context, meta, async () => ({
      submitted: true, admission: "accepted", finalized: false, txHash: "DONE"
    }))).rejects.toThrow("AssertionError('Swap expired')");
    expect(listTxs(scope)[0]).toMatchObject({
      status: "failed", txHash: "DONE", message: "AssertionError('Swap expired')"
    });
  });

  it("keeps receipts without execution evidence pending and records a later success", async () => {
    await expect(track(context, meta, async () => ({
      submitted: true, admission: "accepted", finalized: true, txHash: "PENDING",
    }))).resolves.toMatchObject({ status: "pending", txHash: "PENDING" });
    expect(listTxs(scope)[0]).toMatchObject({ status: "pending", txHash: "PENDING" });
    await track(context, meta, async () => ({ submitted: true, admission: "unknown", finalized: true,
      txHash: "OK", receipt: { success: true, txHash: "OK" } }));
    expect(listTxs(scope)[0]).toMatchObject({ status: "success", txHash: "OK" });
  });

  it("requires a matching receipt to report execution", async () => {
    await expect(track(context, meta, async () => ({ submitted: true, admission: "unknown", finalized: false,
      txHash: "WAIT", receipt: { success: true, txHash: "SOMEONE_ELSE" } }))).resolves.toMatchObject({ status: "pending" });
    await expect(track(context, meta, async () => ({ submitted: false, admission: "rejected", finalized: true,
      txHash: "REJECTED", receipt: { success: true, txHash: "UNRELATED" } }))).rejects.toThrow();
  });

  it.each([
    { submitted: true, admission: "rejected", finalized: false, message: "Nonce too low" },
    { submitted: false, admission: "unknown", finalized: false, message: "Mempool full" },
    { submitted: true, admission: "unknown", finalized: true, receipt: { success: false, txHash: "FAILED", message: "Nonce too low" } },
  ] satisfies SendCallResult[])("fails definite refusals and reverted executions (%j)", async (result) => {
    await expect(track(context, meta, async () => ({ ...result, txHash: "FAILED" }))).rejects.toThrow(/Nonce too low|Mempool full/);
    expect(listTxs(scope)[0]).toMatchObject({ status: "failed", txHash: "FAILED" });
  });

  it("does not call a transaction failed when the wallet gave no clear answer", async () => {
    const outcome = { status: "unknown", message: "It may have been sent." };
    await expect(track(context, meta, async () => { throw new UnconfirmedError(outcome.message); })).resolves.toEqual(outcome);
    expect(listTxs(scope)[0]).toMatchObject(outcome);
  });

  it("records a rejected call with the failure message", async () => {
    await expect(
      track(context, meta, async () => {
        throw new Error("'Out of chi.'");
      })
    ).rejects.toThrow("Out of chi");
    expect(listTxs(scope)[0]).toMatchObject({ status: "failed", message: OUT_OF_CHI_MESSAGE });
  });
});

describe("outcomeNotice", () => {
  it.each([
    ["success", "success", "Swap complete"],
    ["pending", "info", "Swap submitted"],
    ["unknown", "warning", "No answer from the wallet"]
  ] as const)("announces a transaction that is %s", (status, kind, title) => {
    const detail = { txHash: "AB", message: "why" };
    expect(outcomeNotice({ status, ...detail }, "Swap complete", "Swap submitted")).toEqual({ kind, title, ...detail });
  });
});
