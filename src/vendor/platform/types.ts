import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LookResponse } from "../outline.ts";
import type { PermissionStatus } from "../permissions.ts";

export type PlatformName = "macos" | "windows" | "linux";
export type NativeInputDelivery = "hid" | "pid";
export type ActOutcome = "worked" | "didnt" | "unknown";
/**
 * Best-effort presentation hint for a root. The seam guarantees only the
 * `window` vs transient distinction; specific transient kinds are display hints
 * and must never drive behavior in shared code. Platforms that need precise
 * distinctions internally should use native signals.
 */
export type PlatformRootKind = "window" | "menu" | "sheet" | "popover" | "dialog";

export interface PlatformDiagnostics {
	protocolVersion: number;
	architectureVersion?: number;
	invariants?: string[];
	pid: number;
	parentPid?: number;
	parentAppName?: string;
	parentBundleId?: string;
	parentPath?: string;
	executablePath?: string;
	os?: string;
	arch?: string;
	accessibility?: boolean;
	screenRecording?: boolean;
}

export interface PlatformReadyState {
	permissionStatus?: PermissionStatus;
	lastPermissionCheckAt: number;
	helperDiagnostics?: PlatformDiagnostics;
}

export interface PlatformRootQuery {
	pid?: number;
	title?: string;
	includeAppNames?: boolean;
}

export interface PlatformApp {
	appName: string;
	appNames?: string[];
	bundleId?: string;
	pid: number;
	isFrontmost?: boolean;
}

export interface FramePoints {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface PlatformRoot {
	kind: PlatformRootKind;
	rootRef?: string;
	windowRef?: string;
	windowId?: number;
	pid?: number;
	appName?: string;
	bundleId?: string;
	title: string;
	role?: string;
	subrole?: string;
	zOrder: number;
	framePoints: FramePoints;
	scaleFactor: number;
	isOnscreen: boolean;
	isFocused: boolean;
	isMinimized: boolean;
	/** Best-effort; platforms without a main-window concept may mirror `isFocused`. */
	isMain: boolean;
	/** Platform-reported modality fact, including platform-specific modal/dialog/sheet signals. */
	isModal: boolean;
	metadata?: Record<string, unknown>;
}

export interface PlatformFrontmostResult {
	appName: string;
	bundleId?: string;
	pid: number;
	windowTitle?: string;
	windowId?: number;
	rootRef?: string;
}

export interface PlatformFocusWindowResult {
	focused: boolean;
	alreadyFocused?: boolean;
	reason?: string;
}

export interface HelperActPerformed {
	inputDispatch?: "none" | "unknown";
	/** The macOS executor that dispatched this step. Never a receipt from the application. */
	inputProvider?: "deepseek-harness";
	verification?: string;
	semanticAction?: "edit_selection";
	grounding?: "description" | "coordinates" | "keyboard-events";
	/** `ax` means the platform accessibility API (AX on macOS, UIA on Windows). */
	delivery?: "ax" | NativeInputDelivery;
	refound?: boolean;
	/** Free-form diagnostic naming the platform's delta mechanism. */
	deltaSource?: string;
	selectionGrounding?: "ax" | "keyboard";
	textMethod?: "ax-selected-text" | "window-unicode";
	transaction?: boolean;
	actionCount?: number;
	activated?: boolean;
	raised?: boolean;
	focused?: boolean;
	/** Diagnostic only: helper time for this request, and how much of it went to listing every window on screen. */
	helperTimings?: { totalMs: number; windowLists: number; windowListMs: number };
}

export interface PlatformRootDelta {
	windowId?: number;
	change: "appeared" | "closed" | "focused";
	kind: string;
	ref?: string;
	title?: string;
	pid: number;
	isModal?: boolean;
	metadata?: Record<string, unknown>;
}

export interface HelperActResult {
	outcome: ActOutcome;
	performed?: HelperActPerformed;
	evidence?: Record<string, unknown>;
	error?: { code?: string; message?: string; whatIsThere?: unknown };
	rootDelta?: PlatformRootDelta[];
	steps?: HelperActResult[];
	stoppedAt?: number;
}

export interface PlatformTarget {
	windowRef?: string;
	pid?: number;
	windowId?: number;
	rootRef?: string;
}

export interface PlatformObserveRequest {
	target: PlatformTarget;
	/** Transient screenshot for visual polling. Never retain its lookId or change the displayed control target. */
	sampleOnly?: boolean;
	/** Keep Agent Desk on its current window when materializing a visual wait's final actionable frame. */
	preserveLiveTarget?: boolean;
	voiceSession?: boolean;
	/** Existing immutable look whose untouched refs/coordinate geometry survive a scoped refresh. */
	baseLookId?: string;
	readText: "auto" | "always" | "never";
	scopeRef?: string;
	maxDimension?: number;
	includeImage?: boolean;
	/** macOS: keep the actionable screenshot and its grid, skipping accessibility and OCR. */
	screenshotOnly?: boolean;
	/** macOS: the caller works from the picture. A window whose tree takes longer than this comes back as its root alone, marked truncated. */
	outlineMs?: number;
	/** macOS: false reads a web window without asking the page first (see WebFlush). Leave unset otherwise. */
	flushWeb?: false;
}

export type PlatformActTarget = { ref: string } | { x: number; y: number } | { focus: PlatformPoint };
type PlatformDeliveryPolicy = "ax_only" | "background" | "default" | "foreground";
type PlatformMouseButton = "left" | "right" | "middle";
type PlatformActDeliveryParam = { delivery?: NativeInputDelivery };
export type PlatformPoint = { x: number; y: number };

export interface PlatformActRequestBase {
	/** macOS compares the cached look with the window the client observed. */
	expectedWindowId?: number;
	/** A standalone text insertion may compare its observed window before using its caret. */
	verifyTextScreenshot?: boolean;
	windowsAddress?: boolean;
	/** Only send the recovered physical click if this exact window still holds the focus and point. */
	recoveredWindow?: number;
	lookId: string;
	pid?: number;
	target: PlatformActTarget;
	policy: PlatformDeliveryPolicy;
	/** Tangu (macOS helper protocol 20): on-screen overlay colour. Defaults to soft blue #2c5f9e; `edge` defaults by the fill's WCAG relative luminance (< 0.28 → #ffffff, else #1c1b1f). */
	overlayStyle?: PlatformOverlayStyle;
	/** Tangu (protocol 20): the host's reduce-motion setting. The helper also reads the system setting; either one reduces motion. */
	reduceMotion?: boolean;
	/** Tangu (protocol 20): the engine run this action belongs to (`tcx.runId`). Starts / continues the overlay turn. */
	runId?: string;
	/** Tangu (protocol 20): default true. false = deliver immediately without waiting for the cursor to arrive. */
	clickAfterArrival?: boolean;
	/** Forsion, macOS: return right after the input. The caller compares pictures itself. An older helper ignores it. */
	livePace?: boolean;
}

/** Tangu (protocol 20): `#rrggbb` colours for the macOS overlay (cursor, click rings, edge glow). */
export interface PlatformOverlayStyle {
	fill: string;
	edge?: string;
}

/** Tangu (protocol 20): helper command that ends an overlay turn. Ignored when `runId` does not match the current turn. */
export interface HelperOverlayTurnRequest {
	phase: "end";
	runId?: string;
}

export type PlatformActRequest = PlatformActRequestBase & (
	| { action: "press" | "click"; params: { button?: PlatformMouseButton; clickCount?: number } & PlatformActDeliveryParam }
	| { action: "setText"; params: { text: string } & PlatformActDeliveryParam }
	| { action: "typeText"; params: { text: string } & PlatformActDeliveryParam }
	| { action: "keypress"; params: { keys: string[] } & PlatformActDeliveryParam }
	| { action: "scroll"; params: { scrollX: number; scrollY: number } & PlatformActDeliveryParam }
	| { action: "drag"; params: { path: PlatformPoint[] } & PlatformActDeliveryParam }
	| { action: "moveMouse"; params: PlatformActDeliveryParam }
);

export interface PlatformReadTextRequest {
	/** Observation that owns the element ref. Native backends must not resolve across observations. */
	lookId: string;
	elementRef: string;
	offset: number;
	limit: number;
}

export interface PlatformReadTextResponse {
	text: string;
	offset: number;
	limit: number;
	totalChars: number;
	hasMore: boolean;
}

export interface PlatformWaitForRequest extends PlatformTarget {
	lookId?: string;
	text?: string;
	role?: string;
	value?: string;
	scopeRef?: string;
	scopeExact?: boolean;
	gone: boolean;
	timeoutMs: number;
	/** macOS: false waits without asking the page before each read (see WebFlush). Leave unset otherwise. */
	flushWeb?: false;
}

export interface PlatformWaitForResponse {
	found: boolean;
	gone?: boolean;
	timedOut?: boolean;
	nodeCount?: number;
}

export interface ComputerUsePlatformBackend {
	name: PlatformName;
	/** Release process-local resources when the Pi session is torn down. */
	shutdown?(): void | Promise<void>;
	ensureReady(ctx: ExtensionContext, state: PlatformReadyState, signal?: AbortSignal): Promise<PlatformReadyState>;
	listApps(signal?: AbortSignal): Promise<PlatformApp[]>;
	listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]>;
	getFrontmost(signal?: AbortSignal, requireExactWindow?: boolean): Promise<PlatformFrontmostResult>;
	focusWindow(target: PlatformTarget, signal?: AbortSignal): Promise<PlatformFocusWindowResult>;
	/** Forsion patch, see UPSTREAM.md. Activates the app and raises this window; false if the app could not be activated. focusWindow alone leaves a covered page hidden. */
	activateWindow?(target: { pid: number; windowId: number; windowRef?: string; recoverBackgroundClick?: boolean }, signal?: AbortSignal): Promise<boolean>;
	observe(request: PlatformObserveRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<LookResponse>;
	act(request: PlatformActRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult>;
	/** Execute one-resource actions with one root baseline and one final settle. */
	actBatch?(requests: PlatformActRequest[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult>;
	readText(args: PlatformReadTextRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformReadTextResponse>;
	waitFor(args: PlatformWaitForRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformWaitForResponse>;
	isBrowserApp(appName: string, bundleId?: string): boolean;
	isChromeFamilyApp(appName: string, bundleId?: string): boolean;
	openBrowserLocation(target: { appName: string; bundleId?: string }, url: string, signal?: AbortSignal): Promise<boolean>;
}
