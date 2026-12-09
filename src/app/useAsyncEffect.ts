import { useEffect, type DependencyList } from "react";

/** Invalidate pending reads when their inputs change or their view unmounts. */
export function useAsyncEffect(run: (signal: AbortSignal) => Promise<void>, deps: DependencyList) {
  useEffect(() => {
    const controller = new AbortController();
    void run(controller.signal);
    return () => controller.abort();
  }, deps);
}
