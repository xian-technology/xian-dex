import {
  DEFAULT_MAX_HOPS,
  deadlineFromNow,
  planXianDexV2ExactInSwap,
  planXianDexV2TokenApproval,
  selectBestXianDexV2ExactInRoute,
  fixedUnits,
  type XianDexV2ExactInQuote,
  type XianDexV2Pair,
  type XianDexV2SwapPlanRequest,
  type XianDatetime
} from "@xian-tech/dex";
import { getClient, getRpcEpoch } from "./xian";
import { sendCall, type SendCallResult } from "./wallet";
import {
  DEX_PAIRS,
  DEX_ROUTER,
  DEFAULT_FEE_BPS,
  SWAP_CHI_MARGIN,
  ZERO_FEE_BPS
} from "./constants";
import { fixed } from "@xian-tech/client";
import { chainAmount } from "./amounts";
import { getTokenInfo } from "./tokens";
import { toNumber } from "./format";

export interface PairInfo extends XianDexV2Pair {
  totalSupply: string;
  blockTimestampLast: string | null;
  creationTime: string | null;
}

export async function getPairCount(): Promise<number> {
  const client = getClient();
  const v = await client.getState(DEX_PAIRS, "pairs_num");
  return toNumber(v);
}

export async function getPairId(tokenA: string, tokenB: string, client = getClient()): Promise<number | null> {
  const [a, b] = tokenA < tokenB ? [tokenA, tokenB] : [tokenB, tokenA];
  const v = await client.getState(DEX_PAIRS, "toks_to_pair", [a, b]);
  if (v == null) return null;
  const n = toNumber(v);
  return n > 0 ? n : null;
}

export async function getPair(id: number, client = getClient()): Promise<PairInfo | null> {
  const snapshot = await client.contract(DEX_PAIRS).call("getPoolSnapshot", { pair: id });
  if (snapshot == null) return null;
  const { token0, token1, reserve0, reserve1, totalSupply, blockTimestampLast, creationTime } =
    snapshot as Record<string, unknown>;
  if (typeof token0 !== "string" || typeof token1 !== "string") {
    throw new Error(`Invalid snapshot for pool ${id}`);
  }
  const [info0, info1] = await Promise.all([getTokenInfo(token0), getTokenInfo(token1)]);
  return {
    id,
    precision0: info0.precision,
    precision1: info1.precision,
    token0,
    token1,
    reserve0: chainAmount(reserve0),
    reserve1: chainAmount(reserve1),
    totalSupply: chainAmount(totalSupply),
    blockTimestampLast: blockTimestampLast == null ? null : String(blockTimestampLast),
    creationTime: creationTime == null ? null : String(creationTime)
  };
}

export async function listAllPairs(): Promise<PairInfo[]> {
  return (await readPairIndex()).pairs;
}

async function readPairIndex(): Promise<{ pairs: PairInfo[]; complete: boolean }> {
  const count = await getPairCount();
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  const results = await Promise.all(ids.map((id) => getPair(id).catch(() => null)));
  const pairs = results.filter((p): p is PairInfo => p != null);
  return { pairs, complete: pairs.length === ids.length };
}

// Each pair binds its own LP token contract (con_lp_token template). LP holder
// balances and approvals live in that token contract, NOT in con_pairs — the
// pair only records the token's name under pairs[id, "lpToken"].
export async function getLpTokenName(pairId: number, client = getClient()): Promise<string | null> {
  const v = await client.getState(DEX_PAIRS, "pairs", [String(pairId), "lpToken"]);
  if (v == null || v === 0) return null;
  return String(v);
}

export async function getLpBalance(pairId: number, address: string): Promise<number> {
  return (await getLpBalanceSnapshot(pairId, address)).value;
}

export interface LpBalanceSnapshot {
  lpToken: string | null;
  value: number;
  input: string;
}

export async function getLpBalanceSnapshot(
  pairId: number,
  address: string
): Promise<LpBalanceSnapshot> {
  const lpToken = await getLpTokenName(pairId);
  if (!lpToken) return { lpToken: null, value: 0, input: "0" };
  const v = await getClient().getState(lpToken, "balances", [address]);
  const input = chainAmount(v);
  return {
    lpToken,
    value: Number(input),
    input
  };
}

export async function getTradeFeeBps(account: string, client = getClient()): Promise<number> {
  try {
    const v = await client.call({
      sender: account,
      contract: DEX_ROUTER,
      function: "getTradeFeeBps",
      kwargs: { account }
    });
    const n = toNumber(v);
    return n === ZERO_FEE_BPS ? ZERO_FEE_BPS : DEFAULT_FEE_BPS;
  } catch {
    return DEFAULT_FEE_BPS;
  }
}

export async function isFeeOnTransfer(token: string): Promise<boolean> {
  const client = getClient();
  const v = await client.getState(DEX_ROUTER, "fee_on_transfer_tokens", [token]);
  return v === true;
}

// ── Quoting ────────────────────────────────────────────────────

export type QuoteResult = XianDexV2ExactInQuote;

export async function findDirectRoute(
  fromToken: string,
  toToken: string
): Promise<{ pairId: number; pair: PairInfo } | null> {
  const id = await getPairId(fromToken, toToken);
  if (!id) return null;
  const pair = await getPair(id);
  return pair ? { pairId: id, pair } : null;
}

// ── Pair index (for multi-hop routing) ─────────────────────────

let pairCache: { ts: number; epoch: number; index: ReturnType<typeof readPairIndex> } | null = null;
const PAIR_CACHE_MS = 30_000;

export async function getPairsCached(force = false): Promise<PairInfo[]> {
  const now = Date.now();
  const epoch = getRpcEpoch();
  if (!force && pairCache?.epoch === epoch && now - pairCache.ts < PAIR_CACHE_MS) {
    return (await pairCache.index).pairs;
  }
  const request = { ts: now, epoch, index: readPairIndex() };
  pairCache = request;
  try {
    const { pairs, complete } = await request.index;
    if (!complete && pairCache === request) pairCache = null;
    return pairs;
  } catch (error) {
    if (pairCache === request) pairCache = null;
    throw error;
  }
}

export function invalidatePairCache(): void {
  pairCache = null;
}

export async function quoteSwap(
  fromToken: string,
  toToken: string,
  amountIn: string,
  feeBps: number
): Promise<QuoteResult | null> {
  if (fixedUnits(amountIn) <= 0n) return null;
  const pairs = await getPairsCached();
  return selectBestXianDexV2ExactInRoute({
    pairs,
    fromToken,
    toToken,
    amountIn,
    feeBps,
    maxHops: DEFAULT_MAX_HOPS
  });
}

export async function refreshSwapQuote(
  quote: QuoteResult, client: ReturnType<typeof getClient>, feeBps: number
): Promise<QuoteResult | null> {
  const pools = await Promise.all(quote.path.map((id) => getPair(id, client)));
  if (pools.some((pool) => pool === null)) return null;
  return selectBestXianDexV2ExactInRoute({
    pairs: pools.filter((pool): pool is PairInfo => pool !== null),
    fromToken: quote.hops[0]!.fromToken,
    toToken: quote.hops.at(-1)!.toToken,
    amountIn: quote.amountIn,
    feeBps,
    maxHops: quote.path.length
  });
}

// ── Tx helpers ─────────────────────────────────────────────────

export { deadlineFromNow };
export type { XianDatetime };

export async function approveToken(
  token: string,
  spender: string,
  amount: string,
  sender: DexSender
): Promise<SendCallResult> {
  return sendCall({ ...planXianDexV2TokenApproval({ token, spender, amount }), ...sender });
}

/** The chi a call uses in simulation, or null when it fails or cannot be simulated. */
export async function estimateChiFor(
  sender: string,
  contract: string,
  fn: string,
  kwargs: Record<string, unknown>
): Promise<number | null> {
  try {
    const result = await getClient().estimateChi({
      sender,
      contract,
      function: fn,
      kwargs
    });
    return result.simulation.status ? null : result.estimated;
  } catch {
    return null;
  }
}

export async function swap(args: XianDexV2SwapPlanRequest, sender: DexSender): Promise<SendCallResult> {
  const { call } = planXianDexV2ExactInSwap({ ...args, routerContract: DEX_ROUTER });
  const estimated = await estimateChiFor(sender.expectedSender, call.contract, call.function, call.kwargs);
  // Without an estimate the wallet simulates the call itself and refuses one that fails.
  const budget = estimated === null ? {} : { chiSupplied: estimated + SWAP_CHI_MARGIN };
  return sendCall({ ...call, ...sender, ...budget });
}

type DexSender = { chainId: string; expectedSender: string };

export interface AddLiquidityArgs {
  tokenA: string;
  tokenB: string;
  amountADesired: string;
  amountBDesired: string;
  amountAMin: string;
  amountBMin: string;
  to: string;
  deadline: XianDatetime;
}

export async function addLiquidity(args: AddLiquidityArgs, sender: DexSender): Promise<SendCallResult> {
  return sendCall({
    ...sender,
    contract: DEX_ROUTER,
    function: "addLiquidity",
    kwargs: {
      tokenA: args.tokenA,
      tokenB: args.tokenB,
      amountADesired: fixed(args.amountADesired),
      amountBDesired: fixed(args.amountBDesired),
      amountAMin: fixed(args.amountAMin),
      amountBMin: fixed(args.amountBMin),
      to: args.to,
      deadline: args.deadline
    }
  });
}

export interface RemoveLiquidityArgs {
  tokenA: string;
  tokenB: string;
  liquidity: string;
  amountAMin: string;
  amountBMin: string;
  to: string;
  deadline: XianDatetime;
}

export async function removeLiquidity(args: RemoveLiquidityArgs, sender: DexSender): Promise<SendCallResult> {
  return sendCall({
    ...sender,
    contract: DEX_ROUTER,
    function: "removeLiquidity",
    kwargs: {
      tokenA: args.tokenA,
      tokenB: args.tokenB,
      liquidity: fixed(args.liquidity),
      amountAMin: fixed(args.amountAMin),
      amountBMin: fixed(args.amountBMin),
      to: args.to,
      deadline: args.deadline
    }
  });
}
