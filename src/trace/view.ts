/** Read-only timeline viewer; JSONL is also usable with tail -f while a run is active. */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

type Entry = {
  seq: number;
  ms: number;
  type: string;
  data: Record<string, unknown>;
  content?: unknown;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(line: string): Entry {
  const value: unknown = JSON.parse(line);
  if (
    !object(value) ||
    !Number.isInteger(value.seq) ||
    typeof value.seq !== "number" ||
    typeof value.ms !== "number" ||
    typeof value.type !== "string" ||
    !object(value.data)
  ) {
    throw new Error("Invalid trace entry.");
  }
  return {
    seq: value.seq,
    ms: value.ms,
    type: value.type,
    data: value.data,
    ...(value.content !== undefined ? { content: value.content } : {}),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((arg) => arg !== "--content");
  if (!path || args.filter((arg) => arg !== "--content").length !== 1) {
    throw new Error("Usage: npm run trace -- <trace.jsonl> [--content]");
  }
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let requests = 0;
  let actions = 0;
  let refusals = 0;
  let uncertain = 0;
  let approvalMs = 0;
  let pendingApprovals = 0;
  let ended = false;
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      lineNumber++;
      if (!line.trim()) continue;
      const entry = parse(line);
      console.log(
        `${(entry.ms / 1000).toFixed(3).padStart(9)}s  ${entry.type}  ${JSON.stringify(entry.data)}`,
      );
      if (args.includes("--content") && entry.content !== undefined)
        console.log(`            content: ${JSON.stringify(entry.content)}`);
      if (entry.type === "model.start") requests++;
      if (entry.type === "action.result") {
        actions++;
        if (entry.data.kind === "refused") refusals++;
        if (entry.data.delivery === "uncertain") uncertain++;
      }
      if (entry.type === "approval.start") pendingApprovals++;
      if (entry.type === "approval.end" && typeof entry.data.waitMs === "number") {
        approvalMs += entry.data.waitMs;
        pendingApprovals--;
      }
      ended ||= entry.type === "run.end" || entry.type === "run.error";
    }
  } catch (error) {
    throw new Error(
      `Could not read trace at line ${String(lineNumber)}. ${error instanceof Error ? error.message : "Unknown error."}`,
      { cause: error },
    );
  } finally {
    lines.close();
    input.destroy();
  }
  console.log(
    `\n${String(requests)} LLM requests; ${String(actions)} tool results; ${String(refusals)} refused; ${String(uncertain)} uncertain deliveries; ${(approvalMs / 1000).toFixed(1)}s waiting for approval.`,
  );
  if (pendingApprovals > 0) console.log("An approval wait has not ended in this trace.");
  console.log(
    ended
      ? "Run ended (see final event)."
      : "No run-end event: run may still be active or trace is incomplete.",
  );
  console.log(
    "Model wall time overlaps tool execution; streamWaitMs excludes time executing tools and awaiting approval. It is not internal reasoning time.",
  );
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not read trace.");
  process.exitCode = 1;
});
