/** Shared by the renderer's microphone and the main process. No I/O or native imports. */
export const SAMPLE_RATE = 16_000;
/** 32 ms, the size the speech detector scores at a time. */
export const CHUNK_SAMPLES = 512;

/** `limit` means the user was still talking when the longest request was reached. */
export type EndReason = "pause" | "nothing-said" | "limit";

export type SpokenRequest = { text: string; cutOff: boolean };
