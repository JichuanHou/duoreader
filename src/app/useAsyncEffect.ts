import { useEffect, type DependencyList } from "react";

export function useAsyncEffect(run: (signal: AbortSignal) => Promise<void>, deps: DependencyList) {
  useEffect(() => {
    const controller = new AbortController();
    void run(controller.signal);
    return () => controller.abort();
  }, deps);
}
