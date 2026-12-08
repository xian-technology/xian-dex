import { TxNotFoundError } from "@xian-tech/client";
import { sendCallFailureMessage } from "@xian-tech/web-kit";
import { STORAGE_KEYS } from "./constants";
import { txFailureMessage } from "./txFailure";
import type { SendCallResult } from "./wallet";
import { getClient } from "./xian";

const RECONCILE_STALE_MS = 10 * 60 * 1000;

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
 * Reconcile any records left in "pending" state (e.g. user closed the tab
 * while a tx was in-flight). For each, look up the tx by hash; if it's old
 * enough and still missing, mark it failed so it doesn't sit forever.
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
  const stale = now - record.timestamp > RECONCILE_STALE_MS;
  // No hash means the wallet never even returned a submission ack.
  if (!record.txHash) {
    if (stale) updateTx(record.id, { status: "failed", message: "No tx hash recorded" });
    return;
  }
  let message = "Transaction not found on chain";
  try {
    const receipt = await client.getTx(record.txHash);
    if (receipt.success) {
      updateTx(record.id, { status: "success" });
      return;
    }
    if (receipt.txHash) {
      updateTx(record.id, {
        status: "failed",
        message: txFailureMessage(receipt.message || "Transaction failed")
      });
      return;
    }
  } catch (error) {
    if (!(error instanceof TxNotFoundError)) message = "Could not reach RPC to confirm";
  }
  if (stale) updateTx(record.id, { status: "failed", message });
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
  call: () => Promise<SendCallResult>
): Promise<Pick<TxRecord, "status" | "message" | "txHash">> {
  const record = addTx({
    ...meta,
    status: "pending"
  });
  let result: SendCallResult;
  try {
    result = await call();
  } catch (e) {
    updateTx(record.id, {
      status: "failed",
      message: txFailureMessage(e)
    });
    throw e;
  }
  const status = submissionStatus(result);
  const message = status === "success" ? undefined : sendCallFailureMessage(result) || undefined;
  const outcome = { status, txHash: result.txHash, message };
  updateTx(record.id, outcome);
  if (status === "failed") throw new Error(message ?? "Transaction failed");
  return outcome;
}
