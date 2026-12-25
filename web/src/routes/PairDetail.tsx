import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { TokenIcon } from "../components/TokenIcon";
import { CandleChart, formatCandleTime } from "../components/CandleChart";
import {
  CANDLE_INTERVALS,
  DEFAULT_CANDLE_INTERVAL,
  intervalSeconds,
  invertCandles
} from "../lib/candles";
import { getLpBalance, getPair, type PairInfo } from "../lib/dex";
import { getTokenInfo, type TokenInfo } from "../lib/tokens";
import { useCandles } from "../hooks/useCandles";
import { useWallet } from "../hooks/useWallet";
import { useRpcEpoch } from "../hooks/useRpcEpoch";
import {
  formatCompact,
  formatNumber,
  formatPrice,
  shortAddress,
  copyToClipboard
} from "../lib/format";

export default function PairDetail() {
  const { id } = useParams<{ id: string }>();
  const wallet = useWallet();
  const rpcEpoch = useRpcEpoch();
  const pairId = Number(id);
  const [pair, setPair] = useState<PairInfo | null>(null);
  const [token0, setToken0] = useState<TokenInfo | null>(null);
  const [token1, setToken1] = useState<TokenInfo | null>(null);
  const [lp, setLp] = useState<number>(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);
  const [inverted, setInverted] = useState(false);
  const [intervalKey, setIntervalKey] = useState(DEFAULT_CANDLE_INTERVAL);
  const candleFeed = useCandles(pairId, intervalKey);

  const candles = useMemo(
    () => inverted ? invertCandles(candleFeed.candles) : candleFeed.candles,
    [candleFeed.candles, inverted]
  );

  useEffect(() => {
    if (!Number.isFinite(pairId) || pairId <= 0) return;
    let cancel = false;
    setLoading(true);
    setFailed(false);
    (async () => {
      const p = await getPair(pairId);
      if (cancel) return;
      setPair(p);
      if (p) {
        const [t0, t1] = await Promise.all([
          getTokenInfo(p.token0),
          getTokenInfo(p.token1)
        ]);
        if (cancel) return;
        setToken0(t0);
        setToken1(t1);
        if (wallet.account) {
          const bal = await getLpBalance(pairId, wallet.account);
          if (cancel) return;
          setLp(bal);
        } else {
          setLp(0);
        }
      }
    })()
      .catch(() => {
        if (!cancel) setFailed(true);
      })
      .finally(() => {
        if (!cancel) setLoading(false);
      });
    return () => {
      cancel = true;
    };
  }, [pairId, wallet.account, reloadKey, rpcEpoch]);

  async function copy(text: string) {
    await copyToClipboard(text);
    setCopied(text);
    setTimeout(() => setCopied(null), 1200);
  }

  if (!Number.isFinite(pairId) || pairId <= 0) {
    return <div className="page"><div className="empty">Invalid pair id.</div></div>;
  }
  if (loading) return <div className="page"><div className="empty">Loading pair…</div></div>;
  if (failed) {
    return (
      <div className="page">
        <div className="empty">
          The node did not answer.{" "}
          <button className="link" onClick={() => setReloadKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      </div>
    );
  }
  if (!pair || !token0 || !token1) {
    return (
      <div className="page">
        <div className="empty">
          Pair not found.{" "}
          <Link to="/pools" className="link">
            Back to pools
          </Link>
        </div>
      </div>
    );
  }

  const price01 = Number(pair.reserve0) > 0 ? Number(pair.reserve1) / Number(pair.reserve0) : 0;
  const price10 = Number(pair.reserve1) > 0 ? Number(pair.reserve0) / Number(pair.reserve1) : 0;
  const share = Number(pair.totalSupply) > 0 ? (lp / Number(pair.totalSupply)) * 100 : 0;

  const baseToken = inverted ? token1 : token0;
  const quoteToken = inverted ? token0 : token1;
  const lastCandle = candles.length > 0 ? candles[candles.length - 1] : null;
  const windowOpen = candles.length > 0 ? candles[0].open : 0;
  const windowChange =
    lastCandle && windowOpen > 0 ? ((lastCandle.close - windowOpen) / windowOpen) * 100 : 0;
  const windowVolume = candles.reduce((sum, c) => sum + c.volumeBase, 0);
  const chartKey = `${pairId}:${intervalKey}:${inverted ? "inv" : "std"}:${rpcEpoch}`;

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <Link to="/pools" className="link small">
            <ArrowLeft size={12} /> All pools
          </Link>
          <h2 className="row gap-sm" style={{ marginTop: 6 }}>
            <span className="pool-pair-icons">
              <TokenIcon token={token0} size={28} />
              <TokenIcon token={token1} size={28} />
            </span>
            {token0.symbol} / {token1.symbol}
            <span className="badge badge-muted">#{pair.id}</span>
          </h2>
        </div>
        <div className="page-actions">
          <Link
            to={`/liquidity?pair=${pair.id}`}
            className="btn btn-primary"
          >
            Manage Liquidity
          </Link>
          <button className="icon-btn" onClick={() => setReloadKey((k) => k + 1)} title="Refresh">
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h3>
            Price · 1 {baseToken.symbol} → {quoteToken.symbol}
          </h3>
          <div className="card-actions">
            <div className="chart-intervals">
              {CANDLE_INTERVALS.map((i) => (
                <button
                  key={i.key}
                  className={`chip${i.key === intervalKey ? " chip-active" : ""}`}
                  aria-pressed={i.key === intervalKey}
                  onClick={() => setIntervalKey(i.key)}
                >
                  {i.label}
                </button>
              ))}
            </div>
            <button className="chip" aria-pressed={inverted} onClick={() => setInverted((v) => !v)}>
              Invert
            </button>
          </div>
        </div>
        {lastCandle && (
          <div className="chart-stats">
            {/* key remounts the price node per tick so the flash replays */}
            <strong
              key={`${chartKey}:${lastCandle.close}`}
              className={`chart-price ${lastCandle.close >= lastCandle.open ? "tick-up" : "tick-down"}`}
            >
              {formatPrice(lastCandle.close)}
              <span className="chart-price-unit">{quoteToken.symbol}</span>
            </strong>
            <span
              className={`badge ${windowChange >= 0 ? "badge-accent" : "badge-danger"}`}
              title="Change across the loaded history"
            >
              {windowChange >= 0 ? "+" : ""}
              {windowChange.toFixed(2)}%
            </span>
            <span className="muted small">
              Vol {formatCompact(windowVolume)} {baseToken.symbol}
            </span>
            <span className="muted small">
              {candleFeed.lastTradeTime
                ? <>Last trade <time dateTime={candleFeed.lastTradeTime}>
                    {formatCandleTime(Date.parse(candleFeed.lastTradeTime) / 1000, true)}
                  </time></>
                : <>Latest candle <time dateTime={new Date(lastCandle.time * 1000).toISOString()}>
                    {formatCandleTime(lastCandle.time)}
                  </time></>}
            </span>
            {candleFeed.error && (
              <span className="badge badge-muted" role="status">Refresh failed · showing last loaded data</span>
            )}
          </div>
        )}
        <CandleChart
          candles={candles}
          datasetKey={chartKey}
          interval={intervalSeconds(intervalKey)}
          loading={candleFeed.loading}
          error={candleFeed.error}
          baseSymbol={baseToken.symbol}
          onLoadOlder={candleFeed.loadOlder}
        />
        {candleFeed.hasOlder && (
          <div className="candle-history-controls">
            <button
              className="chip"
              disabled={candleFeed.historyStatus === "loading"}
              onClick={candleFeed.loadOlder}
            >
              {candleFeed.historyStatus === "loading" ? "Loading older candles…" : "Load older candles"}
            </button>
            {candleFeed.historyStatus === "error" && (
              <span className="muted small" role="status">Couldn’t load older candles. Try again.</span>
            )}
          </div>
        )}
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header"><h3>Reserves</h3></div>
          <div className="kv-list">
            <div className="kv">
              <span className="muted">{token0.symbol}</span>
              <strong>{formatNumber(pair.reserve0)}</strong>
            </div>
            <div className="kv">
              <span className="muted">{token1.symbol}</span>
              <strong>{formatNumber(pair.reserve1)}</strong>
            </div>
            <div className="kv">
              <span className="muted">Total LP supply</span>
              <strong>{formatCompact(pair.totalSupply)}</strong>
            </div>
            <div className="kv">
              <span className="muted">k = x · y</span>
              <strong>{formatCompact(Number(pair.reserve0) * Number(pair.reserve1))}</strong>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header"><h3>Price</h3></div>
          <div className="kv-list">
            <div className="kv">
              <span className="muted">1 {token0.symbol}</span>
              <strong>{formatNumber(price01)} {token1.symbol}</strong>
            </div>
            <div className="kv">
              <span className="muted">1 {token1.symbol}</span>
              <strong>{formatNumber(price10)} {token0.symbol}</strong>
            </div>
            <div className="kv">
              <span className="muted">Last sync</span>
              <span className="small mono">{pair.blockTimestampLast ?? "—"}</span>
            </div>
            <div className="kv">
              <span className="muted">Created</span>
              <span className="small mono">{pair.creationTime ?? "—"}</span>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header"><h3>Your position</h3></div>
          {wallet.account ? (
            lp > 0 ? (
              <div className="kv-list">
                <div className="kv">
                  <span className="muted">LP balance</span>
                  <strong>{formatNumber(lp)}</strong>
                </div>
                <div className="kv">
                  <span className="muted">Pool share</span>
                  <strong>{share.toFixed(share < 0.01 ? 4 : 2)}%</strong>
                </div>
                <div className="kv">
                  <span className="muted">{token0.symbol} equivalent</span>
                  <strong>
                    {formatNumber(Number(pair.totalSupply) > 0 ? (lp / Number(pair.totalSupply)) * Number(pair.reserve0) : 0)}
                  </strong>
                </div>
                <div className="kv">
                  <span className="muted">{token1.symbol} equivalent</span>
                  <strong>
                    {formatNumber(Number(pair.totalSupply) > 0 ? (lp / Number(pair.totalSupply)) * Number(pair.reserve1) : 0)}
                  </strong>
                </div>
                <Link
                  to={`/liquidity?pair=${pair.id}&mode=remove`}
                  className="btn btn-ghost btn-block"
                  style={{ marginTop: 12 }}
                >
                  Remove liquidity
                </Link>
              </div>
            ) : (
              <div className="muted">
                You have no LP in this pool.{" "}
                <Link to={`/liquidity?pair=${pair.id}`} className="link">
                  Add some
                </Link>
                .
              </div>
            )
          ) : (
            <div className="muted">Connect wallet to see your position.</div>
          )}
        </div>

        <div className="card">
          <div className="card-header"><h3>Tokens</h3></div>
          {[token0, token1].map((t) => (
            <div
              key={t.contract}
              className="token-row"
              title="Copy contract address"
              onClick={() => copy(t.contract)}
            >
              <TokenIcon token={t} size={32} />
              <div className="token-row-text">
                <div className="token-row-top">
                  <span className="token-symbol">{t.symbol}</span>
                  <span className="token-name">{t.name}</span>
                </div>
                <div className="token-contract mono">
                  {copied === t.contract ? "Copied!" : shortAddress(t.contract, 12)}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
