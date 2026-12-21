# Native real-time Computer Use mechanism

This branch contains an isolated mechanism layer for a future Forsion-native real-time path. It borrows the streaming and successor-frame ideas examined in [MiniSkydive](https://github.com/MiG-NJU/MiniSkydive), upstream snapshot `0adca31`, without importing its Python runtime, WebRTC service, global input executor, or screen-history store.

## Boundaries

- `src/realtime/actionStream.ts` accepts only newline-delimited, complete, single-action candidates. Partial JSON, incomplete streams, stale sequence numbers, missing identities, invalid coordinates, and multi-action candidates are rejected before native input.
- `src/realtime/liveController.ts` binds each candidate to a task, window and current `stateId`. A generation counter and `AbortController` make stop, rephrase, user takeover and window changes cancel in-flight work. A promise that resolves after cancellation cannot dispatch a successor or a later action.
- The caller supplies `isFastPathAllowed`. That callback must include the existing approval and risk checks in `src/freefallGate.ts` and the foreground/window and privacy checks in `src/vendor/bridge.ts` and `src/actionFormat.ts`. This layer does not grant approval. Every executor must call `context.assertCanDispatch()` immediately before native input. Review callbacks receive `allowInput: false`, so an attempted replay is rejected and recorded as a failed review.
- Fast execution is followed by a successor-frame observation. A similar or unavailable successor goes to `reviewFallback`, which is explicitly a review hook and must not blindly replay the action. Candidates that are not eligible for the fast path use `executeFallback`, preserving the ordinary act_ui / Freefall route.
- `RealtimeLiveBridge` is the host-facing coordinator. It accepts a candidate stream, starts at most one ordinary Freefall review for an uncertain successor, and clears the task on stop, rephrase, takeover or close. A review callback receives `allowInput: false`, so it cannot replay the original action.
- `installAssist` exposes an optional `AssistRealtimeAdapter` seam. It is disabled unless the host explicitly returns `true` from `enabled()`. The adapter receives the existing run event and subscription functions plus a cancellation signal. It must supply the host-owned executor and approval-aware runtime. The plugin only reports a fallback status and closes the adapter on stop. This preserves the old Freefall path on older hosts and prevents a plugin from fabricating a `ToolContext` or bypassing approval.
- `src/index.ts` exports the mechanism and adapter types. The default plugin tool provider and Freefall live-control path remain unchanged unless a host injects the adapter.

## Isolated native bench

Run `npm run check:realtime-native` on macOS. The check compiles `scripts/realtime-fixture/RealtimeFixture.swift`, an accessory AppKit application placed at window layer -1. The fixture renders only its own window and accepts commands through stdin. It does not read the user's desktop, microphone, credentials, mouse or keyboard queue.

The bench covers complete and partial streams, duplicate and stale states, changed and similar successor frames, window identity changes, rephrase cancellation, stop cancellation, and ordinary Freefall fallback. A successful run prints one `PASS` line per case and a final JSON count.

This is a mechanism and native-fixture result. It does not claim a live model integration or a real user's desktop success rate. Freefall remains the fallback until a separate host integration and real-model, isolated-app validation are completed.

## Host integration contract

The engine already exposes `tool_stream` events through `runs.events()` and `runs.subscribe()`. The plugin now installs a capability-detected stream adapter. It reassembles only complete `act_ui` JSON arguments, calls the optional `runs.reserveActUi` seam once, and lets the ordinary model frame claim that exact result by call id and arguments. Hosts without the seam retain the Freefall path. The adapter closes on stop, rephrase, user takeover and the supplied signal. It never calls a native helper directly from the plugin layer or sends an action before the engine's approval policy allows it.

The current branch does not claim that an event subscriber alone gives a tenfold speedup. When the host exposes the optional `runs.reserveActUi(runId, userId, callId, args)` seam, the Genesis agent loop accepts a complete streamed `act_ui` parameter object and runs it through the ordinary approval, user-turn signal, `ToolContext`, executor and result persistence path. The ordinary model turn later claims the matching result by call id and exact arguments, so native input is not replayed. A stopped, rephrased, mismatched or duplicate call is rejected without native input. Hosts that do not expose this optional method keep using the Freefall fallback. This is an integration contract and isolated mechanism result. It does not claim a tenfold speedup or a live desktop success-rate improvement.
