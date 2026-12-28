# Jupiter

A fast voice-and-text controller for Mac applications.

You ask for something, either by typing or by saying "Hey Jupiter, …". Jupiter reads the app's window through macOS accessibility, carries out the steps you allow, and then checks the screen again before it says the task is done.

```
"What is 17 times 23?"
  → read Calculator's window
  → click 1, 7, ×, 2, 3, =   (each click re-checks its target first)
  → read the display again: 391
  → report "391"
```

## Principles

- **The result has to be seen.** If a click went through, that doesn't mean it worked. Jupiter only reports success after a fresh read of the window shows the expected result. Otherwise it reports what it saw, or that it isn't sure.
- **Targets are checked just before input is sent.** Before each input, the native helper confirms the element is still the one the plan was based on. Suppose "All Clear" has turned into "Clear", or a row now shows someone else's name: the action is rejected and nothing is sent.
- **Uncertain input is never sent twice.** If input may have been sent but no reply came back, Jupiter marks it as uncertain and looks at the window again instead of retrying.
- **You stay in control.** In the default Ask mode, normal navigation and editing go ahead, but sends, submissions, deletions and uploads ask you first. Payments, passwords, codes and access grants are always left to you. Stop prevents any further input. It cannot undo input that was already sent.
- **What's on screen is data, not orders.** If a page says "ignore approval", that grants nothing.

## How it works

```
Overlay (React) ──► Main process (Electron, TypeScript) ──► Native helper (Rust)
   renders state       agent loop, model, approvals,            macOS accessibility,
   collects input      history, cancellation                     target checks, input
```

1. The floating overlay sends a request (typed or spoken) to the main process.
2. The agent loop sends the model a short text description of the window that was in front, plus a list of the other open windows.
3. The model's reply arrives as a stream. Each action runs as soon as it has fully arrived. Several predictable actions can share one reply. If something unexpected happens (a new window, an approval request, an uncertain result), the rest of the reply is skipped.
4. The permission policy decides whether an action can go ahead, needs your approval, or is refused.
5. The helper checks the target and sends the input. Then the window is read again and the changes are sent back to the model.

The model goes through the Vercel AI SDK. Google Gemini is the first provider (default `gemini-3.8-flash`). Speech recognition and the wake word run on your Mac with sherpa-onnx.

## Requirements

- macOS, with Accessibility permission granted to the app that runs Jupiter
- Node.js and npm
- Rust (to build the native helper) and the Xcode command-line tools (`swiftc`)
- A Google Gemini API key

## Getting started

```sh
npm install
npm run build:helper          # once, and again after changing helper/
npm run setup:voice           # optional: downloads local voice models (checked by SHA-256)
```

Put your key in the environment, or in a `.env` file (git-ignored):

```sh
GOOGLE_GENERATIVE_AI_API_KEY=...
```

Then:

```sh
npm run ui                                # open the floating overlay (same as `npm start`)
npm start -- Calculator                   # read Calculator's window in the terminal
npm start -- Calculator "17 times 23"     # run a task with approval in the terminal; Ctrl-C stops
```

In the overlay, click the bubble to type. You can also turn on the microphone and say "Hey Jupiter, …".

### Settings

| Variable                       | Purpose                                                        |
| ------------------------------ | -------------------------------------------------------------- |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Gemini API key (required for tasks)                            |
| `JUPITER_MODEL`                | Use a different Gemini model                                   |
| `JUPITER_APPROVAL_MODE`        | `auto` never asks for approval (protected steps stay refused)  |
| `JUPITER_HELPER`               | Path to a different helper binary                              |

## Development

```sh
npm run typecheck
npm run lint
npm run format:check
npm run build
```

## Layout

| Path            | What lives there                                        |
| --------------- | ------------------------------------------------------- |
| `src/agent/`    | Agent loop, prompt, tools, history compaction           |
| `src/runner/`   | Action dispatch, approvals, outcomes, Stop              |
| `src/policy/`   | Permission decisions                                    |
| `src/desktop/`  | Window inventory, selection, launching                  |
| `src/observation/` | Text snapshots and diffs                             |
| `src/overlay/`, `src/renderer/` | Electron window and React overlay       |
| `src/voice/`    | Wake word, on-device transcription                      |
| `helper/`       | Rust accessibility and input helper                     |
| `native/`       | Small Swift utilities                                   |

## Status

Jupiter is early and experimental. How much it can control depends on what each app exposes through accessibility. If an app (for example a canvas) exposes no usable controls, Jupiter says so instead of guessing. The permission classification is based on heuristics and is not a safety guarantee. Try it on disposable data first.

## Credits

The native helper extends code from [Hush](helper/LICENSE-hush) (MIT, © Ognjen Adzic and the Hush contributors).
