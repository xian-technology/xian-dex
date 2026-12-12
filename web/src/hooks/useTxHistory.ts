import { useEffect, useState } from "react";
import { listTxs, reconcilePendingTxs, subscribe, type TxRecord } from "../lib/txHistory";
import type { TxScope } from "../lib/txContext";
import { getClient } from "../lib/xian";
import { useRpcEpoch } from "./useRpcEpoch";

const PENDING_RECONCILE_MS = 30_000;

export function useTxHistory(scope: TxScope | null): TxRecord[] {
  const chainId = scope?.chainId;
  const expectedSender = scope?.expectedSender;
  const epoch = useRpcEpoch();
  const key = JSON.stringify([chainId, expectedSender, epoch]);
  const [history, setHistory] = useState<{ key: string; records: TxRecord[] }>();

  useEffect(() => {
    if (!chainId || !expectedSender) return;
    const active = { chainId, expectedSender };
    const client = getClient();
    let timer: ReturnType<typeof setInterval> | undefined;
    const reconcile = () => { void reconcilePendingTxs(active, client); };
    const refresh = () => {
      const records = listTxs(active);
      setHistory({ key, records });
      const hasPending = records.some((record) => record.status === "pending");
      if (hasPending && !timer) timer = setInterval(reconcile, PENDING_RECONCILE_MS);
      if (!hasPending && timer) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    refresh();
    if (timer) reconcile();
    const unsubscribe = subscribe(refresh);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [chainId, expectedSender, key]);

  return history?.key === key ? history.records : [];
}
