import { useEffect, type RefObject } from "react";

export function useDismiss(
  active: boolean,
  onDismiss: () => void,
  inside?: { ref?: RefObject<HTMLElement | null>; selector?: string },
): void {
  useEffect(() => {
    if (!active) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (inside?.ref?.current?.contains(target)) return;
      if (inside?.selector && target?.closest(inside.selector)) return;
      onDismiss();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onDismiss(); };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [active, onDismiss, inside?.ref, inside?.selector]);
}
