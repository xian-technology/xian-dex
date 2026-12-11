import { sendCall as submitCall, type CallIntent } from "@xian-tech/web-kit";

export {
  connectWallet as connect,
  getAccounts,
  getWalletInfo,
  isWalletAvailable,
  onAccountsChanged,
  onChainChanged
} from "@xian-tech/web-kit";
export type { CallIntent, SendCallResult, WalletInfo } from "@xian-tech/web-kit";

export function sendCall(intent: CallIntent & { chainId: string }) {
  return submitCall(intent, { mode: "checktx", waitForTx: false });
}
