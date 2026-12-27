import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SendCallResult } from "./wallet";

const CHAIN_ID = "xian-local";
const sender = { chainId: CHAIN_ID, expectedSender: "a".repeat(64) };
const sendCall = vi.hoisted(() => vi.fn<() => Promise<SendCallResult>>(async () => ({
  submitted: true, admission: "accepted", finalized: true, txHash: "DEX123", receipt: { success: true, txHash: "DEX123" },
})));
const getState = vi.hoisted(() => vi.fn(
  async (contract?: string, key?: string, args?: string[]) => {
    void contract;
    void key;
    void args;
    return null as unknown;
  }
));

vi.mock("./wallet", () => ({ sendCall }));
const estimateChi = vi.hoisted(() => vi.fn<(call?: unknown) => Promise<{ estimated: number; simulation: Record<string, unknown> }>>(
  async () => ({ estimated: 1_000, simulation: { status: 0 } })
));
const call = vi.hoisted(() => vi.fn<(call: unknown) => Promise<unknown>>());
const readPool = vi.hoisted(() => vi.fn<(method: string, kwargs: { pair: number }) => Promise<unknown>>());
const getRpcEpoch = vi.hoisted(() => vi.fn(() => 0));

vi.mock("./xian", () => ({
  getClient: () => ({ getState, estimateChi, call, contract: () => ({ call: readPool }), getChainId: async () => CHAIN_ID }),
  getRpcEpoch
}));
vi.mock("./tokens", () => ({ getTokenInfo: async () => ({ precision: 8 }) }));

import { DEX_ROUTER } from "./constants";
import {
  addLiquidity,
  addLiquidityCall,
  approveToken,
  deadlineFromNow,
  estimateChiFor,
  getLpBalanceSnapshot,
  getPair,
  feeTokensOf,
  includeTransferFees,
  invalidatePairCache,
  minimumsAfterFees,
  quoteSwap,
  refreshSwapQuote,
  removeLiquidity,
  swap
} from "./dex";
import { OUT_OF_CHI_MESSAGE } from "@xian-tech/web-kit";
import { getClient } from "./xian";
import { track } from "./txHistory";

describe("DEX transaction helpers", () => {
  beforeEach(() => {
    sendCall.mockClear();
    call.mockReset();
    readPool.mockReset();
    getState.mockReset();
    getState.mockResolvedValue(null);
    getRpcEpoch.mockReturnValue(0);
    invalidatePairCache();
  });

  it("builds token approval calls", async () => {
    await approveToken("currency", DEX_ROUTER, "25", sender);

    expect(sendCall).toHaveBeenCalledWith({
      ...sender,
      contract: "currency",
      function: "approve",
      kwargs: { amount: { __fixed__: "25" }, to: DEX_ROUTER }
    });
  });

  describe("swaps", () => {
    const deadline = deadlineFromNow(15);
    const request = {
      quote: {
        amountIn: "10",
        amountOut: "9",
        hops: [
          {
            pairId: 1,
            fromToken: "currency",
            toToken: "token_b",
            reserveIn: "100",
            reserveOut: "100",
            amountIn: "10",
            amountOut: "9"
          }
        ],
        path: [1],
        feeBps: 30,
        outputPrecision: 8,
        priceImpact: "0.1",
        midPriceOut: "1"
      },
      recipient: "b".repeat(64),
      slippageBps: 100,
      deadline,
      supportingFeeOnTransfer: true
    };
    const swapCall = {
      contract: DEX_ROUTER,
      function: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
      kwargs: {
        amountIn: { __fixed__: "10" },
        amountOutMin: { __fixed__: "8.91" },
        path: [1],
        src: "currency",
        to: "b".repeat(64),
        deadline
      }
    };

    it("supply the simulated chi of the selected router function plus 10", async () => {
      await swap(request, sender);

      expect(estimateChi).toHaveBeenLastCalledWith({ ...swapCall, sender: sender.expectedSender });
      expect(sendCall).toHaveBeenCalledWith({ ...sender, ...swapCall, chiSupplied: 1_010 });
    });

    it.each([
      ["the simulated swap fails", async () => ({ estimated: 1_000, simulation: { status: 1, result: "no" } })],
      ["the swap cannot be simulated", async () => { throw new Error("offline"); }]
    ])("leave the chi, and refusing the call, to the wallet when %s", async (_case, answer) => {
      estimateChi.mockImplementationOnce(answer);

      await swap(request, sender);

      expect(sendCall).toHaveBeenCalledWith({ ...sender, ...swapCall });
    });
  });

  it("encodes add-liquidity decimals as Xian fixed-point values", async () => {
    const deadline = deadlineFromNow(15);

    await addLiquidity({
      tokenA: "token_a",
      tokenB: "currency",
      amountADesired: "9007199254740993.000000000000000000000000000001",
      amountBDesired: "531.43217083",
      amountAMin: "497.5",
      amountBMin: "528.77500997585",
      to: "b".repeat(64),
      deadline
    }, sender);

    expect(sendCall).toHaveBeenCalledWith({
      ...sender,
      contract: DEX_ROUTER,
      function: "addLiquidity",
      kwargs: {
        tokenA: "token_a",
        tokenB: "currency",
        amountADesired: { __fixed__: "9007199254740993.000000000000000000000000000001" },
        amountBDesired: { __fixed__: "531.43217083" },
        amountAMin: { __fixed__: "497.5" },
        amountBMin: { __fixed__: "528.77500997585" },
        to: "b".repeat(64),
        deadline
      }
    });
  });

  it("encodes remove-liquidity decimals as Xian fixed-point values", async () => {
    const deadline = deadlineFromNow(15);

    await removeLiquidity({
      tokenA: "token_a",
      tokenB: "currency",
      liquidity: "9999.99999999",
      amountAMin: "100.25",
      amountBMin: "106.5",
      to: "b".repeat(64),
      deadline
    }, sender);

    expect(sendCall).toHaveBeenCalledWith({
      ...sender,
      contract: DEX_ROUTER,
      function: "removeLiquidity",
      kwargs: {
        tokenA: "token_a",
        tokenB: "currency",
        liquidity: { __fixed__: "9999.99999999" },
        amountAMin: { __fixed__: "100.25" },
        amountBMin: { __fixed__: "106.5" },
        to: "b".repeat(64),
        deadline
      }
    });
  });

  it("quotes cached chain pairs through the shared deterministic planner", async () => {
    const pairState = {
      "1": { token0: "a", token1: "b", reserve0: 1_000, reserve1: 1_000 },
      "2": { token0: "b", token1: "c", reserve0: 1_000, reserve1: 2_000 },
      "3": { token0: "a", token1: "c", reserve0: 1_000, reserve1: 1_500 }
    } as const;
    getState.mockResolvedValue(3);
    readPool.mockImplementation(async (_method, { pair }) => pairState[String(pair) as keyof typeof pairState] ?? null);

    const quote = await quoteSwap("a", "c", "100", 30);

    expect(quote?.path).toEqual([1, 2]);
    expect(quote?.hops.map((hop) => hop.toToken)).toEqual(["b", "c"]);
    expect(quote?.amountOut).toBe("165.79238659");
  });

  it.each(["manual refresh", "RPC switch"])(
    "keeps the current swap quote when an older pair read completes after %s",
    async (change) => {
      const pool = { token0: "a", token1: "b", reserve0: 1_000 };
      let finishOldRead!: (value: object) => void;
      const previousSnapshot = new Promise<object>((resolve) => { finishOldRead = resolve; });
      getState.mockResolvedValue(1);
      readPool.mockResolvedValue({ ...pool, reserve1: 2_000 }).mockReturnValueOnce(previousSnapshot);
      const previous = quoteSwap("a", "b", "100", 30);
      await vi.waitFor(() => {
        expect(readPool).toHaveBeenCalledWith("getPoolSnapshot", { pair: 1 });
      });

      if (change === "RPC switch") getRpcEpoch.mockReturnValue(1);
      else invalidatePairCache();

      const current = await quoteSwap("a", "b", "100", 30);
      finishOldRead({ ...pool, reserve1: 1_000 });
      const old = await previous;
      expect(current?.amountOut).toBe("181.32217877");
      expect(old?.amountOut).toBe("90.66108938");
      await expect(quoteSwap("a", "b", "100", 30)).resolves.toEqual(current);
      expect(getState.mock.calls.filter(([, key]) => key === "pairs_num")).toHaveLength(2);
    }
  );

  it("retries a pair read when the RPC temporarily fails", async () => {
    getState.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(0);

    await expect(quoteSwap("a", "b", "100", 30)).rejects.toThrow("offline");
    await expect(quoteSwap("a", "b", "100", 30)).resolves.toBeNull();
  });

  it("retries a transient failure reading an individual pair", async () => {
    getState.mockResolvedValue(1);
    readPool.mockResolvedValue({
      token0: "a", token1: "b", reserve0: 1_000, reserve1: 1_000
    }).mockRejectedValueOnce(new Error("offline"));

    await expect(quoteSwap("a", "b", "100", 30)).resolves.toBeNull();
    await expect(quoteSwap("a", "b", "100", 30)).resolves.toMatchObject({ path: [1] });
  });

  it("reads reserves and supply together from one committed pool view", async () => {
    readPool.mockResolvedValue({
      token0: "currency", token1: "other", reserve0: { __fixed__: "12.5" },
      reserve1: { __fixed__: "24" }, totalSupply: { __fixed__: "3.25" },
    });

    await expect(getPair(7)).resolves.toMatchObject({ reserve0: "12.5", reserve1: "24", totalSupply: "3.25" });
    expect(readPool).toHaveBeenCalledExactlyOnceWith("getPoolSnapshot", { pair: 7 });
    expect(getState).not.toHaveBeenCalled();
  });

  it("preserves the chain's exact LP balance for Max removal", async () => {
    getState
      .mockResolvedValueOnce("con_lp_pair_1")
      .mockResolvedValueOnce("9999.99999999");

    const balance = await getLpBalanceSnapshot(1, "a".repeat(64));

    expect(balance).toEqual({
      lpToken: "con_lp_pair_1",
      value: 9999.99999999,
      input: "9999.99999999"
    });
    expect(getState).toHaveBeenLastCalledWith(
      "con_lp_pair_1",
      "balances",
      ["a".repeat(64)]
    );
  });

});

describe("tokens that take a fee on transfers", () => {
  const account = "a".repeat(64);
  const pool = { token0: "con_fee", token1: "currency", reserve0: 1_000, reserve1: 1_000, totalSupply: 1_000 };

  beforeEach(() => {
    call.mockReset();
    readPool.mockReset();
    readPool.mockResolvedValue(pool);
    invalidatePairCache();
    getState.mockReset();
    getState.mockImplementation(async (_contract, key, args) => {
      if (key === "pairs_num") return 1;
      return key === "fee_on_transfer_tokens" && args?.[0] === "con_fee" ? true : null;
    });
  });

  const quoted = async () => (await quoteSwap("currency", "con_fee", "100", 30))!;

  it("quotes a route that the router accepts, even if one through a fee token pays more", async () => {
    const pools = [
      { ...pool, token1: "a", reserve1: 100 }, { ...pool, token1: "c" },
      { token0: "a", token1: "c", reserve0: 1_000, reserve1: 1_000, totalSupply: 1_000 }
    ];
    readPool.mockImplementation(async (_method, { pair }) => pools[pair - 1]);
    getState.mockImplementation(async (_contract, key, args) => {
      if (key === "pairs_num") return pools.length;
      return key === "fee_on_transfer_tokens" && args?.[0] === "con_fee" ? true : null;
    });

    await expect(quoteSwap("a", "c", "100", 30)).resolves.toMatchObject({ path: [3] });
    await expect(quoteSwap("a", "con_fee", "100", 30)).resolves.toMatchObject({ path: [1] });
  });

  it("quotes what arrives after the fees, as the node simulates it", async () => {
    call.mockResolvedValue({ __fixed__: "86.12" });
    const quote = await quoted();

    const priced = await includeTransferFees(quote, account);

    expect(quote.amountOut).toBe("90.66108938");
    expect(priced).toEqual({ quote: { ...quote, amountOut: "86.12" }, feeTokens: ["con_fee"], exact: true, problem: null });
    expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sender: account,
      contract: DEX_ROUTER,
      function: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
      kwargs: expect.objectContaining({ amountIn: { __fixed__: "100" }, amountOutMin: { __fixed__: "0" }, to: account })
    }));
  });

  it("says that the amount is not exact while the swap cannot be simulated", async () => {
    const quote = await quoted();
    call.mockRejectedValue(new Error("Not enough coins approved to send!"));

    await expect(includeTransferFees(quote, null)).resolves.toEqual({ quote, feeTokens: ["con_fee"], exact: false, problem: null });
    expect(call).not.toHaveBeenCalled();
    await expect(includeTransferFees(quote, account)).resolves.toEqual({
      quote, feeTokens: ["con_fee"], exact: false, problem: "Not enough coins approved to send!"
    });
  });

  it("leaves a quote between ordinary tokens as it is", async () => {
    getState.mockImplementation(async (_contract, key) => (key === "pairs_num" ? 1 : null));
    const quote = await quoted();

    await expect(includeTransferFees(quote, account)).resolves.toEqual({ quote, feeTokens: [], exact: true, problem: null });
    expect(call).not.toHaveBeenCalled();
  });

  it("includes the fees again when it refreshes a quote", async () => {
    const quote = await quoted();
    call.mockResolvedValue({ __fixed__: "85" });

    await expect(refreshSwapQuote(quote, getClient(), 30, account)).resolves.toMatchObject({ quote: { amountOut: "85" }, exact: true });
    readPool.mockResolvedValue(null);
    await expect(refreshSwapQuote(quote, getClient(), 30, account)).resolves.toBeNull();
  });

  it("names the fee tokens of a pair", async () => {
    await expect(feeTokensOf(["currency", "con_fee"])).resolves.toEqual(["con_fee"]);
  });

  describe("minimums of a deposit", () => {
    const plan = {
      tokenA: "con_fee", tokenB: "currency", amountADesired: "95", amountBDesired: "100",
      amountAMin: "94", amountBMin: "99", to: account, deadline: deadlineFromNow(15)
    };
    const terms = { slippageBps: 100, precisionA: null, precisionB: 2 };

    it("follow what arrives after the fees", async () => {
      call.mockResolvedValue([{ __fixed__: "90.25" }, { __fixed__: "95.55" }, { __fixed__: "92" }]);

      await expect(minimumsAfterFees(plan, addLiquidityCall, terms)).resolves.toEqual({
        ...plan, amountAMin: "89.3475", amountBMin: "94.59"
      });
      expect(call).toHaveBeenCalledExactlyOnceWith({
        sender: account, ...addLiquidityCall({ ...plan, amountAMin: "0", amountBMin: "0" })
      });
    });

    it("are whole numbers for tokens without decimals", async () => {
      call.mockResolvedValue([{ __fixed__: "90" }, { __fixed__: "95" }, { __fixed__: "92" }]);

      await expect(minimumsAfterFees(plan, addLiquidityCall, { slippageBps: 100, precisionA: 0, precisionB: 0 }))
        .resolves.toMatchObject({ amountAMin: "89", amountBMin: "94" });
    });

    it("stay as they are for ordinary tokens", async () => {
      await expect(minimumsAfterFees({ ...plan, tokenA: "con_other" }, addLiquidityCall, terms))
        .resolves.toEqual({ ...plan, tokenA: "con_other" });
      expect(call).not.toHaveBeenCalled();
    });
  });
});

describe("chi estimate", () => {
  it("shows the simulated chi of the call", async () => {
    await expect(estimateChiFor("alice", DEX_ROUTER, "swapExactTokenForToken", {})).resolves.toBe(1_000);
    expect(estimateChi).toHaveBeenCalledWith({
      sender: "alice",
      contract: DEX_ROUTER,
      function: "swapExactTokenForToken",
      kwargs: {}
    });
  });

  it("returns null when the node cannot estimate", async () => {
    estimateChi.mockRejectedValueOnce(new Error("simulation disabled"));
    await expect(estimateChiFor("alice", DEX_ROUTER, "swapExactTokenForToken", {})).resolves.toBeNull();
  });
});

describe("executed but failed transactions", () => {
  const request = {
    tokenA: "currency",
    tokenB: "token_b",
    liquidity: "1",
    amountAMin: "0",
    amountBMin: "0",
    to: "b".repeat(64),
    deadline: deadlineFromNow(15)
  };
  const removeAndTrack = () => track(
    { ...sender, client: getClient(), assertCurrent: async () => {}, close: () => {} },
    { label: "Remove liquidity", contract: DEX_ROUTER, function: "removeLiquidity" },
    (scope) => removeLiquidity(request, scope),
  );

  it("reject with the receipt message instead of reporting success", async () => {
    sendCall.mockResolvedValueOnce({
      txHash: "DEX123",
      submitted: true,
      admission: "unknown",
      finalized: true,
      receipt: { success: false, txHash: "DEX123", message: "AssertionError('Insufficient liquidity')" }
    });
    await expect(removeAndTrack()).rejects.toThrow("AssertionError('Insufficient liquidity')");
  });

  it("fall back to a generic message when the receipt has none", async () => {
    sendCall.mockResolvedValueOnce({
      txHash: "DEX123",
      submitted: true,
      admission: "unknown",
      finalized: true,
      receipt: { success: false, txHash: "DEX123", message: "" }
    });
    await expect(removeAndTrack()).rejects.toThrow("Transaction failed");
  });

  it("explain an out-of-chi failure as a changed state", async () => {
    sendCall.mockResolvedValueOnce({
      txHash: "DEX123",
      submitted: true,
      admission: "unknown",
      finalized: true,
      receipt: { success: false, txHash: "DEX123", message: "'Out of chi.'" }
    });
    await expect(removeAndTrack()).rejects.toThrow(OUT_OF_CHI_MESSAGE);
  });
});
