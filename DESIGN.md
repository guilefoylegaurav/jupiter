# Jupiter: floating UI design Q&A

## Q: What does this document describe?

**A:** The design for Jupiter's floating macOS interface, requested on 2026-12-20 and simplified on 2026-12-21. The typed overlay now gives the agent desktop metadata and guarded selection of running windows, with optional current-window context before text focus. There is no window picker, model label, Quit control, or "A fresh start" caption. Real-model development-overlay routing, a disposable cross-app native edit, app-scoped approval/denial, Stop, themes, and reduced-motion layout were checked. Permission attribution and scoped access from the user's own launch remain unverified.

**Flow:** Build the floating surface -> connect the existing agent -> verify a disposable real-app task -> add actual voice separately.

## Q: What are we building first?

**A:** A real draggable Electron overlay with React, TypeScript, Vite, CSS, SVG, and Motion for React. Start with typed commands, then connect Gemini, live action status, Stop, approvals, and result display. No Next.js server, renderer-side agent, additional state framework, or full desktop annotation layer is needed. Renderer dependencies are installed; context-budget measurement remains deferred.

**Example:** Type "What is 17 times 23?", approve Calculator inputs, see live action labels, then see the verified result.

## Q: What is the visual direction?

**A:** A compact desktop utility with Omarchy/Linux-inspired restraint, not a Linux port or a chat dashboard. Use opaque white surfaces, crisp light-grey borders, subtle shadows, macOS system blue (`#007AFF`) as the one accent, system sans-serif text, and system monospace for small numerical details. The overlay is light in every system appearance (user decision, 2026-12-28); colours live in semantic CSS variables. Exact colors remain adjustable; the Stitch exports are reference material, not production code or approved tokens.

**Example:** (2026-12-28, user) A white circle holding a small animated Jupiter (banded planet, swirls, Great Red Spot) and a fine context ring, rather than a rainbow orb, neon glow, or permanently open chat panel. The same planet (`Planet.tsx`) is the mark in the bubble and the expanded header. Status pills beside the bubble are blue with white text; panels are white with blue primary buttons, blue-outlined secondary buttons and blue text buttons.

## Q: What are the four visual states?

**A:** The same surface changes shape and content; an expanded panel does not leave a second bubble beside it.

| State        | Surface            | Controls and content                                     |
| ------------ | ------------------ | -------------------------------------------------------- |
| Rest         | Round bubble       | Slowly turning planet on white, context ring; tap opens input |
| Input: voice | Round bubble       | Microphone-driven wave, live transcript, Cancel beside it |
| Input: text  | Rounded box        | Labeled text field, Send, and Cancel                     |
| Acting       | Round animated orb | Fast-spinning planet, bubble fading white↔black, action label, Stop |
| Paused       | Rounded box        | Text field for a new instruction, Resume, and Stop       |
| Question     | Rounded box        | The agent's question, answer field, options, Skip, Stop  |
| Display      | Rounded box        | Result, approval, question, stopped state, or error      |

**Flow:** Rest -> Input -> Acting -> Display -> Rest. Approval can return Display to Acting. Voice input starts from Rest with "Hey Jupiter", or from a showing result with any speech.

## Q: How does the bubble morph and animate?

**A:** Keep one React surface mounted. Use Motion layout transitions for the circle-to-box transformation and transform/opacity for content transitions. While a run is active, an arc circles the bubble's edge; the separate dotted context ring is never animated. The planet spins about its vertical axis like a sphere: band edges, spiral swirls and the Great Red Spot travel sideways, fastest at the centre, squeezed and slowing towards the edge, and disappear round the back; the shading stays fixed. At rest one rotation takes 22 s and each swirl turns in place every 4 s; while a run is active, thinking included, a rotation takes 3 s and swirls turn every 1.2 s, the speed easing smoothly (within about 2 s) without a jump, and the whole bubble behind the planet fades white → black → white every 6 s. While the model is thinking the status bubble is hidden. Reduced motion shows a still planet. The bubble is 56 px and panels are 380 px wide; a result is as tall as its text, up to 560 px, and scrolls only beyond that.

**Flow:** Fade old content -> transform the anchored surface -> reveal new content. Reduced motion removes rotation and spatial transitions without hiding status or controls. Animation completion never gates permission, execution, or Stop.

## Q: How does Electron host and position it?

**A:** Use one frameless, transparent, always-on-top, programmatically sized `BrowserWindow`; evaluate macOS panel behavior on the real desktop. Start at the bottom right. `overlay/placement.ts` owns the bubble's position and opens panels from it towards the centre of the screen, so opening and closing never move it. Panel height is limited to the room on that side; clamp to the display work area and reposition after display changes. Grow native bounds before expansion; shrink only after contraction. Ignore stale transition completions when newer state has arrived.

**Flow:** Text input opens -> main process enlarges bounds without moving the anchor -> renderer morphs -> focus input on explicit user interaction.

## Q: How do dragging, focus, and click-through work?

**A:** Drag the bubble itself, also during a run, or an open panel's header. A press that moves less than 4 px is a click. This is not a native drag region, because macOS would swallow the bubble's clicks: the renderer reports the gesture and main moves the window. Status updates must not steal keyboard focus. Keep the selected target independent of Jupiter's own focus. Transparent native regions can block other apps: keep bounds tight and explicitly verify unused-area hit handling; CSS `pointer-events: none` does not provide native click-through.

**Example:** Dragging moves the overlay; clicking Stop cancels work instead of dragging it. Clicking Jupiter does not make Jupiter the agent's target.

## Q: Who owns each kind of state?

**A:** Main owns the run, cancellation, pending approval, and authoritative status. Its desktop coordinator owns inventory references, the selected target, and shared per-app run allowances; each selected window runner owns its snapshots. The loop owns conversation history. React owns drafts/focus/presentation only and renders target projections, never an independently updated target. The helper owns native validation and delivery.

**Flow:** Runner reports progress -> main updates its UI-facing run state -> React renders it. React does not independently decide that a run succeeded.

## Q: How does Send reach Gemini and execute the next steps?

**A:** Before enabling text focus, main obtains optional current-window metadata through the small read-only Swift probe and checks helper readiness. Missing/changing focus does not block desktop routing. React submits text through narrow IPC; main validates it, rejects concurrent runs, and calls the existing loop with a per-run desktop coordinator. The first model request contains app/window inventory and, since 2026-12-27 (user decision), the window that was in front at input, already selected and read through the same `select_window` path, so the first reply can act in it. If that window is gone, changed or unreadable, only the inventory is sent. `select_window` validates a backend-issued reference and app/window identity, creates a fresh window runner, reads that candidate only, namespaces its element IDs, and ends the reply before inputs can be planned on it. A failed switch leaves no target. Subsequent discovery/selection stays within the same loop/history. Only the backend executes actions.

**Flow:** Open input -> optional focus hint -> Send -> desktop metadata -> model chooses window -> validate/fresh read -> new reply -> policy/guarded helper input -> observed outcome -> Display. The agent may deliberately select another running window; physical focus alone never retargets actions. Cancel aborts setup without reopening the panel later.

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

**A:** UI runs use an on-screen pending decision. Routine navigation/editing proceeds without a card; detected changes ask in the default Ask mode and proceed under `JUPITER_APPROVAL_MODE=auto`. Unclear actions and detected terminal/security changes always require one-time confirmation. The bubble shows the proposed input, target, the text that would be sent (marked when Jupiter did not type all of it in this run), and reason with policy-owned choices: Allow once, Deny, and (only for detected changes) Allow detected changes for this run. Protected payment, credential, and access-grant steps are refused for user handover; interactive handover/resume is not implemented. Each pending decision settles once; Stop, shutdown, or renderer loss cancels it. A pending decision is never automatically approved.

**Flow:** Assess fresh observed input -> apply mode -> decision box only when needed -> validated response -> re-read and reject changed approval context -> helper validates target -> input delivered or rejected. Classification is heuristic; neither the model nor a page can change the policy.

## Q: How does first-time macOS app-control setup work?

**A:** A probe/helper permission failure displays Request macOS access and Retry desktop access. Only an explicit click invokes Electron's native permission-request API. Its result produces visible guidance, not proof that the helper is authorized. On this Mac, guidance points to Privacy & Security → System & App Protection Override → + → Recently Requested if no prompt appears. The user approves the controller shown by macOS, preferably scoped to intended target apps, then retries setup. App-specific discovery/read failures remain explicit and do not authorize another route around a denial. There is no Settings-navigation button yet; requester attribution and the user's scoped grant remain unverified.

**Flow:** Missing permission -> explicit request -> visible feedback/Settings guidance -> user approves controller scope -> Retry desktop access -> probe/helper succeeds or reports the remaining error. Never edit the privacy database or automatically grant unrestricted access.

## Q: What does Stop guarantee?

**A:** Stop reaches the backend immediately and aborts the active run, including a pending approval. Once cancellation is processed, no further input is dispatched. Input already delivered cannot be undone; in-flight delivery may remain uncertain. Keep the UI in a stopping state until the backend settles, and prevent a new run from overlapping it. UI closure or renderer failure must stop an unattended run and release resources.

**Example:** A click may have landed before Stop; the result says so instead of promising that nothing changed.

## Q: How does a user change a run's instructions midway?

**A:** Pause sits beside Stop during a run, and an approval card offers "Change something". Pausing cuts the current model reply, lets an input already sent finish, and drops one that is not. The box shows "Pausing…" until nothing is running and only then takes the keyboard. Send adds the text to the same conversation as the user's newest instruction; Resume carries on with the same task; Stop ends the run. Before the next request Jupiter re-reads the selected window and raises it again before its next input. Escape does nothing here and there is no close button, so a run is neither ended nor restarted by accident. An instruction is never an approval. Pause is unavailable while stopping and while the closing summary is written.

**Flow:** Card "Send 'See you Friday'?" -> Change something -> nothing sent -> "Say Saturday" -> text corrected -> a new card asks again.

## Q: How does the agent ask the user something?

**A:** With the `ask_user` tool, only when the task leaves out something that matters (a recipient, what to buy, which of several items, what a message says) and the window cannot answer it. Only the user can know some things, like who "my best friend" is; the agent asks about those instead of searching other apps. The card shows the question as the field's label, up to four one-click options, Skip and Stop, and takes the keyboard because nothing runs meanwhile. The answer becomes the call's own result in the same conversation, and Jupiter re-reads the window first. The model stream is closed before the card opens, and anything planned after the question is dropped. A question has no time limit; Stop ends it; Escape does nothing. An answer is never approval. Jupiter refuses, without showing them, questions about passwords, codes or card numbers, repeats, and any beyond three per run. Sign-in hand-overs are out of scope. The terminal flow cannot ask.

**Flow:** "Multiply 17 by the number I'm thinking of" -> card "What number are you thinking of?" -> "23" -> 17 × 23 = 391. Skip -> the agent chooses and says so ("I chose 1").

## Q: How are completion, errors, and dismissals presented?

**A:** Use the same Display surface with distinct success, partial, failed, stopped, and uncertain outcomes. Distinguish delivery from verified outcome. Every result, including failures and uncertain delivery, collapses after 15 seconds (user decision, 2026-12-23). Moving the pointer over it pauses this, and the 15 seconds restart when the pointer leaves. Pending approvals never time out. Collapse only changes presentation, not conversation or execution state. A result has one button, Dismiss (2026-12-28, user); it and the 15 s timer name the result's run, so a late one cannot cancel a request spoken meanwhile.

**Example:** "Stopped; text delivery is uncertain" is not shown as a successful edit and offers no automatic resend.

## Q: What do a new run and follow-up commands mean?

**A:** Every run, whether typed, spoken or started from a result card, starts with empty conversation history and clears prior run-scoped approvals; it does not undo app changes. Do not reset an executing run silently: stop and settle it first. The existing `runTask()` creates a fresh history for each invocation and does not expose continuation. Initial integration must label fresh submissions honestly; continuing a completed run's history needs an explicit later design, not history copied into React.

**Flow:** Completed task -> Dismiss -> Rest. Or: speak while the result shows -> listening -> empty history, allowances, inventory references, and selection -> optional focus hint and a fresh desktop inventory -> new run. The model selects and reads relevant windows again; old element IDs never carry into the new run.

## Q: What exactly does the context ring measure?

**A:** Intended meaning: context occupied by the latest model request divided by the selected model's verified usable input budget. It is not cumulative billed tokens, task progress, or activity animation. Use the outer ring on the bubble and a small thin bar in the expanded surface, with accessible descriptions and tooltips rather than a token-count footer. Current usage events may be absent when a reply is interrupted and are not a live preflight count. Until verified measurement exists, both stay neutral/unfilled with "Context usage unavailable", never a fabricated percentage. Do not display the model name.

**Example:** Two replies each using the same prefix do not mean that prefix occupies twice as much current context. Cached input still occupies context.

## Q: What happens to voice features in this implementation?

**A:** Spoken requests are implemented. The microphone turns on at launch and has no button or mute (user decision, 2026-12-28; a later settings app will mute). If it cannot start, it stays off, and the text box and bubble tooltip say why until restart. "Hey Jupiter" at rest, or any speech while a result shows (after a 500 ms wait and 300 ms of quiet), turns the planet into a wave drawn from the real microphone level, with the live transcript and Cancel beside it. A 500 ms pause submits (1.5 s until 2026-12-27, 1.0 s until 2026-12-28); the caption changes to "Starting…" while desktop setup finishes. Saying nothing returns to rest. A transcription failure shows a short message for 15 seconds. A request that cannot start opens the text box with its transcript, without taking the keyboard. Reduced motion shows a still wave. Tapping the bubble still opens typed input. During a run no wake word is needed: speaking pauses it at once, and the bubble shows the wave, what was heard, Resume and Stop. "Stop" ends the run, saying nothing resumes it, anything else steers it. With the microphone on, question and approval cards show what is heard instead of a text box: an option's words pick it, "skip" skips, only "allow" / "approve" allows once ("yes" or "okay" does not), "no" / "deny" denies, and anything else on an approval card is an instruction, so the step is not taken. When the microphone is off, the text boxes come back. All output stays text-only.

**Flow:** Microphone on -> "Hey Jupiter, open Calculator" -> live wave and transcript -> pause -> Acting with clickable Stop -> text Display.

## Q: What accessibility and privacy requirements apply?

**A:** Provide keyboard-operable controls, visible focus, accessible input labels, readable contrast on the light overlay regardless of system appearance, and a usable reduced-motion mode. Keep Stop clearly exposed, not obscured behind the orb. Announce meaningful stage changes without flooding assistive technology with rapid actions. Render model and screen text as text, never trusted HTML or instructions. Keep API keys in main, avoid logging snapshots, and avoid revealing full typed content in routine progress labels. Explain that relevant app content is sent to Google.

**Example:** The status says "Entering text", not the complete private text being entered. Approval still provides the necessary action details deliberately rather than becoming a routine telemetry feed.

## Q: How should code be organized?

**A:** Preserve existing agent, provider, policy, runner, and helper boundaries. Add a small Electron overlay/lifecycle module, a sandbox-compatible preload, a shared validated UI contract, and a renderer folder containing the React surface, its content views, and theme styles. Use separate TypeScript/build configuration for the DOM renderer; Vite builds local assets without bundling the agent into the browser. Avoid a generic overlay framework or second history store.

**Example:** `src/main.ts` selects CLI or overlay startup; the CLI remains usable, while the overlay stays alive between commands and stops the helper on shutdown.

## Q: In what order should implementation and verification happen?

**A:** Build and verify the smallest complete stage before proceeding.

1. Add React/Vite/Motion tooling and the real overlay. Verify dragging, focused text entry, anchored morphing, display edges, and Stop placement. Any manually selected visual states are development-only and do not pretend to execute work.
2. Connect the existing loop through validated IPC, desktop inventory and guarded selection, optional current-window context before input focus, on-screen approvals, live statuses, cancellation, and real result display. Preserve explicit CLI targeting and prevent concurrent runs.
3. Run typecheck, lint, format checks, and build with renderer/preload coverage. Perform an approved, harmless Calculator flow; verify permission denial, Stop, and fresh-run behavior separately.
4. Inspect light/dark appearance, reduced motion, unused-area hit handling, multiple displays, Spaces/full-screen behavior, and shutdown. Report unverified cases and existing helper limitations honestly.

**Example:** Report "Build passed; Calculator completion and denial checked; full-screen Spaces unverified", not "All tests pass". Add no unit-test infrastructure, test-only fake drivers, or assertion suite.

## Q: What remains deferred or unresolved?

**A:** Full settings/desktop-app quitting, persistent/browsable history, desktop-wide annotations, native app/URL opening, guaranteed foreground activation, and follow-up history continuation remain outside this slice. Context measurement and any approval timeout remain open. Native dragging, actual desktop click-through, multi-display/Spaces/minimized windows, and scoped permission onboarding from the user's launch still need checks. Terminal and renderer-failure shutdown retain cleanup. Existing Chrome CLI target selection, observation, typing, and diff findings remain tracked in `QUALITY.md`; desktop routing does not resolve them.

**Flow:** Prove the typed-command overlay safely on Calculator -> review remaining behavior -> expand deliberately.
