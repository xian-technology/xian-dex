import { useEffect, useMemo, useState } from "react";
import { Search, X, Plus, Trash2 } from "lucide-react";
import { TokenIcon } from "./TokenIcon";
import {
  forgetToken,
  getBalance,
  getTokenInfo,
  listKnownContracts,
  markRecent,
  rememberToken,
  sortForPicker,
  type TokenInfo
} from "../lib/tokens";
import { isValidContractName, formatNumber } from "../lib/format";
import { registryContracts } from "../lib/tokenRegistry";
import { useModalBehavior } from "../hooks/useModalBehavior";

interface Props {
  open: boolean;
  onClose(): void;
  onSelect(token: TokenInfo): void;
  exclude?: string;
  account?: string | null;
}

interface Row {
  info: TokenInfo;
  balance: number | null;
}

export function TokenSelectorModal({ open, onClose, onSelect, exclude, account }: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  useModalBehavior(open, onClose);

  useEffect(() => {
    if (!open) return;
    setSearch("");
    setImportError(null);
    let cancel = false;
    (async () => {
      setLoading(true);
      const contracts = listKnownContracts();
      const settled = await Promise.all(
        contracts.map(async (c) => {
          try {
            const info = await getTokenInfo(c);
            const balance = account ? await getBalance(c, account) : "0";
            return { info, balance: balance === null ? null : Number(balance) };
          } catch {
            return null;
          }
        })
      );
      if (cancel) return;
      const filtered = settled.filter((r): r is Row => r != null);
      setRows(sortForPicker(filtered));
      setLoading(false);
    })();
    return () => {
      cancel = true;
    };
  }, [open, account]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    let r = rows.filter((row) => row.info.contract !== exclude);
    if (q) {
      r = r.filter(
        (row) =>
          row.info.symbol.toLowerCase().includes(q) ||
          row.info.name.toLowerCase().includes(q) ||
          row.info.contract.toLowerCase().includes(q)
      );
    }
    return r;
  }, [rows, search, exclude]);

  const isPureContract = isValidContractName(search.trim());
  const showImportRow =
    isPureContract &&
    filteredRows.length === 0 &&
    !rows.some((r) => r.info.contract === search.trim());

  async function handleImport() {
    const contract = search.trim();
    if (!isValidContractName(contract)) return;
    setImportBusy(true);
    setImportError(null);
    try {
      const info = await getTokenInfo(contract);
      rememberToken(contract);
      markRecent(contract);
      onSelect(info);
      onClose();
    } catch (e) {
      setImportError(e instanceof Error ? e.message : "Could not fetch token");
    } finally {
      setImportBusy(false);
    }
  }

  if (!open) return null;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="Select a token"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>Select a token</h3>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <div className="modal-search">
          <Search size={16} />
          <input
            autoFocus
            aria-label="Search tokens"
            placeholder="Search name, symbol, or paste contract"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="token-list">
          {loading && <div className="muted center pad">Loading tokens…</div>}
          {!loading && filteredRows.length === 0 && !showImportRow && (
            <div className="muted center pad">No tokens match.</div>
          )}
          {filteredRows.map(({ info, balance }) => (
            <div key={info.contract} className="token-choice">
              <button
                type="button"
                className="token-row"
                onClick={() => {
                  markRecent(info.contract);
                  onSelect(info);
                  onClose();
                }}
              >
                <TokenIcon token={info} size={36} />
                <div className="token-row-text">
                  <div className="token-row-top">
                    <span className="token-symbol">{info.symbol}</span>
                    <span className="token-name">{info.name}</span>
                  </div>
                  <div className="token-contract mono">{info.contract}</div>
                </div>
                <div className="token-balance">{balance === null ? "unknown" : formatNumber(balance)}</div>
              </button>
              {!registryContracts().includes(info.contract) && (
                <button
                  className="icon-btn ghost"
                  title="Forget custom token"
                  onClick={() => {
                    forgetToken(info.contract);
                    setRows((rs) => rs.filter((r) => r.info.contract !== info.contract));
                  }}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          ))}
          {showImportRow && (
            <button
              className="token-import"
              onClick={handleImport}
              disabled={importBusy}
            >
              <Plus size={16} />
              {importBusy ? "Loading…" : `Import "${search.trim()}"`}
            </button>
          )}
          {importError && <div className="error pad">{importError}</div>}
        </div>
      </div>
    </div>
  );
}
