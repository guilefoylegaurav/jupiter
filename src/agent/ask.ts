/**
 * The agent's questions to the user. The answer is the ask_user call's own result, so the
 * call and its response stay paired in history. An answer is never approval: permission
 * decisions do not read the conversation.
 */

import type { TraceSink } from "../trace/models.js";
import type { ActionRunner, Asker, Question, ToolCall } from "./models.js";
import { parseAsk } from "./tools.js";

/** Enough for a vague task; more would be nagging. */
const QUESTION_LIMIT = 3;
/** Backs up the prompt rule: Kestrel never collects these, whatever the model asks. */
const SECRET =
  /\b(passwords?|passcodes?|pins?|one-time|verification codes?|security codes?|2fa|cvv|cvc|card numbers?)\b/i;

const CHOOSE = "Make a sensible choice and say which in your summary, or finish.";

/** `userWords` is set when the user saw the question: it and their reply, to outlive the result. */
export type Asked = { text: string; userWords?: string };

/** Narrow on purpose: importing LoopDeps from loop.ts would make a cycle. */
type AskDeps = {
  asker: Asker | undefined;
  runner: ActionRunner;
  signal: AbortSignal;
  trace?: TraceSink;
};

/**
 * Shows the question and waits for the user, then re-reads the window. `asked` holds this
 * run's earlier questions and is appended to. `text` is what the model gets as the result.
 */
export async function askUser(call: ToolCall, asked: string[], deps: AskDeps): Promise<Asked> {
  const parsed = parseAsk(call);
  if (!parsed.ok) return { text: `not asked: ${parsed.message}` };
  const question = parsed.value;
  const notAsked = (reason: string): Asked => {
    deps.trace?.({ type: "ask.refused", data: { callId: call.id, reason } });
    return { text: `not asked: ${reason} ${CHOOSE}` };
  };
  const { asker } = deps;
  if (asker === undefined) return notAsked("no one can answer here.");
  const refusal = refuse(question, asked);
  if (refusal !== null) return notAsked(refusal);
  asked.push(normalize(question.message));

  deps.trace?.({
    type: "ask.open",
    data: { callId: call.id, options: question.options.length, asked: asked.length },
    content: { question },
  });
  const answer = await asker(question, deps.signal);
  deps.trace?.({
    type: "ask.answer",
    data: { callId: call.id, kind: answer.kind },
    content: { answer },
  });

  // The user may have switched apps or changed the window while answering.
  const window = await deps.runner.refresh(deps.signal);
  const reply =
    answer.kind === "skipped"
      ? `the user chose not to answer. ${CHOOSE}`
      : `the user answered: ${JSON.stringify(answer.text)}`;
  return {
    text: `${reply}\n${window}`,
    userWords: `[Your earlier question to the user]\n${JSON.stringify(question)}\n${reply}`,
  };
}

function refuse(question: Question, asked: string[]): string | null {
  if (SECRET.test(question.message)) {
    return "Kestrel never asks for passwords, codes or card numbers; those are the user's steps.";
  }
  if (asked.includes(normalize(question.message))) return "you already asked this.";
  if (asked.length >= QUESTION_LIMIT)
    return `you have asked ${String(QUESTION_LIMIT)} times in this run.`;
  return null;
}

function normalize(message: string): string {
  return message.trim().toLowerCase().replace(/\s+/g, " ");
}
