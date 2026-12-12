import { transactionFailureReason } from "@xian-tech/types";
import { sendCallFailureMessage } from "@xian-tech/web-kit";
import { STORAGE_KEYS } from "./constants";
import { txFailureMessage } from "./txFailure";
import type { SendCallResult } from "./wallet";
import { getClient } from "./xian";
import type { TxContext, TxScope } from "./txContext";

const UNRECORDED_HASH_TIMEOUT_MS = 10 * 60 * 1000;

export type TxStatus = "pending" | "success" | "failed";

export interface TxRecord {
  id: string;
  timestamp: number;
  label: string;
  contract: string;
  function: string;
  status: TxStatus;
  txHash?: string;
  message?: string;
}

type TxOutcome = Pick<TxRecord, "status" | "message" | "txHash">;

const MAX_RECORDS = 50;

const subscribers = new Set<() => void>();

function emit() {
  for (const fn of subscribers) {
    try {
      fn();
    } catch {
      /* noop */
    }
  }
}

export function subscribe(cb: () => void): () => void {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}

function storageKey(scope: TxScope): string {
  return `${STORAGE_KEYS.recentTxs}:${JSON.stringify([scope.chainId, scope.expectedSender])}`;
}

function read(scope: TxScope): TxRecord[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(storageKey(scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function write(scope: TxScope, records: TxRecord[]): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(storageKey(scope), JSON.stringify(records.slice(0, MAX_RECORDS)));
  emit();
}

export function listTxs(scope: TxScope): TxRecord[] {
  return read(scope);
}

export function addTx(scope: TxScope, record: Omit<TxRecord, "id" | "timestamp">): TxRecord {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const full: TxRecord = { ...record, id, timestamp: Date.now() };
  write(scope, [full, ...read(scope)]);
  return full;
}

export function updateTx(scope: TxScope, id: string, patch: Partial<Omit<TxRecord, "id" | "timestamp">>): void {
  const all = read(scope);
  const idx = all.findIndex((r) => r.id === id);
  if (idx === -1) return;
  all[idx] = { ...all[idx], ...patch };
  write(scope, all);
}

export function clearTxs(scope: TxScope): void {
  write(scope, []);
}

/**
 * Reconcile pending submissions by hash. A missing receipt leaves the
 * outcome unresolved, even if the submission is old.
 */
export async function reconcilePendingTxs(scope: TxScope, client: Client): Promise<void> {
  const pending = read(scope).filter((r) => r.status === "pending");
  if (pending.length === 0) return;
  if (await client.getChainId().catch(() => undefined) !== scope.chainId) return;
  const now = Date.now();
  await Promise.all(pending.map((record) => reconcileRecord(scope, client, record, now)));
}

type Client = ReturnType<typeof getClient>;

async function reconcileRecord(scope: TxScope, client: Client, record: TxRecord, now: number): Promise<void> {
  // No hash means the wallet never even returned a submission ack.
  if (!record.txHash) {
    if (now - record.timestamp > UNRECORDED_HASH_TIMEOUT_MS) {
      updateTx(scope, record.id, { status: "failed", message: "No tx hash recorded" });
    }
    return;
  }
  const receipt = await client.getTx(record.txHash).catch(() => undefined);
  const outcome = committedOutcome(record.txHash, receipt);
  if (outcome) updateTx(scope, record.id, outcome);
}

function committedOutcome(txHash: string, receipt: SendCallResult["receipt"]): TxOutcome | undefined {
  if (receipt?.txHash?.toUpperCase() !== txHash.toUpperCase()) return;
  if (typeof receipt.success !== "boolean") return;
  return receipt.success
    ? { txHash, status: "success", message: undefined }
    : { txHash, status: "failed", message: txFailureMessage(transactionFailureReason(receipt.message) ?? "Transaction failed") };
}

/** Record the submission once and keep unresolved transactions eligible for reconciliation. */
export async function track(
  scope: TxContext,
  meta: { label: string; contract: string; function: string },
  call: (scope: TxScope) => Promise<SendCallResult>
): Promise<TxOutcome> {
  await scope.assertCurrent();
  const record = addTx(scope, {
    ...meta,
    status: "pending"
  });
  let result: SendCallResult;
  try {
    result = await call({ chainId: scope.chainId, expectedSender: scope.expectedSender });
  } catch (e) {
    updateTx(scope, record.id, {
      status: "failed",
      message: txFailureMessage(e)
    });
    throw e;
  }
  let outcome: TxOutcome = { status: "pending", txHash: result.txHash };
  if (result.admission === "rejected" || result.submitted === false) {
    outcome = { ...outcome, status: "failed", message: sendCallFailureMessage(result) ?? undefined };
  } else if (result.txHash) {
    outcome = committedOutcome(result.txHash, result.receipt) ?? outcome;
  }
  updateTx(scope, record.id, outcome);
  if (outcome.status === "pending" && result.txHash) {
    const receipt = await scope.client.waitForTx(result.txHash).catch(() => undefined);
    const committed = committedOutcome(result.txHash, receipt);
    if (committed) {
      outcome = committed;
      updateTx(scope, record.id, outcome);
    }
  }
  if (outcome.status === "failed") throw new Error(outcome.message ?? "Transaction failed");
  return outcome;
}
