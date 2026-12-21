# Native real-time Computer Use mechanism

This branch contains an isolated mechanism layer for a future Forsion-native real-time path. It borrows the streaming and successor-frame ideas examined in [MiniSkydive](https://github.com/MiG-NJU/MiniSkydive), upstream snapshot `0adca31`, without importing its Python runtime, WebRTC service, global input executor, or screen-history store.

## Boundaries

- `src/realtime/actionStream.ts` accepts only newline-delimited, complete, single-action candidates. Partial JSON, incomplete streams, stale sequence numbers, missing identities, invalid coordinates, and multi-action candidates are rejected before native input.
- `src/realtime/liveController.ts` binds each candidate to a task, window and current `stateId`. A generation counter and `AbortController` make stop, rephrase, user takeover and window changes cancel in-flight work. A promise that resolves after cancellation cannot dispatch a successor or a later action.
- The caller supplies `isFastPathAllowed`. That callback must include the existing approval and risk checks in `src/freefallGate.ts` and the foreground/window and privacy checks in `src/vendor/bridge.ts` and `src/actionFormat.ts`. This layer does not grant approval. Every executor must call `context.assertCanDispatch()` immediately before native input. Review callbacks receive `allowInput: false`, so an attempted replay is rejected and recorded as a failed review.
- Fast execution is followed by a successor-frame observation. A similar or unavailable successor goes to `reviewFallback`, which is explicitly a review hook and must not blindly replay the action. Candidates that are not eligible for the fast path use `executeFallback`, preserving the ordinary act_ui / Freefall route.
- `src/index.ts` exports the mechanism for a later host integration. The default plugin tool provider and Freefall live-control path are unchanged in this branch.

## Isolated native bench

Run `npm run check:realtime-native` on macOS. The check compiles `scripts/realtime-fixture/RealtimeFixture.swift`, an accessory AppKit application placed at window layer -1. The fixture renders only its own window and accepts commands through stdin. It does not read the user's desktop, microphone, credentials, mouse or keyboard queue.

The bench covers complete and partial streams, duplicate and stale states, changed and similar successor frames, window identity changes, rephrase cancellation, stop cancellation, and ordinary Freefall fallback. A successful run prints one `PASS` line per case and a final JSON count.

This is a mechanism and native-fixture result. It does not claim a live model integration or a real user's desktop success rate. Freefall remains the fallback until a separate host integration and real-model, isolated-app validation are completed.
