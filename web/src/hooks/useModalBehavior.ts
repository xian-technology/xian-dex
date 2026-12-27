import { useEffect, useMemo, useRef } from "react";

const openDialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');

function keepTabInside(event: KeyboardEvent) {
  const stops = [...openDialog()?.querySelectorAll<HTMLElement>("a[href], button, input") ?? []]
    .filter((stop) => !stop.matches(":disabled"));
  const at = stops.indexOf(document.activeElement as HTMLElement);
  const next = event.shiftKey ? at - 1 : at + 1;
  if (stops.length === 0 || (at >= 0 && next >= 0 && next < stops.length)) return;
  event.preventDefault();
  stops.at(event.shiftKey ? -1 : 0)!.focus();
}

/**
 * Standard overlay behavior: Escape closes, Tab stays inside, and the page
 * behind the overlay stops scrolling while it is open. Closing returns the focus
 * to what opened it. Pass `open: false` to suspend (e.g. while a confirm action
 * is in flight and closing must go through the Cancel path).
 */
export function useModalBehavior(open: boolean, onClose: () => void) {
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  // Read while rendering: once shown, a dialog may have taken the focus already.
  const opener = useMemo(() => (open ? document.activeElement : null), [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
      if (e.key === "Tab") keepTabInside(e);
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      if (!openDialog() && opener instanceof HTMLElement) opener.focus();
    };
  }, [open, opener]);
}
