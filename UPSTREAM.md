# Computer Use upstreams

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/computer-use)
is the primary upstream. [The lock file](native/macos/dsh/upstream.json) records the precise Git
revision, package trees, file checksums and Cua Driver reference. The upstream Swift files and both
MIT notices live in [native/macos/dsh](native/macos/dsh). Keep that directory byte-for-byte reproducible.

## What runs today

| Surface | Implementation |
|---|---|
| macOS windows of one running process | DSH process identity, AXAccess batches and AXRootDiscovery for attached sheets. A request reads each window once and reuses that metadata for pairing and display. |
| macOS window observations and accessibility waits | DSH batch reads, child recovery, bounded traversal and CFEqual identity. Forsion retains its reference format, focus, scroll, protected-field and webpage refresh rules. |
| macOS window pictures | DSH WindowCapture, process verification and WindowGeometry. Text and click guards recheck each grid with the capture path that produced it. The helper composes same-app popups with its dedicated capture path. |
| macOS background pointer events | DSH WindowPointerInput and PIDEventPoster construct and route window-local clicks, wheel events, movement and drag paths. |
| macOS background text and keys | DSH KeyChord and KeyboardInput resolve, generate and balance events. PIDEventPoster targets the process. Tangu binds the window and confirms the field. |
| macOS background control actions | DSH AXAccess performs AXPress and writes AXSelectedText or AXValue when the helper selects those operations. Tangu chooses the target and verifies edits. |
| Foreground takeover, explicit HID and app-specific paths | Existing Forsion and PI-derived paths. Voice, approvals, live preview, draft and submission checks remain with Forsion. |
| Windows and Linux | Existing native backends behind the same platform interface. No change in system grants. |

From protocol 27 onward, an explicit process ID scopes `listWindows` and `listRoots`. The AX window list,
its attributes and attached sheets share 1.5 seconds. The extra ScreenCaptureKit check for
unlisted windows on other Spaces keeps its separate two-second limit. Browsing menu elements
has a separate 500 ms budget. A locked session, changed process, failed supplemental listing
or incomplete AX scan stops selection. The caller cannot infer a unique window from the
remaining rows. A live session stops on an explicit read failure, a locked screen or a permission
denial. A newly opening window with no picture can still be read again. The lock check for an
empty window list shares the lookup deadline. Window lists never include text values or selections. Global discovery still
uses the existing candidate filter, including accessory applications and localized names.

## Window input in protocol 28

The macOS helper also returns exact display names declared by each running bundle. Preserve
the optional names in the platform adapter and the process filter in `src/vendor/bridge.ts`.
Voice uses the complete catalog to pick one visible, well-paired window. A hidden, unnamed
CG-only auxiliary window may coexist with a verified main window. A second visible window,
a dialog or an incomplete scan requires the caller to clarify or wait.

Forsion checks the intended navigation label and local feedback on a fresh capture.
An unconfirmed voice click cannot be replayed in the foreground or at a slightly shifted point
on an unchanged target. Keep the per-turn guard in the native action path. A requested
detail image takes precedence over the automatic missed-link crop. Submission warnings
apply to both paths.

The helper records the process start time with each observation. A stale process, reused
window, different protocol or changed owner requires a fresh observation. Legacy clients
keep their negotiated behavior. A step that sends DSH input reports
`performed.inputProvider = "deepseek-harness"`. The application may still ignore a posted
event. The result keeps the delivery method and the verification evidence separately.

[The window adapter](native/macos/dsh_input.swift) runs inside the signed helper. It uses
upstream code for event construction, timing, button and modifier release, and PID delivery.
The build adapts the following interfaces to the existing Tangu contract.

* The pointer takes local points relative to the actual recipient, including a pictured popup.
  Check the process, lock, bounds, client, user input and recipient after the tracking move
  and before each press. Query the selected window directly for its bounds. The wheel uses
  signed pixel deltas including a zero primer. Clicks accept one to three presses.
  Drag keeps the supplied path and releases at the last point on cancellation.
* A key pair must carry the same window number on both events. Verify the focused window
  and control before each down. Keep Tangu key names, including `del` for backspace. Resolve
  the entire key sequence before the first key. DSH releases pressed modifiers in reverse order.
* The text operation can replace a verified AX selection. The event path checks the original
  selection when available and sends up to 32 UTF-16 units per pair. It keeps graphemes intact
  where they fit. Only explicit key actions can send Return or Tab. A click in the same batch
  can establish a new field when the observed window and click location match that field.
* AX dispatch uses a separate subset of AXAccess. Validate targets before dispatch. Only
  an explicitly unsupported AX press can fall back to a pointer click. A missing edit
  acknowledgement, lost connection after input or partial draft cannot authorize a replay.
  A cancelled gesture joins the release before the helper returns.

Desktop-wide discovery, foreground HID, application-specific shortcuts and AX scrolling
still use the existing adapters. A driver update leaves the voice model and settings alone.

An exact window ID can identify a visible window even when its layer excludes it from
geometry matching. The per-process catalog uses WindowServer's visibility bit for that ID.
The client can compare two exact draft pictures even if the catalog does not confirm
visibility. Only a visible window can reuse the previous click for typing. Test this with
`npm run check:desktop-delivery` and, under the GUI lock, `npm run check:repeat-send`.

The build reads only local sources. [scripts/dsh-native.mjs](scripts/dsh-native.mjs) compiles whole
modules where possible and selects named declarations from the larger Swift files. It
rejects missing or ambiguous declarations. It connects AXAccess to a deadline and an explicit list
of non-value attributes. The adapter reads AXValue only after checking the field and never requests
AXSelectedText in the batch. No DSH server, extra daemon or session screenshot directory is needed.
The build adapter returns the checked CGImage from WindowCapture in memory, omitting its PNG transport.
Forsion scales that frame once for both the JPEG and its comparison grid. Scaling failures stop the
observation. The original helper bundle ID and signing identity stay in use.

## Updating DeepSeek Harness

Run `npm run dsh:status` to compare the lock with the official `master` branch. This read-only query
checks the local files first and requests public GitHub metadata without credentials. It reads one
reference when the commit matches. Otherwise it follows the Git trees to the imported files.
Use `--silent` for a single JSON line, or supply a local checkout to work offline.

```sh
npm run --silent dsh:status
npm run --silent dsh:status -- --source ../dsh-source --ref "$candidate"
```

The report includes the pinned and candidate commits, root trees, Computer Use trees and changed
upstream paths in `selected`. `same-commit` means the revision matches. `same-tree` means only the
commit changed. `other-changes` means the root tree changed outside Computer Use. A change inside
Computer Use reports `computer-use-changed`. Changes to imported files take priority and report
`selected-changed`. Check `computerUseChanged` when the root license changes.

With both Git commits locally available, `verified-git` includes counts for shared, native and other
changes in Computer Use, the root package and its license. `manifest-only` compares the recorded
trees and imported files without a full path inventory. A missing path, incomplete response or network
failure returns `unknown` and a nonzero exit code. Blob IDs help find changes. The import still checks
the exact Git objects and SHA-256 digests. Only the explicit status query without `--source` uses the
network. Status cannot be combined with `--update` or `--check`.

Keep a separate clone with the pinned and candidate commits available locally. Run this from the
plugin checkout. The first command verifies the lock offline. The comparison reads Git objects,
including changes outside the imported files in Computer Use, and leaves the installed version alone.

```sh
npm run dsh:upstream
git clone https://github.com/deepseek-ai/deepseek-harness.git ../dsh-source
git -C ../dsh-source fetch origin master
candidate=$(git -C ../dsh-source rev-parse FETCH_HEAD)
npm run dsh:upstream -- --source ../dsh-source --ref "$candidate"
```

Review the diff, licenses, accessibility fields, cancellation and window identity behavior.
Import a specific full SHA on a feature branch. The importer refuses local changes to pinned sources.

```sh
npm run dsh:upstream -- --source ../dsh-source --update "$candidate"
npm run dsh:upstream -- --check --source ../dsh-source --ref "$candidate"
npm run build
npm run check
node scripts/build-native.mjs --arch all
```

Use a separately signed and authorized test app in `PI_COMPUTER_USE_HELPER_APP_PATH` for
`npm run check:slow-window`, `npm run check:window-alignment` and the same check with `-- --pixels`. Run
`npm run check:dsh-catalog` on an unlocked Mac under the GUI lock. It lists only the test
process, checks two identically titled windows and a sheet, delays one window and verifies that
the helper withholds the incomplete list. The following read must recover all three entries. Run
`npm run check:dsh-typing` under the same lock. This types into a background fixture search field,
checks the exact result and verifies that a stale grid blocks further input. The slow fixture uses private
sockets, creates inactive windows and sends no input. Verify the fast button, slow tree, slow
preflight, semantic privacy, fused fallback, and pixel-only path. Recheck live voice interruption
and delivery against isolated fixtures. Roll back the plugin, matching helper and launcher together.
Run `npm run check:dsh-input` with the same lock and helper. Two inactive AppKit windows
share a title. Check the event destination and text, the button count, both wheel directions,
a click followed by typing, a moved caret and an intervening change of focus. The fixture
relays each correctly addressed key to its own window once because neither window can become
key. The separate search fixture exercises its own keyboard handling. For the last three
checks the windows overlap exactly. A click and a button press must reach only the chosen
window. A button reference from the other window must be refused. The `--baseline` flag
records gaps with a protocol 27 helper and skips the deliberately mismatched reference.

An externally managed socket requires a matching signed helper and executable path.
The automatic setup path leaves it alone. Run `npm run check:helper-protocol` and
`npm run check:helper-refresh` to check upgrades and stale external daemons.

## PI compatibility and Forsion additions

The original fork is [injaneity/pi-computer-use](https://github.com/injaneity/pi-computer-use)
v0.5.1 at `4b8dbd7e` (MIT, `LICENSE.upstream`). Its platform adapters now include local behavior.
Keep the bundle layout, helper branding, wire version and the local code described below.
Import individual fixes only after comparing them with the DSH and Forsion paths.
The remaining PI imports resolve through the local compatibility layer.

| upstream file | pi import | how it's satisfied |
|---|---|---|
| `bridge.ts` | `AgentToolResult`, `AgentToolUpdateCallback`, `ExtensionContext` (type) | `src/pi-compat.ts` |
| `permissions.ts`, `platform/types.ts`, `platform/macos/permissions.ts` | `ExtensionContext` (type) | `src/pi-compat.ts` |
| `config.ts` | `getAgentDir` (runtime) | `src/pi-compat.ts` |

`tsconfig.json` `paths` + `scripts/build.mjs` esbuild `alias` both map
`@earendil-works/pi-coding-agent` → `src/pi-compat.ts`, so **the vendor import lines are not
edited**. The adapter synchronizes supported plugin settings in `src/tools.ts` (`syncSettings`).
`ensureReady()` reloads the vendor config on each tool call, so supported settings also
use their upstream environment variables. `scripts/actions.check.mjs` covers this reload.

### Background desktop and managed web sessions

Native actions try background delivery first. The host's ordinary command permission
controls foreground recovery. Vendor config ignores the retired `headless` key and
`PI_COMPUTER_USE_HEADLESS`, including values left behind by an older plugin.
An operation that forbids foreground input still enforces that restriction in `bridge.ts`.
The Tangu adapter and
`bridge.ts` identify page-only calls from the stored state or root and skip native helper setup.
`src/managedBrowser.ts` owns one temporary profile per conversation, obtains Chrome's loopback
debugging port from that profile and cleans it up on close. The managed browser opens headlessly.
`cdp.ts` reuses the page socket, checks ref actionability, and uses browser input events for
clicks and editing. The first observation includes control refs and successful conditions return
the snapshot used for verification. Keep these adaptations when resyncing upstream.

Native visual waits sample the original window without consuming actionable snapshots or changing the Agent Desk view. The final frame belongs to the same session and resource epoch. Windows returns a read-only image from its cancellable private reader. Actions require a new exact-root observation from the normal Windows helper. For an unresolved click on an unchanged frame, `src/clickInspection.ts` can attach a magnified detail of nearby underlined text and mark original-image coordinates. The model checks the target label before issuing a correction. Draft and submission receipts suppress these suggestions.

On macOS, preserve exact WindowServer IDs across Spaces. Keep geometry-derived AX pairings tied to the original AX window ref. Coordinate clicks try the app’s hit-tested accessibility action or window-addressed PID input. A per-run receipt limits unconfirmed repeats. When the host allows foreground recovery, `ensure_app` can raise the exact window after an unconfirmed click. The next physical click requires a fresh capture and rechecks window ownership, focus, coverage, frame and cancellation before each mouse-down. `scripts/mac-spaces.check.mjs` exercises background and foreground delivery across two real desktops, including the `--recover` path with a legacy saved setting.

Native screenshot-only states support a read-only visual wait bound to the observed window.
The successor screenshot carries the location of an unconfirmed click when the frame still looks the
same. An existing draft replay receipt takes precedence over navigation recovery guidance.
`scripts/desktop-delivery.check.mjs` exercises both paths with a simulated backend.

### Tangu adaptation layer (NOT vendored — hand-written)
- `src/pi-compat.ts` — the pi shim (only the shapes vendor actually uses).
- `src/tools.ts` — upstream's 11 `defineTool` → Tangu `ToolDef[]`; typebox schema hand-translated
  to plain JSON Schema; `AgentToolResult.content` → return string + `ctx.collectImage` (screenshots).
- `src/settings.ts` — user-facing Computer Use configuration and Jev preferences.
- `src/setup.ts` — `tangu computer-use setup|doctor|stop` (readline `ExtensionContext` reuses
  vendor `ensureComputerUseSetup`).
- `src/index.ts` — the `TanguPlugin` entry.

### Brand rename (the one vendor patch)
The native helper is branded (`com.forsion.tangu-computer-use`, `/Applications/tangu-computer-use.app`,
socket `~/Library/Caches/tangu-computer-use/bridge.sock`, Windows exe under `tangu-computer-use/`).
The vendor **runtime** must point at those exact names — `HELPER_BUNDLE_ID` (used by `open -b`),
`HELPER_APP_PATH`, the socket dir, and `WINDOWS_HELPER_PATH`. So the vendor gets one mechanical
rename applied across `src/vendor/**.ts`:

```
s/\bpi-computer-use\b/tangu-computer-use/g   # lowercase token: bundle id, app/socket/exe paths, user-facing strings, config filename
s/\binjaneity\b/forsion/g                    # com.injaneity.… → com.forsion.…
```

Plus these **exact user-facing phrases** (never a blanket `\bpi\b` — that would hit the
`@earendil-works/pi-coding-agent` import specifier the alias depends on):

```
Restart Pi to use the installed helper.        → Restart Tangu to use the installed helper.
Restart Pi so the canonical helper is used.    → Restart Tangu so the canonical helper is used.
Start pi in interactive mode.                  → Run 'tangu computer-use setup' in a terminal.   (single quotes — the string sits inside a template literal)
Windows helper closed because the Pi session ended. → … the Tangu session ended.
Enable browser_use in ~/.pi/agent/extensions/… or .pi/computer-use.json to allow browser windows.
                                               → Enable the computer-use plugin's browser_use setting to allow browser windows.
```

Also `Linux helper closed because the Pi session ended.` → `… the Tangu session ended.` (v0.5.0's
Linux backend mirrors the Windows string).

Case matters: the `PI_COMPUTER_USE_*` / `PI_CU_*` **env-var names are a different token** (uppercase +
underscores) and are deliberately left unchanged, as are code comments mentioning Pi. After the rename,
`grep -rn "pi-computer-use\|injaneity" src/vendor` must be empty (the rename now also covers `.mjs` /
`.d.mts` — v0.5.0 added `platform/macos/helper-path.mjs`). This mismatch was a
real bug once (native branded, vendor still `pi-*`): the runtime launched an unregistered bundle id and
connected to the wrong socket, so `doctor` reported ready while a real observe/act failed.

### Untargeted keyboard / scroll actions (vendor TS patch, after 0.6.2)

Native keyboard actions with explicit screenshot coordinates route to that window even after an in-batch click. Coordinates do not focus a field. Protocol 24 checks the application’s exact focused window at each native key-down and keeps native Chrome navigation on its checked focus route. macOS reports no focused window while the screen is locked, so that check then returns `screen_locked` instead of `keyboard_window_changed` (`check:locked-typing`, run once locked and once unlocked). Incomplete native points fail before dispatch. Managed browser keyboard behavior is unchanged. Keep the model schema and the native no-focus guidance aligned with this distinction.

`src/vendor/actions.ts` and `src/vendor/bridge.ts` carry a small behavioural patch — **a re-sync wipes it;
replay it** (`npm run check:actions`, part of `npm run check`, goes red if it is gone):

- `ActionState.pointer` + the `pointer` fallback in `nativeTarget()`: a `scroll` with no `ref`/`x`/`y`
  reuses where the previous `click`/`press`/`moveMouse`/`scroll` of the same batch landed.
- `ActionState.frontmost`, `followsFocus()` / `needsFrontmostProbe()` / `targetIsFrontmost()` in
  `actions.ts` and `targetHoldsFocus()` in `bridge.ts`, used by `dispatchUiTransaction()`: when the
  target window holds the foreground **right now** (probed per call, never remembered across calls), a
  `keypress`/`typeText` with no `ref`/`x`/`y` follows the focus without a click in the same batch.
  Upstream only knows `currentFocus`, which starts at `false` every call, so "click in one act_ui call,
  press a key in the next" failed. Focus-following keys go to the foreground **without re-activating
  the target** (`preserveFocus`), so three limits keep them out of other apps — do not loosen them:
  ① the match is strictly positive, with a per-platform signal: macOS compares `getFrontmost()` pid +
  windowId (a window's own `isFocused` is `AXFocused` there, false even for the frontmost window);
  Windows/Linux use the target's own `isFocused` (their `getFrontmost()` falls back to the first root
  when none is focused). ② the claim ends at the first `click`/`press` of the batch, which may hand the
  foreground to another app. ③ it never applies to a keyboard action that carries `x`/`y`, and never in
  strict headless (that batch path is untouched).
- `missingTarget()`: the error for those two cases tells the model how to fix the call.

- `needsForeground` in `prepareAction()` covers a coordinate **`drag`**, a coordinate **right / middle click**,
  and a coordinate click that a focus-following keypress / typeText comes after in the same call
  (`keysFollow()`; keys reach only the frontmost app and macOS refuses the helper's own activation requests,
  so the real click is what brings the app forward) (upstream: all coordinate clicks). A coordinate **left click** (any click count) and a coordinate **`scroll`**
  go to the background first (`isBackgroundPointer()`), and `canRetryInForeground()` takes them to the
  foreground when the helper reports `didnt`. That needs helper protocol 17: the helper posts them to the pid
  **with the window number and window-local location** (see `postEvent` in `bridge.swift`) and decides
  `worked` / `didnt` by comparing screenshots of the target window before and after. History: these used to
  go straight to the foreground because a pid-posted wheel event reached a self-drawn view 0 times (Forsion
  feedback 55b984eb); the cause was the missing window number, not the pid delivery
  (`scripts/pid-window.probe.mjs`, 10-17). `unknown` still never escalates (it may have landed).
  Each new click or scroll tries the background again. A new or closed target window, focus transition,
  or window notification during a pixel-verified action leaves the outcome unconfirmed. Inspect the
  successor state before repeating input. The macOS regression in `scripts/mac-spaces.check.mjs`
  checks background delivery after two misses in the same process.
- `scrollInPoints()` in `bridge.ts`, applied in `dispatchUiAction()` (macOS, coordinate scroll): the distance
  is given in the screenshot's pixels, like `x` / `y`, and converted to the screen points the helper scrolls
  in (`framePoints.w / look.image.width`). Upstream passes it through raw, so the same number means twice
  the distance on a 2x explicit capture and half on a large window's look image. The strict-background batch
  path in `dispatchUiTransaction()` goes through the same conversion. Measured with a real
  model: 1800 against a 1520 px capture of a 760 pt window went twice as far as meant. Windows and Linux
  are untouched (their wheel units are not pixels).
- `wheelAction()` in `bridge.ts`, called from `helperAct()` before a coordinate scroll (macOS), with the policy
  that scroll goes out under (background first, foreground on retry). Mos rewrites pid-posted wheel events too.
  A voice scroll uses this path with strict background delivery. The normal headless batch skips wheel adjustment.
  It imports `applyWheelFix` / `wheelFix` from `src/wheel.ts` (the one import that reaches out of vendor):
  - It first sends one zero-distance wheel event to the same point. With a smooth-scrolling mouse utility
    running (Mos), the first wheel event aimed at a window that was not the previous scroll target never
    reaches the app (0 events, 6 runs out of 6, even seconds after the app came forward); the next one
    does. The primer absorbs that and scrolls nothing; without such a utility it is a no-op costing one
    helper round trip.
  - It then undoes what Mos does to the real one. Mos treats the helper's wheel event as a mouse wheel:
    with "reverse" on it flips the direction, with "smooth" on it multiplies the distance by `speed`
    (measured with reverse=1 / smooth=1 / speed=3: `scrollY` -35 / -105 / -300 / -700 moved +84 / +287 /
    +867 / +2067 px, i.e. about 3·|d| − 33, direction reversed). `src/wheel.ts` reads Mos's settings on
    every scroll while Mos is running (global settings, plus its per-app list resolved the way Mos does:
    an entry that inherits uses the global ones, one that does not uses its own, and in allowlist mode an
    app outside the list is left alone) and sends `-d / speed` instead. Only Mos is known, and
    reverse-without-smooth is untested. `scrollNote()` in `src/foregroundNote.ts` still tells the model
    to read the result off the screenshot.
  - The real fix is native: post wheel events that carry scroll phases (trackpad-like), which these
    utilities pass through untouched. That needs a protocol bump and a helper we can test with input
    permission; when it lands, delete `src/wheel.ts`.

`src/tools.ts` mirrors it (scroll accepts `x`/`y`; the `ref` descriptions state the same-call rule).
Real-machine green: `npm run check:untargeted` drives the real `bridge.ts` against Calculator (background
keypress refused and nothing typed → coordinate click → keypress **in the next call** lands → bare
scroll after `moveMouse`). It takes the foreground for a few seconds. `npm run check:vision` does the same
against a self-drawn app with an empty accessibility tree (`scripts/vision-fixture`, a stand-in for WeChat):
coordinates read off the screenshot, a coordinate scroll and drag that really land, an unmet `expect`, and a
window that leaves the current desktop.

Everything else that feedback needed lives in the adapter, not in vendor: `src/foregroundNote.ts` renders
facts vendor only writes into `details` (`imageNote` = screenshot size and coordinate space, `expectNote` =
unmet / pre-existing postcondition, `scrollNote` = wheel direction and distance are not guaranteed) and
extends two vendor messages (`goneHint`, `noRootsHint` = a window
that is not on the current desktop). If upstream starts printing any of these itself, drop ours.

On macOS, non-browser desktop windows use a 1600 px long-edge limit for automatic full pictures,
explicit visual observations, magnification sources, and foreground recovery. A 1056×752 pt window on
a 2× display used to switch from 900×640 to 1600×1139. Magnifying the previous centre (450,320) on
the new picture missed the centre (800,570) entirely. A reused click could land at (297,211) pt.
Keep the image size next to the picture. The automatic limit remains 900 px on other platforms and
for browser windows. This change leaves image-free observations and dedicated thumbnails alone.

The 2026-10-11 test with gpt-6-luna against the stand-in app (`harness-runs/2026-10-11/`) measured
coordinates read from each picture separately. The 1520×1144 capture landed at (64,382) and (64,384)
for a target at (64,384), matching 1020×767 and 899×677. There is no evidence here for applying a
provider correction or bringing back the 768 px short-edge cap.

### Web content on macOS (vendor TS patch, after 0.7.2-jev.6)

`src/vendor/actions.ts`, `src/vendor/bridge.ts` and `src/vendor/platform/` carry this too; **a re-sync wipes it, replay it**. `npm run check:actions` and
`npm run check:web-content` go red if it is gone; `npm run check:web-press` proves it on a real Electron window.

- **One background AXPress for web controls.** `requiresPointerFocus` in `bridge.swift` refuses AXPress inside `AXWebArea` unless the
  policy is `ax_only`, so every web click escalated to the foreground. Upstream gives no bug for it, and it is not a system limit:
  measured 10-31, `<button>`, links, `role=button` and checkboxes take AXPress with a window in the background (Electron 40 48/48,
  Chrome for Testing 18/18, VS Code 4/4), the page sees `isTrusted` pointer, mouse and click events, focus and the real cursor stay put.
  `prepareAction` sets `accessibilityPress` (the element's identity) for a plain left click by ref on such a control, and `helperAct`
  starts it at `ax_only` instead of `background`. Not for right / double clicks, not when keys follow in the batch (AXPress gives no
  focus), not when the control lists no AXPress: under React-style delegation a plain div, `tabindex` or `role=row` has none.
  Do not simply change `initialPolicy`: without AXPress `ax_only` falls back to a pid click that can be swallowed.
  A repeat on the same element skips `background` and goes straight to `foreground`: through `background` a `click` can land as a
  hover-less pid click, change nothing on screen, and be replayed, which is two presses for one call (live `cuwebdead` through `jev_ui`).
- **Never replayed automatically.** `canRetryInForeground` stays false for refs. An AXPress reports `unknown` whether or not it did
  anything, so a replay could submit twice. Instead `lastAccessibilityPress` notices the model pressing the same element again in the same
  window and sends that one down the original path, and `executionNote` tells the model so. It is recorded only once the helper answered:
  a `stale_ref` delivered nothing and must not count as the first press.
- **A repeat is a retry only while the page shows nothing.** `lastAccessibilityPress` used to match on the element alone, so a
  stepper, a "next page" or an "add" button took the foreground from its second press on (real machine 11-14, live `cudeskchain`
  141708: two of five presses of one button went out as real clicks, raised the window and moved the pointer). The element is now
  forgotten once the page shows its press acting, and pressing it again is a new AXPress:
  - right after the press, when the result's own capture differs from the page before it (`pressConfirmed` on the trace; the model
    is told the repeat is a new press and stays in the background, the sentence about a real click is left out);
  - when the model presses the element again and the page it is looking at differs from the one before that press
    (`pressBaseline`, `pressActedSince`): a page that answers after the result went back, and a call that could not read the page
    back at all. Nothing is read for this, both pages are states the model has seen.
  The baseline is stored when the press is sent, not when its result is read. A call whose `expect` is scoped to a node the press
  replaces leaves through the error path ("could not be observed afterward"), and with the baseline stored only after the read-back
  the next press of the element went out as a real click although the first had acted (live `cudeskrepeat` 155037, `check:web-press` ⑭).
  It is spent by the one repeat it answers: kept past a repeat that went out as the real click, the page that click changed read as
  the first press acting, and an element that only takes real clicks was sent an AXPress again every other time (⑮).
  "Differs" is `webContentChanged(..., { effectOnly: true })`, or a window appearing or closing. That comparison leaves out:
  - focus. An AXPress puts focus on its element whether or not the element does anything (`check:web-press` ②: a button with no
    handler still changes the tree), so focus alone keeps the old rule and the repeat is the real click (③);
  - what depends on how the window was read: `rect` (image pixels in a fused read, points in a semantic one), `text`, picture-only
    nodes, `truncated`. The model's state and an action's result are often read differently, and with `rect` compared every
    semantic state read as "changed" against a fused one: a button whose AXPress does nothing was then never sent the real click
    (⑯, found before release).
  Only a call whose actions are all presses of that one element is judged: one press, or the element pressed several times in a row
  (next point). With anything else in the call the change cannot be put down to the press (`[press(counter), press(dead)]`
  confirmed the dead one: ⑰), so nothing is confirmed, no baseline is kept, and the old rule applies; the same for a call that
  reaches the element after other actions. A call only clears or confirms the slot while its own press still holds it: the slot is
  one for all windows.
- **Presses of one element in one call follow the first.** The model writes a call's actions before it sees what any of them does,
  so a second press of an element in the same call is not a retry. Until 11-14 it went out as the real click a retry gets (read from
  the code and pinned by `check:web-press` ⑱; no live run had batched presses, every one was told to press once per call).
  `dispatchUiTransaction` keeps, for each element the call has pressed, the way its first press went (`pressedInCall`), and
  `helperAct` sends every later press of that element in the call the same way, whatever was pressed in between: AXPress stays
  AXPress, and an element whose first press in the call was the real click gets real clicks for the rest (⑳; `[A, B, A]` ㉑ — with
  only the slot to go by, B took it and the second A went back to an AXPress, which the element had just shown does nothing:
  found by the Codex review, it was so before this change too). The judging above covers the whole run of presses: the page changed → the element is
  forgotten and every press is marked `pressConfirmed` (⑱); only focus moved → the baseline is the page before the call and the
  next call's press of the element is the real click (⑲). So a button whose AXPress does nothing, pressed N times in one call,
  gets N AXPresses and its real click in the next call, not N − 1 real clicks in this one.
  A press that showed nothing at all stays with `unconfirmedPress`, untouched: no baseline is kept for it, and after
  `earlierPressTookEffect` holds a press back the next one is still the real click it promised (⑨b).
  Known limit, pinned as `check:web-press` ⑬: on a page that changes by itself (a clock, a feed) an element whose AXPress does
  nothing no longer gets the real click by being pressed again, because the change cannot be told from the press acting. Reading
  the tree once more right before the press would tell them apart; it costs a read per press and is not done.
  Not verified, read from the code: `effectOnly` still compares `offscreen` and `scrollExtent`, so an AXPress on an element below
  the fold, whose focus scrolls it into view, most likely reads as acting even when the element does nothing. The model is then
  told the page changed; its next press finds nothing moving at all and goes down the `unconfirmedPress` path, so the real click
  comes two presses later than before. Leaving those two fields out would instead miss a press whose only effect is to scroll.
  `act_ui` and `jev_ui` share the rule: Jev sends its actions through the same executor (the result text says so). Jev is not
  checked separately, and the live `cuwebdead` scene (a button that only takes real clicks, through `jev_ui`) was not rerun
  after this change: that side rests on `check:web-press` ③ ⑧ ⑮ ⑯, where the real click is answered by the check's proxy.
  Not changed here, noticed on the way: the plain `webContentChanged` (used by `unconfirmedPress` and `earlierPressTookEffect`)
  still compares `rect`, so from a semantic state a press that changed nothing reads as "changed" there and is not escalated.
  Negative controls: `check:web-press --root <a checkout before this change>` is red in ⑪ ⑫ ⑬ ⑭ only (⑪ reads
  `ax_only → foreground → foreground`); `--root <commit 24921ea, the first version>` is red in ⑭ ⑮ ⑯ ⑰ only;
  `--root <commit 0fcc6b8, before presses in one call followed the first>` is red in ⑱ ⑲ ㉑ only.
- **A covered page.** A fully covered window goes `document.visibilityState === 'hidden'`. An AXPress still lands there, but the page stops
  sending its accessibility changes to the browser process and stops repainting, and nothing warns beforehand: the helper still reports
  `isOnscreen`. A press that landed then read as one that missed and the model pressed again, twice for one request (live `cuweb`, one run
  in seven; 79 probe rounds on 10-31: tree new in all 75 `visible` rounds, old in all 4 `hidden` ones).
  - **Ask before reading (helper, protocol 19).** `flushPendingWebUpdates` in `bridge.swift` hit-tests the window's `AXWebArea` before `look`
    walks the tree and before every pass of `axWaitFor`. The hit-test is forwarded to the page, the page sends what it was holding back
    before it answers, and the query itself changes nothing in the page. It must be scoped to the app
    (`AXUIElementCopyElementAtPosition` on `AXUIElementCreateApplication(pid)`): the system-wide form answers with whatever covers the
    window. The technique is from trycua/cua, `libs/cua-driver` commit `5debb0dc5` (2026-11-13, MIT); the code here is our own. Unlike
    that commit we do not gate on the process having accepted the Chromium opt-in: `look` remembers the top-level web areas its full walk
    saw per window (`webAreasByWindow`, at most 4; an empty list means a native window, which is then neither searched nor asked), and
    only a window never walked gets the bounded search (`firstWebArea`). Iframes nested in the page are not asked separately.
    Measured 11-13 with `scripts/web-flush.probe.mjs` (raw data in `docs/probes/web-flush/`, Electron 40, page asserted `hidden` around
    every press): read without asking, old in 30 of 30 rounds for the whole 3 s; asked, new on the very next read in 60 of 60, about 2 ms
    per ask (under 1 ms once the web area is remembered). Waiting for a change notification after the ask is useless: none arrived in 15
    rounds. The answer comes back as `webFlush` on the look (`asked`, `hitInWindow`: false when another window of the same app sits on
    that point and answered instead). `flushWeb: false` on a request turns it off; `PI_COMPUTER_USE_WEB_FLUSH=0` makes the adapter send
    that, which is the negative control of `check:web-covered` and the way out if the hit-test ever upsets an app.
    The picture is a different matter: a hidden page is still not repainted, so a screenshot of it stays old while the tree is current.
  - **Bringing the window forward is the fallback.** When nothing inside `AXWebArea` changed after an AXPress even so (window chrome
    changes on its own, which is `webContentChanged` in `view.ts`) the press did nothing, changed only pixels, or the page could not be
    asked. Then `performDesktopTransaction` calls `activateWindow` (the helper's existing `restoreUserFocus`, then `focusWindow` for the
    right window of a multi-window app), waits `COVERED_PAGE_REPAINT_MS` and captures again. If the page changed now, the press is
    confirmed and the result is the ordinary one. If not, the trace gets `pressUnconfirmed` and the current screenshot is attached. It also
    runs after a failed `expect`, and not when `rootDelta` shows a new window opened instead. Strict background never gets here:
    `accessibilityPressIdentity` is undefined there.
  - **What the model is told, and what it cannot do.** An unconfirmed press says: sent, the interface may not have refreshed, do not press
    again now, next only look (`accessibilityPressNote` in `src/foregroundNote.ts`). That sentence alone is not relied on. The press is
    kept in `unconfirmedPress` until the next action, and if that action presses the same element, `earlierPressTookEffect` reads the
    window again first: the page's tree against the one from before the press, and the picture around the element against the
    screenshot that went out (`pictureChangedNear` on the helper's `image.grid`, a grayscale thumbnail so no JPEG is decoded). If either
    moved, nothing is sent that once and the model is told what changed and that the press most likely took effect late; a changed page
    is evidence and not proof (a clock moves too), so the verdict stays with the model and its next press goes out. Only if nothing
    moved does the real click go out at once. A right or double click on that element is another gesture and is not held back.
    `unconfirmedPress` is forgotten before the next action is dispatched, whatever that action is. Nothing is ever replayed by the
    adapter itself.
  - **The page's tree is compared by content, not by ref.** The tree from before the press and the one read for the repeat come from
    two separate reads, each numbered on its own in reading order. The group under the fullscreen button comes and goes between reads
    (the same chrome node as above), and when it does every ref after it shifts by one; matched by ref the whole page then read as
    changed and the repeat was held back although nothing had moved (real machine 11-14: `check:web-press` ⑧ red in four runs of five).
    `webContentChanged` now walks each `AXWebArea` subtree and compares the nodes in order, where each hangs and the same fields
    `changesBetween` looks at; refs take no part. `check:web-content` has the renumbered cases, and `CU_WEB_PRESS_DUMP=<dir>` makes
    `check:web-press` write the trees it read around ⑦ ⑧ for the next time one of them is red.
  - `npm run check:web-covered` proves both halves on a real cover (no window raise when the page changes; raise, current screenshot and
    the hold-off note when it only repaints), `npm run check:web-press` ⑦ ⑧ ⑨ the fallback and the repeat guard, `check:web-content` the
    wording and the picture comparison.
  - Not taken from the other drivers: writing CGEvent field 58. It is the event timestamp, and another value there crashes Chromium and
    Electron pages on a same-page navigation (trycua/cua issue 7292). We do not set it.
- **Waiting for web content on first read.** `performLook` reads once more when `src/webContent.ts` says the first read of a Chromium app
  came back as a shell. The helper's own wait is 0.35 s and browsers only; the web tree needs about 2.1 s from first contact.
  `executeFind` starts the clock for every root it lists, because `listWindows` is what turns accessibility on.

Not touched, and native: `backgroundPressAtPoint` still skips web content for coordinate clicks, and `setText` in web content still goes
through key events, which do not land in the background (measured). `AXValue` writes there are unmeasured.
- **A page change behind a similar picture is not "similar".** After a pixels-mode input, `performDesktopTransaction` in `bridge.ts` compares
  the outlines with `webContentChanged(..., { effectOnly: true })` when the picture grid looks the same; a changed page sets
  `frameChange: "changed"` and `pageChanged: true`. A web page that is not the key window can keep its old picture after an input acted
  (12-13 feedback: a form had opened and the model pressed its button six more times). `npm run check:page-change-notes` pins the wording.

### Overlay fields on every act (vendor TS patch, protocol 20)

`src/vendor/platform/macos/backend.ts` passes every `act` and every `actBatch` step through `withOverlayActExtras()` (from
`src/overlayState.ts`, outside vendor), next to `cursorOverlay`. It only fills keys the caller left undefined, so a caller's own
`clickAfterArrival` / `runId` / `overlayStyle` / `reduceMotion` are kept. The filled fields are `overlayStyle` / `reduceMotion` (cached from the engine route
`POST /overlay-style`), `runId` (AsyncLocalStorage set around each tool `execute` in `src/tools.ts`, so concurrent runs and Jev
carry their own) and `clickAfterArrival` (`PI_COMPUTER_USE_CLICK_AFTER_ARRIVAL=0` → false, the negative control of "click after
the cursor arrives"). **A re-sync wipes it; replay it.** `npm run check:overlay-routes` fails without it.

On the native side `act()` now resolves its target first, starts the cursor flight, waits for the part of the flight that has not
finished (≤ 0.45 s, ≤ 2.0 s per `actBatch`, see `ArrivalWait`), and only then takes its before-evidence; AXPress / AX scroll get the
same wait. `liveView` (window-capture paths only) carries `cursor` / `lastAction` / `actionCount` / `runId` / `turnActive`.

### Live control and slow accessibility trees

A Live control pixel observation sends `outlineMs` (1.5 s, `PIXELS_OUTLINE_MS` in `bridge.ts`). When describing the window takes longer, `look`
returns the picture with the window node alone, marked truncated, and skips the tree of that window for the next minute.
`webContentChanged` ignores such a tree during Live control. Ordinary observations use the helper’s default tree budget and change detection.
An older helper ignores the field. Client threads in the helper have a 16 MB stack: the outline is encoded recursively and the default
512 KB overflowed on the same window. Timing on a real app: `scripts/live-control-app.probe.mjs`.

### Live steps (not in vendor)

`src/liveSteps.ts` sends the actions of one screenshot-only `act_ui` call as separate single-action `executeAct` calls, so the
one-action rule in `performDesktopTransaction` still holds. One vendor change: `buildToolResult` in `bridge.ts` puts `lookId` in the
details of a screenshot-only result, as it already does for other results. Without it no state offers Live steps, and
`check:live-steps` fails. The setting is `live_steps` (off by
default). `live_control` also enables Live steps. With both settings off, the ordinary tool definitions apply. Whether the user is on the window comes
from the helper command `userInput` (`userInputReaches` in `foreground_activity.swift`). It was added without a protocol bump:
a helper that lacks it makes the call fail before any input. The same answer says whether anyone but this run used the window since
the screenshot the model saw (`used`, from `WindowTouches`): `requireCurrentView()` counts from the newest observation, and this
module observes again before every step. Checks: `check:live-steps` (offline; add
`--real-clock` on an idle machine),
`scripts/live-steps-native.check.mjs` (real helper and the Chatter stand-in).

### Live control (not in vendor)

`src/liveControl.ts` sends the newest screenshot to the conversation's model through `ctx.askModel`. Each input goes through
`runLiveSteps`. An unknown dispatch stops standalone steps and returns a typed goal to the caller. After navigation invalidates the remaining inputs, the loop can still
read trailing notes and a `done` or `stop` line up to the first discarded command. Same-reply `done` requires a visible change
and a check for new windows. The caller verifies the result on the final screenshot.

`live_control` defaults to off. Its initial observation and each loop set `livePace` on the
extension context. `makeToolExecutor` keeps it in an `AsyncLocalStorage` for the duration of the call. With it,
`settleMsForExecution` returns 0, the helper request carries `livePace: true` and `clickAfterArrival: false`, and the look after the
action polls until the picture changed and stands still (`LIVE_SETTLE`: at most 700 ms without a change, 1600 ms in all). In
`bridge.swift` the flag skips the two comparison captures around a background click and shortens the wait for a new window in
`attachRootDelta` from 0.40 to 0.05 s. A helper that does not know the flag ignores it and is only slower.
`finishLiveDetail` builds the optional magnified click detail only for the result returned to the caller. Intermediate
steps compare the full screenshot at its original resolution.
Because a window can now open after the click has returned, the loop asks for the app's windows in every round: `userInput` with
`windows: true` answers `windows` (ids, without menus and small panels). A missing answer stops voice input. Typed control can still use `rootDelta`.
The macOS client checks cancellation at the socket write. For a live key in `act` or a single-key `actBatch`, cancellation after the write allows up to two seconds for the receipt.
The receipt reports dispatch. It cannot prove delivery to the recipient. Checks include the `live control`
scenes of `check:live-steps`; times with `scripts/click-latency.probe.mjs --live`.

### Live session and MiniSkydive

On macOS, `live_control` also enables `live_session({ first, app? })`. Start it during a voice call for work in an app.
Typed requests use `ensure_app({ app, goal })`. The plugin needs the host's `askModel`, `liveInput.open()` and `say`.
The session handles corrections, speaks short answers, and gives research, files and long writing back to the main model.
It closes on request, engine cancellation, input failure, handoff or ten minutes of silence. Action plans, previews and reviews share 60 model requests per tool call. Waiting for speech costs no model call.

The following TypeScript files in `src/skydive/` are adapted from
[MiniSkydive](https://github.com/MiG-NJU/MiniSkydive/tree/ea8252910bd03098c0fe0563aabea74e0f2f65fd/src/skydive_agent)
at `ea8252910bd03098c0fe0563aabea74e0f2f65fd`. See [LICENSE.miniskydive](LICENSE.miniskydive) for Apache-2.0.

| Source under `src/skydive_agent/` | Port | Forsion changes |
| --- | --- | --- |
| `agent/runtime.py` | `runtime.ts` | Serialized goals, interruptible previews, one-to-three-step cycle detection and sampled motion frames. The shared loop in `src/liveControl.ts` streams commands and uses post-action window pictures. |
| `api/skydive_session.py` | `skydiveSession.ts` | Host transcripts, filler and prefix filters, a look while words settle and at most two previews per utterance after 250 ms of stable speech. |
| `context/memory.py` | `memory.ts` | In-memory, append-only text with a pinned opening and block eviction. An action plan gets the newest picture and the preceding one if different. A review gets up to four. Mode hints and partial speech are ephemeral. |
| `actions/parser.py` | `parser.ts` | Incremental plain command lines, the existing Live control grammar and exact running-app matches. Unsupported lines invalidate the rest of the plan. |
| `agent/prompts.py` | `prompts.ts` | Window pixels, background input, spoken replies, app selection, handoff and exit. |
| `agent/reflector.py` | `reflector.ts` | A JSON review runs alongside the next fast request. Late or malformed reviews are ignored. |

`src/liveSession.ts` adapts the host capabilities and checks sensitive commands against spoken requests and confirmations.
The model must identify sensitive controls on the picture. The plugin also checks command labels, drafts and keyboard shortcuts.
All voice input goes through `runLiveSteps` in the background. After an unknown dispatch the model can inspect the result.
Further input waits for final words. A correction can arrive while the helper is confirming a send. In that window,
a new send needs different text typed after the correction and a fresh recipient check. User activity pauses the task.
If the first request for a spoken correction fails before any command, the next attempt within that
correction may reuse the previous field position. It needs the same PID and window, the same window
list and an identical picture. Check the original observation for activity again and keep its original
expiry. No command, draft text or permission to send is carried by this retry.
If an adopted preview starts with a plain Return or conflicting text after a list item lost its
receipt, that input stays blocked. Discard the entire reply. Consider one fresh plan only when the caller explicitly
replaced the remaining list with one different message for the same recipient. Require the original
caret, no takeover, the exact title and the same empty editor through the first input. The plan
must start with the entire replacement and can submit only once after checking the recipient again.
Report the earlier missing receipt even after the new submission succeeds.
A rate limit triggers one spoken notice. If it arrives after a verified Search click and before typing
the name, voice control pauses for the caller. Never repeat the Search click to recover an input point.
A positive retry delay applies to all requests in this tool call, including previews and reviews.
A failed preview stays silent. After the caller finishes speaking, the session waits only for the
remaining time, then observes the window again. Speech interrupts this wait without resetting the
deadline. A stop ends the task immediately. Delays over a minute wait for the caller.
Without a provider delay the action loop waits 3, 6, 12, 20 and 30 seconds.
If the last retry is also rate limited, the task waits for the caller's next words.
A host confirmation covers one matching action on the same picture. A model question can only confirm a send to the named recipient.
A partial can select a unique
running window through `ensure_app` without launching or activating it. Its buffered reply is eligible only after a matching
final transcript (only outer spaces and trailing punctuation may differ), an identical window picture and a check for intervening user input.

The host supplies a single text field and up to four images per call. It exposes neither interleaved message history nor
cache prefill. History stays in memory. `PI_CU_LIVE_TRACE` names an optional timing file. Set `PI_CU_LIVE_TRACE_TEXT=1`
to include recorded commands. Protected entries are masked. For an uncertain action blocked before dispatch, the
trace names the guard (`withheld`) and the action category (`refusedAction`). It omits the rejected command even
when text tracing is enabled. Run the offline scenes with `npm run check:live-steps`.

In a call, a short app name can match an installed app’s localized name. The macOS helper reads those names
on each lookup, in parallel. An older helper can use the original lookup. A failed read cannot rule out a second match.
The first observation starts after the spoken request is final and the host has approved the tool. Once a command
starts streaming, the plugin can start the usual pre-input observation. The parser still needs a complete command.
The ordinary time, pixel, window and user activity checks apply. The second Next Track press needs an explicit request
for two presses, a receipt for the first single click and a stable target in the same window.
Only single clicks on Next Track are eligible in that request. With both receipts, a changed picture and a final
window check, the host can report the two presses. That does not establish which song is playing.
A blocked repeated click by itself cannot prove either success or failure.

After a single acknowledged voice scroll, equal distances can reveal new items. A visibly different
picture of the same window must show a new view. A stationary list, an earlier view or a missing receipt
cannot relax the cycle check. The same rule does not extend to clicks or keys.

Voice commands name each click. Apple Vision reads the window JPEG locally while the model plans. Its labels stay
out of the prompt and trace. The plugin compares the name at the click point and the current chat title against the
spoken recipient. After acknowledged typing, `header <name>` supplies a check only if the model reads the full
spoken name and the same picture has exactly one matching chat title. The check itself sends no input.
A changed title blocks Send even if the button did not move. The model may search for an exact match when only
longer names are visible. Without the right title, typing the name requires an acknowledged click on a
visible search box in that window. A pronoun needs a confirmed prior recipient. One retry can redirect the
model to an empty search box. For new messages, the click must land inside the verified editor
or on a visible search box above the list. Search padding scales with the text size. A matching
chat title cannot authorize a click on blank space. A misplaced field click allows one new plan,
never a substitute click. After a verified Search click, the planner must check focus before typing
the name. A similar picture alone proves neither focus nor playback.

A first background write can lack a target. Only a local refusal marked in `src/vendor/actions.ts` can undo
that write's provisional draft for a missing point. A new observation and a field click are still required.
An older or concurrent draft stays protected. An identical error message cannot prove non-delivery.

The voice planner gets a field hint when writing needs a first click. For recognized requests to type in
a named chat without sending, verify the exact title and an empty composer too. An explicit quoted body
can veto a different draft. These checks never grant send permission.
When a named draft matches the exact quoted text, an input receipt, a visibly changed picture
and a final window check let the host report typing without claiming that the app saved it.
A refusal can come at the end of a spoken request or in a correction. If the final words put a send on hold,
discard the pending plan before looking for a window. A later request must stand on its own.
A final request to wait for permission or cancel the remaining messages can omit the send verb.
A single request can end with an explicitly dictated, quoted message. Check for a pause
outside that message. A condition following the quote still counts.
A request to preview a message, send later or wait for another person's agreement can also
interrupt a send. A pause does not create a scheduled task. A time word quoted as the message
in a request such as `send “later” to Bob` is distinct from a time condition after the address.
The veto recognizes common English and Chinese phrases. An explicit request to read or type a draft
keeps its own restrictions. A request for one replacement still needs the recipient and the new wording.

Reading a draft does not allow typing or keystrokes. A request to send an existing draft leaves its text alone.
New text needs a verified empty composer. A previous unsent message, an unreadable Send control, an unfamiliar
toolbar or even a single ambiguous stroke can stop input. If the bottom corner lacks a label, the helper can
read that part of the same JPEG again locally. Only an isolated Send label can be added. This read cannot
supply a recipient. An explicit confirmation can still finish its own request on the same picture.
A rejected title check does not allow typing the same text again on a new picture.
For a single explicitly dictated message, recognized instructions such as “内容是” or “改成发一条” can veto
different text. This comparison cannot grant permission to send. Free-form wording still relies on the model.
For a counted Chinese message list, the spoken count and separators must agree. Each input
must match one whole item in order. The input must still match when the plugin checks Send.
In voice mode, clicking Search and typing the full recipient name can share a plan.
The host ends the plan once the helper acknowledges typing that query or clicking a verified recipient.
It discards all remaining instructions, including questions and completion claims based on the old picture.
A correction does not move the caret. After clicking Search, a new request must establish focus again
before typing. Once a query has been entered, that window stays blocked until a new picture shows
both the query and a unique exact result and the helper acknowledges clicking that row. Neither the
search text nor an open chat title can stand in for the result. Only inside the known field, local
recognition can treat a trailing l as a caret if the pixels show a separate narrow colored stroke
after a wider glyph. Compare the query width and final strokes with the independently read result.
If Vision joins the magnifier to the text, the earlier search field must locate the same icon.
Before excluding it from a wide query or reading a name with no space after the icon, check its
outline, handle, spacing and the width of the remaining text on the same picture. Do not remove a
second prefix. This cannot recover an arbitrary misreading. A result or chat title still requires
a full, exact match. Unclear focus, missing text, ambiguous results and a changed window
size can stop the task. The next plan still checks the new chat title and draft.
The helper's input receipt cannot show whether a result list has finished loading.
Only a receipt for a submission advances the list. After a voice submission, the previous picture cannot
authorize another input. The next plan must use the returned picture to check the title and the empty composer.
If the submission did not visibly change the picture, the model can report what it sees but cannot continue typing.
An ephemeral hint can identify just the next item from the final spoken list. The preview never gets
this hint. Typing alone, a name search and an unconfirmed Send cannot advance the list. A new request replaces the list. A confirmation
continues at the current item. A pause before the verb or in the count does not discard the list.
A short spoken replacement such as “改成我晚点到” must match the new wording.
After the caller replaces a list with one explicit message, the host can report pressing Send
for that text after an input receipt, a repaint and a stable title. A missing earlier receipt
stays unresolved. This does not confirm delivery. “继续” preserves
the next item without approving a pending action. Pauses inside a wait for confirmation do
not allow early input. These comparisons cannot grant permission to send.
If an utterance appears to join a message and another action, such as taking a
screenshot or sending to another person, the host pauses before planning. It asks
for the recipient and message separately. It never guesses where to cut the text.
Quoted message text is excluded only from this extra check. All other vetoes apply.
For a single, clearly dictated final message, a Send receipt ends input for that message.
The host can say it pressed Send after checking the submitted text, the recipient,
a repaint and an unchanged title in the same window. It does not claim delivery.
Commands inside the complete quoted text are part of the message. A separate task
after the closing quote does not qualify for this shortcut. A completed list also
blocks more input for those words, even if the title changed. Unclear results can
still need a read-only check. The next spoken request is evaluated separately.
For a single explicit list, the host can report the number of Send actions without
another model call. Each item needs an input receipt, a repaint and the same chat
title in the same window. The final window check still applies. This reports
button presses, never receipt by the other person. A new utterance resets this count.
The helper registers its input watch and takes the window list before capture. It checks again before dispatch.
A lost watch or unreadable list cannot grant input. Voice text keeps spaces after the command separator.
Suspicious joined commands and citation marks require a literal match in the caller’s words.

**Known limits.** Natural phrasing can hide a follow-up instruction or make a literal message sound like a command.
Text recognition can miss an icon, misread a short name or overlook a draft. The title and composer
checks assume a chat title near the top and to the right of the sidebar, and a bottom editor
with a labeled Send button. Wide windows, icon-only buttons and unusual layouts can stop a valid message.
The window list omits small panels, menus and dialogs owned by other processes. A window can change between
the last check and delivery. Test with the matching helper before distribution. Older helpers cannot verify voice
observations and the plugin will stop before sending input.

### PACKAGE_ROOT — no longer patched, but still guarded
`platform/{macos,windows,linux}/helper.ts` locate `scripts/setup-helper.mjs` via
`path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..")`. Correct in the source
tree (`src/vendor/platform/<os>/` → package root). Once bundled it depends on **where the bundle lands**:

| bundle output | 3 levels up | verdict |
|---|---|---|
| `<root>/dist/index.js` (v0.1, engine-plugin layout) | two levels *above* the repo | ✗ — needed a build-time rewrite |
| `<root>/tangu-plugins/computer-use/dist/index.js` (bundle layout) | `<root>` | ✔ — upstream's own math is right |

So the bundle move **deleted a whole vendor patch**. `scripts/build.mjs` keeps two guards instead:
① the expression must still be present in every platform helper (upstream changing it fails the build),
② after the build it resolves 3 levels up from the real output dir and asserts `scripts/setup-helper.mjs`
is there. Move the output and the build tells you.

`scripts/setup-helper.mjs` gets one path patch of its own: upstream imports
`../src/platform/macos/helper-path.mjs`; ours is `../src/vendor/platform/macos/helper-path.mjs`
(and that file is listed in package.json `files`, or the published package can't install its helper).
Since 0.5.3 the macOS installer is intentionally diverged: **never restore upstream runtime
certificate discovery/import or signing**. `build-native.mjs` creates sealed App ZIPs and checksum
manifests, `macos-bundle.mjs` verifies and atomically installs them, and onboarding uses the same
complete-app check. ZIPs keep Electron's outer `--deep` signature from rewriting the helper.
`check:installer` traps every subprocess and rejects keychain/private-key operations. Keep this
guard in both plugin and Genesis release pipelines.

Historical cause (removed in 0.5.3): `codesign --sign <local cert>` needs the private key, so it raises a
**keychain dialog** — run it anywhere nobody can click and it hangs, and killing it leaves a
`MacOS/*.cstemp` behind. The next `codesign --deep` then seals that temp file into `CodeResources`
and deletes it on the way out, so the signature fails verification **forever**
(`a sealed resource is missing or invalid`). Because TCC matches the *designated requirement*, the
app silently loses Accessibility/Screen Recording and **toggling the checkbox in System Settings can
never fix it** — the stored grant no longer matches the binary. Re-signing cleanly with the same cert
restores the original requirement and the existing grants light up again; no uninstall, no
`tccutil reset`. (2026-07-28, cost a long debugging session.)

### Native
`native/macos` (Swift), `native/windows` (Rust) and `native/linux` (Rust) retain the Forsion helper identity. **Never change the bundle id or signing identity across releases** — macOS ties
Accessibility/Screen-Recording (TCC) grants to them.

> ⚠️ v0.5.0 changed where the macOS helper installs: an existing **writable** `/Applications` install
> stays put, everything else goes to `~/Applications` (no admin needed). Users whose `/Applications`
> is not writable will be asked to re-grant TCC once, because the path moved.

**macOS helper protocol.** The current client requests protocol 28. Protocol 27 introduced DSH window observation. A picture-only look skips
the outline for live control and ordinary non-browser pixel requests. A covered browser still
gets its web refresh on ordinary observations. A semantic request with no image and no OCR
cannot trigger a capture, including for a CG-only root. An incomplete tree reports its coverage.
It cannot justify a missing element, a successful change, reusing a ref or retrying a press.
The 1.5 second tree budget includes preflight. The five-second cooldown is scoped to process
lifetime, window and requested subtree. Screenshot latency is measured separately.

The daemon selects
`MacosWireProtocol` for each request, including diagnostics. Protocol 23 clients send no
version, and protocol 24 introduced exact window-bound keys. For protocol 25, background
`typeText` bound to a screenshot window sends Unicode text at the existing caret. It
checks the target window before each scalar, rejects control characters before typing,
and reports partial delivery if the window changes mid-draft.

Protocol 26 inserts a complete draft at the focused control's caret or over its selection
using writable `AXSelectedText`. It verifies the inserted UTF-16 range when the control
exposes it. A custom editor without that attribute can receive window-bound Unicode
events in bounded chunks. The target application determines whether those
events insert text. Neither path uses the system clipboard. Key combinations remain
separate actions. Run `npm run check:helper-protocol` for negotiation and
`npm run check:background-text` on macOS for the covered chat and native field.

**Web-field `setText` (native patch, no protocol change).** `setText` on a field inside `AXWebArea` types
with key events. With pid delivery macOS hands them to whichever window of the app holds keyboard focus,
so a second window of the same app (e.g. its chat window) used to receive the text. The helper now sets
`AXFocused` first, then waits up to ~120 ms until the field (or a descendant) holds focus and, for pid, the
observed window is the app's `AXFocusedWindow`. Otherwise it throws `foreground_required` with a message
starting `Nothing was typed. Keyboard input for this web field` (`WEB_FIELD_NOT_TYPED` in
`src/foregroundNote.ts` turns it into a concrete `ensure_app` + `foregroundRoot` hint). The same check runs
immediately before every key event (Cmd+A, Delete, each chunk, the hid atomic text) in both pid and hid
delivery. pid text goes out as window-bound Unicode chunks; a stop after the first chunk is
`partial_text_input` ("Part of the text was entered…"), which the draft guard does not roll back. The
selection must read back from `AXSelectedTextRange` as the whole value (polled after the AX range write,
then after a window-bound Cmd+A), else the call is refused before input; an empty field skips selection.
An unreadable `AXValue` is unknown: the length falls back to `AXNumberOfCharacters` or the call is refused,
and an unreadable readback after input reports `unknown`. `setText ""` deletes the selection instead of
posting an empty Unicode event (which typed "a"), and a field that already holds the requested value gets
no input. Residual: the AX focus read and the event post are not atomic, so a page that moves focus within
the window between them is not caught.

Keep `native/macos/wire_protocol.swift` and `HELPER_PROTOCOL_VERSION` in
`src/vendor/platform/macos/helper.ts` in sync when native behavior changes.
`ensureProtocol()` checks the running daemon, repairs the installed bundle when the
negotiated version differs, then restarts and verifies it before granting readiness.
Clients using an external test socket report a mismatch without touching the installed bundle.

**Tangu native additions to preserve**
- `native/macos/agent_highlight.swift` + `agent_highlight_tests.swift` — the glowing edge around the
  window being controlled. Listed in `helperSourcePaths` (setup-helper.mjs) and `macosSourcePaths`
  (build-native.mjs); forget either and the helper compiles without it.
- `native/macos/agent_overlay_model.swift`, `agent_overlay_paint.swift`, `agent_overlay_turn.swift` (protocol 20) —
  the overlay as pure data: palette (fill + contrast edge by WCAG luminance), time-parameterised flight
  (`CursorFlight`: position is a function of time, so the arrival time is known without any render tick; the
  route is a straight line and the arrow keeps its resting angle. Upstream's Dubins planner is deleted: it only
  lets the arrow travel the way it points, so every hop not toward the resting up-left heading turned around
  twice, a full loop for a 54 pt neighbour key),
  click rings / drag trail / scroll arrows / field outline, and the per-run turn state machine
  (`OverlayTurnModel`: acting → thinking 0.3 s after the last action → end via `overlayTurn` or a 45 s idle
  timeout → 1.0 s → 0.4 s fade → nothing left running). Drawing is a pure `(scene, palette, time) → CGContext`
  function shared by the on-screen Canvas and `npm run check:cursor`, which renders PNGs offline (no helper,
  no TCC) and asserts pixel colours. Listed in `macosSourcePaths` (build-native.mjs); `check:cursor` fails if
  one is missing. `agent_cursor.swift` / `agent_cursor_motion.swift` are upstream files rewritten around this:
  the tick-driven spring is gone, idle hide fades out, and `agent_cursor_tests.swift` (never run before) now
  runs under `check:cursor`.
- The macOS border and cursor windows disable AppKit's own window animation. A window-server
  scale during show or hide moves a mark away from its target even when its local drawing is correct.
  Keep the content fades. Discard old cues on target, popup, run or display changes. Live clicks place
  the tip and ring together. Preview positions use the window frame at action time and disappear on resize.
  In the isolated desktop harness run `PI_COMPUTER_USE_HELPER_APP_PATH=/path/to/test.app npm run check:window-alignment`
  with an already authorized test helper. It uses a private socket, inactive fixture windows below normal
  windows and process-directed mouse events. It checks the window-server bounds as well as received clicks.
- `native/macos/live_stream.swift` — `LiveWindowStream`, a **persistent `SCStream`** for the controlled
  window plus a window-sized one-shot (`captureOnce`). Same two source lists as the highlight.
  Two things it exists to fix, both measured, both easy to undo by accident:
  ① `SCScreenshotManager.captureImage` renegotiates a capture session per frame — fine for one
  screenshot, a 1fps slideshow for a live view. The stream keeps the latest frame; a fetch is ~12ms.
  ② upstream's `captureWindow` sets **no** `config.width/height`, so ScreenCaptureKit renders at
  *display* size with the window pinned top-left and the rest blank — a 230×408 Calculator comes back
  as 1920×1080 mostly white. That whitespace is baked into the JPEG; no amount of CSS fixes it.
  Anything serving the live view must set width/height. `captureWindow` itself is left alone because
  `look` depends on its coordinate space.
- `bridge.swift` **pid-posted pointer events carry the window** (protocol 17). Upstream posts them with
  `CGEventPostToPid` and nothing else; they reach the app's event queue, but `NSEvent.window` is nil and
  AppKit drops them — key window or not (macOS 27, measured with a local event monitor in
  `scripts/vision-fixture/cover.swift --trace`). AppKit reads the window number from CGEvent field **51**
  (what `NSEvent.mouseEvent(…windowNumber:…).cgEvent` writes; the public fields 91 / 92 are ignored) and
  the location from the record's **window location**, which only the exported-but-undeclared
  `CGEventSetWindowLocation` writes (setting `location` resets it to (-1,-1), so set it last-but-one).
  For coordinate input, the look record keeps the same-process popups actually drawn in the picture.
  `pictureRecipient()` in `capture_overlays.swift` checks which window owns that point and its bounds
  again before delivery and before each click. If a popup appeared, moved or closed there, stop and
  request another observation. A partial multi-click stays uncertain and must never be replayed.
  A popup click must not invoke an accessibility action on the window underneath it.
  After a coordinate click or a non-zero
  scroll posted that way, `act()` compares screenshots of the target window (`changedPixels()`, up to 1 s)
  and reports `worked` / `didnt` with `evidence.pixelsChanged`: two shots 150 ms apart before posting mark the
  cells that were already changing (playback progress, animation) and those are not counted; a change in the
  app's on-screen window list counts as landed (`Int.max`); a click next to cells that were already changing
  cannot be judged (`-2`, stays `unknown`, never replayed); a capture slower than 1 s skips the verdict.
  Ceilings (10-17 Codex review): a landed click whose only feedback is outside the window or later than 1 s
  is judged `didnt` and replayed once in the foreground; a ~1 Hz ticker outside the masked cells can make an
  ignored click look landed. Drags still go without a window number (not
  measured). Measured with the target covered by another app's active window: self-drawn AppKit views,
  TextEdit, Electron and Chrome take clicks / scrolls without activating, raising or moving the real cursor;
  Chromium swallows the first click into a non-key window (it only makes the window key); a CEF app
  (NetEase Cloud Music) ignored everything.
- `bridge.swift` `act()`: **coordinate clicks try an AX hit-test first** (`backgroundPressAtPoint`).
  Upstream sends coordinate clicks straight to HID/foreground (`needsForeground` in `actions.ts`)
  because `CGEventPostToPid` is dropped by non-key windows — so "look at the screenshot and click"
  always stole the foreground. Hit-testing **against the target app element** (never systemWide: the
  occluding window would answer) and pressing via AX keeps it in the background. Guarded to
  left-button single clicks, non-web, non-text, and the hit must be inside the target window's subtree.
  `npm run check:blindclick` proves all of it on a real machine.
- `bridge.swift`: `noteControlledWindow()` called at the top of `act()`, a matching write inside
  `storeLookRecord()`, and the `liveView` command (case + method). The highlight reuses the existing
  `cursorOverlay` request flag — no new config key, so `platform/macos/backend.ts` is untouched.
- `agent_cursor.swift` (vendor file, small patch): the overlay window spans **every** display and is
  re-framed on each `animate()`, and the global CG point is converted to overlay-local coordinates via
  `OverlayGeometry.canvasPoint`. Upstream sizes it to `NSScreen.main?.frame` only, so a click on a
  secondary display draws the cursor outside the window — invisible, which reads exactly like "the
  assistive cursor never appears". The geometry lives in `agent_highlight.swift` (our file) so
  `npm run check:highlight` can pin it; single-display setups are an exact identity, unchanged.
  ⚠️ "Primary" means the screen whose frame origin is `(0,0)` — not `NSScreen.main` (that follows the
  key window) and not necessarily `screens.first`.
- `bridge.swift` `postMouseClick()`: save/restore the **physical cursor** around HID clicks. A
  `.cghidEventTap` post drags the user's real pointer to the target and leaves it there; having the
  foreground taken is bad enough without also losing your mouse. Guarded — it only warps back when the
  pointer is still where we put it (so it never fights a user who grabbed the mouse mid-click), and
  `CGAssociateMouseAndMouseCursorPosition(1)` after the warp or the pointer appears stuck. The
  background (pid) path needs none of this: it never moves the system pointer, it draws `AgentCursor`.

- **Overlay z-order and window bounds — two bugs that made both overlays invisible (0.4.0).** Replay
  these after any sync; both are one-liners and both fail *silently*.
  ① `cgWindowBounds()` must use `CGWindowListCopyWindowInfo([.optionIncludingWindow], id)`.
  **Never** `CGWindowListCreateDescriptionFromArray` — it returns an **empty array** for windows owned
  by another process (measured on the same window id: 0 vs 1 entries). `AgentHighlight.show()` bails on
  a nil rect, so the glowing edge had never rendered once since it was written.
  ② Both overlays are pinned **just above** the window the input lands on (`pinOverlay` in
  `agent_highlight.swift`): same `window.level` as that window, then
  `window.order(.above, relativeTo: <foreign window number>)`. Cross-process relative ordering works only
  **within one level** — 0.4.0 judged it a no-op because the overlays were already on `.floating`
  (measured on macOS 27, 10-17: at the same level the overlay sits between a covering window and the
  target). The helper is `.accessory` and never activates, so activating the controlled app pushes it
  above the overlay: the glow re-pins on every follow tick (125ms), the cursor on every action. Until
  0.7.2-jev.6 both overlays sat above everything (`.floating`, `popUpMenu+1`) and drew over the user's
  foreground app during background work (user report 10-17). The cursor keeps `popUpMenu+1` only when it
  has no anchor window.
  `npm run check:overlay` samples the on-screen window stack at 100ms and asserts both overlays are
  present **and above the controlled window**, then puts a covering window in front and asserts both sit
  **between** it and the target. Geometry unit tests cannot see either bug: "the rect is
  correct", "the window exists" and "the user can see it" are three different claims.

- **Never spawn `Contents/MacOS/bridge` directly** — launch the daemon with
  `open -n -g <APP> --args serve --socket <path>` (what `launchDaemon()` does). TCC attributes grants to
  the *responsible process*, so a direct spawn inherits the caller's identity and `diagnostics` reports
  "no Accessibility permission". It looks exactly like lost grants and is not.

- **Windows helper links the MSVC runtime statically (0.5.8)** — `scripts/build-native.mjs` (Windows branch)
  appends `-C target-feature=+crt-static` to `RUSTFLAGS` before running cargo. Upstream links it dynamically,
  so `windows-bridge.exe` imports `VCRUNTIME140.dll`, which Windows does not ship (it comes with the VC++
  Redistributable): on a clean machine the helper never starts. Not a `.cargo/config.toml` in the crate —
  cargo reads config from the cwd, and `build-native.mjs` runs cargo from the caller's cwd with
  `--manifest-path`; an inherited `RUSTFLAGS` would override config rustflags anyway. `scripts/verify-package.mjs`
  fails the release if the helper's bytes name any VC++ runtime DLL, so losing this patch in a sync cannot ship.
  Side effect: a set `RUSTFLAGS` makes cargo ignore config-level rustflags, so a cross-build (`--target`) that
  needs extra flags passes them in `RUSTFLAGS`. Not applied to `setup-helper.mjs`'s own `cargo build`, which runs
  when the prebuilt exe is missing (`--runtime`, which the runtime always passes, `--allow-build`, or
  `PI_COMPUTER_USE_ALLOW_BUILD=1`): that binary only runs on the machine that built it, which has MSVC and its runtime.

### Onboarding — the helper installs itself (0.4.0)
Since 0.5.2, a successful in-place macOS upgrade also awaits `macosHelper.restart()`. Replacing a
binary does not replace a running process image, and matching protocol/path checks alone cannot
detect that case. Keep installer and restart failures in the shared failure handler. Ship changed
native bits under a new bundle version: Genesis deliberately skips same-version installed bundles.
`check:helper-refresh` verifies this boundary; `check:helper-signal` probes the selected packaged
executable on an isolated socket rather than trusting source code or protocol numbers.

`ensureInstalled()` already shells out to `scripts/setup-helper.mjs` (re-entering Electron/Bun via
`ELECTRON_RUN_AS_NODE`), so a **first** install needs no terminal. Two things break that, and both were
ours:
- Any "helper not installed → return instructions" early-return in `src/tools.ts` **defeats it**. Don't
  add one back.
- `ensureInstalled()` returns as soon as the executable *exists* and never notices a **stale** binary, so
  plugin updates used to dead-end at a protocol-mismatch error telling the user to open a terminal.
  `src/onboarding.ts` `helperNeedsUpdate()` compares the bundle's `prebuilt/macos/<arch>/bridge` against
  the installed executable by hash (memoised per process) and reinstalls when they differ. This is why
  the bundle must keep shipping the prebuilt binary — `npm run check:helper-path` asserts it does.

Permissions deliberately still require the user: granting Accessibility/Screen Recording is a system
security setting. `guideMissingPermissions()` pre-registers the app in the Privacy panes and opens the
right pane (once per kind per process, or a retrying agent spams System Settings).

### Same-app window pairing
Discovery prefers an exact WindowServer ID and can still use title and geometry to list
unmatched windows. Two overlapping windows may have the same title and frame. Protocol 28
requires an exact owner for a background control action. The helper checks the control's AX
window number or its ancestry under a verified window. If the ID cannot be established, a
reference is refused. A coordinate hit that cannot be verified as an AX button can still
use the independently verified window-local pointer route. The helper rechecks the button's
frame immediately before a coordinate-based AX press. Older protocols retain their behavior.

### Bundle layout
```
manifest.json  main.js  check.mjs  skills/computer-use/     ← Forsion 桌面侧(视图 + 配套技能)
tangu-plugins/computer-use/{tangu-plugin.json,dist/}        ← 引擎侧插件(12 工具:上游 11 + 自研 ensure_app)
src/  native/  scripts/  prebuilt/                          ← 源码与原生 helper(位置不变)
```
`bundles.ts` finds the engine plugin at `<bundle>/tangu-plugins/<pid>/tangu-plugin.json` and skills at
`<bundle>/skills/<slug>/SKILL.md`.

**Bundled into Forsion Desktop (0.5.0+).** The desktop depends on this repo as a vendored tarball
(`Forsion-Genesis/desktop/vendor/tangu-computer-use.tgz`, refreshed by `npm run vendor:cu` there = `npm pack` of this repo
after `npm run build` + `build:native --arch all`). electron-builder copies it to `resources/bundled-plugins/tangu-computer-use`
and `desktop/electron/builtinPlugins.ts` seeds it into `<home>/plugins/tangu-computer-use/` at startup (replace only when the
shipped version is newer; never downgrade a user-installed copy). The plugin therefore shows up as 「内置」 with no uninstall
button; `install.sh dev|prod` stays as the developer loop for iterating on the bundle alone. There is **no root `tangu-plugin.json` any more** — a stale
`tangu install --link` symlink from v0.1 now points at a directory without one.

## Additional native regression checks

- Computer History recorder (protocol 13, 0.6.0): `native/macos/activity_recorder.swift` + `activity_recorder_tests.swift` (`check:recorder-logic`), listed in `macosSourcePaths` before `bridge.swift`. Three `bridge.swift` hooks to replay after a resync: `processClient` hands a `recordSubscribe` line to `subscribeRecorder()` and, once subscribed, only waits for EOF and then calls `ActivityRecorder.shared.unsubscribe`; `handleRequest` wraps `act` / `actBatch` / `focusWindow` / `restoreUserFocus` in `agentEnter()` / `agentLeave()` (events become `origin:"agent"`) and rejects `recordSubscribe` on stdin; `diagnostics` reports `recorderSubscribers`. `grep -n "ActivityRecorder" native/macos/bridge.swift` must find them. The recorder never calls `ensureEnhancedAccessibility`.
- Computer History recorder, **Windows** (recordSubscribe contract 13): `native/windows/bridge-rs/src/recorder.rs` (pipe server, hook thread, UIA thread — `#[cfg(windows)]`), `recorder_logic.rs` (platform-neutral, tests in `tests/recorder_logic_tests.rs`, run anywhere with `cargo test`) and `agent_marker.rs`. Replay after a resync: `lib.rs` declares the three modules; `main.rs` branches to `recorder-protocol` / `serve --pipe` **before** `window::start_root_event_journal()` (serve mode must not start the journal or the stdio loop) and wraps `act` / `actBatch` / `focusWindow` / `openBrowserLocation` in `agent_marker::enter()` (a session-local named mutex, held 750ms past the command; the serve process probes it to mark `origin:"agent"` — actor and recorder are different processes on Windows). `Cargo.toml` adds the `implement` feature + a direct `windows-core` dependency (the `#[implement]` macro expands to `windows_core::…`) and the Security / Pipes / IO / RemoteDesktop / StationsAndDesktops / LibraryLoader / Storage features. `grep -n "agent_marker\|serve_recorder" native/windows/bridge-rs/src/main.rs` must find them. The **stdio** protocol number (`protocol::PROTOCOL_VERSION`, vendor TS checks it with `!==`) is untouched; `RECORDER_PROTOCOL` is a separate constant. Desktop runs serve from its own hashed copy of the exe (never the `~/.pi/...` path setup-helper overwrites). Real-machine check: `.github/workflows/windows-recorder-probe.yml` (push `ci/windows-recorder*`) runs `scripts/probe-recorder-windows.mjs`.
- App side panel (protocol 14, 0.6.2): three read-only commands in `bridge.swift` under `MARK: - Tangu:App 侧边拼接` — `dockCandidates` (on-screen layer-0 windows of `.regular` apps, front to back), `dockProbe` (one window's live CGWindowList bounds + `frontPid`, no AX, polled ~60Hz by the desktop) and `selection` (focused element's selected text, walking up to the AXWebArea and falling back to `AXSelectedTextMarkerRange`; else selected rows/children; secure fields — and secure descendants of selected rows — never read; with `windowId` it reads only when that window is the focused one). Plus `setWindowFrame` now treats `width`/`height` as optional (move without resize). Dispatch cases sit next to `getMousePosition`.
- `bridge.swift` `requireFrontmostForKeys()`: HID keyboard posting (`postKeyPress` / `postUnicodeText` /
  `postAtomicUnicodeText`, and again before every key in `postKey` / the unicode loop) waits up to 0.5 s for
  the target pid to be frontmost and otherwise throws `foreground_unavailable` without posting. Upstream activates and posts regardless; when macOS refuses the
  activation the keys land in whatever app is in front (happened in a 10-17 live run). Keep it after a resync.
- `bridge.swift` `requireUncovered()`: a HID coordinate input (no AX element, so `preflight()` passes it)
  checks the window list for who owns the topmost window at the point (`topWindowPid()` in
  `capture_overlays.swift`; the helper's own overlays and layers ≥ 24 are skipped). Not the target → try to
  bring it forward twice, then `occluded_target` without posting. Upstream clicks whatever is on top. HID
  coordinate clicks also skip the `backgroundPressAtPoint` shortcut: the real click is what activates the app.
- Background pointer input (protocol 17): pid-posted clicks / scrolls carry the window number and window-local location, and `act()` judges them by screenshot — see the `bridge.swift` bullets above. `grep -n "CGEventSetWindowLocation\|pointerWindowId\|pixelsChangedAfterInput" native/macos/*.swift` must find all three after a resync.
- Pair gestures and window image (protocol 16, 0.7.1): `HotkeyMonitor` runs one `ModPairMachine` per `ModPairFamily` (⌘ / ⇧ / ⌥: flag, device bits, key codes) and each subscriber names one gesture; `bridge.swift` gains `windowImage` (preflight `CGPreflightScreenCaptureAccess` first, then `captureWindow` + `downscaledImage` + `jpegData`, no AX). Windows: `hotkey_logic.rs` / `hotkey.rs` gain the Shift and Alt families the same way; no Windows protocol number changes. `grep -n "windowImage" native/macos/bridge.swift` must find the case and the function after a resync.
- Global gesture subscription (`hotkeySubscribe`, protocol 15, 0.7.0): `native/macos/hotkey_monitor.swift` + `hotkey_monitor_tests.swift` (`check:hotkey-logic`), listed in `macosSourcePaths` after `activity_recorder.swift` — it reuses that file's `RecorderSubscriber` write queue, `recorderPeerIsSameUser`, `recorderTitle` and `recorderSecureInputActive`, and never references `Bridge`. Three `bridge.swift` hooks to replay after a resync: `processClient` tries `subscribeHotkey()` right after `subscribeRecorder()` and on EOF also calls `HotkeyMonitor.shared.unsubscribe`; `handleRequest` rejects `hotkeySubscribe` on stdin with `unsupported`; `diagnostics` reports `hotkeySubscribers`. `grep -n "HotkeyMonitor" native/macos/bridge.swift` must find them. **Windows**: `native/windows/bridge-rs/src/hotkey.rs` (`#[cfg(windows)]`: its own `WH_KEYBOARD_LL` hook thread and a dispatcher thread, alive only while there are gesture subscribers) and `hotkey_logic.rs` (platform-neutral, tests in `tests/hotkey_logic_tests.rs`, run anywhere with `cargo test`). Replay after a resync: `lib.rs` declares both modules; in `recorder.rs`, `serve_client` branches on `hotkeySubscribe`, `idle_watchdog` also requires `hotkey::subscriber_count() == 0`, serve-mode `diagnostics` reports `hotkeySubscribers`, and `now_ms`, `Outbox::send`, `window_text`, `window_pid`, `window_app`, `process_path` and `file_description` are `pub(crate)`. `grep -n "hotkey" native/windows/bridge-rs/src/recorder.rs` must find them. Neither Windows number changes (`protocol::PROTOCOL_VERSION` 4, `RECORDER_PROTOCOL` 13): the command is additive there and an older exe answers `unknown_command`. Real-machine check: `scripts/probe-hotkey-windows.mjs`, run by `.github/workflows/windows-recorder-probe.yml` before the recorder probe.
- Tangu’s native actuator runs with background-only input for windows outside the current Space. Native pixels results also identify their root when the host cannot deliver the image.
- Outdated observations (macOS): `native/macos/window_touches.swift` + `window_touches_tests.swift` (`check:window-touches`), listed in `macosSourcePaths` before `bridge.swift`. The helper notes when a window it has observed is used by the user, another program or another run, through one `NSEvent` global monitor that exists only while observations are in use. `act()` calls `requireCurrentView()` at the start and again before each way of sending input. It refuses coordinates, keys and drags when that time is later than the observation the action names, and refuses pointer coordinates when the window frame changed. A control named by `ref` still goes out if its role, identifier and label are unchanged and unique in the window. The refusal is a step with `inputDispatch: "none"` and code `user_active`, so the adapter observes the window again in the same call and counts it as a pause. Keep `recordedAct()`, the `observedAt` field and the `willScroll` call before a HID scroll after a resync. Real machine: `check:window-touched`. Not covered: input that another process posts straight to the target process, content that changes by itself, and a sheet used by the user.
- Outdated observations (Windows): `native/windows/bridge-rs/src/touches.rs` keeps the time at which each window last got mouse or key input that this helper did not send, through `WH_MOUSE_LL` / `WH_KEYBOARD_LL` hooks installed by the first `look` and removed after 30 minutes without one. `input.rs` marks everything it sends with `OWN_INPUT`. In `main.rs`, `check_untouched()` refuses coordinates, keys, drags and scrolls when that time is later than the observation (`LookRecord.looked_at`): a step with `inputDispatch: "none"` and code `user_active`, which the adapter counts as a pause and `bridge.ts` must not retry in the foreground, and `check_same_control()` still lets a `ref` through if the control's name and value are unchanged and no other control of that look has the same role, name and id. Desktop check: `check:window-touched:windows`, run by `windows-checks.yml`. Not covered: content that changes by itself, input into elevated windows, and another run that uses the same helper process.
- Mini Panel foreground activity: `native/macos/foreground_activity.swift` emits a bounded, data-only lease beside the daemon socket. Hooked into actual HID/focus delivery and recursive input scopes, not the requested delivery policy. `restoreUserFocus` publishes a one-second lease before it puts an app the user was not in on top (`tookForeground`; one second because activation is asynchronous and Desktop only acts on a lease it reads after its own window lost focus): that is the adapter bringing a covered page forward, which took the screen with no HID input and so left Desktop without its conversation panel and without the hand-back when the run ended. Only the adapter sends that command; Desktop's own window switching uses `focusWindow`, which stays silent. Included in both native-build and source-install inputs. No change to upstream tool schemas or input behavior.

Pixel-only native feedback stays uncertain until a semantic postcondition or observed value confirms it. Coordinate input on a managed page requires its visual state. Explicit browser navigation uses the host browser URL policy (older engines use the bundled public-URL validator and the existing private URL environment opt-in).

Screenshot-only Computer Use uses `launch_browser(mode: "pixels")` for an isolated browser or `observe_ui(mode: "pixels")` for a desktop window. Browser capture uses Page screenshots and viewport metrics, without enabling Runtime or Accessibility on a fresh pixel-mode tab. Pixel states permit one image-grounded action at a time and return a new image. The native helper can still use window and accessibility APIs for routing background input. The agent receives the screenshot and execution status without the helper's semantic outline or OCR. Native pixel-mode actions briefly sample the target again to catch the end of transitions without repeating input.

The browser pixel path in `vendor/{contract,bridge,cdp}.ts` supports state-bound, high-density viewport regions. Only the region geometry is saved with its observation. A focused action maps local image coordinates to the original viewport.

With compact_browser_controls enabled, each delivered browser screenshot has a short handle in the bounded observation store. The adapter checks the owning session and binds focus or a click to the original image. Navigation, viewport changes and intervening write operations invalidate the mapping. Applications can repaint without changing the viewport.

The separate browser_panel_zoom option enables compact controls with nine overlapping viewport regions. They use the same CDP clip path and checked coordinate mapping as point focus, with the output capped at 1600 pixels on the longest edge. A sibling region refers to the original viewport. Panel mode also accepts a screenshot-bound hover. It uses the CDP pointer-move action, gives the page 650 ms to paint a hover label, and returns a full screenshot. The approximate pointer position is reported only while the viewport stamp matches. The caller confirms the control in the new frame. A point inspection at maximum zoom recaptures the same clip, checks its viewport and pixel dimensions, and issues a fresh handle for a separate click.

macOS inactive Spaces use targeted ScreenCaptureKit window discovery and capture. The native input path checks whether the window is on screen before allowing foreground delivery. Protocol 21 also tags foreground leases with their run, target process and acquisition identifier.
