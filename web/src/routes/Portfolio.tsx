import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { RefreshCw, Wallet } from "lucide-react";
import { ConnectButton } from "../components/ConnectButton";
import { TokenIcon } from "../components/TokenIcon";
import { useWallet } from "../hooks/useWallet";
import { useRpcEpoch } from "../hooks/useRpcEpoch";
import { getClient } from "../lib/xian";
import { listAllPairs, getLpBalance, type PairInfo } from "../lib/dex";
import { getTokenInfo, readCurrentBalances, type TokenInfo, rememberToken } from "../lib/tokens";
import { formatCompact, formatNumber, shortAddress, copyToClipboard } from "../lib/format";

interface TokenRow {
  info: TokenInfo;
  balance: number;
}

interface PositionRow {
  pair: PairInfo;
  token0: TokenInfo;
  token1: TokenInfo;
  lp: number;
  share: number;
  amount0: number;
  amount1: number;
}

export default function Portfolio() {
  const wallet = useWallet();
  const rpcEpoch = useRpcEpoch();
  // null: the node did not answer, or keeps no index of the balances.
  const [tokens, setTokens] = useState<TokenRow[] | null>([]);
  const [positions, setPositions] = useState<PositionRow[] | null>([]);
  // Start in "loading" so the first authenticated paint doesn't flash the
  // "no tokens" empty state before the fetch effect kicks in.
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!wallet.account) return;
    let cancel = false;
    setLoading(true);
    (async () => {
      const client = getClient();
      try {
        const balances = await client.getTokenBalances(wallet.account!, {
          limit: 200,
          includeZero: false
        });
        if (cancel) return;
        const rows: TokenRow[] = balances.items
          .filter((b) => b.balance != null && Number(b.balance) > 0)
          .map((b) => {
            rememberToken(b.contract);
            return {
              info: {
                contract: b.contract,
                name: b.name ?? b.contract,
                symbol: b.symbol ?? b.contract.replace(/^con_/, "").toUpperCase().slice(0, 8),
                logoUrl: b.logoUrl,
                logoSvg: null,
                precision: null
              },
              balance: Number(b.balance ?? 0)
            } as TokenRow;
          });
        const sorted = (list: TokenRow[]) => [...list].sort((a, b) => b.balance - a.balance);
        setTokens(sorted(rows));
        void readCurrentBalances(rows.map((row) => row.info.contract), wallet.account!, (contract, balance) => {
          if (!cancel) {
            setTokens((list) => list && sorted(list.map((row) =>
              row.info.contract === contract ? { ...row, balance: Number(balance) } : row
            )));
          }
          return !cancel;
        });
      } catch {
        if (!cancel) setTokens(null);
      }

      try {
        const pairs = await listAllPairs();
        // Balance lookups are independent — fetch them in parallel, and don't
        // let one failing pair wipe the whole positions list.
        const lps = await Promise.all(
          pairs.map((pair) => getLpBalance(pair.id, wallet.account!).catch(() => 0))
        );
        const held = pairs
          .map((pair, i) => ({ pair, lp: lps[i] }))
          .filter((x) => x.lp > 0);
        const positionRows = (
          await Promise.all(
            held.map(async ({ pair, lp }): Promise<PositionRow | null> => {
              try {
                const [t0, t1] = await Promise.all([
                  getTokenInfo(pair.token0),
                  getTokenInfo(pair.token1)
                ]);
                const share = Number(pair.totalSupply) > 0 ? lp / Number(pair.totalSupply) : 0;
                return {
                  pair,
                  token0: t0,
                  token1: t1,
                  lp,
                  share,
                  amount0: share * Number(pair.reserve0),
                  amount1: share * Number(pair.reserve1)
                };
              } catch {
                return null;
              }
            })
          )
        ).filter((row): row is PositionRow => row != null);
        if (cancel) return;
        positionRows.sort((a, b) => b.share - a.share);
        setPositions(positionRows);
      } catch {
        if (!cancel) setPositions(null);
      } finally {
        if (!cancel) setLoading(false);
      }
    })();
    return () => {
      cancel = true;
    };
  }, [wallet.account, reload, rpcEpoch]);

  if (!wallet.account) {
    return (
      <div className="page">
        <div className="empty">
          <Wallet size={28} className="muted" />
          <div style={{ marginTop: 10 }}>Connect a wallet to view your portfolio.</div>
          <div style={{ marginTop: 14 }}>
            <ConnectButton />
          </div>
        </div>
      </div>
    );
  }

  async function handleAddrCopy() {
    if (!wallet.account) return;
    await copyToClipboard(wallet.account);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h2>Portfolio</h2>
          <button className="link mono small" onClick={handleAddrCopy}>
            {copied ? "Copied!" : shortAddress(wallet.account, 12)}
          </button>
        </div>
        <div className="page-actions">
          <button className="icon-btn" onClick={() => setReload((k) => k + 1)} title="Refresh">
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h3>Token balances</h3>
            {tokens && tokens.length > 0 && <span className="muted small">{tokens.length} tokens</span>}
          </div>
          {loading && !tokens?.length ? (
            <div className="muted center pad">Loading…</div>
          ) : !tokens ? (
            <div className="muted center pad">This node could not list your tokens.</div>
          ) : tokens.length === 0 ? (
            <div className="muted center pad">No tokens with a positive balance.</div>
          ) : (
            <div className="token-list">
              {tokens.map((t) => (
                <div key={t.info.contract} className="token-row static">
                  <TokenIcon token={t.info} size={32} />
                  <div className="token-row-text">
                    <div className="token-row-top">
                      <span className="token-symbol">{t.info.symbol}</span>
                      <span className="token-name">{t.info.name}</span>
                    </div>
                    <div className="token-contract mono">{t.info.contract}</div>
                  </div>
                  <div className="token-balance">
                    <div>{formatCompact(t.balance)}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Liquidity positions</h3>
            <Link to="/liquidity" className="link small">+ Add liquidity</Link>
          </div>
          {loading && !positions?.length ? (
            <div className="muted center pad">Loading…</div>
          ) : !positions ? (
            <div className="muted center pad">The node did not answer.</div>
          ) : positions.length === 0 ? (
            <div className="muted center pad">
              No LP positions.{" "}
              <Link to="/liquidity" className="link">
                Provide liquidity
              </Link>
              .
            </div>
          ) : (
            <div className="position-list">
              {positions.map((p) => (
                <Link
                  to={`/pools/${p.pair.id}`}
                  key={p.pair.id}
                  className="position-row"
                >
                  <div className="position-pair">
                    <span className="pool-pair-icons">
                      <TokenIcon token={p.token0} size={24} />
                      <TokenIcon token={p.token1} size={24} />
                    </span>
                    <strong>
                      {p.token0.symbol} / {p.token1.symbol}
                    </strong>
                    <span className="badge badge-muted">#{p.pair.id}</span>
                  </div>
                  <div className="position-amounts">
                    <div>
                      {formatNumber(p.amount0)} {p.token0.symbol}
                    </div>
                    <div>
                      {formatNumber(p.amount1)} {p.token1.symbol}
                    </div>
                  </div>
                  <div className="position-share muted small">
                    {(p.share * 100).toFixed(p.share < 0.0001 ? 6 : 2)}% of pool
                  </div>
                </Link>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
