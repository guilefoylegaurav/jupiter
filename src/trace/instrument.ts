/** Instrument real boundaries; never change tool arguments, permissions, or delivery. */
import type { ActionResult, ActionRunner, ModelClient, ModelEvent } from "../agent/models.js";
import { setting } from "../env.js";
import type { AskUser } from "../runner/models.js";
import type { TraceSink } from "./models.js";

/** JUPITER_TRACE_FULL_REPLY. Debugging only, because each cut reply is then waited for in full. */
const FULL_REPLY = "TRACE_FULL_REPLY";

/** Iterator wait excludes time the consumer spends executing tools/awaiting approval. */
export function traceModel(model: ModelClient, trace: TraceSink | undefined): ModelClient {
  if (!trace) return model;
  let requests = 0;
  return {
    async *stream(request, signal) {
      const requestId = ++requests;
      const started = performance.now();
      let waitingSince = started;
      let streamWaitMs = 0;
      let events = 0;
      let calls = 0;
      let text = "";
      let ending = "consumer_closed";
      trace({
        type: "model.start",
        data: {
          requestId,
          messages: request.messages.length,
          inputChars: JSON.stringify(request).length,
          tools: request.tools.length,
        },
      });
      // Iterated by hand: `for await` would close the provider stream before the rest can be read.
      const reply = model.stream(request, signal)[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await reply.next();
          if (next.done === true) break;
          const event = next.value;
          streamWaitMs += performance.now() - waitingSince;
          if (events++ === 0)
            trace({ type: "model.first_event", data: { requestId, ms: elapsed(started) } });
          if (event.type === "text") text += event.text;
          if (event.type === "call") {
            calls++;
            trace({
              type: "model.call",
              data: { requestId, callId: event.call.id, tool: event.call.name },
              content: { input: event.call.input, invalid: event.call.invalid },
            });
          }
          if (event.type === "usage")
            trace({ type: "model.usage", data: { requestId, ...event.usage } });
          if (event.type === "error") {
            ending = "error";
            trace({ type: "model.error", data: { requestId }, content: event.message });
          }
          try {
            yield event;
          } finally {
            waitingSince = performance.now();
          }
        }
        if (ending !== "error") ending = "completed";
      } catch (error) {
        streamWaitMs += performance.now() - waitingSince;
        ending = "error";
        trace({ type: "model.error", data: { requestId }, content: errorText(error) });
        throw error;
      } finally {
        trace({
          type: "model.end",
          data: {
            requestId,
            wallMs: elapsed(started),
            streamWaitMs: Math.round(streamWaitMs),
            calls,
            ending: signal.aborted ? "stopped" : ending,
          },
          content: { text },
        });
        if (ending === "consumer_closed" && !signal.aborted && setting(FULL_REPLY) === "1")
          await recordRest(reply, requestId, trace);
        await reply.return?.();
      }
    },
  };
}

/**
 * Reads what the model was still writing after the loop cut the reply. These calls are only
 * recorded: nothing here is returned to the loop, so none of them can run.
 */
async function recordRest(
  reply: AsyncIterator<ModelEvent>,
  requestId: number,
  trace: TraceSink,
): Promise<void> {
  const started = performance.now();
  let text = "";
  let calls = 0;
  let ending = "completed";
  let failure: string | undefined;
  try {
    for (;;) {
      const next = await reply.next();
      if (next.done === true) break;
      const event = next.value;
      if (event.type === "text") text += event.text;
      if (event.type === "usage")
        trace({ type: "model.usage", data: { requestId, ...event.usage } });
      if (event.type === "error") {
        ending = "error";
        failure = event.message;
      }
      if (event.type === "call") {
        calls++;
        trace({
          type: "model.unread_call",
          data: { requestId, callId: event.call.id, tool: event.call.name },
          content: { input: event.call.input, invalid: event.call.invalid },
        });
      }
    }
  } catch (error) {
    // Stop also lands here; the loop sees it through its own signal.
    ending = "error";
    failure = errorText(error);
  }
  trace({
    type: "model.unread_end",
    data: { requestId, ms: elapsed(started), calls, textChars: text.length, ending },
    content: { text, ...(failure !== undefined ? { failure } : {}) },
  });
}

export function traceRunner(runner: ActionRunner, trace: TraceSink | undefined): ActionRunner {
  if (!trace) return runner;
  return {
    ...(runner.tools ? { tools: runner.tools } : {}),
    beginReply: () => {
      runner.beginReply();
    },
    refresh: (signal) => runner.refresh(signal),
    async initialContext(signal) {
      const started = performance.now();
      trace({ type: "context.start" });
      try {
        const text = await runner.initialContext(signal);
        trace({ type: "context.end", data: { ms: elapsed(started) }, content: { text } });
        return text;
      } catch (error) {
        trace({ type: "context.error", content: errorText(error) });
        throw error;
      }
    },
    async run(call, signal) {
      const started = performance.now();
      const data = { callId: call.id, tool: call.name };
      trace({ type: "action.start", data });
      try {
        const result = await runner.run(call, signal);
        trace({
          type: "action.result",
          data: { ...data, ms: elapsed(started), ...resultFacts(result) },
          content: { text: result.text },
        });
        return result;
      } catch (error) {
        trace({
          type: "action.error",
          data: { ...data, ms: elapsed(started), stopped: signal.aborted },
          content: errorText(error),
        });
        throw error;
      }
    },
  };
}

export function traceAsker(ask: AskUser, trace: TraceSink | undefined): AskUser {
  if (!trace) return ask;
  return async (request, signal) => {
    const started = performance.now();
    trace({
      type: "approval.start",
      data: { concern: request.concern, oneTimeOnly: request.oneTimeOnly },
      content: request,
    });
    try {
      const choice = await ask(request, signal);
      trace({ type: "approval.end", data: { choice, waitMs: elapsed(started) } });
      return choice;
    } catch (error) {
      trace({
        type: "approval.end",
        data: { choice: signal.aborted ? "stopped" : "error", waitMs: elapsed(started) },
      });
      throw error;
    }
  };
}

function resultFacts(result: ActionResult): Record<string, unknown> {
  if (result.kind === "sent") {
    return {
      kind: result.kind,
      delivery: result.delivery,
      effect: result.effect,
      target: result.target,
      quiet: result.quiet ?? false,
      opened: result.opened !== null,
      waitedForUser: result.waitedForUser,
    };
  }
  return {
    kind: result.kind,
    ...(result.kind === "context" ? { launch: result.launch ?? null } : {}),
  };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function elapsed(started: number): number {
  return Math.round(performance.now() - started);
}
