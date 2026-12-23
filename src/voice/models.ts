/** Shared by the renderer's microphone and the main process. No I/O or native imports. */
export const SAMPLE_RATE = 16_000;
/** 32 ms, the size the speech detector scores at a time. */
export const CHUNK_SAMPLES = 512;

/** `limit` means the user was still talking when the longest request was reached. */
export type EndReason = "pause" | "nothing-said" | "limit";

/** `ended` says how the turn ended: "nothing-said" is real silence, not missing words. */
export type SpokenRequest = { text: string; ended: EndReason };

/**
 * What starts a turn: the wake word at rest, or any speech when Kestrel already expects some.
 * "hold" starts nothing; it only measures quiet, until a new card may listen.
 */
export type Trigger = "wake-word" | "speech" | "hold";
