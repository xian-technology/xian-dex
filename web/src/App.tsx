import { lazy, Suspense, useEffect } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { Header } from "./components/Header";
import { Toasts } from "./components/Toasts";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ToastProvider } from "./hooks/useToasts";
import { SettingsProvider } from "./hooks/useSettings";
import { WalletProvider } from "./hooks/useWallet";
import { invalidatePairCache } from "./lib/dex";
import { clearTokenCache } from "./lib/tokens";
import { subscribeRpcEpoch } from "./lib/xian";

const Swap = lazy(() => import("./routes/Swap"));
const Pools = lazy(() => import("./routes/Pools"));
const PairDetail = lazy(() => import("./routes/PairDetail"));
const Liquidity = lazy(() => import("./routes/Liquidity"));
const Portfolio = lazy(() => import("./routes/Portfolio"));

export default function App() {
  useEffect(() => {
    return subscribeRpcEpoch(() => {
      invalidatePairCache();
      clearTokenCache();
    });
  }, []);

  return (
    <ToastProvider>
      <SettingsProvider>
        <WalletProvider>
          <BrowserRouter>
          <div className="app-shell">
            <Header />
            <main className="app-main">
              <ErrorBoundary>
                <Suspense fallback={<div className="empty">Loading…</div>}>
                  <Routes>
                    <Route path="/" element={<Navigate to="/swap" replace />} />
                    <Route path="/swap" element={<Swap />} />
                    <Route path="/pools" element={<Pools />} />
                    <Route path="/pools/:id" element={<PairDetail />} />
                    <Route path="/liquidity" element={<Liquidity />} />
                    <Route path="/portfolio" element={<Portfolio />} />
                    <Route path="*" element={<Navigate to="/swap" replace />} />
                  </Routes>
                </Suspense>
              </ErrorBoundary>
            </main>
            <footer className="app-footer">
              <span className="muted small">
                SnakX • {import.meta.env.VITE_XIAN_NETWORK_LABEL?.trim() || "Xian DEX"}
              </span>
              <span className="muted small">
                Built on{" "}
                <a href="https://xian.technology" className="link" target="_blank" rel="noreferrer">
                  xian.technology
                </a>
              </span>
            </footer>
            <Toasts />
          </div>
          </BrowserRouter>
        </WalletProvider>
      </SettingsProvider>
    </ToastProvider>
  );
}
