import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ChevronDown, Plus, Minus, Info, Settings as SettingsIcon } from "lucide-react";
import { TokenIcon } from "../components/TokenIcon";
import { ConnectButton } from "../components/ConnectButton";
import { TokenSelectorModal } from "../components/TokenSelectorModal";
import { LpPositionSelectorModal } from "../components/LpPositionSelectorModal";
import { SettingsModal } from "../components/SettingsModal";
import { useWallet } from "../hooks/useWallet";
import { useSettings } from "../hooks/useSettings";
import { useToasts } from "../hooks/useToasts";
import { useRpcEpoch } from "../hooks/useRpcEpoch";
import {
  addLiquidity,
  addLiquidityCall,
  approveToken,
  deadlineFromNow,
  feeTokensOf,
  findDirectRoute,
  getLpBalanceSnapshot,
  getLpTokenName,
  getPairId,
  getPair,
  invalidatePairCache,
  minimumsAfterFees,
  removeLiquidity,
  removeLiquidityCall,
  type PairInfo
} from "../lib/dex";
import { getBalance, getTokenInfo, readAllowance, type TokenInfo } from "../lib/tokens";
import { DEX_ROUTER, INFINITE_APPROVAL_AMOUNT, NATIVE_TOKEN } from "../lib/constants";
import { fixedUnits, minimumAmountOutV2 } from "@xian-tech/dex";
import { NO_COMMAS } from "@xian-tech/client";
import { displayRate, liquidityDepositAmounts, positiveAmount, proportionalAmount } from "../lib/amounts";
import { formatNumber } from "../lib/format";
import { track } from "../lib/txHistory";
import { captureTxContext, type TxContext } from "../lib/txContext";
import { txFailureMessage } from "../lib/txFailure";

type Mode = "add" | "remove";

export default function Liquidity() {
  const wallet = useWallet();
  const settings = useSettings();
  const toasts = useToasts();
  const rpcEpoch = useRpcEpoch();
  const [params] = useSearchParams();

  const [mode, setMode] = useState<Mode>(params.get("mode") === "remove" ? "remove" : "add");
  const [tokenA, setTokenA] = useState<TokenInfo | null>(null);
  const [tokenB, setTokenB] = useState<TokenInfo | null>(null);
  const [amountA, setAmountA] = useState("");
  const [amountB, setAmountB] = useState("");
  const [pickA, setPickA] = useState(false);
  const [pickB, setPickB] = useState(false);
  const [pickPosition, setPickPosition] = useState(false);
  const [pair, setPair] = useState<PairInfo | null>(null);
  const [balanceA, setBalanceA] = useState("0");
  const [balanceB, setBalanceB] = useState("0");
  const [lpBalanceInput, setLpBalanceInput] = useState("0");
  const [removeAmount, setRemoveAmount] = useState("");
  const [feeTokens, setFeeTokens] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // seed initial tokens / pair
  useEffect(() => {
    const initialPair = params.get("pair");
    let cancel = false;
    (async () => {
      if (initialPair) {
        const id = Number(initialPair);
        const p = await getPair(id);
        if (cancel || !p) return;
        const [t0, t1] = await Promise.all([getTokenInfo(p.token0), getTokenInfo(p.token1)]);
        if (cancel) return;
        setTokenA(t0);
        setTokenB(t1);
        setPair(p);
      }
    })();
    return () => {
      cancel = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Add mode starts with XIAN selected. Remove mode deliberately stays empty
  // until the user selects an owned LP position.
  useEffect(() => {
    if (mode !== "add" || tokenA) return;
    let cancel = false;
    getTokenInfo(NATIVE_TOKEN)
      .then((xian) => {
        if (!cancel) setTokenA(xian);
      })
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, [mode, tokenA]);

  // resolve pair when both tokens chosen
  useEffect(() => {
    let cancel = false;
    setPair(null);
    if (!tokenA || !tokenB) return;
    if (tokenA.contract === tokenB.contract) return;
    (async () => {
      const route = await findDirectRoute(tokenA.contract, tokenB.contract);
      if (cancel) return;
      setPair(route?.pair ?? null);
    })();
    return () => {
      cancel = true;
    };
  }, [tokenA, tokenB, reload, rpcEpoch]);

  // tokens that take a fee on transfers
  useEffect(() => {
    let cancel = false;
    setFeeTokens([]);
    if (!tokenA || !tokenB) return;
    feeTokensOf([tokenA.contract, tokenB.contract])
      .then((tokens) => !cancel && setFeeTokens(tokens))
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, [tokenA, tokenB, reload, rpcEpoch]);
  const feeTerms = {
    slippageBps: settings.slippageBps, precisionA: tokenA?.precision ?? null, precisionB: tokenB?.precision ?? null
  };
  const feeSymbols = [tokenA, tokenB]
    .filter((token) => token && feeTokens.includes(token.contract))
    .map((token) => token!.symbol)
    .join(" and ");

  // balances
  useEffect(() => {
    let cancel = false;
    (async () => {
      if (!wallet.account) {
        setBalanceA("0");
        setBalanceB("0");
        setLpBalanceInput("0");
        return;
      }
      const tasks: Promise<unknown>[] = [];
      if (tokenA) {
        tasks.push(
          getBalance(tokenA.contract, wallet.account).then((b) => !cancel && setBalanceA(b))
        );
      }
      if (tokenB) {
        tasks.push(
          getBalance(tokenB.contract, wallet.account).then((b) => !cancel && setBalanceB(b))
        );
      }
      if (pair) {
        tasks.push(
          getLpBalanceSnapshot(pair.id, wallet.account).then((balance) => {
            if (cancel) return;
            setLpBalanceInput(balance.input);
          })
        );
      } else {
        setLpBalanceInput("0");
      }
      await Promise.all(tasks);
    })();
    return () => {
      cancel = true;
    };
  }, [wallet.account, tokenA, tokenB, pair, reload, rpcEpoch]);

  // A pair can exist with zero reserves (created, then fully drained). It
  // must then behave like a brand-new pool: amount B stays editable and the
  // depositor sets the initial price.
  const poolSeeded = !!pair && fixedUnits(pair.reserve0) > 0n && fixedUnits(pair.reserve1) > 0n;

  const a = positiveAmount(amountA, tokenA?.precision);
  const b = positiveAmount(amountB, tokenB?.precision);
  const lp = positiveAmount(removeAmount);

  useEffect(() => {
    if (mode !== "add" || !poolSeeded || !pair || !tokenA || !tokenB) return;
    const forward = pair.token0 === tokenA.contract;
    const reserveA = forward ? pair.reserve0 : pair.reserve1;
    const reserveB = forward ? pair.reserve1 : pair.reserve0;
    setAmountB(a ? proportionalAmount(a, reserveB, reserveA, tokenB.precision) ?? "" : "");
  }, [a, pair, poolSeeded, tokenA, tokenB, mode]);

  const out0 = pair && lp ? proportionalAmount(lp, pair.reserve0, pair.totalSupply, pair.precision0) : null;
  const out1 = pair && lp ? proportionalAmount(lp, pair.reserve1, pair.totalSupply, pair.precision1) : null;

  async function ensureAllowance(
    context: TxContext, token: { name: string; contract: string }, amount: string,
  ): Promise<boolean> {
    await context.assertCurrent();
    const allowance = await readAllowance(context.client, token.contract, context.expectedSender, DEX_ROUTER);
    if (fixedUnits(allowance) >= fixedUnits(amount)) return true;

    const id = toasts.push({ kind: "pending", title: `Approving ${token.name}…` });
    try {
      const approvalAmount = settings.infiniteApproval ? INFINITE_APPROVAL_AMOUNT : amount;
      const approval = await track(
        context,
        { label: `Approve ${token.name}`, contract: token.contract, function: "approve" },
        (sender) => approveToken(token.contract, DEX_ROUTER, approvalAmount, sender),
      );
      const confirmed = approval.status === "success";
      toasts.update(id, {
        kind: confirmed ? "success" : "info",
        title: confirmed ? `${token.name} approved` : `${token.name} approval pending`,
        message: approval.message,
        txHash: approval.txHash,
      });
      return confirmed;
    } catch (error) {
      toasts.update(id, { kind: "error", title: `${token.name} approval failed`, message: txFailureMessage(error) });
      return false;
    }
  }

  async function handleAdd() {
    if (!wallet.account || !tokenA || !tokenB || !a || !b) return;
    setBusy(true);
    let id: number | undefined;
    let context: TxContext | undefined;
    try {
      const action = await captureTxContext(wallet.account);
      context = action;
      const inputs = [[tokenA, a], [tokenB, b]] as const;
      for (const [token, amount] of inputs) {
        if (!await ensureAllowance(action, { name: token.symbol, contract: token.contract }, amount)) return;
      }

      id = toasts.push({ kind: "pending", title: `Adding liquidity ${tokenA.symbol}/${tokenB.symbol}…` });
      const amountAMin = minimumAmountOutV2(a, settings.slippageBps, tokenA.precision ?? 30);
      const amountBMin = minimumAmountOutV2(b, settings.slippageBps, tokenB.precision ?? 30);
      const pairId = await getPairId(tokenA.contract, tokenB.contract, action.client);
      const fresh = pairId === null ? null : await getPair(pairId, action.client);
      if (pairId !== null && !fresh) throw new Error("The current pool snapshot is unavailable");
      const forward = fresh?.token0 === tokenA.contract;
      const reserveA = (forward ? fresh?.reserve0 : fresh?.reserve1) ?? "0";
      const reserveB = (forward ? fresh?.reserve1 : fresh?.reserve0) ?? "0";
      const [usedA, usedB] = liquidityDepositAmounts(a, b, reserveA, reserveB, tokenA.precision, tokenB.precision);
      if (fixedUnits(usedA) < fixedUnits(amountAMin) || fixedUnits(usedB) < fixedUnits(amountBMin)) {
        throw new Error("The pool moved beyond your slippage limit. Review the updated quote.");
      }
      const [approvedA, approvedB] = await Promise.all(inputs.map(([token]) =>
        readAllowance(action.client, token.contract, action.expectedSender, DEX_ROUTER)
      ));
      if (fixedUnits(approvedA) < fixedUnits(usedA) || fixedUnits(approvedB) < fixedUnits(usedB)) {
        throw new Error("Token allowance changed. Review the approvals and try again.");
      }
      const plan = await minimumsAfterFees({
        tokenA: tokenA.contract, tokenB: tokenB.contract, amountADesired: a, amountBDesired: b,
        amountAMin, amountBMin, to: action.expectedSender, deadline: deadlineFromNow(settings.deadlineMin),
      }, addLiquidityCall, feeTerms, action.client);
      const result = await track(action, {
        label: `Add ${tokenA.symbol}/${tokenB.symbol} liquidity`, contract: DEX_ROUTER, function: "addLiquidity",
      }, (sender) => addLiquidity(plan, sender));
      const confirmed = result.status === "success";
      toasts.update(id, {
        kind: confirmed ? "success" : "info", title: confirmed ? "Liquidity added" : "Liquidity submitted",
        message: result.message, txHash: result.txHash,
      });
      setAmountA("");
      setAmountB("");
    } catch (error) {
      const notice = { kind: "error" as const, title: "Add liquidity stopped", message: txFailureMessage(error) };
      if (id !== undefined) toasts.update(id, notice);
      else toasts.push(notice);
    } finally {
      context?.close();
      invalidatePairCache();
      setReload((k) => k + 1);
      setBusy(false);
    }
  }

  async function handleRemove() {
    if (!wallet.account || !pair || !tokenA || !tokenB || !lp || !out0 || !out1) return;
    setBusy(true);
    let id: number | undefined;
    let context: TxContext | undefined;
    try {
      const action = await captureTxContext(wallet.account);
      context = action;
      const lpToken = await getLpTokenName(pair.id, action.client);
      if (!lpToken) throw new Error("The pool has no LP token");
      if (!await ensureAllowance(action, { name: "LP tokens", contract: lpToken }, lp)) return;

      id = toasts.push({ kind: "pending", title: `Removing liquidity ${tokenA.symbol}/${tokenB.symbol}…` });
      const [fresh, allowance] = await Promise.all([
        getPair(pair.id, action.client),
        readAllowance(action.client, lpToken, action.expectedSender, DEX_ROUTER),
      ]);
      if (fixedUnits(allowance) < fixedUnits(lp)) {
        throw new Error("LP token allowance changed. Review the approval and try again.");
      }
      const min0 = minimumAmountOutV2(out0, settings.slippageBps, pair.precision0 ?? 30);
      const min1 = minimumAmountOutV2(out1, settings.slippageBps, pair.precision1 ?? 30);
      if (!fresh || fresh.token0 !== pair.token0 || fresh.token1 !== pair.token1 ||
          fixedUnits(proportionalAmount(lp, fresh.reserve0, fresh.totalSupply, fresh.precision0) ?? "0") < fixedUnits(min0) ||
          fixedUnits(proportionalAmount(lp, fresh.reserve1, fresh.totalSupply, fresh.precision1) ?? "0") < fixedUnits(min1)) {
        throw new Error("The pool moved beyond your slippage limit. Review the updated quote.");
      }
      const tokenAisToken0 = pair.token0 === tokenA.contract;
      const plan = await minimumsAfterFees({
        tokenA: tokenA.contract, tokenB: tokenB.contract, liquidity: lp,
        amountAMin: tokenAisToken0 ? min0 : min1, amountBMin: tokenAisToken0 ? min1 : min0,
        to: action.expectedSender, deadline: deadlineFromNow(settings.deadlineMin),
      }, removeLiquidityCall, feeTerms, action.client);
      const result = await track(action, {
        label: `Remove ${tokenA.symbol}/${tokenB.symbol} liquidity`, contract: DEX_ROUTER, function: "removeLiquidity",
      }, (sender) => removeLiquidity(plan, sender));
      const confirmed = result.status === "success";
      toasts.update(id, {
        kind: confirmed ? "success" : "info", title: confirmed ? "Liquidity removed" : "Removal submitted",
        message: result.message, txHash: result.txHash,
      });
      setRemoveAmount("");
    } catch (error) {
      const notice = { kind: "error" as const, title: "Remove liquidity stopped", message: txFailureMessage(error) };
      if (id !== undefined) toasts.update(id, notice);
      else toasts.push(notice);
    } finally {
      context?.close();
      invalidatePairCache();
      setReload((k) => k + 1);
      setBusy(false);
    }
  }

  return (
    <div className="page-narrow">
      <div className="card">
        <div className="card-header">
          <h2>Liquidity</h2>
          <div className="card-actions">
            <div className="tab-row">
              <button
                className={"tab " + (mode === "add" ? "tab-active" : "")}
                onClick={() => setMode("add")}
              >
                <Plus size={12} /> Add
              </button>
              <button
                className={"tab " + (mode === "remove" ? "tab-active" : "")}
                onClick={() => setMode("remove")}
              >
                <Minus size={12} /> Remove
              </button>
            </div>
            <button
              className="icon-btn"
              title="Settings"
              aria-label="Settings"
              onClick={() => setSettingsOpen(true)}
            >
              <SettingsIcon size={14} />
            </button>
          </div>
        </div>

        {mode === "add" ? (
          <>
            <div className="swap-panel">
              <div className="swap-panel-top">
                <span className="muted small">Token A</span>
                {wallet.account && tokenA && (
                  <span className="muted small">
                    Balance: <strong>{formatNumber(balanceA)}</strong>{" "}
                    <button className="link" onClick={() => setAmountA(balanceA)}>Max</button>
                  </span>
                )}
              </div>
              <div className="swap-panel-body">
                <input
                  className="swap-amount"
                  type="text"
                  inputMode="decimal"
                  placeholder="0.0"
                  aria-label="Token A amount"
                  value={amountA}
                  onChange={(e) => setAmountA(e.target.value)}
                />
                <button className="token-pick" onClick={() => setPickA(true)}>
                  {tokenA ? (
                    <>
                      <TokenIcon token={tokenA} size={24} />
                      <span>{tokenA.symbol}</span>
                    </>
                  ) : (
                    <>
                      <TokenIcon token={null} size={24} />
                      <span>Select</span>
                    </>
                  )}
                  <ChevronDown size={14} />
                </button>
              </div>
            </div>

            <div className="flip-wrap"><div className="plus-mark">+</div></div>

            <div className="swap-panel">
              <div className="swap-panel-top">
                <span className="muted small">Token B</span>
                {wallet.account && tokenB && (
                  <span className="muted small">
                    Balance: <strong>{formatNumber(balanceB)}</strong>
                  </span>
                )}
              </div>
              <div className="swap-panel-body">
                <input
                  className="swap-amount"
                  type="text"
                  inputMode="decimal"
                  placeholder="0.0"
                  aria-label="Token B amount"
                  value={amountB}
                  readOnly={poolSeeded}
                  onChange={(e) => setAmountB(e.target.value)}
                />
                <button className="token-pick" onClick={() => setPickB(true)}>
                  {tokenB ? (
                    <>
                      <TokenIcon token={tokenB} size={24} />
                      <span>{tokenB.symbol}</span>
                    </>
                  ) : (
                    <>
                      <TokenIcon token={null} size={24} />
                      <span>Select</span>
                    </>
                  )}
                  <ChevronDown size={14} />
                </button>
              </div>
            </div>

            {`${amountA}${amountB}`.includes(",") && <div className="info-row error">{NO_COMMAS}</div>}

            {tokenA && tokenB && !poolSeeded && (() => {
              return (
                <div className="quote-summary">
                  <div className="info-row warning small">
                    <Info size={12} />
                    <div>
                      <strong>You're creating a new pool.</strong> The ratio you
                      deposit becomes the initial price for everyone. If it's
                      off-market, arbitrage bots will rebalance you at a loss.
                      {feeSymbols && ` ${feeSymbols} takes its own fee on transfers, so less of it reaches the pool than you enter.`}
                    </div>
                  </div>
                  {a && b && (
                    <>
                      <div className="quote-row">
                        <span className="muted">Initial price</span>
                        <span>
                          1 {tokenA.symbol} ={" "}
                          <strong>{displayRate(b, a)}</strong> {tokenB.symbol}
                        </span>
                      </div>
                      <div className="quote-row">
                        <span className="muted"></span>
                        <span>
                          1 {tokenB.symbol} ={" "}
                          <strong>{displayRate(a, b)}</strong> {tokenA.symbol}
                        </span>
                      </div>
                      <div className="quote-row">
                        <span className="muted">Initial pool share</span>
                        <strong>100% (you'll be the only LP)</strong>
                      </div>
                    </>
                  )}
                </div>
              );
            })()}
            {poolSeeded && pair && tokenA && tokenB && (
              <div className="quote-summary">
                <div className="quote-row">
                  <span className="muted">Pool reserves</span>
                  <span>
                    {formatNumber(pair.reserve0)} {tokenA.contract === pair.token0 ? tokenA.symbol : tokenB.symbol}
                    {" / "}
                    {formatNumber(pair.reserve1)} {tokenA.contract === pair.token0 ? tokenB.symbol : tokenA.symbol}
                  </span>
                </div>
                {feeSymbols && (
                  <div className="info-row warning small">
                    <Info size={12} />
                    <div>
                      {feeSymbols} takes its own fee on transfers, so less of it reaches the pool. Of the
                      other token, only the matching amount is used.
                    </div>
                  </div>
                )}
                <div className="quote-row">
                  <span className="muted">Your share after deposit (est.)</span>
                  <span>
                    {fixedUnits(pair.totalSupply) > 0n
                      ? `≈ ${(
                          ((Number(amountA) || 0) /
                            ((Number(tokenA.contract === pair.token0 ? pair.reserve0 : pair.reserve1) || 1) +
                              (Number(amountA) || 0))) *
                          100
                        ).toFixed(2)}%`
                      : "100%"}
                  </span>
                </div>
              </div>
            )}

            {!wallet.account ? (
              <ConnectButton block />
            ) : !tokenA || !tokenB ? (
              <button className="btn btn-primary btn-block" disabled>
                Select two tokens
              </button>
            ) : tokenA.contract === tokenB.contract ? (
              <button className="btn btn-primary btn-block" disabled>
                Tokens must differ
              </button>
            ) : !a || !b ? (
              <button className="btn btn-primary btn-block" disabled>
                Enter amounts
              </button>
            ) : fixedUnits(balanceA) < fixedUnits(a) ? (
              <button className="btn btn-primary btn-block" disabled>
                Insufficient {tokenA.symbol}
              </button>
            ) : fixedUnits(balanceB) < fixedUnits(b) ? (
              <button className="btn btn-primary btn-block" disabled>
                Insufficient {tokenB.symbol}
              </button>
            ) : (
              <button className="btn btn-primary btn-block" onClick={handleAdd} disabled={busy}>
                {busy ? "Submitting…" : poolSeeded ? "Add Liquidity" : "Create Pool & Add"}
              </button>
            )}
          </>
        ) : (
          <>
            <div className="swap-panel">
              <div className="swap-panel-top">
                <span className="muted small">LP tokens to remove</span>
                {wallet.account && pair && (
                  <span className="muted small">
                    Balance: <strong>{lpBalanceInput}</strong>{" "}
                    {fixedUnits(lpBalanceInput) > 0n && (
                      <button className="link" onClick={() => setRemoveAmount(lpBalanceInput)}>
                        Max
                      </button>
                    )}
                  </span>
                )}
              </div>
              <div className="swap-panel-body">
                <input
                  className="swap-amount"
                  type="text"
                  inputMode="decimal"
                  placeholder="0.0"
                  aria-label="LP tokens to remove"
                  value={removeAmount}
                  onChange={(e) => setRemoveAmount(e.target.value)}
                />
                <button className="token-pick" onClick={() => setPickPosition(true)}>
                  {pair && tokenA && tokenB ? (
                    <>
                      <TokenIcon token={tokenA} size={24} />
                      <TokenIcon token={tokenB} size={24} />
                      <span>{tokenA.symbol}/{tokenB.symbol} LP</span>
                    </>
                  ) : (
                    <>
                      <TokenIcon token={null} size={24} />
                      <span>Select pair</span>
                    </>
                  )}
                  <ChevronDown size={14} />
                </button>
              </div>
              {wallet.account && pair && fixedUnits(lpBalanceInput) > 0n && (
                <div className="slider-row">
                  {[25, 50, 75, 100].map((p) => (
                    <button
                      key={p}
                      className="chip"
                      onClick={() => setRemoveAmount(
                        minimumAmountOutV2(lpBalanceInput, (100 - p) * 100)
                      )}
                    >
                      {p}%
                    </button>
                  ))}
                </div>
              )}
            </div>

            {removeAmount.includes(",") && <div className="info-row error">{NO_COMMAS}</div>}

            {pair && tokenA && tokenB && lp && out0 && out1 && (
              <div className="quote-summary">
                {(() => {
                  const share = Number(lp) / Number(pair.totalSupply);
                  const sym0 = tokenA.contract === pair.token0 ? tokenA.symbol : tokenB.symbol;
                  const sym1 = tokenA.contract === pair.token0 ? tokenB.symbol : tokenA.symbol;
                  return (
                    <>
                      <div className="quote-row">
                        <span className="muted">You will receive (est.)</span>
                        <span>
                          {out0} {sym0}
                        </span>
                      </div>
                      <div className="quote-row">
                        <span className="muted"></span>
                        <span>
                          {out1} {sym1}
                        </span>
                      </div>
                      <div className="quote-row">
                        <span className="muted">Pool share removed</span>
                        <span>{(share * 100).toFixed(2)}%</span>
                      </div>
                    </>
                  );
                })()}
              </div>
            )}

            {feeSymbols && pair && lp && (
              <div className="info-row warning small">
                <Info size={12} />
                <div>{feeSymbols} takes its own fee on transfers, so you receive less {feeSymbols} than shown.</div>
              </div>
            )}

            {!wallet.account ? (
              <ConnectButton block />
            ) : !pair ? (
              <button className="btn btn-ghost btn-block" onClick={() => setPickPosition(true)}>
                Select an LP position
              </button>
            ) : !lp || !out0 || !out1 || out0 === "0" || out1 === "0" ? (
              <button className="btn btn-primary btn-block" disabled>
                Enter LP amount
              </button>
            ) : fixedUnits(lp) > fixedUnits(lpBalanceInput) ? (
              <button className="btn btn-primary btn-block" disabled>
                Exceeds LP balance
              </button>
            ) : (
              <button className="btn btn-primary btn-block" onClick={handleRemove} disabled={busy}>
                {busy ? "Submitting…" : "Remove Liquidity"}
              </button>
            )}
          </>
        )}
      </div>

      <TokenSelectorModal
        open={pickA && mode === "add"}
        onClose={() => setPickA(false)}
        onSelect={(t) => setTokenA(t)}
        exclude={tokenB?.contract}
        account={wallet.account}
      />
      <TokenSelectorModal
        open={pickB && mode === "add"}
        onClose={() => setPickB(false)}
        onSelect={(t) => setTokenB(t)}
        exclude={tokenA?.contract}
        account={wallet.account}
      />
      <LpPositionSelectorModal
        open={pickPosition && mode === "remove"}
        account={wallet.account}
        onClose={() => setPickPosition(false)}
        onSelect={(position) => {
          setTokenA(position.token0);
          setTokenB(position.token1);
          setPair(position.pair);
          setLpBalanceInput(position.balanceInput);
          setRemoveAmount("");
        }}
      />
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
