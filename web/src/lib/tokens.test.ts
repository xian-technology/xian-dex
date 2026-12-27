import { beforeEach, describe, expect, it, vi } from "vitest";

const getBalance = vi.hoisted(() => vi.fn<(address: string, options: { contract: string }) => Promise<unknown>>());
const getTokenMetadata = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("./xian", () => ({ getClient: () => ({ getBalance, getTokenMetadata, getContractMethods: async () => [] }) }));

import { clearTokenCache, getBalance as readBalance, getTokenInfo, readCurrentBalances, sortForPicker } from "./tokens";

describe("getTokenInfo", () => {
  beforeEach(clearTokenCache);

  it("cleans names that anybody can choose", async () => {
    getTokenMetadata.mockResolvedValue({ name: "L".repeat(400), symbol: "XIAN\u200b", logoSvg: null, logoUrl: null });
    const token = await getTokenInfo("con_fake");
    expect(token.symbol).toBe("XIAN");
    expect(token.name).toHaveLength(40);
  });

  it("falls back to the contract when nothing of the name is visible", async () => {
    getTokenMetadata.mockResolvedValue({ name: "\u200b", symbol: "\u2066", logoSvg: null, logoUrl: null });
    await expect(getTokenInfo("con_empty_token")).resolves.toMatchObject({ name: "con_empty_token", symbol: "EMPTY_TO" });
  });

  it.each([
    ["the drawing", "<svg/>", "https://a.example/a.png", "data:image/svg+xml;utf8,%3Csvg%2F%3E"],
    ["a data address", null, "data:image/png;base64,AA==", "data:image/png;base64,AA=="],
    ["nothing of a server that would see who is looking", null, "https://a.example/a.png", null],
    ["nothing that only mentions a picture", null, "https://a.example/?data:image/png", null],
    ["nothing of a page", null, "data:text/html,x", null],
    ["nothing where there is nothing", null, null, null]
  ])("shows of a logo only what is on the chain: %s", async (_, logoSvg, logoUrl, logo) => {
    getTokenMetadata.mockResolvedValue({ name: "A", symbol: "A", logoSvg, logoUrl });
    await expect(getTokenInfo("con_a")).resolves.toMatchObject({ logo });
  });
});

describe("getBalance", () => {
  it("does not know a balance that it cannot read", async () => {
    getBalance.mockResolvedValueOnce(0);
    await expect(readBalance("con_a", "alice")).resolves.toBe("0");
    getBalance.mockRejectedValueOnce(new Error("the node is busy"));
    await expect(readBalance("con_a", "alice")).resolves.toBeNull();
  });
});

describe("readCurrentBalances", () => {
  beforeEach(() => {
    getBalance.mockReset();
    getBalance.mockImplementation(async (_address, { contract }) => {
      if (contract === "con_broken") throw new Error("offline");
      return { __fixed__: contract === "con_rewards" ? "186.72" : "5" };
    });
  });

  it("reports what each token answers and skips one that does not", async () => {
    const seen: [string, string][] = [];

    await readCurrentBalances(["con_rewards", "con_broken", "currency"], "alice", (...row) => seen.push(row) > 0);

    expect(seen).toEqual([["con_rewards", "186.72"], ["currency", "5"]]);
    expect(getBalance).toHaveBeenCalledWith("alice", { contract: "con_rewards" });
  });

  it("stops when the reader has gone", async () => {
    await readCurrentBalances(["con_rewards", "currency"], "alice", () => false);

    expect(getBalance).toHaveBeenCalledOnce();
  });
});

describe("sortForPicker", () => {
  it("keeps the real XIAN above a token that a stranger sent a lot of", () => {
    const row = (contract: string, balance: number) => ({ info: { contract }, balance });
    const rows = [row("con_recent", 0), row("con_xian", 1e30), row("con_older", 0), row("con_mine", 3), row("currency", 0)];
    expect(sortForPicker(rows).map((r) => r.info.contract)).toEqual(
      ["currency", "con_xian", "con_mine", "con_recent", "con_older"]
    );
  });

  it("sorts an unknown balance like none", () => {
    const row = (contract: string, balance: number | null) => ({ info: { contract }, balance });
    expect(sortForPicker([row("con_busy", null), row("con_mine", 3), row("con_old", 0)]).map((r) => r.info.contract)).toEqual(
      ["con_mine", "con_busy", "con_old"]
    );
  });
});
