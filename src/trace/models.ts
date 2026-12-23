/** Diagnostics only. No trace event grants permission or proves an intended outcome. */
export type TraceEvent = {
  type: string;
  /** Counts, IDs, enums and timings only. Keep screen/user/model text in `content`. */
  data?: Record<string, unknown>;
  /** Written only with explicit content capture enabled. Never pass credentials/provider data. */
  content?: unknown;
};

export type TraceSink = (event: TraceEvent) => void;
