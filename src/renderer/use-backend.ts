import { useCallback, useEffect, useState } from "react";

import type { KestrelBridge, UiCommand, UiState } from "../ui/models.js";

export function useBackend(bridge: KestrelBridge) {
  const [state, setState] = useState<UiState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const receive = (next: UiState): void => {
      if (alive)
        setState((current) => (!current || next.revision >= current.revision ? next : current));
    };
    const unsubscribe = bridge.subscribe(receive);
    void bridge.getState().then(receive, (cause: unknown) => {
      if (alive) setError(describe(cause));
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [bridge]);

  const send = useCallback(
    async (command: UiCommand): Promise<void> => {
      setError(null);
      try {
        const reply = await bridge.command(command);
        if (!reply.ok) setError(reply.message);
      } catch (cause) {
        setError(describe(cause));
      }
    },
    [bridge],
  );
  return { state, error, send };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "Could not reach Kestrel.";
}
