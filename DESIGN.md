# Kestrel: floating UI design Q&A

## Q: What does this document describe?

**A:** The implementation plan for Kestrel's floating macOS interface, requested on 2026-12-20. Kestrel is an AI-powered voice-and-text application controller inspired by OpenAI's Skydive. This document describes intended behavior, not capabilities already implemented. Today the app is windowless; its Gemini loop, action runner, and terminal approvals already exist.

**Flow:** Build the floating surface -> connect the existing agent -> verify a disposable real-app task -> add actual voice separately.

## Q: What are we building first?

**A:** A real draggable Electron overlay with React, TypeScript, Vite, CSS, SVG, and Motion for React. Start with typed commands, then connect Gemini, live action status, Stop, approvals, and result display. No Next.js server, renderer-side agent, additional state framework, or full desktop annotation layer is needed. Dependencies are not installed yet.

**Example:** Type "What is 17 times 23?", approve Calculator inputs, see live action labels, then see the verified result.

## Q: What is the visual direction?

**A:** A compact desktop utility with Omarchy/Linux-inspired restraint, not a Linux port or a chat dashboard. Use opaque surfaces, crisp borders, subtle shadows, one jade-teal accent, system sans-serif text, and system monospace for small numerical details. Support system light/dark appearance through semantic CSS variables. Exact colors remain adjustable; the Stitch exports are reference material, not production code or approved tokens.

**Example:** A quiet charcoal circle with a fine context ring, rather than a rainbow orb, neon glow, or permanently open chat panel.

## Q: What are the four visual states?

**A:** The same surface changes shape and content; an expanded panel does not leave a second bubble beside it.

| State        | Surface            | Controls and content                                     |
| ------------ | ------------------ | -------------------------------------------------------- |
| Rest         | Round bubble       | Kestrel mark and outer context ring; tapping opens input |
| Input: voice | Round bubble       | Microphone-driven wave and visible Abort beside it       |
| Input: text  | Rounded box        | Labeled text field, Send, and Cancel                     |
| Acting       | Round animated orb | Current action label and visible Stop beside it          |
| Display      | Rounded box        | Result, approval, question, stopped state, or error      |

**Flow:** Rest -> Input -> Acting -> Display -> Rest. Approval can return Display to Acting. Voice is a planned input variant, not a claim that microphone support exists.

## Q: How does the bubble morph and animate?

**A:** Keep one React surface mounted. Use Motion layout transitions for the circle-to-box transformation and transform/opacity for content transitions. Use CSS/SVG for the inner activity arc; do not animate the context ring as an activity spinner. Start with an approximately 56 px bubble and 320-400 px expanded surface, bounded by the available display work area. These are starting dimensions, not fixed requirements.

**Flow:** Fade old content -> transform the anchored surface -> reveal new content. Reduced motion removes rotation and spatial transitions without hiding status or controls. Animation completion never gates permission, execution, or Stop.

## Q: How does Electron host and position it?

**A:** Use one frameless, transparent, always-on-top, programmatically sized `BrowserWindow`; evaluate macOS panel behavior on the real desktop. Keep a stable bottom-right surface anchor by default, clamp bounds to the current display work area, and reposition after display changes. Grow native bounds before expansion; shrink only after contraction. Ignore stale transition completions when newer state has arrived.

**Flow:** Text input opens -> main process enlarges bounds without moving the anchor -> renderer morphs -> focus input on explicit user interaction.

## Q: How do dragging, focus, and click-through work?

**A:** Provide a dedicated drag affordance that does not overlap buttons or text fields. Clicking to open input must remain distinguishable from dragging. Status updates must not steal keyboard focus. Keep the selected target independent of Kestrel's own focus. Transparent native regions can block other apps: keep bounds tight and explicitly verify unused-area hit handling; CSS `pointer-events: none` does not provide native click-through.

**Example:** Dragging moves the overlay; clicking Stop cancels work instead of dragging it. Clicking Kestrel does not make Kestrel the agent's target.

## Q: Who owns each kind of state?

**A:** The main process owns the active run, cancellation controller, target identity, pending approval, and authoritative run status. The agent loop continues to own conversation history; the runner continues to own window snapshots. React renders backend state and owns only local input drafts, keyboard focus, and presentation animation. The helper owns native validation and delivery.

**Flow:** Runner reports progress -> main updates its UI-facing run state -> React renders it. React does not independently decide that a run succeeded.

## Q: How does Send reach Gemini and execute the next steps?

**A:** React submits text through a narrow preload API. Main validates it, rejects concurrent submissions, confirms the intended target, creates a run identifier and cancellation controller, and calls the existing `runTask()`. The loop reads the target, sends the command and observation through `src/model/gemini.ts`, handles streamed tool calls, and feeds action results back to Gemini. Only the backend executes actions.

**Flow:** Send -> preload/IPC -> main -> `runTask()` -> Gemini -> permission policy -> runner/helper -> observation -> Gemini -> final outcome -> Display.

## Q: What should the preload bridge expose?

**A:** Purpose-specific operations for submitting a command, stopping a run, starting fresh, answering an approval, and subscribing to UI state. Add bounded presentation requests for window layout and explicit focus where needed. Do not expose raw Electron IPC, filesystem access, helper calls, or API keys. Use context isolation, sandboxing, and disabled Node integration in the renderer; validate IPC senders and payloads in main.

**Example:** An approval response includes the active run ID, pending approval ID, and one permitted choice. Main rejects an old approval or a choice that is not currently offered. Subscriptions provide cleanup and an initial state snapshot.

## Q: How does the orb show the action currently executing?

**A:** Show a short status beneath or beside the circular orb, generated from validated execution details rather than another model request. Add progress callbacks at real boundaries: reading the target, requesting a model reply, waiting for permission, and attempting an approved input. Emit the action-start status after approval and the cancellation check, immediately before the helper call. Existing post-action events report the result. Keep only the latest status; never delay execution to replay labels.

**Flow:** "Planning next steps" -> approval box -> "Clicking 'Multiply'" -> next real stage -> result. The helper can still reject a click during validation, so an action-start label is not a delivery receipt.

## Q: Can we show a separate "Checking result" phase?

**A:** Only when the backend can observe that boundary. Currently `helper.act()` includes delivery and its after-read in one request; TypeScript cannot know the exact moment it switches between them. Use a coarse action label during that request and real read events for explicit observations. Do not invent intermediate stages or change Sleight's helper just for an animation.

**Example:** "Clicking 'Multiply'" stays visible until the helper returns; a subsequent explicit read can show "Reading Calculator".

## Q: How do permissions appear?

**A:** Replace the terminal approval adapter for UI runs with an on-screen pending decision. The bubble morphs into a box showing the proposed input and target with policy-owned choices: Allow once, Deny, or Allow this app for this run. A task request does not itself approve input. Each pending decision settles once; Stop, window shutdown, or renderer loss cancels it. Initial behavior waits for a choice or explicit cancellation, with no automatic approval.

**Flow:** Ask -> decision box -> validated response -> existing runner resumes -> helper validates target -> input is delivered or rejected. Do not weaken existing target guards.

## Q: What does Stop guarantee?

**A:** Stop reaches the backend immediately and aborts the active run, including a pending approval. Once cancellation is processed, no further input is dispatched. Input already delivered cannot be undone; in-flight delivery may remain uncertain. Keep the UI in a stopping state until the backend settles, and prevent a new run from overlapping it. UI closure or renderer failure must stop an unattended run and release resources.

**Example:** A click may have landed before Stop; the result says so instead of promising that nothing changed.

## Q: How are completion, errors, and dismissals presented?

**A:** Use the same Display surface with distinct success, partial, failed, stopped, and uncertain outcomes. Distinguish delivery from verified outcome. Routine informational displays may auto-collapse using one named presentation policy; pause dismissal while focused or hovered. Required decisions and uncertainty remain until acknowledged or cancelled. Exact informational duration is still open. Collapse only changes presentation, not conversation or execution state.

**Example:** "Stopped; text delivery is uncertain" is not shown as a successful edit and offers no automatic resend.

## Q: What do New Run and follow-up commands mean?

**A:** New Run starts with empty conversation history and clears prior run-scoped approvals; it does not undo app changes. Do not reset an executing run silently: stop and settle it first. The existing `runTask()` creates a fresh history for each invocation and does not expose continuation. Initial integration must label fresh submissions honestly; continuing a completed run's history needs an explicit later design, not history copied into React.

**Flow:** Completed Calculator task -> New Run -> empty history, no carried-over app permission, and a fresh observation of Calculator's current state.

## Q: What exactly does the context ring measure?

**A:** Intended meaning: context occupied by the latest model request divided by the selected model's verified usable input budget. It is not cumulative billed tokens, a task-progress percentage, or an activity animation. Current usage events may be absent when a reply is interrupted and are not a live preflight count. Until budget and measurement are implemented, show an unfilled neutral ring with "Context usage unavailable", not a made-up percentage. Expanded-state placement remains to be finalized.

**Example:** Two replies each using the same prefix do not mean that prefix occupies twice as much current context. Cached input still occupies context.

## Q: What happens to voice features in this implementation?

**A:** Preserve the intended listening design, but implement real microphone capture, transcription, wake-word activation, speech-pause submission, spoken Stop, and spoken option selection in a separate slice. Do not ship a synthetic wave as if recording were active. Until voice exists, tapping the bubble opens typed input and voice controls are unavailable. All output stays text-only.

**Flow:** Future mic mode: wake word or tap -> live wave -> transcript submission -> Acting with spoken and clickable Stop -> text Display.

## Q: What accessibility and privacy requirements apply?

**A:** Provide keyboard-operable controls, visible focus, accessible input labels, readable contrast in both themes, and a usable reduced-motion mode. Keep Stop clearly exposed, not obscured behind the orb. Announce meaningful stage changes without flooding assistive technology with rapid actions. Render model and screen text as text, never trusted HTML or instructions. Keep API keys in main, avoid logging snapshots, and avoid revealing full typed content in routine progress labels. Explain that relevant app content is sent to Google.

**Example:** The status says "Entering text", not the complete private text being entered. Approval still provides the necessary action details deliberately rather than becoming a routine telemetry feed.

## Q: How should code be organized?

**A:** Preserve existing agent, provider, policy, runner, and helper boundaries. Add a small Electron overlay/lifecycle module, a sandbox-compatible preload, a shared validated UI contract, and a renderer folder containing the React surface, its content views, and theme styles. Use separate TypeScript/build configuration for the DOM renderer; Vite builds local assets without bundling the agent into the browser. Avoid a generic overlay framework or second history store.

**Example:** `src/main.ts` selects CLI or overlay startup; the CLI remains usable, while the overlay stays alive between commands and stops the helper on shutdown.

## Q: In what order should implementation and verification happen?

**A:** Build and verify the smallest complete stage before proceeding.

1. Add React/Vite/Motion tooling and the real overlay. Verify dragging, focused text entry, anchored morphing, display edges, and Stop placement. Any manually selected visual states are development-only and do not pretend to execute work.
2. Connect the existing loop through validated IPC, explicit target selection, on-screen approvals, live statuses, cancellation, and real result display. Preserve CLI behavior and prevent concurrent runs.
3. Run typecheck, lint, format checks, and build with renderer/preload coverage. Perform an approved, harmless Calculator flow; verify permission denial, Stop, and fresh-run behavior separately.
4. Inspect light/dark appearance, reduced motion, unused-area hit handling, multiple displays, Spaces/full-screen behavior, and shutdown. Report unverified cases and existing helper limitations honestly.

**Example:** Report "Build passed; Calculator completion and denial checked; full-screen Spaces unverified", not "All tests pass". Add no unit-test infrastructure, test-only fake drivers, or assertion suite.

## Q: What remains deferred or unresolved?

**A:** Actual voice, full settings, persistent/browsable history, desktop-wide annotations, and follow-up history continuation are outside the first slice. Context measurement and expanded placement, informational dismissal duration, and any future approval timeout require explicit choices. Existing Chrome target selection, observation, typing, and diff findings remain tracked in `QUALITY.md`; adding UI does not resolve them.

**Flow:** Prove the typed-command overlay safely on Calculator -> review remaining behavior -> expand deliberately.
