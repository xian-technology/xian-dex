import { getWalletInfo, onAccountsChanged, onChainChanged } from "./wallet";
import { getClient, getRpcEpoch } from "./xian";

export interface TxScope {
  chainId: string;
  expectedSender: string;
}

export interface TxContext extends TxScope {
  client: ReturnType<typeof getClient>;
  assertCurrent(): Promise<void>;
  close(): void;
}

export async function captureTxContext(expectedSender: string): Promise<TxContext> {
  const client = getClient();
  const epoch = getRpcEpoch();
  const chainId = await client.getChainId();
  let changed = false;
  const unsubscribeAccounts = onAccountsChanged((accounts) => {
    changed ||= accounts[0] !== expectedSender;
  });
  const unsubscribeChain = onChainChanged((walletChainId) => {
    changed ||= walletChainId !== chainId;
  });
  function close() {
    unsubscribeAccounts();
    unsubscribeChain();
  }
  async function assertCurrent() {
    const wallet = await getWalletInfo();
    if (changed || getRpcEpoch() !== epoch || wallet.chainId !== chainId ||
        (wallet.selectedAccount ?? wallet.accounts[0]) !== expectedSender || !wallet.connected) {
      throw new Error("Wallet account or network changed. Any confirmed approvals remain in effect.");
    }
  }
  try {
    await assertCurrent();
    return { client, chainId, expectedSender, assertCurrent, close };
  } catch (error) {
    close();
    throw error;
  }
}
