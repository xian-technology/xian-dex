import { typeCommasAsPoints } from "@xian-tech/client";
import { enableWalletConnect } from "@xian-tech/web-kit";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { getClient } from "./lib/xian";
import "./styles/app.css";

// The project ID is public. An empty VITE_WALLETCONNECT_PROJECT_ID leaves only the browser extension.
enableWalletConnect({
  projectId: import.meta.env.VITE_WALLETCONNECT_PROJECT_ID ?? "5b4c41698ebed6e52ba745b9111eada9",
  name: "SnakX",
  description: "Swap tokens and provide liquidity on Xian",
  network: getClient,
  walletUrl: "https://docs.xian.technology/tools/xian-wallet-browser"
});

typeCommasAsPoints(document);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
