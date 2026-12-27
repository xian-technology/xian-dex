import { CheckCircle2, CircleHelp, XCircle, Loader2, Info, X } from "lucide-react";
import { useToasts, type Toast } from "../hooks/useToasts";

function iconFor(t: Toast) {
  switch (t.kind) {
    case "success":
      return <CheckCircle2 size={18} className="toast-icon toast-success" />;
    case "error":
      return <XCircle size={18} className="toast-icon toast-error" />;
    case "pending":
      return <Loader2 size={18} className="toast-icon toast-pending spin" />;
    case "warning":
      return <CircleHelp size={18} className="toast-icon warning" />;
    default:
      return <Info size={18} className="toast-icon" />;
  }
}

/** The wallet may be on a phone, where nothing opens by itself. */
const PENDING_HINT = "Approve it in your wallet, then wait for the network.";

export function Toasts() {
  const { toasts, dismiss } = useToasts();
  // Render the container even when empty so it stays a stable live region
  // — assistive tech announces additions reliably this way.
  return (
    <div
      className="toasts"
      aria-live="polite"
      aria-relevant="additions"
      aria-atomic="false"
    >
      {toasts.map((t) => ({ ...t, message: t.message ?? (t.kind === "pending" ? PENDING_HINT : undefined) })).map((t) => (
        <div
          key={t.id}
          className={"toast toast-" + t.kind}
          role={t.kind === "error" ? "alert" : "status"}
        >
          {iconFor(t)}
          <div className="toast-body">
            <div className="toast-title">{t.title}</div>
            {t.message && <div className="toast-message">{t.message}</div>}
            {t.txHash && (
              <div className="toast-tx mono">tx: {t.txHash.slice(0, 16)}…</div>
            )}
          </div>
          <button className="icon-btn" onClick={() => dismiss(t.id)} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
