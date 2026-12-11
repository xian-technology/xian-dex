import { transactionFailureReason } from "@xian-tech/types";
import { sendCallFailureMessage } from "@xian-tech/web-kit";
import { STORAGE_KEYS } from "./constants";
import { txFailureMessage } from "./txFailure";
import type { SendCallResult } from "./wallet";
import { getClient } from "./xian";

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

function read(): TxRecord[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.recentTxs);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function write(records: TxRecord[]): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(STORAGE_KEYS.recentTxs, JSON.stringify(records.slice(0, MAX_RECORDS)));
  emit();
}

export function listTxs(): TxRecord[] {
  return read();
}

export function addTx(record: Omit<TxRecord, "id" | "timestamp">): TxRecord {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const full: TxRecord = { ...record, id, timestamp: Date.now() };
  write([full, ...read()]);
  return full;
}

export function updateTx(id: string, patch: Partial<Omit<TxRecord, "id" | "timestamp">>): void {
  const all = read();
  const idx = all.findIndex((r) => r.id === id);
  if (idx === -1) return;
  all[idx] = { ...all[idx], ...patch };
  write(all);
}

export function clearTxs(): void {
  write([]);
}

/**
 * Reconcile pending submissions by hash. A missing receipt leaves the
 * outcome unresolved, even if the submission is old.
 */
export async function reconcilePendingTxs(): Promise<void> {
  const pending = read().filter((r) => r.status === "pending");
  if (pending.length === 0) return;
  const client = getClient();
  const now = Date.now();
  await Promise.all(pending.map((record) => reconcileRecord(client, record, now)));
}

type Client = ReturnType<typeof getClient>;

async function reconcileRecord(client: Client, record: TxRecord, now: number): Promise<void> {
  // No hash means the wallet never even returned a submission ack.
  if (!record.txHash) {
    if (now - record.timestamp > UNRECORDED_HASH_TIMEOUT_MS) {
      updateTx(record.id, { status: "failed", message: "No tx hash recorded" });
    }
    return;
  }
  const receipt = await client.getTx(record.txHash).catch(() => undefined);
  const outcome = committedOutcome(record.txHash, receipt);
  if (outcome) updateTx(record.id, outcome);
}

function committedOutcome(txHash: string, receipt: SendCallResult["receipt"]): TxOutcome | undefined {
  if (receipt?.txHash?.toUpperCase() !== txHash.toUpperCase()) return;
  if (typeof receipt.success !== "boolean") return;
  return receipt.success
    ? { txHash, status: "success", message: undefined }
    : { txHash, status: "failed", message: txFailureMessage(transactionFailureReason(receipt.message) ?? "Transaction failed") };
}

function submissionStatus(result: SendCallResult): TxStatus {
  if (result.finalized === true && typeof result.receipt?.success === "boolean") {
    return result.receipt.success ? "success" : "failed";
  }
  return result.admission === "rejected" || result.submitted === false ? "failed" : "pending";
}

/** Record the submission once and keep unresolved transactions eligible for reconciliation. */
export async function track(
  meta: { label: string; contract: string; function: string },
  call: (chainId: string) => Promise<SendCallResult>
): Promise<TxOutcome> {
  const record = addTx({
    ...meta,
    status: "pending"
  });
  const client = getClient();
  let result: SendCallResult;
  try {
    result = await call(await client.getChainId());
  } catch (e) {
    updateTx(record.id, {
      status: "failed",
      message: txFailureMessage(e)
    });
    throw e;
  }
  const status = submissionStatus(result);
  const message = status === "failed" ? sendCallFailureMessage(result) ?? undefined : undefined;
  let outcome: TxOutcome = { status, txHash: result.txHash, message };
  updateTx(record.id, outcome);
  if (status === "pending" && result.txHash) {
    const receipt = await client.waitForTx(result.txHash).catch(() => undefined);
    const committed = committedOutcome(result.txHash, receipt);
    if (committed) {
      outcome = committed;
      updateTx(record.id, outcome);
    }
  }
  if (outcome.status === "failed") throw new Error(outcome.message ?? "Transaction failed");
  return outcome;
}
