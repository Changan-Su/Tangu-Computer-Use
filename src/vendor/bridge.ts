import { actReason, beginActDispatch, expectActSteps, finishActStep, finishNativeStep } from "../actOutcome.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { clickReceipt, frameFingerprint, guardDraftSubmission, guardNativeRecovery, guardVoiceClick, noteMissingFocus, hasLiveDraft, hasUnconfirmedSubmitAt, noteTextShown, isPausedForUser, forgetClick, recoveryExhausted, rememberClick, sameClick } from "../backgroundRecovery.ts";
import { currentOverlayRunId, reportLaunchForeground } from "../overlayState.ts";
import { windowsAppName, windowsSearchNames } from "../windowsApp.ts";
import { matchingRunningApps } from "../macRunningNames.ts";
import { browserConversation, browserOwner, launchManagedBrowser, closeManagedBrowsers } from "../managedBrowser.ts";
import { randomUUID } from "node:crypto";
import { inspectMissedLink } from "../clickInspection.ts";
import { compactChangeDetail, decodeScreenshot } from "../pixelInspection.ts";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canRetryInForeground, followsFocus, isBackgroundPointer, keysFollow, needsFrontmostProbe, backgroundPointerOutcome, outcomeAfterCheck, outcomeAfterObservedValues, prepareAction, validateKeyboardTarget, targetIsFrontmost, type ActionState, type PreparedAction } from "./actions.ts";
import { cdpClickForContext, cdpDragForContext, cdpEvaluateForContext, cdpKeypressForContext, cdpMouseForContext, cdpNavigateContext, cdpScrollForContext, cdpSnapshotForContext, cdpViewportForContext, cdpViewportStamp, cdpTabForWindow, cdpTypeFocusedForContext, cdpTypeForContext, disconnectCdp, listCdpPageContexts, type CdpConsoleEntry, type CdpPageSnapshot } from "./cdp.ts";
import { getComputerUseConfig, isBrowserUseEnabled, isHeadlessMode, loadComputerUseConfig, operationConfig } from "./config.ts";
import { applyWheelFix, wheelFix } from "../wheel.ts"; // Forsion patch, see UPSTREAM.md
import { noteContact, webContentWait } from "../webContent.ts"; // Forsion patch, see UPSTREAM.md
import { noteAfterAct, noteFromLook, noteRegionKeyForRef, renderNote, type WindowNote } from "./note.ts";
import { foldToBudget, graftScopedOutline, incompleteOutline, nodeByRef, outlineNodeLabel, outlineNodePath, rankedTextMatch, restoreOutline, searchOutline, searchOutlineRanked, serializeOutline, serializeOutlineNodeShallow, serializeOutlineSearchMatch, type LookResponse, type Outline, type OutlineChange, type OutlineNode, type OutlineRect, type PictureGrid, type OutlineSearchMatch, type SerializedOutline, type SerializedOutlineNode, type SerializedOutlineSearchMatch } from "./outline.ts";
import { applyOutputEnvelope, boundToolError, clearStoredOutputs, isBrowserOutput, readStoredOutput, UI_TEXT_PAGE_CHARS } from "./output.ts";
import { AGENT_TOOL_NAMES, type ActParams, type EvaluateBrowserParams, type ExpandUiParams, type ImageMode, type InspectUiParams, type LaunchBrowserParams, type FindParams, type NavigateBrowserParams, type ObserveParams, type ObserveTargetParams, type ReadTextParams, type RootSelector, type SearchUiParams, type UiAction, type WaitForParams } from "./contract.ts";
import { toFiniteNumber } from "./platform/coerce.ts";
import { currentPlatformBackend } from "./platform/index.ts";
import { nativeCaptureStart } from "./outline.ts";
import type { FramePoints, HelperActPerformed, HelperActResult, NativeInputDelivery, PlatformActRequest, PlatformApp as HelperApp, PlatformDiagnostics, PlatformFrontmostResult as FrontmostResult, PlatformRoot as HelperWindow } from "./platform/types.ts";
import type { PermissionStatus } from "./permissions.ts";
import { ResourceScheduler } from "./runtime.ts";
import { scoreWindow, shouldPreferForegroundModalWindow } from "./root-selection.ts";
import { SavedStates, type CurrentCapture, type CurrentTarget, type OperationState } from "./state.ts";
import { changesBetween, pictureChangedNear, renderChanges, stabilizeRefs, webContentChanged as compareWebContent } from "./view.ts";
export type { ActParams, EvaluateBrowserParams, ExpandUiParams, ImageMode, InspectUiParams, LaunchBrowserParams, FindParams, MouseButtonName, NavigateBrowserParams, ObserveParams, ObserveTargetParams, ReadTextParams, RootSelector, SearchUiParams, StateTargetParams, UiAction, WaitForParams } from "./contract.ts";

interface ActivationFlags {
	activated: boolean;
	unminimized: boolean;
	raised: boolean;
}

type ExecutionVariant = "stealth" | "default";
type ActionDelivery = "ax" | NativeInputDelivery;
type DeliveryPolicy = "ax_only" | "background" | "default" | "foreground";
type ActOutcome = "worked" | "didnt" | "unknown";

interface ExecutionTrace {
	strategy:
		| "look"
		| "act"
		| "wait"
		| "browser_open_location"
		| "cdp_navigate";
	runtimeMode?: ExecutionVariant;
	variant?: ExecutionVariant;
	stealthCompatible?: boolean;
	delivery?: ActionDelivery;
	deliveryPolicy?: DeliveryPolicy;
	outcome?: ActOutcome;
	performed?: HelperActPerformed;
	evidence?: Record<string, unknown>;
	error?: HelperActResult["error"];
	rootDelta?: HelperActResult["rootDelta"];
	steps?: ExecutionTrace[];
	actionCount?: number;
	stoppedAt?: number;
	recoveryHint?: string;
	frameChange?: "changed" | "similar";
	/** Forsion patch. The picture looked the same, but the page content under its AXWebArea changed after this input (a covered or unfocused page can lag behind in its picture). */
	pageChanged?: boolean;
	backgroundFirst?: boolean;
	accessibilityPress?: boolean;
	/** The page showed no change, or the helper could not read enough of it to compare. */
	pressUnconfirmed?: "current_screenshot" | "no_screenshot" | "incomplete";
	/** Forsion patch. The page showed this press acting (more than focus moving onto the element), so pressing the element again is a new press and stays in the background. */
	pressConfirmed?: boolean;
	/** Forsion patch. Nothing was sent, once: this element's earlier press showed no change, and the window has moved since (the page's tree, or the picture around the element). */
	earlierPressTookEffect?: "tree" | "picture";
	escalatedToForeground?: boolean;
	escalationReason?: string;
	backgroundAttempt?: { outcome: "foreground_required" | "didnt"; reason: string };
	verification?: {
		status: "verified" | "preexisting" | "failed" | "unknown";
		text?: string;
		role?: string;
		value?: string;
		gone?: boolean;
		timeoutMs: number;
	};
	timings?: ActTimings;
}

/** Where one act_ui call spent its time, in whole milliseconds. Numbers only: no window title, text or coordinates. */
interface ActTimings {
	/** Sending the input, including the helper's own wait for the pixels to change. */
	dispatchMs: number;
	/** The fixed pause or postcondition wait between the input and the first observation. */
	settleMs?: number;
	/** The full observation after the input; captureMs and describeMs are the helper's share of it. */
	observeMs?: number;
	captureMs?: number;
	describeMs?: number;
	/** Repeated screenshots taken until the picture stopped moving. */
	recheckMs?: number;
	rechecks?: number;
	totalMs?: number;
}

interface ComputerUseDetails {
	observation?: Outline["observation"];
	pixelsOnly?: true;
	root?: { ref: string };
	tool: string;
	target: {
		app: string;
		bundleId?: string;
		pid: number;
		windowTitle: string;
		windowId: number;
		windowRef?: string;
		nativeWindowRef?: string;
	};
	capture: {
		stateId: string;
		width: number;
		height: number;
		scaleFactor: number;
		timestamp: number;
		[nativeCaptureStart]?: number;
		coordinateSpace: "window-relative-screenshot-pixels";
		/** windows of the same app drawn over the target in this screenshot */
		overlays?: number;
	};
	lookId?: string;
	view: "full" | "diff";
	baseStateId?: string;
	changes?: OutlineChange[];
	viewReason?: "root_replaced" | "change_budget_exceeded" | "identity_confidence_low";
	renderedOutline?: string;
	outline?: SerializedOutline;
	note?: WindowNote;
	activation: ActivationFlags;
	execution: ExecutionTrace;
	config?: {
		browser_use: boolean;
		headless: boolean;
	};
	helper?: PlatformDiagnostics;
	status?: "ok";
	axDiagnostics?: {
		reason?: string;
		message?: string;
		debug?: unknown;
	};
	/** Recent browser console messages/exceptions; only present when CDP is active. */
	console?: CdpConsoleEntry[];
	imageReason?:
		| "fallback_recovery"
		| "browser_ax_window_unavailable"
		| "no_ax_targets"
		| "sparse_ax_targets"
		| "weak_ax_targets"
		| "unlabeled_ax_targets"
		| "duplicated_ax_labels"
		| "browser_wait_verification";
}
interface TerminalDesktopActionDetails {
	tool: "act_ui";
	status: "target_closed" | "post_action_observation_failed";
	baseStateId: string;
	target: {
		app: string;
		bundleId?: string;
		pid: number;
		windowTitle: string;
		windowId: number;
		windowRef?: string;
		nativeWindowRef?: string;
	};
	execution: ExecutionTrace;
	error: { code: string; message: string };
}


interface ListWindowsDetails {
	tool: "find_roots";
	query: FindParams;
	totalMatches?: number;
	returned?: number;
	hasMore?: boolean;
	windows: Array<{
		app: string;
		appDisplayName?: string;
		bundleId?: string;
		pid: number;
		kind: string;
		windowTitle: string;
		windowId?: number;
		windowRef: string;
		nativeWindowRef?: string;
		framePoints: FramePoints;
		scaleFactor: number;
		isMinimized: boolean;
		isOnscreen: boolean;
		isMain: boolean;
		isFocused: boolean;
		isModal: boolean;
		sheetCount?: number;
		role?: string;
		subrole?: string;
		pairing?: { confidence: "exact" | "high" | "low"; score: number };
		zOrder: number;
		browserUseAllowed: boolean;
		score: number;
		url?: string;
	}>;
	config: {
		browser_use: boolean;
		headless: boolean;
	};
}

interface BrowserObservationDetails {
	tool: string;
	kind: "browser_page";
	pixelsOnly?: true;
	stateId: string;
	baseStateId?: string;
	view: "full" | "diff";
	changes?: OutlineChange[];
	root: { ref: string; kind: "browser_page"; title: string; url: string };
	outline: SerializedOutline;
	renderedOutline: string;
}

interface EvaluateBrowserDetails {
	tool: "evaluate_browser";
	baseStateId: string;
	stateId: string;
	view: "full" | "diff";
	changes?: OutlineChange[];
	outline: SerializedOutline;
	renderedOutline: string;
}

interface ReadTextDetails {
	tool: "read_text";
	ref?: string;
	offset: number;
	limit: number;
	totalChars?: number;
	totalBytes?: number;
	hasMore: boolean;
	complete?: boolean;
	text: string;
}

interface VisualWaitPreviewDetails {
	tool: "wait_for";
	pixelsOnly: true;
	readOnly: true;
	visualChange: true;
	root: { ref: string };
	found: boolean;
	timedOut: boolean;
}

interface WaitForDetails {
	observation?: Outline["observation"];
	tool: "wait_for";
	stateId: string;
	baseStateId?: string;
	view: "full" | "diff";
	changes?: OutlineChange[];
	found: boolean;
	gone?: boolean;
	timedOut?: boolean;
	target?: SerializedOutlineSearchMatch;
	nodeCount?: number;
	text?: string;
	role?: string;
	value?: string;
	scopeRef?: string;
	outline: SerializedOutline;
	renderedOutline: string;
}

interface OutlineToolDetails {
	observation?: Outline["observation"];
	tool: "search_ui" | "expand_ui" | "inspect_ui";
	stateId?: string;
	lookId?: string;
	outline?: SerializedOutline;
	renderedOutline?: string;
	totalMatches?: number;
	returned?: number;
	hasMore?: boolean;
	matches?: SerializedOutlineSearchMatch[];
	target?: SerializedOutlineNode;
	note?: WindowNote;
}

interface ResolvedTarget extends CurrentTarget {
	framePoints: FramePoints;
	scaleFactor: number;
	isMinimized: boolean;
	isOnscreen: boolean;
	isMain: boolean;
	isFocused: boolean;
}

interface WindowRefRecord {
	provisionalId?: boolean;
	ref: string;
	appName: string;
	bundleId?: string;
	pid: number;
	windowTitle: string;
	windowId?: number;
	nativeWindowRef?: string;
	framePoints: FramePoints;
	scaleFactor: number;
	isMinimized: boolean;
	isOnscreen: boolean;
	isMain: boolean;
	isFocused: boolean;
}

interface RuntimeState {
	windowRefs: Map<string, WindowRefRecord>;
	windowRefByIdentity: Map<string, string>;
	browserRootByContext: Map<string, string>;
	browserContextByRoot: Map<string, string>;
	nextRootRefIndex: number;
	permissionStatus?: PermissionStatus;
	helperDiagnostics?: PlatformDiagnostics;
	lastPermissionCheckAt: number;
}


const MISSING_TARGET_ERROR = "No current controlled window. Call observe_ui first to choose a target window.";
const CURRENT_TARGET_GONE_ERROR =
	"The current controlled window is no longer available. Call observe_ui to choose a new target window.";

const COMMAND_TIMEOUT_MS = 15_000;
const LOOK_TIMEOUT_MS = 33_000;
// Older helpers still traverse accessibility for live screenshots. Bound that traversal.
const PIXELS_OUTLINE_MS = 1_500;

function webContentChanged(...args: Parameters<typeof compareWebContent>): boolean {
	// A live look can omit the entire tree when its time runs out.
	if (livePace.getStore() && [args[0], args[1]].some(o => o.root.truncated && !o.root.children.length)) return false;
	return compareWebContent(...args);
}

const ACTION_SETTLE_MS = 280;

const BROWSER_CONTEXT_PREFIX = "browser:";
const AUTO_IMAGE_MAX_DIMENSION = 900;
/** Forsion patch, see UPSTREAM.md. How long a covered page takes to paint again once activated: 0.9-1.3 s measured on macOS 27. */
const COVERED_PAGE_REPAINT_MS = 2_000;
const EXPLICIT_IMAGE_MAX_DIMENSION = 1_600;
const BROWSER_TRANSACTION_ACTIONS = new Set<UiAction["action"]>(["press", "click", "setText", "typeText", "keypress", "scroll", "drag", "moveMouse"]);

const runtimeState: RuntimeState = {
	lastPermissionCheckAt: 0,
	windowRefs: new Map(),
	windowRefByIdentity: new Map(),
	browserRootByContext: new Map(),
	browserContextByRoot: new Map(),
	nextRootRefIndex: 1,
};

const savedStates = new SavedStates();
// Handles identify a particular immutable frame, even across concurrent runs or delayed approvals.
const viewPrefix = "v" + randomUUID().slice(0, 8) + "-";
let nextView = 0;

export function pixelBinding(id: string, owner: string, byView: boolean) {
	const record = byView
		? Array.from(savedStates.store.values()).find(r => r.value.kind === "browser" && r.value.view === id)
		: savedStates.get(id);
	if (!record) throw new Error("Screenshot expired or unavailable. Observe the root again.");
	if (record.value.kind !== "browser" || !record.value.snapshot.pixelsOnly) return undefined;
	if (record.value.snapshot.owner !== owner) throw new Error("Browser state belongs to another conversation.");
	return { stateId: record.stateId, root: storeBrowserRootRef(record.value.snapshot.contextId), detail: !!record.value.snapshot.viewport?.origin };
}
let resourceScheduler = new ResourceScheduler();
let sessionLifetime = new AbortController();
let shuttingDown: Promise<void> | undefined;

function operationState(): OperationState {
	return savedStates.current();
}

function desktopResourceKey(target: Pick<CurrentTarget, "pid">): string {
	return `desktop-pid:${target.pid}`;
}

function persistOperation(state: OperationState): void {
	if (!state.currentTarget || !state.currentCapture || !state.currentLook || !state.currentOutline) return;
	const resourceKey = state.resourceKey ?? desktopResourceKey(state.currentTarget);
	const epoch = state.epoch ?? resourceScheduler.epoch(resourceKey);
	savedStates.saveDesktop(state, resourceKey, epoch);
}

/** Release handles and state owned by the current Pi session. */
export function shutdownComputerUseSession(): Promise<void> {
	if (!shuttingDown) {
		sessionLifetime.abort();
		shuttingDown = resetComputerUseSession().finally(() => {
			resourceScheduler = new ResourceScheduler();
			sessionLifetime = new AbortController();
			shuttingDown = undefined;
		});
	}
	return shuttingDown;
}

async function resetComputerUseSession(): Promise<void> {
	try {
		await resourceScheduler.close();
		disconnectCdp();
		await closeManagedBrowsers();
	} finally {
		savedStates.clear();
		clearStoredOutputs();
		runtimeState.windowRefs.clear();
		runtimeState.windowRefByIdentity.clear();
		runtimeState.browserRootByContext.clear();
		runtimeState.browserContextByRoot.clear();
		runtimeState.nextRootRefIndex = 1;
		runtimeState.permissionStatus = undefined;
		runtimeState.helperDiagnostics = undefined;
		runtimeState.lastPermissionCheckAt = 0;
		await currentPlatformBackend.shutdown?.();
	}
}

function currentRuntimeMode(): ExecutionVariant {
	return isHeadlessMode() ? "stealth" : "default";
}

function currentDeliveryPolicy(): DeliveryPolicy {
	if (isHeadlessMode()) return "background";
	const value = (process.env.PI_COMPUTER_USE_DELIVERY_POLICY ?? process.env.PI_COMPUTER_USE_EVENT_DELIVERY ?? "default").toLowerCase();
	return value === "background" || value === "pid" ? "background" : value === "foreground" || value === "hid" ? "foreground" : value === "ax_only" || value === "ax-only" ? "ax_only" : "default";
}

function nativeInputDelivery(policy = currentDeliveryPolicy()): NativeInputDelivery {
	return policy === "foreground" ? "hid" : "pid";
}

function executionTrace(
	strategy: ExecutionTrace["strategy"],
	variant: ExecutionVariant,
	metadata: Omit<ExecutionTrace, "strategy" | "runtimeMode" | "variant" | "stealthCompatible"> = {},
): ExecutionTrace {
	return {
		strategy,
		runtimeMode: currentRuntimeMode(),
		variant,
		stealthCompatible: variant === "stealth",
		...metadata,
	};
}

function settleMsForExecution(execution: ExecutionTrace): number {
	if (livePace.getStore()) return 0;
	// Any deltaSource means the helper already awaited UI quiescence; the
	// bridge must not double-pay with its own settle sleep.
	if (execution.performed?.deltaSource || execution.steps?.at(-1)?.performed?.deltaSource) return 0;
	if (execution.variant === "stealth") {
		switch (execution.strategy) {
			case "browser_open_location":
				return 120;
			default:
				return 120;
		}
	}
	return ACTION_SETTLE_MS;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new Error("Operation aborted.");
	}
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return;
	throwIfAborted(signal);

	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);

		const onAbort = () => {
			cleanup();
			reject(new Error("Operation aborted."));
		};

		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};

		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function withWindowWriteLock<T>(target: ResolvedTarget | CurrentTarget, work: () => Promise<T>): Promise<T> {
	const state = operationState();
	const key = desktopResourceKey(target);
	const baseEpoch = state.epoch ?? resourceScheduler.epoch(key);
	const result = await resourceScheduler.write(key, baseEpoch, async (nextEpoch) => {
		state.resourceKey = key;
		state.epoch = nextEpoch;
		return await work();
	});
	return result.value;
}


function trimOrUndefined(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeText(value: string | undefined): string {
	return (value ?? "").trim().toLowerCase();
}

function toBoolean(value: unknown): boolean {
	return value === true;
}

function outlineNodeCenter(node: OutlineNode): { x: number; y: number } {
	if (!node.rect) {
		throw new Error(`Outline ref '${node.ref}' has no full-look coordinates after scoped expansion. Re-observe for coordinates.`);
	}
	return { x: node.rect.x + node.rect.w / 2, y: node.rect.y + node.rect.h / 2 };
}

function validateStateId(stateId?: string): CurrentCapture {
	const state = operationState();
	if (!state.currentCapture) {
		throw new Error("No observation state is available. Call observe_ui first.");
	}
	const supplied = stateId;
	if (supplied && state.currentCapture.stateId !== supplied) {
		throw new Error(
			`Stale state '${supplied}'. The active operation state is '${state.currentCapture.stateId}'. Observe the root again and retry.`,
		);
	}
	const stateTarget = state.currentStateTarget;
	if (stateTarget && state.currentTarget && (stateTarget.pid !== state.currentTarget.pid || stateTarget.windowId !== state.currentTarget.windowId)) {
		throw new Error("The latest state belongs to a different window. Call observe_ui for the target window and retry.");
	}
	return state.currentCapture;
}

function formatOutlineNodeLabel(node: OutlineNode): string {
	const label = outlineNodeLabel(node) || "(unlabeled)";
	const identifier = node.identifier ? ` id=${JSON.stringify(node.identifier)}` : "";
	const capabilities = [
		node.canSetValue ? "setValue" : undefined,
		node.canPress ? "press" : undefined,
		node.canFocus ? "focus" : undefined,
		node.canScroll ? "scroll" : undefined,
		node.canIncrement || node.canDecrement ? "adjust" : undefined,
		node.pictureOnly ? "pictureOnly" : undefined,
	].filter((item): item is string => Boolean(item));
	return `${node.ref} ${node.role}${node.subrole ? `/${node.subrole}` : ""}${identifier} ${JSON.stringify(label)}${capabilities.length ? ` [${capabilities.join(",")}]` : ""}`;
}

function outlineNodeByRef(ref: string): OutlineNode {
	const state = operationState();
	const outline = state.currentOutline;
	const node = outline ? nodeByRef(outline, ref) : undefined;
	if (!node) {
		const windowHint = state.currentTarget?.windowRef ? `({ root: "${state.currentTarget.windowRef}" })` : "";
		throw new Error(`Outline ref '${ref}' is stale or not available for the latest state. Call observe_ui${windowHint} again and choose a current @e ref.`);
	}
	return node;
}

function wireRefForNode(node: OutlineNode): string {
	if (node.pictureOnly || !node.wireRef) {
		throw new Error(`Outline ref '${node.ref}' is pictureOnly and has no semantic element. It can be clicked by coordinates, but semantic-only actions are not available.`);
	}
	return node.wireRef;
}

function incompleteNote(outline: Outline, withImage = false): string {
	if (!incompleteOutline(outline)) return "";
	const root = operationState().currentTarget?.windowRef;
	const reason = outline.observation?.reason;
	const next = withImage ? "Inspect the screenshot for this state. Use its coordinates for any new action."
		: `Inspect the window with observe_ui(${JSON.stringify({ root, mode: "pixels" })}).`;
	return `The accessibility outline is incomplete${reason ? ` (${reason})` : ""}. Missing elements cannot confirm a change. Do not repeat an input on this evidence or use element refs from this state. ${next}\n`;
}

function imageFallbackReason(
	tool: string,
	result: CaptureResult,
	imageMode: ImageMode = "auto",
): { reason: NonNullable<ComputerUseDetails["imageReason"]>; message: string } | undefined {
	if (imageMode === "never") return undefined;
	if (incompleteOutline(result.outline)) return result.look.image?.jpegBase64 ? { reason: "weak_ax_targets", message: "" } : undefined;
	if (imageMode === "always") return { reason: "fallback_recovery", message: "An image was requested explicitly for visual verification." };
	const outline = result.outline;
	const labeled = outline.nodes.filter((node) => outlineNodeLabel(node)).length;
	if (outline.nodes.length < 3) {
		return { reason: "sparse_ax_targets", message: "Only a few outline nodes were found, so the look image is attached for context." }
	}
	if (labeled * 3 < outline.nodes.length) {
		return { reason: "unlabeled_ax_targets", message: "Most outline nodes are unlabeled, so the look image is attached for context." }
	}
	if (tool === "wait" && currentPlatformBackend.isBrowserApp(result.target.appName, result.target.bundleId)) {
		return { reason: "browser_wait_verification", message: "Browser content may have changed visually during wait, so an image is attached for fallback." }
	}
	return undefined
}

function currentTargetOrThrow(): CurrentTarget {
	const target = operationState().currentTarget;
	if (!target) {
		throw new Error(MISSING_TARGET_ERROR);
	}
	return target;
}

function emptyActivation(): ActivationFlags {
	return { activated: false, unminimized: false, raised: false };
}

async function ensureReady(ctx: ExtensionContext, signal?: AbortSignal): Promise<void> {
	if (!operationConfig.getStore()) loadComputerUseConfig(ctx.cwd);

	throwIfAborted(signal);
	const ready = await currentPlatformBackend.ensureReady(
		ctx,
		{
			permissionStatus: runtimeState.permissionStatus,
			lastPermissionCheckAt: runtimeState.lastPermissionCheckAt,
			helperDiagnostics: runtimeState.helperDiagnostics,
		},
		signal,
	);
	runtimeState.permissionStatus = ready.permissionStatus;
	runtimeState.lastPermissionCheckAt = ready.lastPermissionCheckAt;
	runtimeState.helperDiagnostics = ready.helperDiagnostics;
}

export async function ensureComputerUseSetup(ctx: ExtensionContext, signal?: AbortSignal): Promise<void> {
	await ensureReady(ctx, signal);
}

async function listApps(signal?: AbortSignal): Promise<HelperApp[]> {
	return await currentPlatformBackend.listApps(signal);
}

async function listWindows(pid: number, signal?: AbortSignal): Promise<HelperWindow[]> {
	return await currentPlatformBackend.listRoots({ pid }, signal);
}

function appMatchesWindowQuery(app: HelperApp, query: FindParams): boolean {
	const appQuery = trimOrUndefined(query.app);
	const bundleQuery = trimOrUndefined(query.bundleId);
	const pidQuery = Number.isFinite(query.pid) ? Math.trunc(query.pid!) : undefined;

	if (pidQuery !== undefined && app.pid !== pidQuery) return false;
	if (bundleQuery && normalizeText(app.bundleId ?? "") !== normalizeText(bundleQuery)) return false;
	if (appQuery && normalizeText(app.appName) !== normalizeText(appQuery)) return false;
	return true;
}

function platformRootSheetCount(window: Pick<HelperWindow, "metadata">): number | undefined {
	const value = window.metadata?.sheetCount;
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : undefined;
}

function platformRootPairing(window: Pick<HelperWindow, "metadata">): { confidence: "exact" | "high" | "low"; score: number } | undefined {
	const value = window.metadata?.pairing;
	if (!value || typeof value !== "object") return undefined;
	const pairing = value as { confidence?: unknown; score?: unknown };
	if (pairing.confidence !== "exact" && pairing.confidence !== "high" && pairing.confidence !== "low") return undefined;
	return { confidence: pairing.confidence, score: typeof pairing.score === "number" && Number.isFinite(pairing.score) ? pairing.score : Number.NEGATIVE_INFINITY };
}

export function formatWindowLine(window: ListWindowsDetails["windows"][number]): string {
	if (window.kind === "browser_page") return `- ${window.windowRef} browser_page ${JSON.stringify(window.windowTitle)}${window.url ? ` — ${window.url}` : ""}`;
	const flags = [
		// 69651ff8: WeChat's search results open in a window of their own that pairs with no window id. The macOS helper
		// captures by window id ("Window 0 is not available for capture"), and the screenshot of the window under it
		// leaves it out. Windows / Linux roots may lack an id and still be captured, so this is macOS only.
		process.platform === "darwin" && !window.windowId && window.kind !== "menu" ? "no_screenshot (a window of its own without a window id: it cannot be captured by itself; when it sits above another window of the app, that window's screenshot shows it and its [image] note says so; observe_ui semantic may still read it)" : undefined,
		window.isFocused ? "focused" : undefined,
		window.isMain ? "main" : undefined,
		window.isModal ? "modal" : undefined,
		window.sheetCount ? `sheets=${window.sheetCount}` : undefined,
		window.isOnscreen ? "onscreen" : undefined,
		window.isMinimized ? "minimized" : undefined,
		window.browserUseAllowed ? undefined : "browser_use_disabled",
	]
		.filter(Boolean)
		.join(", ");
	const frame = `${Math.round(window.framePoints.x)},${Math.round(window.framePoints.y)} ${Math.round(window.framePoints.w)}x${Math.round(window.framePoints.h)}`;
	const id = window.windowId ? `windowId ${window.windowId}` : window.nativeWindowRef ? `nativeRootRef ${window.nativeWindowRef}` : "unstable root id";
	const pairing = window.pairing ? `, pairing ${window.pairing.confidence}/${Math.round(window.pairing.score)}` : "";
	return `- ${window.windowRef} ${window.kind} ${window.app} pid ${window.pid} — ${window.windowTitle?.replace(/[\r\n\u2028\u2029]+/g, " ") || "(untitled)"} (z ${window.zOrder}, ${id}, frame ${frame}${pairing}${flags ? `, ${flags}` : ""})`;
}

async function getFrontmost(signal?: AbortSignal): Promise<FrontmostResult> {
	return await currentPlatformBackend.getFrontmost(signal);
}

function assertBrowserUseAllowed(target: { appName: string; bundleId?: string }): void {
	if (!isBrowserUseEnabled() && currentPlatformBackend.isBrowserApp(target.appName, target.bundleId)) {
		throw new Error(
			`Browser use is disabled by tangu-computer-use config, so '${target.appName}' cannot be controlled. Enable the computer-use plugin's browser_use setting to allow browser windows.`,
		);
	}
}

function windowRecordIdentity(record: Pick<WindowRefRecord, "pid" | "windowId" | "nativeWindowRef" | "windowTitle" | "framePoints" | "provisionalId">): string {
	if (!record.provisionalId && record.windowId && record.windowId > 0) {
		return `pid:${record.pid}|id:${record.windowId}`;
	}
	if (record.nativeWindowRef) {
		return `pid:${record.pid}|ref:${record.nativeWindowRef}`;
	}
	const { x, y, w, h } = record.framePoints;
	return `pid:${record.pid}|title:${normalizeText(record.windowTitle)}|frame:${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`;
}

function storeWindowRef(record: Omit<WindowRefRecord, "ref">): WindowRefRecord {
	const identity = windowRecordIdentity(record);
	const existingRef = runtimeState.windowRefByIdentity.get(identity);
	if (existingRef) {
		const existing = runtimeState.windowRefs.get(existingRef);
		if (existing) {
			const updated = { ...record, ref: existingRef };
			runtimeState.windowRefs.set(existingRef, updated);
			return updated;
		}
	}

	const ref = `@r${runtimeState.nextRootRefIndex++}`;
	const stored = { ...record, ref };
	runtimeState.windowRefByIdentity.set(identity, ref);
	runtimeState.windowRefs.set(ref, stored);
	return stored;
}

function storeBrowserRootRef(contextId: string): string {
	const existing = runtimeState.browserRootByContext.get(contextId);
	if (existing) return existing;
	const ref = `@r${runtimeState.nextRootRefIndex++}`;
	runtimeState.browserRootByContext.set(contextId, ref);
	runtimeState.browserContextByRoot.set(ref, contextId);
	return ref;
}

function storeWindowRefForTarget(target: ResolvedTarget): string {
	return storeWindowRef({
		appName: target.appName,
		bundleId: target.bundleId,
		pid: target.pid,
		windowTitle: target.windowTitle,
		windowId: target.windowId > 0 ? target.windowId : undefined,
		nativeWindowRef: target.nativeWindowRef,
		provisionalId: target.provisionalId,
		framePoints: target.framePoints,
		scaleFactor: target.scaleFactor,
		isMinimized: target.isMinimized,
		isOnscreen: target.isOnscreen,
		isMain: target.isMain,
		isFocused: target.isFocused,
	}).ref;
}

function provisionalWindowId(window: HelperWindow): boolean {
	return currentPlatformBackend.name === "macos" && !!window.windowRef?.startsWith("w") && platformRootPairing(window)?.confidence !== "exact";
}

function storeWindowRefForAppWindow(app: HelperApp, window: HelperWindow): WindowRefRecord {
	return storeWindowRef({
		appName: app.appName,
		bundleId: app.bundleId,
		pid: app.pid,
		windowTitle: window.title || "(untitled)",
		windowId: window.windowId,
		nativeWindowRef: window.windowRef,
		provisionalId: provisionalWindowId(window),
		framePoints: window.framePoints,
		scaleFactor: window.scaleFactor,
		isMinimized: window.isMinimized,
		isOnscreen: window.isOnscreen,
		isMain: window.isMain,
		isFocused: window.isFocused,
	});
}

function choosePreferredWindow(windows: HelperWindow[], appName: string): HelperWindow {
	if (!windows.length) {
		throw new Error(`No controllable root was found in app '${appName}'.`);
	}

	const scored = [...windows].sort((a, b) => scoreWindow(b) - scoreWindow(a));
	return scored[0];
}

function summarizeWindowCandidate(window: HelperWindow): string {
	const flags = [
		window.isFocused ? "focused" : undefined,
		window.isMain ? "main" : undefined,
		window.isOnscreen ? "onscreen" : undefined,
		window.isMinimized ? "minimized" : undefined,
	]
		.filter(Boolean)
		.join(",");
	return `${window.title || "(untitled)"} [score=${scoreWindow(window)}${flags ? `, ${flags}` : ""}]`;
}

function summarizeWindowCandidates(windows: HelperWindow[], limit = 6): string {
	return [...windows]
		.sort((a, b) => scoreWindow(b) - scoreWindow(a))
		.slice(0, limit)
		.map(summarizeWindowCandidate)
		.join("; ");
}

function chooseRankedWindowOrUndefined(windows: HelperWindow[]): HelperWindow | undefined {
	if (windows.length === 0) return undefined;
	const ranked = [...windows].sort((a, b) => scoreWindow(b) - scoreWindow(a));
	if (ranked.length === 1) return ranked[0];
	const topScore = scoreWindow(ranked[0]);
	const nextScore = scoreWindow(ranked[1]);
	return topScore >= nextScore + 25 ? ranked[0] : undefined;
}

function toResolvedTarget(app: HelperApp, window: HelperWindow): ResolvedTarget {
	const baseTarget = {
		appName: app.appName,
		bundleId: app.bundleId,
		pid: app.pid,
		windowTitle: window.title || "(untitled)",
		windowId: typeof window.windowId === "number" ? window.windowId : 0,
		nativeWindowRef: window.windowRef,
		provisionalId: provisionalWindowId(window),
		framePoints: window.framePoints,
		scaleFactor: window.scaleFactor,
		isMinimized: window.isMinimized,
		isOnscreen: window.isOnscreen,
		isMain: window.isMain,
		isFocused: window.isFocused,
	};
	return { ...baseTarget, windowRef: storeWindowRefForAppWindow(app, window).ref };
}

function nativeWindowRequest(target: Pick<CurrentTarget, "pid" | "windowId" | "nativeWindowRef">): { pid: number; windowId: number; windowRef?: string } {
	return { pid: target.pid, windowId: target.windowId, windowRef: target.nativeWindowRef };
}

function setCurrentTarget(target: ResolvedTarget): void {
	assertBrowserUseAllowed(target);
	const windowRef = target.windowRef ?? storeWindowRefForTarget(target);
	operationState().currentTarget = {
		appName: target.appName,
		bundleId: target.bundleId,
		pid: target.pid,
		windowTitle: target.windowTitle,
		windowId: target.windowId,
		windowRef,
		nativeWindowRef: target.nativeWindowRef,
		provisionalId: target.provisionalId,
	};
}

function normalizeWindowSelector(selector: RootSelector | undefined): string | undefined {
	if (typeof selector === "number" && Number.isFinite(selector)) return String(Math.trunc(selector));
	if (typeof selector === "string") return trimOrUndefined(selector);
	return undefined;
}

async function resolveTargetByWindowSelector(selector: RootSelector, signal?: AbortSignal): Promise<ResolvedTarget> {
	const normalized = normalizeWindowSelector(selector);
	if (!normalized) {
		throw new Error("root target must be a non-empty @r ref or numeric windowId.");
	}

	const current = operationState().currentTarget;
	if (current?.windowRef === normalized) {
		return await resolveCurrentTarget(signal);
	}

	const fromRef = runtimeState.windowRefs.get(normalized);
	if (fromRef) {
		const app: HelperApp = { appName: fromRef.appName, bundleId: fromRef.bundleId, pid: fromRef.pid };
		const windows = await listWindows(fromRef.pid, signal);
		const match = fromRef.provisionalId ? windows.find(window => window.windowRef === fromRef.nativeWindowRef)
			: fromRef.windowId ? windows.find(window => window.windowId === fromRef.windowId)
			: fromRef.nativeWindowRef ? windows.find(window => window.windowRef === fromRef.nativeWindowRef)
			: windows.find(window => normalizeText(window.title || "(untitled)") === normalizeText(fromRef.windowTitle));
		if (!match) {
			throw new Error(`Root ref '${normalized}' is stale. Call find_roots again and choose a current window.`);
		}
		const resolved = toResolvedTarget(app, match);
		setCurrentTarget(resolved);
		return resolved;
	}

	const numericWindowId = Number(normalized);
	if (Number.isInteger(numericWindowId) && numericWindowId > 0) {
		const apps = await listApps(signal);
		for (const app of apps) {
			const windows = await listWindows(app.pid, signal);
			const match = windows.find((window) => window.windowId === numericWindowId);
			if (match) {
				assertBrowserUseAllowed(app);
				const resolved = toResolvedTarget(app, match);
				setCurrentTarget(resolved);
				return resolved;
			}
		}
		throw new Error(`Window id '${numericWindowId}' was not found. Call find_roots again and choose a current window.`);
	}

	if (normalized.startsWith("@r")) {
		throw new Error(`Root ref '${normalized}' is not available in this session. Call find_roots first.`);
	}

	const config = getComputerUseConfig();
	const candidates = await collectWindowDetails(await listApps(signal), config, signal);
	const query = normalizeText(normalized);
	const exact = candidates.filter((candidate) => normalizeText(candidate.app) === query || normalizeText(candidate.windowTitle) === query);
	const fuzzy = exact.length > 0 ? exact : candidates.filter((candidate) => `${normalizeText(candidate.app)} ${normalizeText(candidate.windowTitle)}`.includes(query));
	const match = fuzzy.sort((a, b) => Number(b.isFocused) - Number(a.isFocused) || a.zOrder - b.zOrder)[0];
	if (!match) throw new Error(`Root query '${normalized}' did not match any current root. Call find_roots to inspect roots.`);
	const app: HelperApp = { appName: match.app, bundleId: match.bundleId, pid: match.pid };
	const roots = await listWindows(match.pid, signal);
	const helperRoot = roots.find((root) => root.rootRef === match.nativeWindowRef || root.windowRef === match.nativeWindowRef || root.windowId === match.windowId) ?? roots[0];
	const resolved = toResolvedTarget(app, helperRoot);
	setCurrentTarget(resolved);
	return resolved;
}

async function resolveCurrentTarget(signal?: AbortSignal): Promise<ResolvedTarget> {
	const current = currentTargetOrThrow();
	const windows = await listWindows(current.pid, signal);
	if (!windows.length) {
		throw new Error(CURRENT_TARGET_GONE_ERROR);
	}

	const hadStableWindowId = current.windowId > 0;
	const titleQuery = normalizeText(current.windowTitle);
	let match = current.provisionalId ? windows.find(window => window.windowRef === current.nativeWindowRef)
		: hadStableWindowId ? windows.find(window => window.windowId === current.windowId)
		: current.nativeWindowRef ? windows.find(window => window.windowRef === current.nativeWindowRef || window.rootRef === current.nativeWindowRef) : undefined;
	if (!match && !hadStableWindowId) {
		const exactTitleMatches = titleQuery && titleQuery !== "(untitled)" ? windows.filter((window) => normalizeText(window.title) === titleQuery) : [];
		if (exactTitleMatches.length === 1) {
			match = exactTitleMatches[0];
		} else if (exactTitleMatches.length > 1) {
			match = chooseRankedWindowOrUndefined(exactTitleMatches);
			if (!match) {
				throw new Error(
					`${CURRENT_TARGET_GONE_ERROR} Multiple windows now match '${current.windowTitle}': ${summarizeWindowCandidates(exactTitleMatches)}.`,
				);
			}
		}
	}

	if (!match && !hadStableWindowId) {
		match = chooseRankedWindowOrUndefined(windows);
	}

	if (!match) {
		throw new Error(CURRENT_TARGET_GONE_ERROR);
	}

	const modal = windows
		.filter((window) => shouldPreferForegroundModalWindow(match!, window))
		.sort((a, b) => scoreWindow(b) - scoreWindow(a))[0];
	if (modal) match = modal;

	const app: HelperApp = {
		appName: current.appName,
		bundleId: current.bundleId,
		pid: current.pid,
	};

	const resolved = toResolvedTarget(app, match);
	setCurrentTarget(resolved);
	return resolved;
}

async function resolveFrontmostTarget(signal?: AbortSignal): Promise<ResolvedTarget> {
	const frontmost = await getFrontmost(signal);
	const apps = await listApps(signal);
	const app = apps.find((candidate) => candidate.pid === frontmost.pid) ?? {
		appName: frontmost.appName,
		bundleId: frontmost.bundleId,
		pid: frontmost.pid,
	};

	const windows = await listWindows(frontmost.pid, signal);
	if (!windows.length) {
		throw new Error("No frontmost controllable root was found. Open an app window and call observe_ui again.");
	}

	if (currentPlatformBackend.isBrowserApp(app.appName, app.bundleId)) {
		assertBrowserUseAllowed(app);
	}

	let selected = windows.find((window) => window.windowId !== undefined && window.windowId === frontmost.windowId);
	if (!selected && frontmost.windowTitle) {
		selected = windows.find((window) => normalizeText(window.title) === normalizeText(frontmost.windowTitle));
	}
	selected ??= choosePreferredWindow(windows, app.appName);

	const resolved = toResolvedTarget(app, selected);
	setCurrentTarget(resolved);
	return resolved;
}

function matchesObserveSelection(target: ResolvedTarget, selection: ObserveTargetParams): boolean {
	const root = normalizeWindowSelector(selection.root);
	return !root || target.windowRef === root;
}

async function resolveTargetForObserve(signal?: AbortSignal): Promise<ResolvedTarget> {
	return operationState().currentTarget ? await resolveCurrentTarget(signal) : await resolveFrontmostTarget(signal);
}

async function ensureTargetWindowId(target: ResolvedTarget, signal?: AbortSignal): Promise<ResolvedTarget> {
	if (target.windowId > 0 || target.nativeWindowRef) {
		return target;
	}

	const refreshed = await resolveCurrentTarget(signal);
	if (refreshed.windowId <= 0 && !refreshed.nativeWindowRef) {
		throw new Error(CURRENT_TARGET_GONE_ERROR);
	}
	return refreshed;
}

interface CaptureResult {
	target: ResolvedTarget;
	capture: CurrentCapture;
	look: LookResponse;
	outline: Outline;
	activation: ActivationFlags;
}

function captureForLook(look: LookResponse): CurrentCapture {
	return {
		stateId: randomUUID(),
		width: look.image?.width ?? 0,
		height: look.image?.height ?? 0,
		scaleFactor: look.window.scaleFactor,
		timestamp: livePace.getStore() === "voice" ? Math.floor(look.capturedAt * 1000) : Date.now(),
		...(look.image?.overlays ? { overlays: look.image.overlays } : {}),
	};
}

function semanticMacState(state: OperationState): boolean {
	return currentPlatformBackend.name === "macos" && state.currentImageMode === "never";
}

function screenshotOnly(target: CurrentTarget): boolean {
	// For covered browser windows a changed web tree can warn about input that the image has yet to show.
	return currentPlatformBackend.name === "macos" && (!!livePace.getStore() || !currentPlatformBackend.isBrowserApp(target.appName, target.bundleId));
}

async function performLook(target: ResolvedTarget, options: { readText: "auto" | "always" | "never"; baseLookId?: string; scopeRef?: string; maxDimension?: number; includeImage?: boolean }, signal?: AbortSignal): Promise<LookResponse> {
	if ((!Number.isFinite(target.windowId) || target.windowId <= 0) && !target.nativeWindowRef) throw new Error(`Current platform requires a stable root id to observe '${target.windowTitle}'. Call find_roots and select a root with a stable id.`);
	const state = operationState();
	const semantic = semanticMacState(state);
	const observe = () => currentPlatformBackend.observe({
		target: nativeWindowRequest(target),
		baseLookId: options.baseLookId,
		readText: semantic ? "never" : options.readText,
		scopeRef: options.scopeRef,
		maxDimension: options.maxDimension,
		includeImage: semantic ? false : options.includeImage,
		...(state.pixelsOnly && options.includeImage && !options.scopeRef && options.readText === "never" && screenshotOnly(target) ? { screenshotOnly: true } : {}),
		...(livePace.getStore() && state.pixelsOnly ? { outlineMs: PIXELS_OUTLINE_MS } : {}),
		...(livePace.getStore() === "voice" ? { voiceSession: true } : {}),
		...(webFlushEnabled() ? {} : { flushWeb: false as const }),
	}, { signal, timeoutMs: LOOK_TIMEOUT_MS });
	const look = await observe();
	// Forsion patch, see UPSTREAM.md: the first read of a Chromium app comes back before its web content exists.
	const wait = !state.pixelsOnly && currentPlatformBackend.name === "macos" && !incompleteOutline(look.parsedOutline!) ? await webContentWait(target.pid, look.outline) : 0;
	if (wait <= 0) return look;
	await sleep(wait, signal);
	return await observe();
}

function noteWindowForTarget(target: ResolvedTarget | CurrentTarget, look?: LookResponse) {
	return {
		windowRef: target.windowRef,
		title: target.windowTitle,
		pairing: look?.window.metadata?.pairing && typeof look.window.metadata.pairing === "object" ? (look.window.metadata.pairing as { confidence?: "exact" | "high" | "low" }).confidence : undefined,
		pairingScore: look?.window.metadata?.pairing && typeof look.window.metadata.pairing === "object" ? (look.window.metadata.pairing as { score?: number }).score : undefined,
	};
}

async function captureCurrentTarget(signal?: AbortSignal, readText: "auto" | "always" | "never" = "auto", maxDimension = AUTO_IMAGE_MAX_DIMENSION, targetOverride?: ResolvedTarget, includeImage = true): Promise<CaptureResult> {
	const state = operationState();
	const previousTarget = state.currentTarget;
	let target = targetOverride ?? await resolveCurrentTarget(signal);
	target = await ensureTargetWindowId(target, signal);
	if (includeImage && maxDimension === AUTO_IMAGE_MAX_DIMENSION && currentPlatformBackend.name === "macos"
		&& !currentPlatformBackend.isBrowserApp(target.appName, target.bundleId)) {
		maxDimension = EXPLICIT_IMAGE_MAX_DIMENSION;
	}
	const look = await performLook(target, state.pixelsOnly ? { maxDimension: EXPLICIT_IMAGE_MAX_DIMENSION, readText: "never", includeImage: true } : { maxDimension, readText, includeImage }, signal);
	if (semanticMacState(state)) delete look.image;
	return adoptWindowCapture(target, look, previousTarget);
}

function adoptWindowCapture(target: ResolvedTarget, look: LookResponse, baseTarget: CurrentTarget | undefined): CaptureResult {
	const state = operationState();
	const baseOutline = state.currentOutline;
	const outline = stabilizeRefs(baseTarget && sameRootIdentity(baseTarget, target) ? baseOutline : undefined, look.parsedOutline!);
	look.parsedOutline = outline;
	look.outline = outline.root;
	const capture = captureForLook(look);

	setCurrentTarget(target);
	state.currentCapture = capture;
	state.backgroundTextPoint = undefined;
	state.currentStateTarget = { pid: target.pid, windowId: target.windowId, windowRef: target.windowRef };
	state.currentLook = look;
	state.currentOutline = outline;
	state.currentNote = incompleteOutline(outline) ? undefined : noteFromLook(state.currentNote, outline, noteWindowForTarget(target, look));
	state.resourceKey = desktopResourceKey(target);
	state.epoch ??= resourceScheduler.epoch(state.resourceKey);

	return {
		target,
		capture,
		look,
		outline,
		activation: emptyActivation(),
	};
}

/** Offer visual evidence only for an unresolved single click on the identical, verified window frame. */
function screenshotClickInspection(result: CaptureResult, explicitDetail: boolean): { text: string; crop?: string } | undefined {
	const image = result.look.image;
	const receipt = clickReceipt(result.target);
	if (!image || receipt?.phase !== "background" || !receipt.verifiedWindow || !exactObservedWindow(result.look, result.target)) return;
	if (hasUnconfirmedSubmitAt(result.target, receipt.point)) {
		return {text:" If that click was Send or Submit, use this image to check for acceptance. A pending indicator or unchanged draft leaves the result unknown. Report the attempted submission and missing confirmation, then finish without another input."};
	}
	if (explicitDetail || hasLiveDraft(result.target) || !receipt.frameHash || frameFingerprint(image) !== receipt.frameHash) return;
	if (pictureChangedNear(receipt.picture, image.grid, {x:0,y:0,w:image.width,h:image.height}, 0) === true) return;
	const point = {x:Math.round(receipt.point.x * image.width), y:Math.round(receipt.point.y * image.height)};
	try { return inspectMissedLink(image, point); }
	catch { return; } // Optional inspection must not turn a dispatched action into a tool error.
}

export const PIXEL_ACTION_GUIDANCE = " Before leaving this screen, put visible facts you need later in observedFacts on the next act_ui call. Carry them to the target. If submitting, submit only once. Use one action with the image coordinates. Check the next image for the outcome.";
export const PIXEL_TYPING_GUIDANCE = " If the intended caret is visible, send typeText alone with this stateId. The helper will type into this window in the background.";

async function buildToolResult(
	tool: string,
	summary: string,
	result: CaptureResult,
	execution: ExecutionTrace,
	_signal?: AbortSignal,
	imageMode: ImageMode = operationState().currentImageMode ?? "auto",
	base?: { stateId: string; outline: Outline },
	explicitDetail = false,
): Promise<AgentToolResult<ComputerUseDetails>> {
	const state = operationState();
	if (state.pixelsOnly) {
		const image = result.look.image;
		if (!image?.jpegBase64) throw new Error("The target window did not supply a screenshot. Observe it again before acting.");
		const opened = (execution.rootDelta ?? []).filter(delta => delta.change === "appeared" && delta.pid === result.target.pid && delta.ref);
		const nextWindows = opened.map(delta => `New root: ${delta.kind} (${delta.ref}). Use observe_ui with this root and mode "pixels" to inspect its screenshot before another click.`);
		const typing = state.backgroundTextPoint ? PIXEL_TYPING_GUIDANCE : "";
		const inspection = screenshotClickInspection(result, explicitDetail);
		const message = `Screenshot only for ${result.target.windowRef ?? result.target.appName}. State ${result.capture.stateId}.` + PIXEL_ACTION_GUIDANCE + typing + (inspection?.text ?? "") + (nextWindows.length ? "\n" + nextWindows.join("\n") : "");
		return { content:[{type:"text", text:message}, {type:"image", mimeType:image.mimeType ?? "image/jpeg", data:image.jpegBase64},
			...(inspection?.crop ? [{type:"image" as const, mimeType:"image/png", data:inspection.crop}] : [])],
			details:{tool, pixelsOnly:true, ...(result.outline.observation && { observation:result.outline.observation }), root:{ref:result.target.windowRef || result.target.appName}, target:{app:result.target.appName, bundleId:result.target.bundleId, pid:result.target.pid, windowId:result.target.windowId, windowTitle:result.target.windowTitle, windowRef:result.target.windowRef},
				capture:{...result.capture, coordinateSpace:"window-relative-screenshot-pixels",
					...(result.look[nativeCaptureStart] !== undefined && { [nativeCaptureStart]:result.look[nativeCaptureStart] })}, view:"full", activation:result.activation,
				lookId:result.look.lookId, // Forsion patch, see UPSTREAM.md (Live steps)
				execution, config:getComputerUseConfig()} };
	}
	const fallbackReason = execution.pressUnconfirmed === "current_screenshot"
		? { reason: "fallback_recovery" as const, message: "Nothing in the page changed after this press, so a current screenshot is attached." }
		: execution.earlierPressTookEffect === "picture"
		? { reason: "fallback_recovery" as const, message: "The picture around the pressed element changed since the earlier press, so a current screenshot is attached." }
		: imageFallbackReason(tool, result, imageMode);
	const transition = base ? changesBetween(base.outline, result.outline) : undefined;
	const useDiff = Boolean(transition && !transition.useFullView);
	const folded = foldToBudget(result.outline);
	const renderedNote = renderNote(state.currentNote);

	const details: ComputerUseDetails = {
		tool,
		...(result.outline.observation && { observation: result.outline.observation }),
		target: {
			app: result.target.appName,
			bundleId: result.target.bundleId,
			pid: result.target.pid,
			windowTitle: result.target.windowTitle,
			windowId: result.target.windowId,
			windowRef: result.target.windowRef ?? state.currentTarget?.windowRef,
			nativeWindowRef: result.target.nativeWindowRef ?? state.currentTarget?.nativeWindowRef,
		},
		capture: {
			stateId: result.capture.stateId,
			width: result.capture.width,
			height: result.capture.height,
			scaleFactor: result.capture.scaleFactor,
			timestamp: result.capture.timestamp,
			coordinateSpace: "window-relative-screenshot-pixels",
			...(result.capture.overlays ? { overlays: result.capture.overlays } : {}),
		},
		lookId: result.look.lookId,
		view: useDiff ? "diff" : "full",
		baseStateId: transition ? base?.stateId : undefined,
		changes: useDiff ? transition?.changes : undefined,
		viewReason: transition?.useFullView ? transition.reason : undefined,
		renderedOutline: folded.text,
		outline: serializeOutline(result.outline),
		note: state.currentNote,
		activation: result.activation,
		execution,
		status: "ok",
		config: getComputerUseConfig(),
		helper: runtimeState.helperDiagnostics,
		imageReason: fallbackReason?.reason,
	};

	// Console piggyback: when a CDP connection is active for this browser
	// window, surface console output collected since the last tool result.
	let consoleText = "";
	if (currentPlatformBackend.isChromeFamilyApp(result.target.appName, result.target.bundleId)) {
		const tab = await cdpTabForWindow(result.target.windowTitle, result.target.framePoints);
		const entries = tab?.drainConsole() ?? [];
		if (entries.length > 0) {
			details.console = entries;
			consoleText = `\n\nBrowser console since the last action:\n${entries.map((entry) => `[${entry.level}] ${entry.text}`).join("\n")}`;
		}
	}

	const noteText = renderedNote ? `\n\n${renderedNote}` : "";
	// The model must echo capture.stateId into follow-up tools. Exposing only the
	// helper-internal lookId here makes a plausible but invalid stateId easy to use.
	const renderedChanges = useDiff ? renderChanges(transition!.changes) : "";
	const outlineText = useDiff
		? `\n\nChanges (${transition!.changedNodeCount}, ${base!.stateId} → ${result.capture.stateId}):\n${renderedChanges || "(no element changes)"}\nUse stateId ${result.capture.stateId} for subsequent actions and queries.`
		: `\n\nOutline (${folded.nodeCount} nodes, stateId ${result.capture.stateId}${transition?.reason ? `, full view: ${transition.reason}` : ""}${folded.truncated ? ", folded output truncated" : ""}):\n${folded.text}`;
	const fallbackText = fallbackReason?.message ? `\n\n${fallbackReason.message}` : "";
	const coverage = incompleteNote(result.outline, !!fallbackReason && !!result.look.image?.jpegBase64);
	const deltaText = rootDeltaLines(execution).join("\n");
	const content: AgentToolResult<ComputerUseDetails>["content"] = [{ type: "text", text: `${coverage}${summary}${deltaText ? `\n${deltaText}` : ""}${consoleText}${noteText}${outlineText}${fallbackText}` }];
	if (fallbackReason && result.look.image?.jpegBase64) {
		content.push({ type: "image", data: result.look.image.jpegBase64, mimeType: result.look.image.mimeType ?? "image/jpeg" });
		const inspection = screenshotClickInspection(result, explicitDetail);
		if (inspection) {
			content.push({ type: "text", text: inspection.text });
			if (inspection.crop) content.push({ type: "image", mimeType: "image/png", data: inspection.crop });
		}
	}

	return { content, details };
}

type NativePreparedAction = Exclude<PreparedAction, { action: "wait" }>;

function currentLookOrThrow(): LookResponse {
	const state = operationState();
	if (!state.currentLook || !state.currentCapture) {
		throw new Error("No current look. Call observe_ui first, then act using refs or coordinates from that look.");
	}
	return state.currentLook;
}

function ensurePointIsInLookImage(x: number, y: number, look: LookResponse, errorPrefix = "Coordinates"): void {
	if (!look.image?.jpegBase64) {
		throw new Error(`${errorPrefix} require an image-bearing root. This look is outline-only; use an @e ref with a semantic action or observe an image-bearing root.`);
	}
	if (!Number.isFinite(x) || !Number.isFinite(y)) {
		throw new Error(`${errorPrefix} must be finite numbers.`);
	}
	if (x < 0 || y < 0 || x >= look.image.width || y >= look.image.height) {
		throw new Error(`${errorPrefix} (${Math.round(x)},${Math.round(y)}) are outside the latest look image bounds (${look.image.width}x${look.image.height}). Call observe_ui again and retry.`);
	}
}

function modelRefForRootDelta(delta: NonNullable<HelperActResult["rootDelta"]>[number]): string | undefined {
	if (!delta.ref) return undefined;
	if (delta.ref.startsWith("@r")) return delta.ref;
	for (const record of runtimeState.windowRefs.values()) {
		if (record.pid === delta.pid && (!delta.windowId || record.windowId === delta.windowId)
			&& (record.nativeWindowRef === delta.ref || record.ref === delta.ref)) return record.ref;
	}
	const ref = `@r${runtimeState.nextRootRefIndex++}`;
	const current = operationState().currentTarget;
	const record: WindowRefRecord = {
		ref,
		appName: current?.pid === delta.pid ? current.appName : "Unknown App",
		bundleId: current?.pid === delta.pid ? current.bundleId : undefined,
		pid: delta.pid,
		windowTitle: delta.title ?? "(untitled)",
		nativeWindowRef: delta.ref,
		windowId: delta.windowId,
		framePoints: { x: 0, y: 0, w: 1, h: 1 },
		scaleFactor: 1,
		isMinimized: false,
		isOnscreen: true,
		isMain: false,
		isFocused: delta.change === "focused",
	};
	runtimeState.windowRefs.set(ref, record);
	runtimeState.windowRefByIdentity.set(windowRecordIdentity(record), ref);
	return ref;
}

function executionTraceFromAct(result: HelperActResult, policy = currentDeliveryPolicy()): ExecutionTrace {
	const rootDelta = result.rootDelta?.map((delta) => ({ ...delta, ref: modelRefForRootDelta(delta) }));
	return executionTrace("act", result.performed?.delivery === "ax" ? "stealth" : "default", {
		// Repainting alone cannot establish whether the intended control handled the input.
		outcome: result.performed?.verification === "pixels" && result.outcome === "worked" ? "unknown" : result.outcome,
		performed: result.performed,
		evidence: result.evidence,
		error: result.error,
		stoppedAt: result.stoppedAt,
		rootDelta,
		delivery: result.performed?.delivery,
		deliveryPolicy: policy,
	});
}

function nativeDispatchKind(request: PlatformActRequest) {
	if (currentPlatformBackend.name === "macos" && request.action === "typeText" && "x" in request.target &&
		request.params.delivery === "pid" && request.expectedWindowId !== undefined) {
		return request.params.text.length === 0 ? "empty_window_text" : "window_text";
	}
	return "dispatch";
}

function guardNativeDraft(requests: PlatformActRequest[], send: () => Promise<HelperActResult>): Promise<HelperActResult> {
	const state = operationState();
	const target = state.currentTarget;
	const look = state.currentLook;
	if (!target || !look || requests.some(r => r.pid !== target.pid)) return send();
	const draft = currentPlatformBackend.name === "macos" && target.bundleId !== "com.google.Chrome" &&
		exactObservedWindow(look, target) && requests.every(r => r.expectedWindowId === target.windowId);
	return guardNativeRecovery(target, requests, draft ? () => guardDraftSubmission(target, look, requests, send) : send, look);
}

function sendNativeAction(request: PlatformActRequest, options: { signal?: AbortSignal; timeoutMs?: number }): Promise<HelperActResult> {
	return guardNativeDraft([request], () => {
		beginActDispatch(nativeDispatchKind(request));
		return currentPlatformBackend.act(request, options);
	});
}

/**
 * A coordinate scroll about to go out as real wheel input (macOS). Two things first:
 * 1. Send a zero-distance wheel event to the same point. Measured with a smooth-scrolling mouse utility
 *    running (Mos): the first wheel event aimed at a window that was not the previous scroll target never
 *    reaches the app (0 events, 6 runs out of 6, even seconds after the app came forward), while the next
 *    one does; a zero-distance event absorbs that and scrolls nothing. Without such a utility it is a
 *    no-op that costs one helper round trip.
 * 2. Undo what that utility will do to the real one (reversed direction, multiplied distance); see
 *    `src/wheel.ts`. Returns the action to send.
 */
async function wheelAction(target: ResolvedTarget, action: NativePreparedAction, signal?: AbortSignal, policy: DeliveryPolicy = "foreground"): Promise<NativePreparedAction> {
	if (currentPlatformBackend.name !== "macos" || action.action !== "scroll" || !("x" in action.target)) return action;
	const primer: NativePreparedAction = { ...action, params: { scrollX: 0, scrollY: 0 } };
	await sendNativeAction(helperActRequest(target, primer, policy), { signal, timeoutMs: COMMAND_TIMEOUT_MS }).catch(() => undefined);
	const fix = await wheelFix(target.pid);
	const params = action.params as { scrollX: number; scrollY: number };
	return { ...action, params: { scrollX: applyWheelFix(params.scrollX, fix), scrollY: applyWheelFix(params.scrollY, fix) } };
}

/**
 * Forsion patch, see UPSTREAM.md. The element the last AXPress went to. An AXPress that lands can look exactly like one
 * that did nothing, and replaying it could submit twice, so nothing is retried here: the press stays one press, and the
 * model pressing the same element again is what sends a real click. That click stays the route for the element until
 * another one is pressed.
 * Forgotten again once the page shows the press acting: then the same element pressed again is a new press, not a
 * retry, and goes out through accessibility like the first. Without that a stepper, a "next page" or an "add" button
 * took the foreground from its second press on (real machine 11-14: presses of one button moved the real pointer and
 * raised the window). Two places forget it, both in performDesktopTransaction:
 * - right after the press, when its own result shows the page changed (pressConfirmed);
 * - when the model presses the element again and the page it is looking at differs from the one before that press
 *   (pressBaseline), which covers a page that answers late and a call that could not read the page back.
 * "Changed" is webContentChanged(..., { effectOnly: true }), or a window appearing or closing. An AXPress puts focus on
 * its element whether or not anything happens, so focus alone keeps the old rule: the repeat is the real click.
 * Only a call whose actions are all presses of that one element is judged this way: a single press, or the same element
 * pressed several times in a row, which all go the way the first went (`pressedInCall` at helperAct). With anything
 * else in the call, what the page shows cannot be put down to the press, so nothing is confirmed and no baseline is
 * kept: the old rule. The same goes for a call that reaches the element after other actions.
 * A press that showed nothing at all is not touched by this (unconfirmedPress has its own rule).
 * act_ui and jev_ui share it: Jev sends its actions through the same executor.
 * ponytail: a page that changes by itself (a clock, a live feed) reads as acting, so on such a page an element whose
 * AXPress does nothing no longer gets the real click by being pressed again. Read the tree once more right before the
 * press and compare against that if it matters.
 * ponytail: one slot for all windows, as before. Calls on two apps at once can take the slot from each other; a call
 * only clears or confirms what its own press put there, so the loser falls back to the old rule.
 */
let lastAccessibilityPress: string | undefined;

/**
 * Forsion patch, see UPSTREAM.md. The page as the model saw it before the press in lastAccessibilityPress. Stored as soon
 * as that press is sent, not when its result is read: a call that cannot read the page back leaves through the error
 * path, and without a baseline the next press of the element went out as a real click although the first had acted
 * (live cudeskrepeat 155037, 2026-11-14: `expect` was scoped to the text node the press replaced). Dropped when the
 * result shows the press acting, or showing nothing at all (unconfirmedPress takes over), and spent by the one repeat
 * it answers (pressActedSince).
 */
let pressBaseline: { key: string; outline: Outline } | undefined;

/** The identity lastAccessibilityPress holds for a node: the same string prepareAction puts in `accessibilityPress`. */
function pressKeyFor(target: ResolvedTarget, node: OutlineNode): string {
	return `${target.pid}:${target.windowId}:${[node.role, node.title, node.description].join("\u0000")}`;
}

/**
 * Forsion patch, see UPSTREAM.md. The AXPress whose result showed nothing changing, kept until the next action. The page
 * was asked before it was read (the helper's webFlush) and its window was brought forward where allowed, and still
 * nothing in it moved: whether the press landed is unknown, so nothing is sent again by itself. If the next action is
 * the model pressing that element again, the window is read once more and compared with what is kept here before the
 * real click goes out (earlierPressTookEffect).
 * `outline` is the page before the press; `picture` and `rect` are the screenshot that went out with the result and
 * where the element is in it.
 */
let unconfirmedPress: { key: string; outline: Outline; picture?: PictureGrid; rect?: OutlineRect } | undefined;

/** Forsion patch. PI_COMPUTER_USE_WEB_FLUSH=0 reads web windows without asking the page first: the negative control of web-covered.check.mjs, and the way out if the hit-test ever upsets an app. */
function webFlushEnabled(): boolean {
	return process.env.PI_COMPUTER_USE_WEB_FLUSH !== "0";
}

/**
 * Forsion patch, see UPSTREAM.md. `pressedInCall` holds, for each element this call has pressed, the way its first press
 * in the call went. The model put those presses in one call before it saw what any of them did, so a later one is not a
 * retry of an earlier one: it goes the same way, whatever was pressed in between. An AXPress stays an AXPress (not the
 * real click a repeat in a later call gets); a real click stays a real click (the element already showed that its
 * AXPress does nothing, and another element pressed in between must not send it back to accessibility).
 */
async function helperAct(
	target: ResolvedTarget,
	action: NativePreparedAction,
	headless: boolean,
	signal?: AbortSignal,
	pressedInCall?: Map<string, "accessibility" | "real">,
	keysFollow = false,
): Promise<ExecutionTrace> {
	const checked = (candidate: HelperActResult): HelperActResult => {
		if (!candidate || !["worked", "didnt", "unknown"].includes(candidate.outcome)) {
			throw new Error("Helper act returned an invalid result without an outcome.");
		}
		return candidate;
	};
	const textTimeout = "text" in action.params ? action.params.text.length * 25 + 4_000 : COMMAND_TIMEOUT_MS;
	const timeoutMs = Math.max(COMMAND_TIMEOUT_MS, textTimeout);
	if (currentPlatformBackend.name === "windows" && !headless &&
		(isBackgroundPointer(action) || (action.action === "drag" && "x" in action.target))) {
		// A normal foreground gesture stays physical while this exact window
		// owns focus. Every other window gets one target-scoped attempt.
		// An unsupported control can use the ordinary, allowed foreground
		// route on this desktop only when the helper sent no input.
		if (target.isOnscreen && await targetHoldsFocus(target, signal)) {
			const request = helperActRequest(target, action, "foreground");
			Object.assign(request.params, { preserveFocus: true });
			const result = checked(await sendNativeAction(request, { signal, timeoutMs }));
			return executionTraceFromAct(result, "foreground");
		}
		let result: HelperActResult;
		try {
			result = checked(await sendNativeAction(helperActRequest(target, action, "background"), { signal, timeoutMs }));
		} catch (error) {
			if ((error as { code?: string })?.code !== "foreground_required" || !target.isOnscreen) throw error;
			const foreground = checked(await sendNativeAction(helperActRequest(target, action, "foreground"), { signal, timeoutMs }));
			const trace = executionTraceFromAct(foreground, "foreground");
			trace.backgroundFirst = true;
			trace.escalatedToForeground = true;
			trace.escalationReason = "foreground_required";
			trace.backgroundAttempt = { outcome: "foreground_required", reason: error instanceof Error ? error.message : String(error) };
			return trace;
		}
		const trace = executionTraceFromAct(result, "background");
		trace.backgroundFirst = true;
		if (!trace.error && trace.outcome !== "worked") {
			trace.recoveryHint = "Inspect the successor screenshot or a newly opened window to verify the result before sending another action.";
		}
		return trace;
	}
	if (currentPlatformBackend.name === "macos" && !target.isOnscreen) headless = true;
	const macos = currentPlatformBackend.name === "macos";
	const pointer = isBackgroundPointer(action) || (macos && "x" in action.target &&
		(action.action === "click" || action.action === "press"));
	const look = currentLookOrThrow();
	const point = macos && pointer && action.action !== "scroll" && "x" in action.target && look.image
		? { x: action.target.x / look.image.width, y: action.target.y / look.image.height } : undefined;
	let receipt = clickReceipt(target);
	if (point) guardVoiceClick(target, point, look.image);
	if (receipt?.phase === "blocked") throw recoveryExhausted("No input sent. The exact window could not be recovered. Report the blocked step.");
	if (receipt?.phase === "raising") throw new Error("No input sent. Recovery for this window is unavailable. Stop and report the blocked step.");
	if (receipt && receipt.phase !== "foreground" && point && look.image && "x" in action.target
		&& pictureChangedNear(receipt.picture, look.image.grid, { x: action.target.x, y: action.target.y, w: 1, h: 1 })) {
		forgetClick(target);
		receipt = undefined;
	}
	const same = point && receipt && sameClick(point, receipt.point);
	const recoveryCall = `ensure_app(${JSON.stringify({ ...(target.bundleId ? {bundleId: target.bundleId} : {app: target.appName}), foregroundRoot: target.windowRef })})`;
	const strict = isHeadlessMode();
	if (same && receipt?.phase === "sent") throw recoveryExhausted("No input sent. Foreground recovery for this control is unavailable. Stop and report the blocked step.");
	if (same && receipt?.phase === "background" && receipt.retries >= 2) {
		if (strict || !receipt.verifiedWindow || receipt.repeatRefused) throw recoveryExhausted("No input sent. Repeated background click could not be verified. Stop and report the blocked step.");
		receipt.repeatRefused = true;
		throw new Error(`No input sent. This control has already been clicked twice without confirmation. For an attempted submission or a background-only task, stop and report the unresolved result. For reversible navigation, if switching windows is acceptable, use ${recoveryCall} once and inspect the new screenshot.`);
	}
	if (point && receipt?.phase === "foreground") {
		receipt.phase = "blocked";
		if (headless || !await targetHoldsFocus(target, signal)) throw new Error("No input sent. The recovered window lost focus. Stop and report the blocked step.");
		const recovered = receipt;
		const sent = checked(await sendNativeAction({ ...helperActRequest(target, action, "foreground"), recoveredWindow: target.windowId }, { signal, timeoutMs })
			.catch(error => { if (isPausedForUser(error)) recovered.phase = "foreground"; throw error; }));
		const trace = executionTraceFromAct(sent, "foreground");
		// The helper refused before any input. The recovered window stays usable after a new observation.
		const unsent = trace.error?.code === "user_active" && sent.performed?.inputDispatch === "none";
		if (unsent) receipt.phase = "foreground";
		if (!trace.error) { receipt.phase = "sent"; receipt.point = point; receipt.picture = look.image?.grid; }
		trace.backgroundFirst = true;
		trace.escalatedToForeground = true;
		trace.escalationReason = "verified_window_recovery";
		if (trace.outcome === "worked") forgetClick(target);
		else if (unsent) trace.recoveryHint = "No input was sent because the user was using this computer. Observe the window again after the user stops, then continue.";
		else trace.recoveryHint = "Inspect the returned screenshot. If the requested result is still missing, stop and report the blocked step.";
		return trace;
	}
	if (!point || !same) forgetClick(target);

	const pressKey = currentPlatformBackend.name === "macos" && (action.action === "press" || action.action === "click") && action.accessibilityPress !== undefined
		? `${target.pid}:${target.windowId}:${action.accessibilityPress}`
		: undefined;
	const inCall = pressKey !== undefined ? pressedInCall?.get(pressKey) : undefined;
	const accessibilityPress = pressKey !== undefined && (inCall ? inCall === "accessibility" : pressKey !== lastAccessibilityPress);
	// The repeat is the real click the result promised. Through background first it can land as a hover-less pid click and then be replayed.
	const repeatedPress = pressKey !== undefined && !accessibilityPress;
	// Focus-following input can use the already focused window without raising it.
	// Every other macOS HID action needs the recovery receipt handled above.
	if (macos && action.usesCurrentFocus && (headless || !await targetHoldsFocus(target, signal))) {
		if (!headless && !signal?.aborted) noteMissingFocus(target, look.lookId);
		throw new Error("No keyboard input sent. The exact target window does not hold focus.");
	}
	if ((action.usesCurrentFocus || (!macos && (action.needsForeground || repeatedPress))) && !headless) {
		const sent = await wheelAction(target, action, signal);
		const foreground = checked(await sendNativeAction(helperActRequest(target, sent, "foreground"), { signal, timeoutMs }));
		if (repeatedPress && !inCall) pressedInCall?.set(pressKey!, "real");
		const trace = executionTraceFromAct(foreground, "foreground");
		trace.backgroundFirst = false;
		return trace;
	}
	try {
		const initialPolicy = headless || accessibilityPress ? "ax_only" : "background";
		const sent = pointer ? await wheelAction(target, action, signal, initialPolicy) : action;
		const result = checked(await sendNativeAction(helperActRequest(target, sent, initialPolicy), { signal, timeoutMs }));
		if (accessibilityPress) { // only once the helper answered: a stale ref sent nothing
			lastAccessibilityPress = pressKey;
			if (!inCall) pressedInCall?.set(pressKey!, "accessibility");
		}
		if (pointer) result.outcome = backgroundPointerOutcome(result, target.pid);
		// A static picture or an absent value change does not prove that no input was sent.
		if (!macos && !point && result.performed?.inputDispatch === "none" && result.error?.code !== "user_active" && canRetryInForeground(action, result.outcome, headless)) {
			const retry = pointer ? await wheelAction(target, action, signal) : action;
			const foreground = checked(await sendNativeAction(helperActRequest(target, retry, "foreground"), { signal, timeoutMs }));
			const trace = executionTraceFromAct(foreground, "foreground");
			trace.backgroundFirst = true;
			trace.escalatedToForeground = true;
			trace.escalationReason = "side_effect_free_didnt";
			trace.backgroundAttempt = { outcome: "didnt", reason: "The helper confirmed that no background input was sent." };
			return trace;
		}
		const trace = executionTraceFromAct(result, "background");
		trace.backgroundFirst = true;
		trace.accessibilityPress = accessibilityPress;
		if (point && !trace.error && (trace.outcome !== "worked" || (keysFollow && !await targetHoldsFocus(target, signal)))
			&& (trace.delivery === "pid" || trace.delivery === "ax")
			&& !trace.rootDelta?.some(delta => delta.change === "appeared" || delta.change === "closed")) {
			const exact = exactObservedWindow(look, target);
			const plainClick = action.action === "click" && (action.params.button ?? "left") === "left" && (action.params.clickCount ?? 1) === 1;
			const inspectable = plainClick && !keysFollow && trace.outcome !== "worked" && look.image;
			rememberClick(target, point, look.image?.grid, exact, inspectable ? frameFingerprint(inspectable) : undefined);
			// An unrelated repaint cannot clear the repeat guard or justify raising the window.
			if (operationState().pixelsOnly && target.isOnscreen && result.outcome === "worked" && !keysFollow) return trace;
			trace.recoveryHint = hasLiveDraft(target) ? "Check the current screenshot in place. If this may have submitted a draft, report any missing confirmation and finish." : !exact ? "The original window identity could not be verified. If the requested result is missing, stop the blocked step." : strict
				? "If the requested change is absent after observing, stop and report the blocked step. Foreground input is unavailable for this operation."
				: target.isOnscreen && !same
				? "Check this window in place. If needed, use observe_ui on its root in pixels mode. A visible caret allows background typing. After Send or Submit, check once and report any remaining uncertainty."
				: `After Send or Submit, or when the task must stay in the background, observe this root once in place and report any remaining uncertainty. For reversible navigation only, if the change is absent and switching windows is acceptable, use ${recoveryCall} once and inspect the fresh image. It can switch Spaces.`;
		} else if (point) forgetClick(target);
		return trace;
	} catch (error) {
		const code = (error as Error & { code?: string })?.code;
		// Windows rejects coordinate setText before input. A UIA ref may already have accepted the write.
		if (code !== "foreground_required" || headless || macos || (action.action === "setText" && !("x" in action.target))) throw error;
		const foreground = checked(await sendNativeAction(helperActRequest(target, action, "foreground"), { signal, timeoutMs }));
		const trace = executionTraceFromAct(foreground, "foreground");
		trace.backgroundFirst = true;
		trace.escalatedToForeground = true;
		trace.escalationReason = code;
		trace.backgroundAttempt = { outcome: "foreground_required", reason: error instanceof Error ? error.message : String(error) };
		return trace;
	}
}

function exactObservedWindow(look: LookResponse, target: CurrentTarget): boolean {
	return target.windowId > 0 && look.window.windowId === target.windowId && (look.window.rootRef === `cgwindow:${target.pid}:${target.windowId}`
		|| (look.window.metadata?.pairing as { confidence?: string } | undefined)?.confidence === "exact");
}

function helperActRequest(target: ResolvedTarget, action: NativePreparedAction, policy = currentDeliveryPolicy()): PlatformActRequest {
	const look = currentLookOrThrow();
	const delivery = nativeInputDelivery(policy);
	const windowsAddress = currentPlatformBackend.name === "windows" && operationState().pixelsOnly &&
		/^chrome(?:\.exe)?$/i.test(target.appName) && (action.action === "keypress" || action.action === "typeText");
	const base = { lookId: look.lookId, pid: target.pid, target: action.target, policy,
		...(currentPlatformBackend.name === "macos" && look.window.windowId > 0 ? { expectedWindowId: look.window.windowId } : {}),
		...(windowsAddress ? { windowsAddress: true, runId: currentOverlayRunId() } : {}),
		...(livePace.getStore() ? { livePace: true, clickAfterArrival: false } : {}),
	};
	return (() => {
		switch (action.action) {
			case "press":
			case "click": return { ...base, action: action.action, params: { ...action.params, delivery } };
			case "setText": return { ...base, action: action.action, params: { text: action.params.text, delivery } };
			case "typeText": return { ...base, action: action.action,
				...(operationState().verifyTextScreenshot && "x" in action.target && delivery === "pid" ? { verifyTextScreenshot: true } : {}),
				params: { text: action.params.text, delivery } };
			case "keypress": return { ...base, action: action.action, params: { keys: action.params.keys, delivery } };
			case "scroll": return { ...base, action: action.action, params: { scrollX: action.params.scrollX, scrollY: action.params.scrollY, delivery } };
			case "drag": return { ...base, action: action.action, params: { path: action.params.path, delivery } };
			case "moveMouse": return { ...base, action: action.action, params: { delivery } };
		}
	})();
}

function rootDeltaLines(execution: ExecutionTrace): string[] {
	return (execution.rootDelta ?? []).map((delta) => {
		const quotedTitle = delta.title ? ` ${JSON.stringify(delta.title)}` : "";
		const ref = delta.ref ? ` (${delta.ref.startsWith("@") ? delta.ref : `@${delta.ref}`})` : "";
		const sheetCount = typeof delta.metadata?.sheetCount === "number" && Number.isFinite(delta.metadata.sheetCount) ? Math.max(0, Math.trunc(delta.metadata.sheetCount)) : undefined;
		const flags = [delta.isModal ? "modal" : undefined, sheetCount ? `sheets=${sheetCount}` : undefined].filter(Boolean).join(", ");
		const suffix = `${quotedTitle}${flags ? ` (${flags})` : ""}${ref}`;
		if (delta.change === "appeared") return `New root: ${delta.kind}${suffix}`;
		if (delta.change === "closed") return `Root closed: ${delta.kind}${suffix}`;
		return `Root focused: ${delta.kind}${suffix}`;
	});
}

function windowDetails(app: HelperApp, window: HelperWindow, config: ReturnType<typeof getComputerUseConfig>): ListWindowsDetails["windows"][number] {
	const storedRef = storeWindowRefForAppWindow(app, window);
	return {
		app: app.appName,
		...(typeof window.metadata?.appDisplayName === "string" ? { appDisplayName: window.metadata.appDisplayName } : {}),
		bundleId: app.bundleId,
		pid: app.pid,
		kind: window.kind,
		windowTitle: window.title || "(untitled)",
		windowId: window.windowId,
		windowRef: storedRef.ref,
		nativeWindowRef: window.windowRef,
		framePoints: window.framePoints,
		scaleFactor: window.scaleFactor,
		isMinimized: window.isMinimized,
		isOnscreen: window.isOnscreen,
		isMain: window.isMain,
		isFocused: window.isFocused,
		isModal: window.isModal,
		sheetCount: platformRootSheetCount(window),
		role: window.role,
		subrole: window.subrole,
		pairing: platformRootPairing(window),
		zOrder: window.zOrder,
		browserUseAllowed: config.browser_use || !currentPlatformBackend.isBrowserApp(app.appName, app.bundleId),
		score: scoreWindow(window),
	};
}

function sortWindowDetails(windows: ListWindowsDetails["windows"]): ListWindowsDetails["windows"] {
	return windows.sort((a, b) => b.score - a.score || a.app.localeCompare(b.app) || a.windowTitle.localeCompare(b.windowTitle));
}

// Side effect: stores stable @r refs for discovered windows in runtimeState.
async function collectWindowDetails(apps: HelperApp[], config: ReturnType<typeof getComputerUseConfig>, signal?: AbortSignal): Promise<ListWindowsDetails["windows"]> {
	const perApp = await Promise.all(apps.map(async (app) => ({ app, windows: await listWindows(app.pid, signal) })));
	return sortWindowDetails(perApp.flatMap(({ app, windows }) => windows.map((window) => windowDetails(app, window, config))));
}

function collectBroadWindowDetails(roots: HelperWindow[], config: ReturnType<typeof getComputerUseConfig>): ListWindowsDetails["windows"] {
	const windows: ListWindowsDetails["windows"] = [];
	for (const window of roots) {
		if (!window.pid) continue;
		windows.push(windowDetails({ appName: window.appName ?? "Unknown App", bundleId: window.bundleId, pid: window.pid }, window, config));
	}
	return sortWindowDetails(windows);
}

async function windowDetailsForFind(query: FindParams, config: ReturnType<typeof getComputerUseConfig>, signal?: AbortSignal): Promise<ListWindowsDetails["windows"]> {
	if (currentPlatformBackend.name === "windows" && (query.text || query.app)) {
		const roots = await currentPlatformBackend.listRoots({ pid: query.pid, includeAppNames: true }, signal);
		const selected = roots.filter(root => {
			if (query.bundleId && normalizeText(root.bundleId ?? "") !== normalizeText(query.bundleId)) return false;
			if (!query.app) return true;
			const display = root.metadata?.appDisplayName;
			return windowsSearchNames(root.appName ?? "", typeof display === "string" ? display : undefined)
				.some(name => windowsAppName(name) === windowsAppName(query.app!));
		});
		for (const root of selected) if (root.pid !== undefined) noteContact(root.pid);
		return collectBroadWindowDetails(selected, config);
	}
	if (!query.app && !query.bundleId && !Number.isFinite(query.pid)) {
		const roots = await currentPlatformBackend.listRoots({}, signal);
		for (const root of roots) if (root.pid !== undefined) noteContact(root.pid); // Forsion patch, see UPSTREAM.md
		return collectBroadWindowDetails(roots, config);
	}
	const running = await listApps(signal);
	const named = currentPlatformBackend.name === "macos" && query.app
		? matchingRunningApps(running, query.app) : undefined;
	const filter = named ? { ...query, app: undefined } : query;
	const apps = (named ?? running).filter((app) => appMatchesWindowQuery(app, filter));
	return await collectWindowDetails(apps, config, signal);
}

async function performListWindows(params: FindParams, signal?: AbortSignal): Promise<AgentToolResult<ListWindowsDetails>> {
	const rawParams = params ?? {};
	const query: FindParams = {
		text: trimOrUndefined(rawParams.text),
		app: trimOrUndefined(rawParams.app),
		bundleId: trimOrUndefined(rawParams.bundleId),
		pid: Number.isFinite(rawParams.pid) ? Math.trunc(rawParams.pid!) : undefined,
		kind: rawParams.kind,
	};
	const config = getComputerUseConfig();
	const desktopForest = query.kind === "browser_page" ? [] : await windowDetailsForFind(query, config, signal);
	const includeBrowserPages = !query.pid && !query.bundleId && (!query.app || normalizeText(query.app) === "browser") && config.browser_use;
	const browserForest: ListWindowsDetails["windows"] = !includeBrowserPages ? [] : (await listCdpPageContexts().catch(() => []))
		.map((page) => ({
			app: "Browser",
			pid: 0,
			kind: "browser_page",
			windowTitle: page.title || page.url,
			windowRef: storeBrowserRootRef(page.contextId),
			framePoints: { x: 0, y: 0, w: 1, h: 1 },
			scaleFactor: 1,
			isMinimized: false,
			isOnscreen: true,
			isMain: false,
			isFocused: false,
			isModal: false,
			zOrder: Number.MAX_SAFE_INTEGER,
			browserUseAllowed: true,
			score: 0,
			url: page.url,
		}));
	const allRoots = [...desktopForest, ...browserForest];
	const forest = allRoots.filter((root) => !query.kind || root.kind === query.kind);
	const ranked = forest.map((root, order) => {
		const names = currentPlatformBackend.name === "windows" && root.kind !== "browser_page" ? windowsSearchNames(root.app, root.appDisplayName) : [root.app];
		return { root, order, match: query.text ? rankedTextMatch([...names, root.windowTitle], query.text) : { reason: "filter" as const, score: 1 } };
	})
		.filter((entry) => entry.match)
		.sort((a, b) => b.match!.score - a.match!.score || Number(b.root.isFocused) - Number(a.root.isFocused) || a.root.zOrder - b.root.zOrder || a.order - b.order);
	const totalMatches = ranked.length;
	const windows = ranked.slice(0, 12).map((entry) => entry.root);
	const details: ListWindowsDetails = { tool: "find_roots", query, windows, totalMatches, returned: windows.length, hasMore: totalMatches > windows.length, config };
	const lines = windows.map(formatWindowLine);
	const text = lines.length
		? `Found ${totalMatches} matching root${totalMatches === 1 ? "" : "s"}; returned ${windows.length}${totalMatches > windows.length ? ". Refine the filters for additional roots" : ""}. Use @r refs with observe_ui({ root: "@rN" }).\n${lines.join("\n")}`
		: query.text || query.app || query.bundleId || query.pid || query.kind
			? "No roots matched the supplied filters."
			: "No roots are currently visible to tangu-computer-use.";
	return { content: [{ type: "text", text }], details };
}

function normalizeImageMode(value: unknown): ImageMode {
	return value === "always" || value === "never" ? value : "auto";
}

function isBrowserContextId(contextId: string | undefined): contextId is string {
	return Boolean(contextId?.startsWith(BROWSER_CONTEXT_PREFIX));
}

function browserSnapshotTarget(snapshotId: string | undefined, ref: string | undefined): { contextId: string; backendNodeId?: number } | undefined {
	if (!snapshotId || !ref) return undefined;
	const record = savedStates.get(snapshotId);
	const snapshot = record?.value.kind === "browser" ? record.value.snapshot : undefined;
	const target = snapshot?.targets.find((candidate) => candidate.ref === ref);
	if (!snapshot || !target) return undefined;
	return { contextId: snapshot.contextId, backendNodeId: target.backendNodeId };
}

function browserContextForOperation(): string | undefined {
	const contextId = operationState().contextId;
	return isBrowserContextId(contextId) ? contextId : undefined;
}

async function withBrowserWrite<T>(contextId: string, work: () => Promise<T>): Promise<T> {
	const state = operationState();
	const targetId = contextId.slice(BROWSER_CONTEXT_PREFIX.length);
	const resourceKey = `cdp:${targetId}`;
	const baseEpoch = state.epoch ?? resourceScheduler.epoch(resourceKey);
	const result = await resourceScheduler.write(resourceKey, baseEpoch, async (nextEpoch) => {
		state.resourceKey = resourceKey;
		state.epoch = nextEpoch;
		return await work();
	});
	return result.value;
}

interface BrowserActionReceipt {
	action: UiAction;
	stamp?: string;
}

function browserActionHint(view: string, viewport: NonNullable<CdpPageSnapshot["viewport"]>, receipt?: BrowserActionReceipt): string {
	if (receipt?.action.action === "moveMouse") {
		const { x, y } = receipt.action;
		let location = "";
		if (viewport.stamp === receipt.stamp && x !== undefined && y !== undefined) {
			const px = (x - (viewport.origin?.x ?? 0)) * viewport.width / viewport.cssWidth;
			const py = (y - (viewport.origin?.y ?? 0)) * viewport.height / viewport.cssHeight;
			if (px >= 0 && px < viewport.width && py >= 0 && py < viewport.height) location = ` The pointer is near (${Number(px.toFixed(3))},${Number(py.toFixed(3))}) in this screenshot.`;
		}
		return `Pointer moved without clicking.${location} Read the tooltip or status line. If it confirms the target, locate its center in this fresh screenshot and use act_ui({view:"${view}",click:[x,y]}). If the label identifies a different tool, hover another candidate.`;
	}
	const stop = receipt?.action.action === "click" ? " If only one click was requested, stop here." : "";
	return `Input dispatched. Check the result in this screenshot.${stop} For a further requested step use {view:"${view}"}.`;
}

function browserClickHint(tool: string, detail: boolean, view?: string, region?: ObserveParams["region"], canClip?: boolean, inspectedPoint?: ObserveParams["focus"]): string {
	if (view && operationState().browserPanelZoom) {
		const click = `act_ui({view:"${view}",click:[x,y]})`;
		if (detail) {
			if (inspectedPoint) {
				const xy = `[${inspectedPoint.x},${inspectedPoint.y}]`;
				return `Detail view. Fresh screenshot at maximum zoom. Your inspection point is ${xy}. If that point is on the requested control, click it with act_ui({view:"${view}",click:${xy}}). Otherwise use the control’s actual position in this image or inspect a different region.`;
			}
			const further = region ? " Use focus:{x,y} in this panel if nearby controls are hard to distinguish." : "";
			return `Detail view.${region ? " Region: " + region + "." : ""} Click the target with ${click} in this image’s pixels.${further} If the target is absent, use this handle to inspect a different region.`;
		}
		if (canClip === false) return `At this page zoom, use ${click} in the full image or inspect it with magnify.`;
		const toolbar = tool === "launch_browser" ? `On a live icon-only toolbar, hover a candidate with act_ui({view:"${view}",hover:[x,y]}) before clicking. Read the application's tooltip or status line. If its description differs from the requested tool, inspect another candidate. Click after the visible label or description confirms it. On a static screenshot, use the visible pixels directly. ` : "";
		return `${toolbar}If you see the target, click with ${click}. For a small or crowded control, inspect its location with observe_ui({view:"${view}",focus:{x,y}}). If you can identify only the panel, use observe_ui({view:"${view}",region:POSITION}). POSITION is top-left, top, top-right, left, center, right, bottom-left, bottom or bottom-right. Use coordinates in the returned image.`;
	}
	if (view) {
		const click = `act_ui({view:"${view}",click:[x,y]})`;
		const focus = `observe_ui({view:"${view}",focus:{x,y}})`;
		let hint = `Click with ${click}. For a small target, inspect its region with ${focus}.`;
		if (detail) {
			hint = `Detail view. Click the target with ${click} using pixels in this image. If absent, report not found or return to the full view.`;
		} else if (tool === "launch_browser") {
			hint = `For a first click in a desktop screenshot or dense toolbar, inspect the most likely region once with ${focus}. Click in the returned detail. For a large isolated control use ${click} directly.`;
		}
		return hint;
	}
	let hint = "Use act_ui with coordinates from this image. For a small or crowded target, inspect its region first with observe_ui, this root, stateId and focus:{x,y}.";
	if (detail) {
		hint = "Detail view. Use act_ui with x/y directly in this image and its stateId. If the target is absent, observe this root again for the full image.";
	} else if (tool === "launch_browser") {
		hint = "For the first click in a desktop screenshot, canvas or dense toolbar, inspect the most likely region once with observe_ui using this root, stateId and focus:{x,y}. Then click directly in the detail with its new stateId. If you cannot identify the target, report it without guessing. Large isolated controls can be clicked directly.";
	}
	return hint;
}

function browserObservationResult(browser: CdpPageSnapshot, resourceKey: string, epoch: number, tool: string, base?: { stateId: string; outline: SerializedOutline }, observation?: { inspectedPoint?: ObserveParams["focus"]; receipt?: BrowserActionReceipt }): AgentToolResult<BrowserObservationDetails> {
	const { pixelImage, ...stored } = browser;
	const view = operationState().compactBrowserControls && pixelImage && stored.viewport ? viewPrefix + (++nextView).toString(36) : undefined;
	savedStates.set({ stateId: browser.snapshotId, resourceKey, epoch, value: { kind: "browser", view, snapshot: stored, outline: stored.outline } });
	if (pixelImage && stored.viewport) {
		const root = { ref:storeBrowserRootRef(stored.contextId), kind:"browser_page" as const, title:"", url:"" };
		const hint = tool === "act_ui" && view && operationState().browserPanelZoom
			? browserActionHint(view, stored.viewport, observation?.receipt)
			: browserClickHint(tool, !!stored.viewport.origin, view, stored.viewport.region, stored.viewport.canClip, observation?.inspectedPoint);
		return { content: [
			{ type:"text", text:`${tool} completed for ${root.ref}. State ${stored.snapshotId}. Screenshot only, ${stored.viewport.width} × ${stored.viewport.height} px. ${hint} Inspect the next image after each action.` },
			{ type:"image", mimeType:"image/png", data:pixelImage },
		], details:{ tool, kind:"browser_page", pixelsOnly:true, stateId:stored.snapshotId, view:"full", root, outline:stored.outline, renderedOutline:"" } };
	}
	const currentOutline = restoreOutline(browser.outline);
	const transition = base ? changesBetween(restoreOutline(base.outline), currentOutline) : undefined;
	const useDiff = Boolean(transition && !transition.useFullView);
	const folded = foldToBudget(currentOutline);
	const root = { ref: storeBrowserRootRef(browser.contextId), kind: "browser_page" as const, title: browser.title, url: browser.url };
	const details: BrowserObservationDetails = { tool, kind: "browser_page", stateId: browser.snapshotId, baseStateId: base?.stateId, view: useDiff ? "diff" : "full", changes: useDiff ? transition?.changes : undefined, root, outline: browser.outline, renderedOutline: folded.text };
	const viewText = useDiff
		? `Changes (${transition!.changedNodeCount}, ${base!.stateId} → ${browser.snapshotId}):\n${renderChanges(transition!.changes) || "(no element changes)"}\nUse stateId ${browser.snapshotId} for subsequent actions and queries.`
		: folded.text;
	const controls = browser.targets.filter(target => !viewText.includes(`${target.ref} `)).slice(0, 24);
	const pageText = browser.text.length <= 2400 ? browser.text
		: browser.text.slice(0, 1400) + `\n… read_text with ${currentOutline.root.ref} for more …\n` + browser.text.slice(-900);
	const controlHint = tool === "launch_browser" ? "\nUse act_ui with this stateId for all clicks and text entry on this page. To verify the result use observe_ui with this root." : "";
	const controlText = controls.length ? "\nControls in this state:\n" + controls.map(target =>
		`${target.ref} ${target.role} ${JSON.stringify(target.name.slice(0, 120))}`).join("\n") : "";
	return { content: [{ type: "text", text: `${tool} completed for ${root.ref} ${JSON.stringify(browser.title)}. State ${browser.snapshotId}.${controlHint}\n${viewText}${controlText}${pageText ? "\nPage text:\n" + pageText : ""}` }], details };
}

async function refreshBrowserSnapshot(contextId: string, tool: string, base?: { stateId: string; outline: SerializedOutline }, receipt?: BrowserActionReceipt, signal?: AbortSignal): Promise<AgentToolResult<BrowserObservationDetails>> {
	const browser = await cdpSnapshotForContext(contextId, operationState().browserSnapshot?.pixelsOnly || undefined);
	throwIfAborted(signal);
	if (!browser) throw new Error(`Browser root '${contextId}' is no longer available. Call find_roots and observe_ui again.`);
	const state = operationState();
	const resourceKey = state.resourceKey ?? `cdp:${browser.targetId}`;
	return browserObservationResult(browser, resourceKey, state.epoch ?? resourceScheduler.epoch(resourceKey), tool, base, { receipt });
}

function sliceText(value: string, offsetValue: unknown, _limitValue?: unknown): Pick<ReadTextDetails, "offset" | "limit" | "totalChars" | "hasMore" | "text"> {
	const offset = Math.max(0, Math.trunc(toFiniteNumber(offsetValue, 0)));
	const limit = UI_TEXT_PAGE_CHARS;
	const characters = Array.from(value);
	const end = Math.min(characters.length, offset + limit);
	return {
		offset,
		limit,
		totalChars: characters.length,
		hasMore: end < characters.length,
		text: offset >= characters.length ? "" : characters.slice(offset, end).join(""),
	};
}

async function performReadText(params: ReadTextParams, signal?: AbortSignal): Promise<AgentToolResult<ReadTextDetails>> {
	const ref = trimOrUndefined(params.ref);
	if (ref?.startsWith("@o")) {
		const page = readStoredOutput(ref, params.offset);
		if (!page) throw new Error(`Output ref '${ref}' is unavailable or was evicted. Rerun the focused query.`);
		const details: ReadTextDetails = { tool: "read_text", ref, ...page };
		const suffix = page.hasMore
			? `\n\ncontinue: read_text({ ref: "${ref}", offset: ${page.offset + page.limit} })`
			: page.complete ? "" : "\n\ncontinuation storage limit reached; rerun a more focused query for the remainder";
		return { content: [{ type: "text", text: `${page.text || "(empty output page)"}${suffix}` }], details };
	}
	const contextId = operationState().contextId;
	if (isBrowserContextId(contextId)) {
		const snapshot = operationState().browserSnapshot;
		if (!snapshot || snapshot.contextId !== contextId) throw new Error(`Browser state '${params.stateId}' is unavailable. Observe the browser root again.`);
		if (!ref) throw new Error("read_text requires an @e ref for browser contexts; use the outline root ref for whole-page text.");
		const outline = restoreOutline(snapshot.outline);
		const node = nodeByRef(outline, ref);
		if (!node) throw new Error(`Browser text ref '${ref}' is unavailable in this state.`);
		const collect = (current: OutlineNode): string[] => [outlineNodeLabel(current), ...current.text.map((item) => item.string), ...current.children.flatMap(collect)].filter(Boolean);
		const value = node === outline.root ? snapshot.text : [...new Set(collect(node))].join("\n");
		const sliced = sliceText(value, params.offset);
		const details: ReadTextDetails = { tool: "read_text", ref, ...sliced };
		return { content: [{ type: "text", text: sliced.text || "(empty text slice)" }], details };
	}

	validateStateId(params.stateId);
	if (!ref) throw new Error("read_text requires ref for desktop contexts. Call observe_ui/inspect_ui and use a text-bearing outline ref.");
	const node = outlineNodeByRef(ref);
	const state = operationState();
	if (!state.resourceKey || state.epoch === undefined) throw new Error("The observation has no live resource identity. Observe again.");
	const raw = (await resourceScheduler.readAt(state.resourceKey, state.epoch, async () => await currentPlatformBackend.readText({
		lookId: state.currentOutline!.lookId,
		elementRef: wireRefForNode(node),
		offset: Math.max(0, Math.trunc(toFiniteNumber(params.offset, 0))),
		limit: UI_TEXT_PAGE_CHARS,
	}, { signal, timeoutMs: COMMAND_TIMEOUT_MS }))).value;
	const text = raw.text;
	const details: ReadTextDetails = {
		tool: "read_text",
		ref,
		offset: raw.offset,
		limit: raw.limit,
		totalChars: raw.totalChars,
		hasMore: raw.hasMore,
		text,
	};
	return { content: [{ type: "text", text: text || "(empty text slice)" }], details };
}

function normalizeWaitTimeoutMs(value: unknown): number {
	return Math.max(100, Math.min(60_000, Math.trunc(toFiniteNumber(value, 10_000))));
}

function conditionScopeRef(params: WaitForParams | NonNullable<ActParams["expect"]>): string | undefined {
	const ref = trimOrUndefined(params.ref);
	const scopeRef = trimOrUndefined(params.scopeRef);
	if (ref && scopeRef) throw new Error("A UI condition accepts ref or scopeRef, not both.");
	return ref ?? scopeRef;
}

function validateCondition(params: WaitForParams | NonNullable<ActParams["expect"]>): { text?: string; role?: string; value?: string; scopeRef?: string; scopeExact: boolean; gone: boolean; timeoutMs: number } {
	const text = trimOrUndefined(params.text);
	const role = trimOrUndefined(params.role);
	const value = trimOrUndefined(params.value);
	const scopeRef = conditionScopeRef(params);
	if (!text && !role && !value) throw new Error("A UI condition requires text, role, or value.");
	if (role && !text && !value && !scopeRef) throw new Error("A role-only UI condition requires ref or scopeRef.");
	if (value && !params.ref) throw new Error("A value UI condition requires an exact ref.");
	return { text, role, value, scopeRef, scopeExact: Boolean(params.ref), gone: params.until === "absent", timeoutMs: normalizeWaitTimeoutMs(params.timeoutMs) };
}

function nodeWithinScope(node: OutlineNode, scopeRef: string | undefined, scopeExact: boolean): boolean {
	if (!scopeRef) return true;
	if (scopeExact) return node.ref === scopeRef;
	let current: OutlineNode | undefined = node;
	while (current) {
		if (current.ref === scopeRef) return true;
		current = current.parent;
	}
	return false;
}

function normalizedRole(value: string): string {
	return value.toLowerCase().replace(/^ax/, "").replace(/[ _-]+/g, "");
}

function platformRole(outline: Outline, role: string | undefined): string | undefined {
	if (!role) return undefined;
	return outline.nodes.find((node) => normalizedRole(node.role) === normalizedRole(role))?.role ?? role;
}

function outlineConditionPresent(outline: Outline, condition: ReturnType<typeof validateCondition>): boolean {
	return searchOutline(outline, condition.text, undefined, undefined, outline.nodes.length)
		.some((match) => (!condition.role || normalizedRole(match.node.role) === normalizedRole(condition.role)) && nodeWithinScope(match.node, condition.scopeRef, condition.scopeExact) && (!condition.value || normalizeText(match.node.value) === normalizeText(condition.value)));
}

/** act_ui's expect is matched in the accessibility tree only (the helper's axWaitFor). A window drawn as pixels (WeChat,
 * NetEase Cloud Music) exposes nothing there but its own title and title-bar buttons, so expect.text could never match: the
 * call would wait out timeoutMs and report a failure for an input that may well have worked (69651ff8: the comments did
 * open). Only that clear case is refused. Any text, any field that can take a value, any web area (built lazily), a scoped
 * condition or an expected text that is the window's own title still waits as before (Codex review). */
export function expectCannotMatch(outline: Pick<Outline, "root" | "nodes">, condition: { text?: string; value?: string; gone: boolean; scopeRef?: string }): boolean {
	if (condition.gone || condition.scopeRef || !(condition.text || condition.value)) return false;
	const root = outline.root;
	if (condition.text && [root.title, root.value, root.description].some((s) => normalizeText(s).includes(normalizeText(condition.text)))) return false;
	return !outline.nodes.some((node) => !node.pictureOnly && (node.canSetValue || node.isTextInput || /^(AX)?WebArea$/i.test(node.role)
		|| (node !== root && [node.title, node.value, node.description].some((s) => s?.trim()))));
}

function conditionScopeNode(outline: Outline, condition: ReturnType<typeof validateCondition>): OutlineNode | undefined {
	const scopeNode = condition.scopeRef ? nodeByRef(outline, condition.scopeRef) : undefined;
	if (condition.scopeRef && !scopeNode) throw new Error(`Condition scope ref '${condition.scopeRef}' is unavailable in this state.`);
	return scopeNode;
}

function browserConditionPresent(snapshot: CdpPageSnapshot, condition: ReturnType<typeof validateCondition>, wireRef?: string): boolean {
	const outline = restoreOutline(snapshot.outline);
	if (!condition.scopeRef) return outlineConditionPresent(outline, condition);
	const scopeRef = wireRef && outline.wireRefToRef.get(wireRef);
	return Boolean(scopeRef && outlineConditionPresent(outline, { ...condition, scopeRef }));
}

// Some helpers can only retire an in-flight transport read after it replies. Its late result cannot be published.
async function abortableVisualRead<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
	throwIfAborted(signal);
	let interrupt!: () => void;
	const interrupted = new Promise<never>((_, reject) => {
		interrupt = () => reject(new Error("Operation aborted."));
		signal.addEventListener("abort", interrupt, { once: true });
	});
	try { return await Promise.race([read(), interrupted]); }
	finally { signal.removeEventListener("abort", interrupt); }
}

function appendChangeDetail(content: AgentToolResult["content"], before?: ReturnType<typeof decodeScreenshot>, after?: ReturnType<typeof decodeScreenshot>): boolean {
	if (!before || !after || content.filter(block => block.type === "image").length !== 1) return false;
	const detail = compactChangeDetail(before, after);
	if (!detail) return false;
	content.push({ type: "text", text: `2× read-only detail of the changed area at (${detail.x}, ${detail.y}), size ${detail.w} × ${detail.h} on the original screen. Check each character of a requested number or reference against the pixels before reporting it.` });
	content.push({ type: "image", mimeType: "image/png", data: detail.data });
	return true;
}

// The loop reads only the full screenshot. The caller also sees the last click's magnified detail.
const liveDetails = new WeakMap<AgentToolResult, () => void>();
export function finishLiveDetail(result: AgentToolResult): void {
	const add = liveDetails.get(result);
	liveDetails.delete(result);
	add?.();
}

function appendWaitDetail(content: AgentToolResult["content"], before?: ReturnType<typeof decodeScreenshot>, after?: ReturnType<typeof decodeScreenshot>) {
	if (!appendChangeDetail(content, before, after)) {
		content.push({ type: "text", text: "For a small number or reference, inspect the text with observe_ui in pixels mode and magnify before reporting an uncertain character." });
	}
}

// A queued resource read may outlive the requested timeout. Late reads cannot publish a successor.
async function waitForWindowChange(params: WaitForParams, signal?: AbortSignal) {
	const state = operationState();
	const capture = validateStateId(params.stateId);
	const base = state.currentLook;
	const image = base?.image;
	const target = state.currentTarget;
	const key = state.resourceKey;
	const epoch = state.epoch;
	if (!params.stateId || !state.pixelsOnly || !target || !base || !image?.jpegBase64 || !key || epoch === undefined) {
		throw new Error("visualChange requires a native screenshot-only stateId. Observe the exact root in pixels mode first.");
	}
	if (target.windowId <= 0 && !target.nativeWindowRef) throw new Error("This screenshot has no stable window identity. Observe the exact root again.");
	if (["ref", "scopeRef", "role", "value", "text", "until"].some(field => Object.hasOwn(params, field))) {
		throw new Error("Use visualChange with stateId and optional timeoutMs only; element conditions require a separate wait.");
	}
	const timeoutMs = Math.min(25_000, normalizeWaitTimeoutMs(params.timeoutMs ?? 15_000));
	const frameRecord = target.windowRef && runtimeState.windowRefs.get(target.windowRef);
	if (!frameRecord) throw new Error("The observed root is unavailable. Observe the exact window again.");
	const exactTarget: ResolvedTarget = { ...frameRecord, ...target, nativeWindowRef: target.nativeWindowRef ?? base.window.rootRef };
	const request = { target: nativeWindowRequest(exactTarget), readText: "never" as const, includeImage: true, maxDimension: EXPLICIT_IMAGE_MAX_DIMENSION, flushWeb: false as const };
	const scheduler = resourceScheduler;
	const session = sessionLifetime.signal;
	const active = signal ? AbortSignal.any([session, signal]) : session;
	const deadline = AbortSignal.timeout(timeoutMs);
	const sampling = new AbortController();
	const budget = AbortSignal.any([active, deadline, sampling.signal]);
	let baselinePixels: ReturnType<typeof decodeScreenshot> | undefined;
	let finalPixels: ReturnType<typeof decodeScreenshot> | undefined;
	const changed = (look: LookResponse, keepPixels = false) => {
		if (look.window.windowId !== base.window.windowId || (base.window.rootRef && look.window.rootRef !== base.window.rootRef)) {
			throw new Error("The screenshot came from a different window. Observe the desired root again.");
		}
		const next = look.image;
		if (!next?.jpegBase64) throw new Error("No screenshot returned while waiting. Observe the target window again.");
		if (next.width !== image.width || next.height !== image.height) return true;
		if (next.jpegBase64 === image.jpegBase64 && next.mimeType === image.mimeType) return false;
		baselinePixels ??= decodeScreenshot({ mimeType: image.mimeType ?? "image/jpeg", data: image.jpegBase64 });
		const pixels = decodeScreenshot({ mimeType: next.mimeType ?? "image/jpeg", data: next.jpegBase64 });
		if (keepPixels) finalPixels = pixels;
		return !baselinePixels.data.equals(pixels.data);
	};
	let latest: { frame: LookResponse; changed: boolean } | undefined;
	const readOnlyPreview = currentPlatformBackend.name === "windows";
	const poll = async () => {
		while (true) {
			const sample = await scheduler.readAt(key, epoch, async () => {
				throwIfAborted(budget);
				return await currentPlatformBackend.observe({ ...request, sampleOnly: true }, { signal: budget, timeoutMs });
			});
			throwIfAborted(budget);
			const visibleChange = changed(sample.value, readOnlyPreview);
			latest = { frame: sample.value, changed: visibleChange };
			if (visibleChange) return;
			await sleep(400, budget);
		}
	};
	try {
		await abortableVisualRead(budget, poll);
	} catch (error) {
		throwIfAborted(active);
		if (!deadline.aborted) throw error;
		if (!latest) throw new Error("Timed out before a fresh screenshot was available. Observe the target window again.");
	} finally {
		sampling.abort();
	}

	if (readOnlyPreview) {
		// Windows look handles and geometry belong to a single helper process. Reading the isolated image
		// completes a verification task; a later input gets a fresh actionable look in the main helper.
		const preview = latest;
		const frame = preview?.frame.image;
		if (!preview || !frame) throw new Error("No Windows screenshot was available. Observe the exact window again.");
		const { value } = await scheduler.readAt(key, epoch, async () => {
			throwIfAborted(active);
			const found = preview.changed;
			const root = frameRecord.ref;
			const outcome = found ? "The window image changed." : `No visible change observed within ${timeoutMs}ms.`;
			const result: AgentToolResult<VisualWaitPreviewDetails> = {
				content: [
					{ type: "text", text: `${outcome} Read-only Windows screenshot of ${root}. Use it to verify the task. Before sending input, call observe_ui({root:"${root}",mode:"pixels"}) and use that observation's stateId and coordinates. No input was sent.` },
					{ type: "image", mimeType: frame.mimeType ?? "image/jpeg", data: frame.jpegBase64 },
				],
				details: { tool: "wait_for", pixelsOnly: true, readOnly: true, visualChange: true, root: { ref: root }, found, timedOut: !found },
			};
			if (found) appendWaitDetail(result.content, baselinePixels, finalPixels);
			return result;
		});
		return value;
	}

	// Start the final read at a valid epoch. A slow capture must not hold up a user action or session shutdown.
	// Only an unchanged epoch may publish it. Intermediate polling frames never enter the action cache.
	const captureMs = Math.min(2_500, timeoutMs);
	const finalBudget = AbortSignal.any([active, AbortSignal.timeout(captureMs)]);
	const look = await abortableVisualRead(finalBudget, async () => {
		const started = await scheduler.readAt(key, epoch, async () => {
			throwIfAborted(finalBudget);
			const read = currentPlatformBackend.observe({ ...request, ...(screenshotOnly(exactTarget) ? { screenshotOnly: true } : {}), preserveLiveTarget: true }, { signal: finalBudget, timeoutMs: captureMs });
			return { read };
		});
		return await started.value.read;
	});
	const materialized = await scheduler.readAt(key, epoch, async () => {
		throwIfAborted(active);
		const found = changed(look, true) || look.window.scaleFactor !== base.window.scaleFactor;
		const result = await buildToolResult("wait_for", "", adoptWindowCapture(exactTarget, look, target), executionTrace("wait", "stealth"), active, "always");
		const timedOut = !found && deadline.aborted;
		const text = found ? "The window image changed." : timedOut ? `No visible change observed within ${timeoutMs}ms.` : "A transient change disappeared before the final screenshot.";
		result.content.unshift({ type: "text", text: text + " Inspect the returned screenshot to verify the task result. No input was sent." });
		if (found) appendWaitDetail(result.content, baselinePixels, finalPixels);
		return { ...result, details: { ...result.details, baseStateId: capture.stateId, stateId: result.details.capture.stateId, visualChange: true, found, timedOut } };
	});
	return materialized.value;
}

async function performWaitFor(params: WaitForParams, signal?: AbortSignal): Promise<AgentToolResult<WaitForDetails | ComputerUseDetails | VisualWaitPreviewDetails>> {
	if (params.visualChange === true) return await waitForWindowChange(params, signal);
	const contextId = operationState().contextId;
	const condition = validateCondition(params);
	const { text, role, value, scopeRef, scopeExact, gone, timeoutMs } = condition;

	if (isBrowserContextId(contextId)) {
		const state = operationState();
		if (!state.resourceKey) throw new Error("The browser observation has no live resource identity. Observe again.");
		const baseSnapshot = state.browserSnapshot;
		if (!baseSnapshot) throw new Error("Browser wait requires a complete base observation.");
		const scope = conditionScopeNode(restoreOutline(baseSnapshot.outline), condition);
		const deadline = Date.now() + timeoutMs;
		let lastSnapshot: CdpPageSnapshot | undefined;
		let lastEpoch = state.epoch ?? resourceScheduler.epoch(state.resourceKey);
		const finish = (found: boolean, timedOut?: boolean): AgentToolResult<WaitForDetails> => {
			if (!lastSnapshot) throw new Error("Browser wait completed without an observation.");
			savedStates.set({ stateId: lastSnapshot.snapshotId, resourceKey: state.resourceKey!, epoch: lastEpoch, value: { kind: "browser", snapshot: lastSnapshot, outline: lastSnapshot.outline } });
			const successorOutline = restoreOutline(lastSnapshot.outline);
			const transition = changesBetween(restoreOutline(baseSnapshot.outline), successorOutline);
			const useDiff = !transition.useFullView;
			const renderedOutline = foldToBudget(successorOutline).text;
			const details: WaitForDetails = { tool: "wait_for", stateId: lastSnapshot.snapshotId, baseStateId: baseSnapshot.snapshotId, view: useDiff ? "diff" : "full", changes: useDiff ? transition.changes : undefined, found, gone: found && gone || undefined, timedOut, nodeCount: lastSnapshot.targets.length, text, role, value, scopeRef, outline: lastSnapshot.outline, renderedOutline };
			const message = found ? (gone ? "Condition disappeared." : "Condition appeared.") : `Timed out after ${timeoutMs}ms waiting for condition.`;
			const viewText = useDiff ? `${renderChanges(transition.changes) || "(no element changes)"}\nUse stateId ${lastSnapshot.snapshotId} for subsequent actions and queries.` : renderedOutline;
			return { content: [{ type: "text", text: `${message}\n${viewText}` }], details };
		};
		do {
			const scheduled = await resourceScheduler.read(state.resourceKey, async () => await cdpSnapshotForContext(contextId));
			lastSnapshot = scheduled.value;
			lastEpoch = scheduled.epoch;
			if (!lastSnapshot) throw new Error(`Browser root '${contextId}' is no longer available. Call find_roots and observe_ui again.`);
			const present = browserConditionPresent(lastSnapshot, condition, scope?.wireRef);
			if (present !== gone) return finish(true);
			await sleep(200, signal);
		} while (Date.now() < deadline);
		return finish(false, true);
	}

	const state = operationState();
	const baseView = { stateId: state.currentCapture!.stateId, outline: state.currentOutline! };
	if (incompleteOutline(baseView.outline)) throw new Error(incompleteNote(baseView.outline));
	let target = await resolveCurrentTarget(signal);
	target = await ensureTargetWindowId(target, signal);
	const scopeNode = conditionScopeNode(state.currentOutline!, condition);
	const raw = await currentPlatformBackend.waitFor({
		...nativeWindowRequest(target),
		lookId: state.currentOutline!.lookId,
		text,
		role: platformRole(state.currentOutline!, role),
		value,
		scopeRef: scopeNode ? wireRefForNode(scopeNode) : undefined,
		scopeExact,
		gone,
		timeoutMs,
	}, { signal, timeoutMs: timeoutMs + 2_000 });
	if (!state.resourceKey || state.epoch === undefined) throw new Error("The observation has no live resource identity. Observe again.");
	const refreshed = (await resourceScheduler.readAt(state.resourceKey, state.epoch, async () => await captureCurrentTarget(signal, "auto"))).value;
	const transition = changesBetween(baseView.outline, refreshed.outline);
	const useDiff = !transition.useFullView;
	const matches = searchOutline(refreshed.outline, text, role, undefined, 1);
	const foundTarget = matches[0];
	const incomplete = incompleteOutline(refreshed.outline);
	const image = incomplete && refreshed.look.image?.jpegBase64 ? refreshed.look.image : undefined;
	const details: WaitForDetails = {
		tool: "wait_for",
		...(refreshed.outline.observation && { observation: refreshed.outline.observation }),
		stateId: refreshed.capture.stateId,
		baseStateId: baseView.stateId,
		view: useDiff ? "diff" : "full",
		changes: useDiff ? transition.changes : undefined,
		found: raw.found && !(incomplete && gone),
		gone: !incomplete && raw.gone || undefined,
		timedOut: raw.timedOut || undefined,
		target: foundTarget ? serializeOutlineSearchMatch(foundTarget) : undefined,
		nodeCount: Number.isFinite(raw.nodeCount) ? Number(raw.nodeCount) : refreshed.outline.nodes.length,
		text,
		role,
		value,
		scopeRef,
		outline: serializeOutline(refreshed.outline),
		renderedOutline: foldToBudget(refreshed.outline).text,
	};
	const message = details.found ? (details.gone ? "Condition disappeared." : "Condition appeared.") :
		incomplete ? "The condition could not be confirmed." : `Timed out after ${timeoutMs}ms waiting for condition.`;
	const viewText = useDiff ? `${renderChanges(transition.changes) || "(no element changes)"}\nUse stateId ${refreshed.capture.stateId} for subsequent actions and queries.` : details.renderedOutline;
	return { content: [{ type: "text", text: `${incompleteNote(refreshed.outline, !!image)}${message}\n${viewText}` },
		...(image ? [{ type: "image" as const, data: image.jpegBase64, mimeType: image.mimeType ?? "image/jpeg" }] : [])], details };
}

function sameRootIdentity(a: CurrentTarget, b: CurrentTarget): boolean {
	if (a.pid !== b.pid) return false;
	if (a.windowId > 0 && b.windowId > 0) return a.windowId === b.windowId;
	if (a.nativeWindowRef && b.nativeWindowRef) return a.nativeWindowRef === b.nativeWindowRef;
	return normalizeText(a.windowTitle) === normalizeText(b.windowTitle);
}

const standardWindowButtons = new Set(["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"]);

// Some custom-drawn windows expose only their outer frame, OCR boxes and the standard window buttons.
// Keep every other native role (including static text, editable fields and lazy web areas) in visual mode.
function windowOnlyOutline(outline: Outline): boolean {
	if (outline.root.role !== "AXWindow" || outline.root.truncated) return false;
	return outline.nodes.every(node => node === outline.root || node.pictureOnly || standardWindowButtons.has(node.subrole)
		|| (node.role === "AXGroup" && !node.truncated && !node.title && !node.description && !node.value &&
			!node.actions.length && !node.canPress && !node.canFocus && !node.canSetValue &&
			!node.canScroll && !node.canIncrement && !node.canDecrement && !node.isTextInput));
}

/** Side effects: captures/updates current target, capture state, look, and parsed outline. */
async function performObserve(params: ObserveParams, signal?: AbortSignal, preserveNativeOutline = false): Promise<AgentToolResult<ComputerUseDetails | BrowserObservationDetails>> {
	const requestedRoot = typeof params.root === "string" ? params.root : undefined;
	if (requestedRoot && !/^@r\d+$/.test(requestedRoot)) throw new Error("observe_ui.root must be an exact @r ref issued by find_roots.");
	const browserContextId = requestedRoot ? runtimeState.browserContextByRoot.get(requestedRoot) : undefined;
	if (isBrowserContextId(browserContextId)) {
		const targetId = browserContextId.slice(BROWSER_CONTEXT_PREFIX.length);
		const resourceKey = `cdp:${targetId}`;
		if (params.focus !== undefined || params.region !== undefined) {
			const base = operationState().browserSnapshot;
			const baseEpoch = operationState().epoch;
			if (!base?.pixelsOnly || !base.viewport || base.contextId !== browserContextId || baseEpoch === undefined) {
				throw new Error("Focus requires the full screenshot stateId belonging to this browser root.");
			}
			const refreshDetail = !!(operationState().browserPanelZoom && params.focus && base.viewport.origin && !base.viewport.region);
			const focus = { center: params.focus, region: params.region, base: base.viewport, refreshDetail };
			const { value, epoch } = await resourceScheduler.readAt(resourceKey, baseEpoch,
				() => cdpSnapshotForContext(browserContextId, true, focus));
			if (!value) throw new Error("Browser root is no longer available.");
			return browserObservationResult(value, resourceKey, epoch, "observe_ui", undefined, { inspectedPoint: refreshDetail ? params.focus : undefined });
		}
		const { value, epoch } = await resourceScheduler.read(resourceKey, async () => {
			const browser = await cdpSnapshotForContext(browserContextId, params.mode === "pixels" || undefined);
			if (!browser) throw new Error(`Browser context '${browserContextId}' is no longer available. Call find_roots again.`);
			const image = !browser.pixelsOnly && params.mode === "visual" ? await cdpViewportForContext(browserContextId) : undefined;
			return { browser, image };
		});
		const { browser, image } = value;
		const observed = operationState();
		const baseViewport = observed.browserSnapshot?.viewport;
		if (baseViewport && observed.browserSnapshot?.pixelsOnly && ("samplePixels" in params || "magnify" in params)
			&& (observed.epoch !== epoch || baseViewport.stamp !== browser.viewport?.stamp
				|| baseViewport.width !== browser.viewport.width || baseViewport.height !== browser.viewport.height)) {
			throw new Error("The screenshot or viewport is stale. Observe the full image again before inspecting its coordinates.");
		}
		if (image) browser.viewport = image.geometry;
		const result = browserObservationResult(browser, resourceKey, epoch, "observe_ui");
		if (image) {
			result.content.push({ type: "text", text: `[image] Browser viewport ${image.geometry.width} × ${image.geometry.height} pixels. Use coordinates directly from this image with this stateId.` });
			result.content.push({ type: "image", mimeType: "image/png", data: image.data });
		}
		return result;
	}
	const state = operationState();
	const mode = params.mode ?? "fused";
	state.pixelsOnly = mode === "pixels";
	const image = mode === "semantic" ? "never" : (mode === "visual" || state.pixelsOnly) ? "always" : "auto";
	const defaultReadText = mode === "semantic" ? "never" : mode === "visual" ? "always" : "auto";
	const readText = params.readText ?? defaultReadText;
	state.currentImageMode = normalizeImageMode(image);
	const selection: ObserveTargetParams = { root: normalizeWindowSelector(params.root) };
	const requestedTarget = selection.root
		? await resolveTargetByWindowSelector(params.root!, signal)
		: await resolveTargetForObserve(signal);
	const imageMode = normalizeImageMode(image);
	const resourceKey = desktopResourceKey(requestedTarget);
	const scheduled = await resourceScheduler.read(resourceKey, async (epoch) => {
		state.resourceKey = resourceKey;
		state.epoch = epoch;
		return await captureCurrentTarget(signal, readText, imageMode === "always" ? EXPLICIT_IMAGE_MAX_DIMENSION : AUTO_IMAGE_MAX_DIMENSION, requestedTarget, imageMode !== "never");
	});
	const captureResult = scheduled.value;
	// Model @r refs are re-minted on re-resolution, so ref string equality
	// alone false-positives as drift for the same root; compare stable
	// identity against the resolved request too.
	if (!matchesObserveSelection(captureResult.target, selection) && !sameRootIdentity(captureResult.target, requestedTarget)) {
		throw new Error(
			`Observation target drifted from the requested selection. Requested ${requestedTarget.appName} — ${requestedTarget.windowTitle}, captured ${captureResult.target.appName} — ${captureResult.target.windowTitle}. Call observe_ui again or specify a more exact window title.`,
		);
	}
	if (!preserveNativeOutline && mode === "visual" && currentPlatformBackend.name === "macos" && captureResult.look.image?.jpegBase64 &&
		!currentPlatformBackend.isBrowserApp(captureResult.target.appName, captureResult.target.bundleId) && windowOnlyOutline(captureResult.outline)) {
		state.pixelsOnly = true;
	}
	const summary = `Observed ${mode} ${captureResult.target.windowRef ? `${captureResult.target.windowRef} ` : ""}${captureResult.target.appName} — ${captureResult.target.windowTitle}. Returned the latest outline state.`;
	return await buildToolResult("observe_ui", summary, captureResult, executionTrace("look", "stealth"), signal, imageMode,
		undefined, "magnify" in params && params.magnify !== undefined);
}

function currentOutlineOrThrow(stateId?: string): Outline {
	validateStateId(stateId);
	const outline = operationState().currentOutline;
	if (!outline) throw new Error("No observation outline is available. Call observe_ui first.");
	return outline;
}

function matchIsNonActionableStatic(match: OutlineSearchMatch): boolean {
	const node = match.node;
	return !node.canPress && !node.canFocus && !node.canSetValue && node.actions.length === 0 && !node.pictureOnly;
}

function shouldEscalateSearchOCR(matches: OutlineSearchMatch[], _text?: string): boolean {
	return matches.length === 0 || matches.every(matchIsNonActionableStatic);
}

/** Pure outline query unless a window selector is supplied, in which case current target selection may change. */
async function performSearchUi(params: SearchUiParams, signal?: AbortSignal): Promise<AgentToolResult<OutlineToolDetails>> {
	const state = operationState();
	let outline = currentOutlineOrThrow(params.stateId);
	const text = trimOrUndefined(params.text);
	const role = trimOrUndefined(params.role);
	const capability = trimOrUndefined(params.capability);
	if (!text && !role && !capability) throw new Error("search_ui requires text, role, or capability. Use observe_ui for a bounded overview.");
	const limit = 12;
	let ranked = searchOutlineRanked(outline, text, role, capability, limit);
	let matches = ranked.matches;
	let escalatedOCR = false;
	const look = state.currentLook;
	if (!state.browserSnapshot && !incompleteOutline(outline) && !semanticMacState(state) && shouldEscalateSearchOCR(matches, text)
		&& look && look.readText?.requested !== "never" && !look.readText?.executed && state.lastSearchOcrEscalatedLookId !== look.lookId) {
		state.lastSearchOcrEscalatedLookId = look.lookId;
		const currentTarget = await ensureTargetWindowId(await resolveCurrentTarget(signal), signal);
		// captureCurrentTarget adopts the new look/outline/capture into
		// runtimeState, so refs in these matches stay actable. Keep the image
		// payload: OCR-only matches are clicked by coordinate, and coordinate
		// acts require the current look to be image-bearing.
		if (!state.resourceKey || state.epoch === undefined) throw new Error("The observation has no live resource identity. Observe again.");
		const captureResult = (await resourceScheduler.readAt(state.resourceKey, state.epoch, async () => await captureCurrentTarget(signal, "always", AUTO_IMAGE_MAX_DIMENSION, currentTarget))).value;
		outline = captureResult.outline;
		ranked = searchOutlineRanked(outline, text, role, capability, limit);
		matches = ranked.matches;
		escalatedOCR = true;
	}
	const detailMatches = matches.map(serializeOutlineSearchMatch);
	const details: OutlineToolDetails = { tool: "search_ui", ...(outline.observation && { observation: outline.observation }), stateId: state.currentCapture?.stateId, lookId: outline.lookId, matches: detailMatches, totalMatches: ranked.totalMatches, returned: matches.length, hasMore: ranked.totalMatches > matches.length, note: state.currentNote };
	const lines = matches.map((match) => `${match.ref} ${match.role || "Unknown"} ${JSON.stringify(match.label || "(unlabeled)")} [${match.matchReason}${match.matchReason === "fuzzy" ? ` ${match.score?.toFixed(2)}` : ""}]\n  path: ${match.path}`);
	const noteHeader = renderNote(state.currentNote);
	const noteText = noteHeader ? `${noteHeader}\n\n` : "";
	const escalationText = escalatedOCR ? " OCR text was escalated for this search after the cached outline had no matches." : "";
	const moreText = ranked.totalMatches > matches.length ? ` Refine the query to inspect ${ranked.totalMatches - matches.length} additional matches.` : "";
	return { content: [{ type: "text", text: `${incompleteNote(outline)}${noteText}Found ${ranked.totalMatches} outline match${ranked.totalMatches === 1 ? "" : "es"}; returned ${matches.length}.${moreText}${escalationText}\n${lines.join("\n")}` }], details };
}

/** Reads cached outline; truncated refs trigger a scoped look. */
async function performExpandUi(params: ExpandUiParams, signal?: AbortSignal): Promise<AgentToolResult<OutlineToolDetails>> {
	const state = operationState();
	let outline = currentOutlineOrThrow(params.stateId);
	const ref = trimOrUndefined(params.ref);
	if (!ref) throw new Error("expand_ui.ref is required.");
	const initialTarget = nodeByRef(outline, ref);
	if (!initialTarget) throw new Error(`Outline ref '${ref}' is not available in the current outline.`);
	let target: OutlineNode = initialTarget;
	const depth = Math.max(1, Math.min(8, Math.trunc(toFiniteNumber(params.depth, 3))));
	const regionKey = noteRegionKeyForRef(outline, ref);
	const regionChanged = Boolean(regionKey && state.currentNote?.regions.some((region) => region.key === regionKey && region.status === "changed"));
	if (!state.browserSnapshot && !incompleteOutline(outline) && (target.truncated || regionChanged)) {
		const currentTarget = await ensureTargetWindowId(await resolveCurrentTarget(signal), signal);
		const targetWireRef = wireRefForNode(target);
		if (!state.resourceKey || state.epoch === undefined) throw new Error("The observation has no live resource identity. Observe again.");
		const scoped = (await resourceScheduler.readAt(state.resourceKey, state.epoch, async () => await performLook(currentTarget, {
			readText: "auto",
			baseLookId: outline.lookId,
			scopeRef: targetWireRef,
			maxDimension: 1,
			includeImage: false,
		}, signal))).value;
		if (incompleteOutline(scoped.parsedOutline!)) throw new Error(incompleteNote(scoped.parsedOutline!));
		target = graftScopedOutline(outline, target.ref, scoped.parsedOutline!);
		outline.lookId = scoped.lookId;
		state.currentOutline = outline;
		state.currentLook = { ...scoped, image: state.currentLook?.image, outline: outline.root, parsedOutline: outline };
		persistOperation(state);
	}
	const folded = foldToBudget(outline, { maxDepth: depth, maxNodes: 150 }, [target.ref]);
	const details: OutlineToolDetails = { tool: "expand_ui", ...(outline.observation && { observation: outline.observation }), stateId: state.currentCapture?.stateId, lookId: outline.lookId, target: serializeOutlineNodeShallow(target), renderedOutline: folded.text, note: state.currentNote };
	return { content: [{ type: "text", text: `${formatOutlineNodeLabel(target)}\npath: ${outlineNodePath(target)}\n\n${incompleteNote(outline)}${folded.text}` }], details };
}

/** Pure cached-outline inspection. */
async function performInspectUi(params: InspectUiParams): Promise<AgentToolResult<OutlineToolDetails>> {
	const state = operationState();
	const outline = currentOutlineOrThrow(params.stateId);
	const ref = trimOrUndefined(params.ref);
	if (!ref) throw new Error("inspect_ui.ref is required.");
	const target = nodeByRef(outline, ref);
	if (!target) throw new Error(`Outline ref '${ref}' is not available in the current outline.`);
	const details: OutlineToolDetails = { tool: "inspect_ui", ...(outline.observation && { observation: outline.observation }), stateId: state.currentCapture?.stateId, lookId: outline.lookId, target: serializeOutlineNodeShallow(target), note: state.currentNote };
	const fields = [
		formatOutlineNodeLabel(target),
		`path: ${outlineNodePath(target)}`,
		`rect: ${JSON.stringify(target.rect)}`,
		`actions: ${target.actions.join(",") || "none"}`,
		`capabilities: ${[
			target.canPress ? "press" : undefined,
			target.canFocus ? "focus" : undefined,
			target.canSetValue ? "setValue" : undefined,
			target.canScroll ? "scroll" : undefined,
			target.canIncrement ? "increment" : undefined,
			target.canDecrement ? "decrement" : undefined,
			target.isTextInput ? "textInput" : undefined,
		].filter(Boolean).join(",") || "none"}`,
		`annotations: ${[
			target.offscreen ? "offscreen" : undefined,
			target.pictureOnly ? "pictureOnly" : undefined,
			target.truncated ? "truncated" : undefined,
			target.scrollExtent ? `scrollable ${target.scrollExtent.seen}/${target.scrollExtent.total}` : undefined,
		].filter(Boolean).join(",") || "none"}`,
	];
	return { content: [{ type: "text", text: incompleteNote(outline) + fields.join("\n") }], details };
}

function prepareUiAction(action: UiAction, state: ActionState, look: LookResponse, headless: boolean): PreparedAction {
	return prepareAction(action, state, {
		preserveBatchKeyboardFocus: currentPlatformBackend.name === "windows",
		headless,
		pixelsOnly: operationState().pixelsOnly,
		image: look.image,
		node: outlineNodeByRef,
		center: outlineNodeCenter,
		validatePoint: (x, y, label) => ensurePointIsInLookImage(x, y, look, label),
	});
}

/**
 * Forsion patch (see UPSTREAM.md): a coordinate scroll's distance is given in the same pixels as x / y, the
 * screenshot's. The macOS helper scrolls in screen points, and the screenshot is the window at another scale
 * (2x for an explicit visual capture of a small window, under 1x for a large window), so convert here.
 * Measured with a real model: it asked for 1800 px against a 1520 px-wide capture of a 760 pt window and the
 * list went twice as far as it meant.
 */
function scrollInPoints(action: NativePreparedAction, target: ResolvedTarget, look: LookResponse): NativePreparedAction {
	const imageWidth = look.image?.width ?? 0;
	if (currentPlatformBackend.name !== "macos" || action.action !== "scroll" || !("x" in action.target) || !(imageWidth > 0) || !(target.framePoints.w > 0)) return action;
	const perPixel = target.framePoints.w / imageWidth;
	const convert = (n: number) => n === 0 ? 0 : Math.round(n * perPixel) || Math.sign(n);
	return { ...action, params: { scrollX: convert(action.params.scrollX), scrollY: convert(action.params.scrollY) } };
}

async function dispatchUiAction(action: UiAction, target: ResolvedTarget, look: LookResponse, headless: boolean, state: ActionState, signal?: AbortSignal, pressedInCall?: Map<string, "accessibility" | "real">): Promise<ExecutionTrace> {
	let requested = prepareUiAction(action, state, look, headless);
	if (currentPlatformBackend.name === "macos" && (requested.action === "press" || requested.action === "click")
		&& requested.accessibilityPress !== undefined && action.ref && look.image) {
		const key = `${target.pid}:${target.windowId}:${requested.accessibilityPress}`;
		const route = pressedInCall?.get(key);
		if (route === "real" || (route === undefined && key === lastAccessibilityPress)) {
			const point = outlineNodeCenter(outlineNodeByRef(action.ref.trim()));
			requested = prepareUiAction({ ...action, ref: undefined, ...point }, state, look, headless);
			pressedInCall?.set(key, "real");
		}
	}
	const prepared = requested.action === "wait" ? requested : scrollInPoints(requested, target, look);
	if (prepared.action === "wait") {
		await sleep(prepared.params.ms, signal);
		return executionTrace("wait", "stealth", { outcome: "worked" });
	}
	const trace = await helperAct(target, prepared, headless, signal, pressedInCall, state.keysFollow);
	const clickFocus = prepared.establishesFocus || (prepared.action === "click" && "x" in prepared.target);
	if (!headless && currentPlatformBackend.name === "macos" && (action.action === "click" || action.action === "press")) {
		state.currentFocus = !!state.keysFollow && clickFocus && !trace.error && trace.outcome !== "didnt" && target.isOnscreen
			&& (trace.delivery === "pid" || trace.delivery === "hid" || trace.delivery === "ax")
			&& await targetHoldsFocus(target, signal);
		if (state.keysFollow && !state.currentFocus && !trace.error) {
			trace.error = { code: "foreground_required", message: "The click did not establish foreground keyboard focus. No follow-up keyboard input was sent." };
			if (target.isOnscreen && target.bundleId !== "com.google.Chrome" && exactObservedWindow(look, target)) {
				trace.recoveryHint = "Inspect the successor screenshot. If the intended caret is visible, use its stateId and both x and y to direct text or keys to that window in the background. If you need an image, observe this root in pixels mode.";
			}
		}
	} else if (!headless && clickFocus) {
		state.currentFocus = true;
	}
	return trace;
}

/**
 * Is the target window the one physical keys would reach right now? Each platform has one signal that
 * errs towards "no": macOS reports a window's own `isFocused` (AXFocused) as false even when it is
 * frontmost, so ask for the frontmost app and window; Windows/Linux `getFrontmost` falls back to the
 * first root when none is focused, so there the window's own flag (the real foreground window) decides.
 */
async function targetHoldsFocus(target: ResolvedTarget, signal?: AbortSignal): Promise<boolean> {
	if (currentPlatformBackend.name !== "macos") return target.isFocused;
	return await currentPlatformBackend.getFrontmost(signal, true).then((front) => targetIsFrontmost(front, target), () => false);
}

async function dispatchUiTransaction(actions: UiAction[], target: ResolvedTarget, look: LookResponse, headless: boolean, signal?: AbortSignal, checkedFrontmost?: boolean): Promise<ExecutionTrace> {
	// Strict-headless batches have one immutable delivery class. When foreground
	// fallback is permitted, decide independently per action so a completed
	// background prefix is never replayed as part of a foreground batch.
	// A voice scroll also needs the single-action wheel primer and direction adjustment.
	// Keep its strict background policy. A physical scroll can reach a different window.
	const singleMacPointer = currentPlatformBackend.name === "macos" && actions.length === 1 && actions[0].x !== undefined &&
		(actions[0].action === "click" || (livePace.getStore() === "voice" && actions[0].action === "scroll"));
	const batch = currentPlatformBackend.actBatch?.bind(currentPlatformBackend);
	// Keep native batches for unrelated commands. Draft-related steps need individual delivery
	// receipts, including a partially completed sequence or an ambiguous transport failure.
	const first = actions[0];
	const sameFieldEdits = first?.action === "typeText" && first.x !== undefined && first.y !== undefined &&
		actions.every(a => a.action === "typeText" && a.x === first.x && a.y === first.y && !!a.text);
	const draftSequence = currentPlatformBackend.name === "macos" && target.bundleId !== "com.google.Chrome" && !sameFieldEdits &&
		actions.length > 1 && (actions.some(a => a.action === "typeText" || a.action === "setText") ||
			(hasLiveDraft(target) && actions.some(a => a.action === "click" || a.action === "press" || a.action === "keypress")));
	if (headless && batch && !singleMacPointer && !draftSequence) {
		const actionState: ActionState = { currentFocus: false };
		const requests = actions.map((action) => helperActRequest(target, scrollInPoints(prepareUiAction(action, actionState, look, true) as NativePreparedAction, target, look), "ax_only"));
		const textLength = actions.reduce((sum, action) => sum + (action.text?.length ?? 0), 0);
		const result = await guardNativeDraft(requests, () => {
			beginActDispatch();
			return batch(requests, { signal, timeoutMs: Math.max(COMMAND_TIMEOUT_MS, textLength * 25 + 6_000) });
		});
		if (!result.steps || result.steps.length === 0) throw new Error("Native action transaction returned no checked steps.");
		// The helper collects window changes once per transaction. Only a single dispatched
		// step can inherit that evidence without attributing another action's effect to it.
		if (result.steps.length === 1 && requests[0] && ["press", "click", "scroll"].includes(requests[0].action) && "x" in requests[0].target) {
			const step = result.steps[0];
			const outcome = backgroundPointerOutcome({ ...step, rootDelta: result.rootDelta, performed: { ...step.performed, deltaSource: result.performed?.deltaSource } }, target.pid);
			if (step.outcome !== outcome) step.outcome = result.outcome = outcome;
		}
		const traces = result.steps.map((step) => executionTraceFromAct(step, "ax_only"));
		if (traces.length < requests.length) pauseAfterUnverifiedText(traces[traces.length - 1]);
		const execution = aggregateExecutions(traces);
		for (const [index, step] of result.steps.entries()) {
			if (requests[index]) beginActDispatch(nativeDispatchKind(requests[index]));
			finishNativeStep(step, currentPlatformBackend.name === "macos");
		}
		const batchTrace = executionTraceFromAct(result, "ax_only");
		if (result.outcome !== "worked") execution.outcome = result.outcome;
		execution.performed = result.performed;
		execution.rootDelta = batchTrace.rootDelta;
		execution.stoppedAt = result.stoppedAt;
		return execution;
	}
	const steps: ExecutionTrace[] = [];
	// A keypress/typeText that names no target follows the focus. A click in this batch establishes it;
	// a batch that starts with none (the click was in the previous act_ui call) may still follow it while
	// the target window is frontmost. Probed live, never remembered: the user can switch apps between calls.
	const frontmost = checkedFrontmost ?? (!headless && needsFrontmostProbe(actions) && await targetHoldsFocus(target, signal));
	const actionState: ActionState = { currentFocus: false, frontmost };
	const pressedInCall = new Map<string, "accessibility" | "real">(); // Forsion patch, see helperAct
	for (const [index, action] of actions.entries()) {
		actionState.keysFollow = keysFollow(actions, index);
		const step = await dispatchUiAction(action, target, look, headless, actionState, signal, pressedInCall);
		steps.push(step);
		finishNativeStep(step);
		if (index + 1 < actions.length && pauseAfterUnverifiedText(step)) {
			const execution = aggregateExecutions(steps);
			execution.stoppedAt = index;
			return execution;
		}
		// A partially delivered gesture can remain unknown while its release
		// failed. Its error must halt the sequence before any later input.
		if (step.outcome === "didnt" || step.error) break;
	}
	return aggregateExecutions(steps);
}

function pauseAfterUnverifiedText(step: ExecutionTrace): boolean {
	if (!step.performed?.textMethod || step.outcome !== "unknown") return false;
	step.recoveryHint = "Inspect the draft in the returned window before submitting or editing again. The remaining actions were skipped.";
	return true;
}

function aggregateExecutions(steps: ExecutionTrace[]): ExecutionTrace {
	const outcomes = steps.map((step) => step.outcome);
	const outcome: ActOutcome = outcomes.includes("didnt") ? "didnt" : outcomes.includes("unknown") ? "unknown" : "worked";
	const fallback = steps.find((step) => step.escalatedToForeground);
	return executionTrace("act", steps.every((step) => step.variant === "stealth") ? "stealth" : "default", {
		outcome,
		steps,
		actionCount: steps.length,
		error: steps.find((step) => step.error)?.error,
		rootDelta: steps.flatMap((step) => step.rootDelta ?? []),
		backgroundFirst: true,
		escalatedToForeground: Boolean(fallback),
		escalationReason: fallback?.escalationReason,
		backgroundAttempt: fallback?.backgroundAttempt,
	});
}

function exactPlatformRootMatchesTarget(root: HelperWindow, target: ResolvedTarget): boolean {
	if (root.pid !== target.pid) return false;
	const nativeRefMatches = Boolean(target.nativeWindowRef && (root.rootRef === target.nativeWindowRef || root.windowRef === target.nativeWindowRef));
	const windowIdMatches = target.windowId > 0 && root.windowId === target.windowId;
	return nativeRefMatches || windowIdMatches;
}

function clearDesktopOperationState(state: OperationState): void {
	state.currentTarget = undefined;
	state.currentCapture = undefined;
	state.currentStateTarget = undefined;
	state.currentLook = undefined;
	state.currentOutline = undefined;
	state.currentNote = undefined;
}

async function terminalDesktopActionResult(
	target: ResolvedTarget,
	baseStateId: string,
	execution: ExecutionTrace,
	error: unknown,
	condition?: ReturnType<typeof validateCondition>,
): Promise<AgentToolResult<TerminalDesktopActionDetails>> {
	const deliveryFailure = execution.steps?.find((step) => step.error)?.error;
	let exactRootAvailable: boolean | undefined;
	try {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const roots = await currentPlatformBackend.listRoots({ pid: target.pid });
			exactRootAvailable = roots.some((root) => exactPlatformRootMatchesTarget(root, target));
			if (exactRootAvailable) break;
			if (attempt < 2) await sleep(75);
		}
	} catch {
		// A failed identity probe cannot prove that the root closed.
	}
	const targetClosed = exactRootAvailable === false && (!operationState().pixelsOnly || (execution.rootDelta ?? []).some(delta =>
		delta.change === "closed" && delta.pid === target.pid && delta.ref === target.windowRef));
	if (targetClosed && !(execution.rootDelta ?? []).some((delta) => delta.change === "closed" && delta.pid === target.pid && (delta.ref === target.windowRef || delta.ref === target.nativeWindowRef))) {
		execution.rootDelta = [
			...(execution.rootDelta ?? []),
			{
				change: "closed",
				kind: "window",
				ref: target.windowRef,
				title: target.windowTitle,
				pid: target.pid,
				metadata: { source: "post_action_identity_probe" },
			},
		];
	}
	if (targetClosed && condition && !deliveryFailure) {
		const verificationStatus = condition.gone ? "verified" : "failed";
		execution.verification = {
			status: verificationStatus,
			text: condition.text,
			role: condition.role,
			value: condition.value,
			gone: condition.gone || undefined,
			timeoutMs: condition.timeoutMs,
		};
		execution.outcome = outcomeAfterCheck(execution.outcome ?? "unknown", verificationStatus);
		if (verificationStatus === "failed") {
			execution.error = {
				code: "postcondition_failed",
				message: "The source root closed before the requested presence or value postcondition could be verified.",
			};
		}
	}
	const status = targetClosed ? "target_closed" : "post_action_observation_failed";
	const code = targetClosed ? "target_closed" : "post_action_observation_failed";
	const message = error instanceof Error ? error.message : String(error);
	clearDesktopOperationState(operationState());
	const details: TerminalDesktopActionDetails = {
		tool: "act_ui",
		status,
		baseStateId,
		target: {
			app: target.appName,
			bundleId: target.bundleId,
			pid: target.pid,
			windowTitle: target.windowTitle,
			windowId: target.windowId,
			windowRef: target.windowRef,
			nativeWindowRef: target.nativeWindowRef,
		},
		execution,
		error: { code, message },
	};
	const result = deliveryFailure
		? `The UI action sequence stopped: ${deliveryFailure.code}: ${deliveryFailure.message}. Its source root ${target.appName} — ${target.windowTitle} could not be observed afterward: ${message}`
		: targetClosed
		? `The action was delivered, and its source root ${target.appName} — ${target.windowTitle} closed before a successor observation could be captured.`
		: `The action was delivered, but its source root ${target.appName} — ${target.windowTitle} could not be observed afterward: ${message}`;
	return {
		content: [{ type: "text", text: `${result}\nNo successor state was created. Call find_roots, then observe_ui to continue.` }],
		details,
	};
}

/**
 * Forsion patch, see UPSTREAM.md. The model is pressing again the element whose last press showed no change
 * (unconfirmedPress). Before that goes out as a real click, read the window once more: if the page's tree moved since
 * before that press, or the picture around the element moved since the screenshot that went out with it, the press most
 * likely took effect late and a second one would act twice. Then nothing is sent, once, and the model gets the current
 * state to judge by. It is evidence and not proof (a clock on the page moves too), so the result says what changed and
 * leaves the verdict to the model; its next press of the element goes out. A model told "the tree may be old, trust the
 * picture" still follows the tree, so the comparison is made here and not left to it.
 * Nothing moved: the state is put back and the click goes out as promised.
 */
async function earlierPressTookEffect(
	actions: UiAction[],
	target: ResolvedTarget,
	look: LookResponse,
	baseView: { stateId: string; outline: Outline },
	signal?: AbortSignal,
): Promise<AgentToolResult<ComputerUseDetails> | undefined> {
	const pending = unconfirmedPress;
	const first = actions[0];
	if (!pending || !first?.ref || (first.action !== "click" && first.action !== "press")) return undefined;
	// A right or double click on that element is another gesture, which the earlier press cannot have performed.
	if ((first.button ?? "left") !== "left" || (first.clickCount ?? 1) !== 1) return undefined;
	const node = nodeByRef(look.parsedOutline!, first.ref.trim());
	if (!node || pressKeyFor(target, node) !== pending.key) return undefined;
	const state = operationState();
	const held = { currentCapture: state.currentCapture, currentLook: state.currentLook, currentOutline: state.currentOutline, currentNote: state.currentNote, currentStateTarget: state.currentStateTarget };
	const capture = await captureCurrentTarget(signal, "auto", AUTO_IMAGE_MAX_DIMENSION, target);
	if (incompleteOutline(capture.outline)) throw new Error("No input was sent. " + incompleteNote(capture.outline));
	const moved = webContentChanged(pending.outline, capture.outline)
		? "tree" as const
		: pending.rect && pictureChangedNear(pending.picture, capture.look.image?.grid, pending.rect) ? "picture" as const : undefined;
	if (!moved) {
		Object.assign(state, held);
		return undefined;
	}
	unconfirmedPress = undefined;
	pressBaseline = undefined; // the result promises that the next press of this element is the real click
	const execution: ExecutionTrace = { strategy: "act", outcome: "worked", actionCount: 0, earlierPressTookEffect: moved };
	return await buildToolResult("act_ui", `Nothing was sent to ${target.appName} — ${target.windowTitle}: the page has changed since this element was last pressed. Returned state ${capture.capture.stateId}.`, capture, execution, signal, state.currentImageMode, baseView);
}

/**
 * Forsion patch, see UPSTREAM.md. The model is pressing again the element of lastAccessibilityPress, whose press showed
 * nothing but focus moving in its own result. If the page the model is looking at now differs from the one before that
 * press, the press acted (late) and this one is a new press: forget the element, so it goes out through accessibility
 * and not as the real click a retry gets. Nothing is read here; both pages are ones the model has seen.
 */
function pressActedSince(actions: UiAction[], target: ResolvedTarget, look: LookResponse, baseView: { outline: Outline }): void {
	const kept = pressBaseline;
	if (!kept || kept.key !== lastAccessibilityPress) return;
	const first = actions[0];
	if (!first?.ref || (first.action !== "click" && first.action !== "press")) return;
	if ((first.button ?? "left") !== "left" || (first.clickCount ?? 1) !== 1) return;
	const node = nodeByRef(look.parsedOutline!, first.ref.trim());
	if (!node || pressKeyFor(target, node) !== kept.key) return;
	// Spent either way: it answers this one repeat. Kept past a repeat that goes out as the real click, the page that
	// click changes would read as the first press having acted, and an element that only takes real clicks would be sent
	// an AXPress again every other time.
	pressBaseline = undefined;
	if (webContentChanged(kept.outline, baseView.outline, { effectOnly: true })) lastAccessibilityPress = undefined;
}

/**
 * The identity of the element this call sent its AXPress to, when every action the call carried out was an AXPress of
 * that one element (once, or several times in a row: see `pressedInCall` at helperAct). Only then can what the page
 * shows afterwards be put down to it.
 */
function solePressKey(actions: UiAction[], execution: ExecutionTrace, target: ResolvedTarget, look: LookResponse): string | undefined {
	const steps = execution.steps?.length ? execution.steps : [execution];
	if (actions.length === 0 || steps.length !== actions.length || !steps.every((step) => step.accessibilityPress)) return undefined;
	const keys = new Set(actions.map((action) => {
		const ref = action.ref?.trim();
		const node = ref ? nodeByRef(look.parsedOutline!, ref) : undefined;
		return node ? pressKeyFor(target, node) : undefined;
	}));
	const [key] = keys;
	return keys.size === 1 ? key : undefined;
}

// Pixel changes describe the window image. They cannot confirm a send. Only the draft guard reads more from them:
// whether new text took the place of text that was already submitted (noteTextShown).
function recordScreenshotFeedback(state: OperationState, before: LookResponse, after: CaptureResult, action: UiAction | undefined, execution: ExecutionTrace): void {
	const image = before.image;
	const next = after.look.image;
	if (!image || !next || image.width !== next.width || image.height !== next.height || before.window.windowId !== after.look.window.windowId) return;
	if (execution.outcome === "unknown") {
		const changed = pictureChangedNear(image.grid, next.grid, { x: 0, y: 0, w: image.width, h: image.height }, 0);
		if (changed !== undefined) execution.frameChange = changed ? "changed" : "similar";
	}
	// Only the successor of a plain click may reuse its point to route text.
	// Native window binding verifies keyboard focus again at delivery.
	const target = after.target;
	if (currentPlatformBackend.name !== "macos" || target.bundleId === "com.google.Chrome") return;
	// Two exact pictures can show that a draft never arrived even when the
	// catalog lacks a visibility flag. A click point still needs a visible window.
	if (action?.action === "typeText" && !execution.error && execution.outcome !== "didnt" &&
		exactObservedWindow(before, target) && exactObservedWindow(after.look, target)) noteTextShown(target, image.grid, next.grid);
	if (!target.isOnscreen) return;
	if (action?.action !== "click" || (action.button ?? "left") !== "left" || (action.clickCount ?? 1) !== 1 || action.x === undefined || action.y === undefined) return;
	if (execution.error || execution.outcome === "didnt" || execution.rootDelta?.some(delta => delta.change === "appeared" || delta.change === "closed")) return;
	const run = currentOverlayRunId();
	if (run && exactObservedWindow(before, target) && exactObservedWindow(after.look, target)) {
		state.backgroundTextPoint = { x: action.x, y: action.y, run };
	}
}

async function performDesktopTransaction(params: ActParams, actions: UiAction[], signal?: AbortSignal): Promise<AgentToolResult<ComputerUseDetails | TerminalDesktopActionDetails>> {
	const state = operationState();
	if (!semanticMacState(state)) state.currentImageMode = state.pixelsOnly ? "always" : "auto";
	if (state.pixelsOnly && actions.length !== 1) throw new Error("No input was sent. Keep this stateId and send only the first action in the array. Inspect the next screenshot before sending another action.");
	if (state.pixelsOnly && (params.expect || actions.some(a => a.ref || a.action === "setText" || a.action === "press"))) throw new Error("Screenshot-only actions use image coordinates. No input was sent. Pass stateId at the top level and omit ref from the action. Verify on the returned image.");
	validateStateId(params.stateId);
	const look = currentLookOrThrow();
	const baseView = { stateId: state.currentCapture!.stateId, outline: state.currentOutline! };
	const condition = params.expect ? validateCondition(params.expect) : undefined;
	if (!state.pixelsOnly && incompleteOutline(baseView.outline) && (condition || actions.some(action => action.ref) || !look.image?.jpegBase64)) {
		throw new Error("No input was sent. " + incompleteNote(baseView.outline, !!look.image?.jpegBase64));
	}
	if (condition && expectCannotMatch(look.parsedOutline!, condition)) {
		throw new Error("expect.text and expect.value are matched in the accessibility tree, and this window exposes nothing there but its own title (it is drawn as pixels), so they could never be met. Nothing was sent. Leave expect out and check the returned screenshot, or use jev_ui with an expect, which Jev checks on a screenshot. If this app builds its accessibility tree late, observe_ui again first.");
	}
	const scopeNode = condition ? conditionScopeNode(look.parsedOutline!, condition) : undefined;
	const target = await ensureTargetWindowId(await resolveCurrentTarget(signal), signal);
	if (state.pixelsOnly && currentPlatformBackend.name === "windows" && actions.some(action => action.x !== undefined || action.path?.length)) {
		const frame = look.window.framePoints;
		const current = target.framePoints;
		if (look.window.windowId !== target.windowId || frame.x !== current.x || frame.y !== current.y ||
			frame.w !== current.w || frame.h !== current.h || look.window.scaleFactor !== target.scaleFactor) {
			actReason("stale_state");
			throw new Error("The Windows screenshot geometry changed. No input was sent. Observe the exact root in pixels mode and use its new stateId.");
		}
	}
	const nativeChrome = currentPlatformBackend.name === "macos" && target.bundleId === "com.google.Chrome";
	let precedingClick = false;
	const dispatchedActions = actions.map((action) => {
		validateKeyboardTarget(action);
		const point = state.backgroundTextPoint;
		let input = action;
		if (action.action === "typeText" && followsFocus(action) && point && point.run === currentOverlayRunId()
			&& target.isOnscreen && exactObservedWindow(look, target)) {
			input = { ...action, x: point.x, y: point.y };
		}
		if (currentPlatformBackend.name === "macos" && !nativeChrome && input.action === "typeText" && input.x !== undefined
			&& /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uf700-\uf8ff]/u.test(input.text ?? "")) {
			actReason("unsafe_text");
			throw new Error("No input sent. This window can interpret control characters as commands.");
		}
		if ((action.action === "typeText" || action.action === "keypress") && action.x !== undefined && action.y !== undefined) {
			ensurePointIsInLookImage(action.x, action.y, look);
			if (nativeChrome) {
				if (!precedingClick || isHeadlessMode()) {
					throw new Error("For native Chrome, use the focused window and send keys without coordinates. No input sent.");
				}
				// Legacy batches supplied a point even though the keys follow the click.
				// Dispatch requires the click to establish focus in this exact window.
				return { ...action, x: undefined, y: undefined };
			}
		}
		if (action.action === "click" || action.action === "press") precedingClick = action.action === "click" && (action.button === undefined || action.button === "left");
		return input;
	});
	state.verifyTextScreenshot = dispatchedActions.length === 1 && dispatchedActions[0].action === "typeText"
		&& currentPlatformBackend.name === "macos" && !nativeChrome && !!look.image && exactObservedWindow(look, target);
	const receipt = clickReceipt(target);
	const snapshot = state.currentCapture!;
	if (receipt?.phase === "foreground" && (!receipt.freshCapture ||
		(snapshot.stateId !== receipt.freshCapture.stateId && snapshot.timestamp <= receipt.freshCapture.timestamp))) {
		throw new Error("No input sent. Use the new screenshot stateId returned by foreground recovery, or observe the window again.");
	}
	// A targetless key rejected before any dispatch must leave the screenshot usable for
	// the corrected call. The native guard still rechecks actual focus at delivery.
	const headless = getComputerUseConfig().headless;
	let checkedFrontmost: boolean | undefined;
	if (currentPlatformBackend.name === "macos" && dispatchedActions.length === 1 && followsFocus(dispatchedActions[0])) {
		checkedFrontmost = !headless && await targetHoldsFocus(target, signal);
		if (!checkedFrontmost && !headless && !signal?.aborted) noteMissingFocus(target, look.lookId);
		prepareUiAction(dispatchedActions[0], { currentFocus: false, frontmost: checkedFrontmost }, look, headless);
	}
	const noteBefore = state.currentNote;
	return await withWindowWriteLock(target, async () => {
		const alreadyApplied = await earlierPressTookEffect(actions, target, look, baseView, signal);
		if (alreadyApplied) return alreadyApplied;
		// Kept for the next action only, and that is this one: forget it before anything is sent, so a failure further
		// down cannot leave it standing while this action changes the page.
		unconfirmedPress = undefined;
		pressActedSince(actions, target, look, baseView);
		const started = performance.now();
		const elapsedSince = (from: number) => Math.round(performance.now() - from);
		const execution = await dispatchUiTransaction(dispatchedActions, target, look, headless, signal, checkedFrontmost);
		const timings: ActTimings = execution.timings = { dispatchMs: elapsedSince(started) };
		const executedActions = actions.slice(0, execution.actionCount ?? actions.length);
		// Forsion patch, see UPSTREAM.md (pressBaseline). Before anything below can throw: the page as it was before the
		// press this call just sent. A call that pressed something else among other actions leaves no baseline behind.
		const ownPress = solePressKey(executedActions, execution, target, look);
		if (ownPress && lastAccessibilityPress === ownPress) pressBaseline = { key: ownPress, outline: baseView.outline };
		else if (pressBaseline && pressBaseline.key !== lastAccessibilityPress) pressBaseline = undefined;
		try {
			const settling = performance.now();
			if (condition && !execution.error) {
				const { text: expectedText, role: expectedRole, value: expectedValue, scopeExact, gone, timeoutMs } = condition;
				const beforePresent = outlineConditionPresent(look.parsedOutline!, condition);
				const desiredWasPreexisting = beforePresent !== gone;
				const verification = await currentPlatformBackend.waitFor({
					...nativeWindowRequest(target),
					lookId: look.parsedOutline!.lookId,
					text: expectedText,
					role: platformRole(look.parsedOutline!, expectedRole),
					value: expectedValue,
					scopeRef: scopeNode ? wireRefForNode(scopeNode) : undefined,
					scopeExact,
					gone,
					timeoutMs,
					...(webFlushEnabled() ? {} : { flushWeb: false as const }),
				}, { signal, timeoutMs: timeoutMs + 2_000 });
				const status = verification.found ? (desiredWasPreexisting ? "preexisting" : "verified") : "failed";
				execution.verification = {
					status,
					text: expectedText,
					role: expectedRole,
					value: expectedValue,
					gone: gone || undefined,
					timeoutMs,
				};
				execution.outcome = outcomeAfterCheck(execution.outcome ?? "unknown", status);
				if (!verification.found) {
					execution.error = {
						code: "postcondition_failed",
						message: `The action was delivered but its postcondition was not satisfied within ${timeoutMs}ms.`,
					};
				}
			} else {
				await sleep(settleMsForExecution(execution), signal);
			}
			timings.settleMs = elapsedSince(settling);
			const observing = performance.now();
			let capture = await captureCurrentTarget(signal, "auto", AUTO_IMAGE_MAX_DIMENSION, target);
			timings.observeMs = elapsedSince(observing);
			timings.captureMs = capture.look.timings?.captureMs;
			timings.describeMs = capture.look.timings?.describeMs;
			// A native zoom or slide can still be animating when input returns. Only observe again; never repeat the input.
			if (state.pixelsOnly) {
				const live = !!livePace.getStore(), watching = Date.now();
				const whole = look.image && { x: 0, y: 0, w: look.image.width, h: look.image.height };
				const moved = (image: typeof look.image) => !whole || pictureChangedNear(look.image?.grid, image?.grid, whole, 0) !== false;
				const deadline = watching + (live ? LIVE_SETTLE.capMs : 650);
				const rechecking = performance.now();
				timings.rechecks = 0;
				do {
					await sleep(live ? LIVE_SETTLE.stepMs : 90, signal);
					timings.rechecks++;
					const next = await captureCurrentTarget(signal, "never", EXPLICIT_IMAGE_MAX_DIMENSION, target);
					const settled = next.look.image?.jpegBase64 === capture.look.image?.jpegBase64;
					capture = next;
					// Without the helper's own wait, a still picture can also mean that the window has not reacted yet.
					if (settled && (!live || moved(next.look.image) || Date.now() - watching > LIVE_SETTLE.changeMs)) break;
				} while (Date.now() < deadline);
				timings.recheckMs = elapsedSince(rechecking);
				recordScreenshotFeedback(state, look, capture, executedActions[0], execution);
				// Forsion patch, see UPSTREAM.md. A page that is not the key window can keep its old picture after an input acted;
				// its accessibility tree still shows the change. Do not call that "similar".
				if (execution.frameChange === "similar" && webContentChanged(baseView.outline, capture.outline, { effectOnly: true })) {
					execution.frameChange = "changed";
					execution.pageChanged = true;
				}
			}
			// Forsion patch, see UPSTREAM.md. A covered page takes an AXPress but stops reporting and repainting. The helper asks
			// the page before each read (webFlush), which gets the tree back without touching the window, so this read normally
			// shows the change. On macOS leave an unconfirmed press for the caller to inspect; taking the foreground
			// requires exact-window recovery. An unconfirmed press is remembered for earlierPressTookEffect().
			const incomplete = incompleteOutline(capture.outline);
			if (incomplete && execution.verification && (execution.verification.gone || execution.verification.status === "failed")) {
				// AX may have stopped reading before the element. Neither absence nor a failed search proves delivery.
				execution.verification.status = "unknown";
				execution.outcome = "unknown";
				if (execution.error?.code === "postcondition_failed") execution.error = undefined;
			}
			const pressedSteps = execution.steps?.length ? execution.steps : [execution];
			const pressed = pressedSteps.filter((step) => step.accessibilityPress);
			if (pressed.length > 0 && !execution.rootDelta?.length && (!execution.error || execution.error.code === "postcondition_failed") && !webContentChanged(baseView.outline, capture.outline)) {
				const activated = currentPlatformBackend.name !== "macos" && target.isOnscreen && !isHeadlessMode() && await currentPlatformBackend.activateWindow?.(nativeWindowRequest(target), signal);
				if (activated) {
					await sleep(COVERED_PAGE_REPAINT_MS, signal);
					capture = await captureCurrentTarget(signal, "auto", AUTO_IMAGE_MAX_DIMENSION, target);
				}
				const confirmed = Boolean(activated) && webContentChanged(baseView.outline, capture.outline);
				for (const trace of [execution, ...pressed]) {
					if (activated) Object.assign(trace, { escalatedToForeground: true, escalationReason: confirmed ? "page_not_reporting" : "press_unconfirmed" });
					if (!confirmed) trace.pressUnconfirmed = incomplete ? "incomplete" : activated ? "current_screenshot" : "no_screenshot";
					if (incomplete) trace.recoveryHint = "The press was sent. Its effect is unverified. Inspect the window without pressing again.";
				}
				const ref = executedActions[pressedSteps.lastIndexOf(pressed[pressed.length - 1])]?.ref?.trim();
				if (!confirmed && lastAccessibilityPress) {
					unconfirmedPress = { key: lastAccessibilityPress, outline: baseView.outline, picture: capture.look.image?.grid, rect: ref ? (nodeByRef(capture.outline, ref) ?? nodeByRef(baseView.outline, ref))?.rect : undefined };
				}
			}
			// Forsion patch, see UPSTREAM.md. The page shows the press acting: forget which element it was, so the model
			// pressing it again is a new background press and not the real click a retry gets (lastAccessibilityPress).
			// Only for a call whose actions were all presses of this element and that still holds the slot (ownPress). Only focus moved: the baseline
			// stored above stays for pressActedSince. Nothing moved at all: that is unconfirmedPress's case, set above.
			if (ownPress && lastAccessibilityPress === ownPress) {
				const acted = !execution.error && (
					(execution.rootDelta ?? []).some((delta) => delta.change !== "focused")
					|| webContentChanged(baseView.outline, capture.outline, { effectOnly: true })
				);
				if (acted) {
					lastAccessibilityPress = undefined;
					for (const trace of pressed) trace.pressConfirmed = true;
				}
				if ((acted || pressed.some((trace) => trace.pressUnconfirmed)) && pressBaseline?.key === ownPress) pressBaseline = undefined;
			}
			if (!incomplete && !incompleteOutline(baseView.outline)) {
				if (!execution.error) execution.outcome = outcomeAfterObservedValues(execution.outcome ?? "unknown", executedActions, (ref) => nodeByRef(capture.outline, ref)?.value);
				for (const action of executedActions) {
					state.currentNote = noteAfterAct(state.currentNote ?? noteBefore, action.ref, capture.outline, { window: noteWindowForTarget(capture.target, capture.look), rootDelta: execution.rootDelta });
				}
			}
			timings.totalMs = elapsedSince(started);
			const failure = execution.steps?.find((step) => step.error)?.error;
			const summary = failure
				? `Stopped UI action sequence${execution.stoppedAt !== undefined ? ` at action ${execution.stoppedAt + 1}` : ""}: ${failure.code}: ${failure.message}. Earlier actions may have completed.`
				: `Attempted ${executedActions.length} UI action${executedActions.length === 1 ? "" : "s"} in ${target.appName} — ${target.windowTitle}.`;
			const result = await buildToolResult("act_ui", `${summary} Returned state ${capture.capture.stateId}.`, capture, execution, signal, state.currentImageMode, baseView);
			const before = look.image, after = capture.look.image;
			if (executedActions.length === 1 && executedActions[0].action === "click" && !execution.error &&
				!hasLiveDraft(target) && sameRootIdentity(target, capture.target) && exactObservedWindow(look, target) && exactObservedWindow(capture.look, capture.target) &&
				before?.jpegBase64 && after?.jpegBase64 && before.width === after.width && before.height === after.height &&
				before.jpegBase64 !== after.jpegBase64 && result.content.filter(block => block.type === "image").length === 1) {
				const addDetail = () => {
					try {
						appendChangeDetail(result.content,
							decodeScreenshot({ mimeType: before.mimeType ?? "image/jpeg", data: before.jpegBase64 }),
							decodeScreenshot({ mimeType: after.mimeType ?? "image/jpeg", data: after.jpegBase64 }));
					} catch { /* The full screenshot remains available. */ }
				};
				if (livePace.getStore()) liveDetails.set(result, addDetail);
				else addDetail();
			}
			return result;
		} catch (error) {
			if (signal?.aborted) {
				clearDesktopOperationState(state);
				throw error;
			}
			return await terminalDesktopActionResult(target, baseView.stateId, execution, error, condition);
		}
	});
}

async function performBrowserTransaction(params: ActParams, actions: UiAction[], signal?: AbortSignal): Promise<AgentToolResult<BrowserObservationDetails>> {
	const contextId = browserContextForOperation();
	if (!contextId) throw new Error("Browser transaction requires a browser observation state.");
	const baseSnapshot = operationState().browserSnapshot;
	if (!baseSnapshot) throw new Error("Browser transaction requires a complete base observation.");
	const baseView = { stateId: baseSnapshot.snapshotId, outline: baseSnapshot.outline };
	if (baseSnapshot.pixelsOnly && actions.length !== 1) throw new Error("Use one screenshot-grounded action per call. Inspect its successor image before the next action. A single drag may contain multiple points.");
	if (baseSnapshot.pixelsOnly && actions.some(a => a.action === "scroll" && !Number.isFinite(a.x))) throw new Error("Scroll at x/y from the latest image.");
	if (baseSnapshot.pixelsOnly && (params.expect || actions.some(a => a.ref || a.action === "press" || a.action === "setText"))) {
		throw new Error("Screenshot-only actions use coordinates, drags, keypresses or focused typing. Verify the result on its returned image.");
	}
	const condition = params.expect ? validateCondition(params.expect) : undefined;
	const scope = condition ? conditionScopeNode(restoreOutline(baseSnapshot.outline), condition) : undefined;
	const toCss = (x: number, y: number) => {
		const viewport = baseSnapshot.viewport;
		if (!viewport) throw new Error("Coordinate input requires observe_ui with mode=visual. Use the returned screenshot and stateId.");
		if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) throw new Error("Point falls outside the observed browser viewport.");
		return { x: (viewport.origin?.x ?? 0) + x * viewport.cssWidth / viewport.width,
			y: (viewport.origin?.y ?? 0) + y * viewport.cssHeight / viewport.height };
	};
	const prepared = actions.map((input) => {
		let action = input;
		if (Number.isFinite(input.x) && Number.isFinite(input.y)) action = { ...input, ...toCss(input.x!, input.y!) };
		if (baseSnapshot.pixelsOnly && input.action === "scroll" && baseSnapshot.viewport) {
			action = { ...action, scrollX: (input.scrollX ?? 0) * baseSnapshot.viewport.cssWidth / baseSnapshot.viewport.width,
				scrollY: (input.scrollY ?? 0) * baseSnapshot.viewport.cssHeight / baseSnapshot.viewport.height };
		}
		if (input.path) action = { ...action, path: normalizeActionPath(input.path).map(point => toCss(point.x, point.y)) };
		if (!BROWSER_TRANSACTION_ACTIONS.has(action.action)) throw new Error(`Browser transactions do not support '${action.action}'.`);
		if (action.action === "click" && action.ref && action.button && action.button !== "left") throw new Error("Browser ref clicks support only the left button; use coordinate clicks for right or middle buttons.");
		const target = browserSnapshotTarget(params.stateId, trimOrUndefined(action.ref));
		if ((action.action === "press" || action.action === "setText" || (action.action === "click" && action.ref) || (action.action === "typeText" && action.ref)) && !Number.isFinite(target?.backendNodeId)) {
			throw new Error(`Browser ${action.action} requires an actionable @e ref owned by ${params.stateId}.`);
		}
		if (action.ref && (!target || target.contextId !== contextId)) throw new Error(`Browser ${action.action} ref must be owned by ${params.stateId}.`);
		return { action, target };
	});
	return await withBrowserWrite(contextId, async () => {
		let completed = 0;
		try {
			for (const { action, target } of prepared) {
				throwIfAborted(signal);
				if ((baseSnapshot.pixelsOnly || Number.isFinite(action.x) || action.path) && baseSnapshot.viewport?.stamp !== await cdpViewportStamp(contextId)) {
					throw new Error("The page or viewport moved since the screenshot. Observe again in visual mode before coordinate input.");
				}
				throwIfAborted(signal);
				beginActDispatch();
				let worked = false;
				let dispatched = true;
				if (action.action === "press" || (action.action === "click" && action.ref)) {
					worked = await cdpClickForContext(contextId, target!.backendNodeId!, action.clickCount ?? 1);
				} else if (action.action === "click") {
					worked = await cdpMouseForContext(contextId, action.x!, action.y!, "mousePressed", action.button ?? "left", action.clickCount ?? 1)
						&& await cdpMouseForContext(contextId, action.x!, action.y!, "mouseReleased", action.button ?? "left", action.clickCount ?? 1);
				} else if (action.action === "setText") worked = await cdpTypeForContext(contextId, target!.backendNodeId!, action.text ?? "", true);
				else if (action.action === "typeText") worked = target?.backendNodeId
					? await cdpTypeForContext(contextId, target.backendNodeId, action.text ?? "", false)
					: await cdpTypeFocusedForContext(contextId, action.text ?? "");
				else if (action.action === "keypress") {
					const keysDispatched = await cdpKeypressForContext(contextId, action.keys ?? [], target?.backendNodeId);
					worked = keysDispatched !== undefined;
					dispatched = keysDispatched === true;
				} else if (action.action === "scroll") worked = await cdpScrollForContext(contextId, toFiniteNumber(action.scrollX, 0), toFiniteNumber(action.scrollY, 0), target?.backendNodeId, action.x !== undefined && action.y !== undefined ? {x:action.x, y:action.y} : undefined);
				else if (action.action === "drag") worked = await cdpDragForContext(contextId, normalizeActionPath(action.path));
				else if (action.action === "moveMouse") worked = await cdpMouseForContext(contextId, action.x!, action.y!, "mouseMoved");
				if (!worked) throw new Error("The browser root became unavailable during the action transaction. Observe it again.");
				finishActStep(dispatched ? "sent_unverified" : "not_sent");
				if (dispatched) completed++;
			}
		} catch (error) {
			if (!completed) throw error;
			throw new Error(`${completed} earlier action(s) delivered. Inspect the current state before continuing: ${error}`);
		}
		if (condition) {
			const deadline = Date.now() + condition.timeoutMs;
			do {
				throwIfAborted(signal);
				const snapshot = await cdpSnapshotForContext(contextId);
				if (!snapshot) throw new Error(`Browser root '${contextId}' is no longer available. Observe it again.`);
				const present = browserConditionPresent(snapshot, condition, scope?.wireRef);
				if (present !== condition.gone) {
					const state = operationState();
					return browserObservationResult(snapshot, state.resourceKey!, state.epoch!, "act_ui", baseView);
				}
				await sleep(100, signal);
			} while (Date.now() < deadline);
			throw new Error(completed
				? `The browser action was delivered but its postcondition was not satisfied within ${condition.timeoutMs}ms.`
				: `No browser input was sent and the postcondition was not satisfied within ${condition.timeoutMs}ms.`);
		}
		try {
			const single = baseSnapshot.pixelsOnly && prepared.length === 1 ? prepared[0].action : undefined;
			// A live control can paint its hover label after a short timer. Wait only on pixel-mode pointer moves in the panel experiment.
			if (operationState().browserPanelZoom && single?.action === "moveMouse") await sleep(650, signal);
			return await refreshBrowserSnapshot(contextId, "act_ui", baseView, single ? { action: single, stamp: baseSnapshot.viewport?.stamp } : undefined, signal);
		}
		catch (error) { throw new Error(`${completed} action(s) delivered. Observe before sending more input. ${error}`); }
	});
}

function normalizeActionPath(path: UiAction["path"]): Array<{ x: number; y: number }> {
	return (path ?? []).map((point) => Array.isArray(point) ? { x: toFiniteNumber(point[0], 0), y: toFiniteNumber(point[1], 0) } : { x: toFiniteNumber(point.x, 0), y: toFiniteNumber(point.y, 0) });
}

function validateActionTarget(action: UiAction): void {
	const hasRef = Boolean(trimOrUndefined(action.ref));
	const hasX = Number.isFinite(action.x);
	const hasY = Number.isFinite(action.y);
	if (hasX !== hasY) throw new Error(`${action.action} coordinates require both x and y.`);
	const hasPoint = hasX && hasY;
	if ((action.action === "click" || action.action === "moveMouse") && hasRef === hasPoint) {
		throw new Error(`${action.action} requires exactly one target: ref or x/y coordinates.`);
	}
	if (action.action === "press" && !hasRef) throw new Error("press requires an actionable ref.");
	if (action.action === "scroll" && toFiniteNumber(action.scrollX, 0) === 0 && toFiniteNumber(action.scrollY, 0) === 0) throw new Error("scroll requires a non-zero scrollX or scrollY delta.");
	if (action.clickCount !== undefined && (!Number.isInteger(action.clickCount) || action.clickCount < 1 || action.clickCount > 3)) throw new Error("clickCount must be an integer from 1 to 3.");
}

async function performAct(params: ActParams, signal?: AbortSignal): Promise<AgentToolResult<ComputerUseDetails | TerminalDesktopActionDetails | BrowserObservationDetails>> {
	const actions = Array.isArray(params.actions) ? params.actions : [];
	expectActSteps(actions.length);
	if (actions.length === 0) throw new Error("act_ui.actions must contain at least one action.");
	if (actions.length > 20) throw new Error("act_ui supports at most 20 actions per transaction.");
	for (const action of actions) validateActionTarget(action);
	if (operationState().contextId) return await performBrowserTransaction(params, actions, signal);
	return await performDesktopTransaction(params, actions, signal);
}

function managedBrowserExecutableCandidates(browser: "helium" | "chrome"): string[] {
	const overrideName = browser === "helium" ? "PI_COMPUTER_USE_HELIUM_EXECUTABLE" : "PI_COMPUTER_USE_CHROME_EXECUTABLE";
	const override = trimOrUndefined(process.env[overrideName]);
	if (override) return [path.resolve(override)];

	const platformCandidates = process.platform === "darwin"
		? browser === "helium"
			? [
				"/Applications/Helium.app/Contents/MacOS/Helium",
				path.join(os.homedir(), "Applications", "Helium.app", "Contents", "MacOS", "Helium"),
			]
			: [
				"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
				path.join(os.homedir(), "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
			]
		: process.platform === "win32"
			? browser === "helium"
				? [
					process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Helium", "Application", "helium.exe"),
					process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Helium", "Application", "helium.exe"),
				]
				: [
					process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
					process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
					process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
				]
			: browser === "helium"
				? [
					"/usr/bin/helium",
					"/usr/bin/helium-browser",
					"/opt/helium/chrome",
					path.join(os.homedir(), ".local", "helium", "chrome"),
				]
				: [
					"/usr/bin/google-chrome",
					"/usr/bin/google-chrome-stable",
					"/usr/bin/chromium",
					"/usr/bin/chromium-browser",
					"/snap/bin/chromium",
				];
	const pathNames = browser === "helium"
		? process.platform === "win32" ? ["helium.exe"] : ["helium", "helium-browser"]
		: process.platform === "win32" ? ["chrome.exe"] : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
	const pathCandidates = (process.env.PATH ?? "")
		.split(path.delimiter)
		.filter(Boolean)
		.flatMap((directory) => pathNames.map((name) => path.join(directory, name)));
	return [...new Set([...platformCandidates.filter((candidate): candidate is string => Boolean(candidate)), ...pathCandidates])];
}

async function managedBrowserExecutable(browser: "helium" | "chrome"): Promise<string> {
	const candidates = managedBrowserExecutableCandidates(browser);
	for (const candidate of candidates) {
		try {
			await access(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// Try the next platform-appropriate installation location.
		}
	}
	const overrideName = browser === "helium" ? "PI_COMPUTER_USE_HELIUM_EXECUTABLE" : "PI_COMPUTER_USE_CHROME_EXECUTABLE";
	if (trimOrUndefined(process.env[overrideName])) {
		throw new Error(`${browser} executable from ${overrideName} was not found or is not executable: ${candidates[0]}.`);
	}
	throw new Error(`${browser} executable was not found. Set ${overrideName} to its absolute path.`);
}

async function performLaunchBrowser(params: LaunchBrowserParams, signal?: AbortSignal): Promise<AgentToolResult<BrowserObservationDetails>> {
	const config = getComputerUseConfig();
	const url = trimOrUndefined(params.url);
	if (url && !/^https?:\/\//i.test(url)) throw new Error("launch_browser.url must be an absolute HTTP(S) URL.");
	const visible = params.visible === true;
	if (visible && config.headless) throw new Error("Foreground input is unavailable for this operation. Launch without visible to keep the browser in the background.");
	const executable = await managedBrowserExecutable(config.managed_browser);
	const launch = await resourceScheduler.read(`managed-browser:${browserOwner()}`, () =>
		launchManagedBrowser(executable, visible, signal, async (pid) => {
			if (visible && pid) await reportLaunchForeground(pid);
			const [page] = await listCdpPageContexts(true);
			if (!page) throw new Error("Managed browser launched without its initial blank page.");
			if (url && !await cdpNavigateContext(page.contextId, url)) throw new Error("The initial browser page closed during navigation.");
			const resourceKey = `cdp:${page.targetId}`;
			const scheduled = await resourceScheduler.read(resourceKey, () => cdpSnapshotForContext(page.contextId));
			if (!scheduled.value) throw new Error("Managed browser page could not be observed after launch.");
			return browserObservationResult(scheduled.value, resourceKey, scheduled.epoch, "launch_browser");
		}, params.mode === "pixels"));
	return launch.value;
}

async function performNavigateBrowser(params: NavigateBrowserParams): Promise<AgentToolResult<BrowserObservationDetails>> {
	const contextId = browserContextForOperation();
	const url = trimOrUndefined(params.url);
	if (!contextId) throw new Error("navigate_browser.stateId must belong to a CDP browser-page observation. Native browser windows use act_ui.");
	if (!url || !/^https?:\/\//i.test(url)) throw new Error("navigate_browser.url must be an absolute HTTP(S) URL.");
	const baseSnapshot = operationState().browserSnapshot;
	if (!baseSnapshot) throw new Error("Browser navigation requires a complete base observation.");
	return await withBrowserWrite(contextId, async () => {
		const ok = await cdpNavigateContext(contextId, url);
		if (!ok) throw new Error(`Browser context '${contextId}' is no longer available. Observe it again.`);
		return await refreshBrowserSnapshot(contextId, "navigate_browser", { stateId: baseSnapshot.snapshotId, outline: baseSnapshot.outline });
	});
}

async function performEvaluateBrowser(params: EvaluateBrowserParams): Promise<AgentToolResult<EvaluateBrowserDetails>> {
	const contextId = browserContextForOperation();
	const expression = typeof params.expression === "string" ? params.expression : "";
	if (!contextId) throw new Error("evaluate_browser.stateId must belong to a browser observation.");
	if (!expression.trim()) throw new Error("evaluate_browser.expression must be non-empty JavaScript.");
	const baseSnapshot = operationState().browserSnapshot;
	if (!baseSnapshot) throw new Error("Browser evaluation requires a complete base observation.");
	return await withBrowserWrite(contextId, async () => {
		const result = await cdpEvaluateForContext(contextId, expression);
		if (!result) throw new Error(`Browser context '${contextId}' is no longer available. Observe it again.`);
		const successor = await refreshBrowserSnapshot(contextId, "evaluate_browser", { stateId: baseSnapshot.snapshotId, outline: baseSnapshot.outline });
		const details: EvaluateBrowserDetails = {
			tool: "evaluate_browser",
			baseStateId: baseSnapshot.snapshotId,
			stateId: successor.details.stateId,
			view: successor.details.view,
			changes: successor.details.changes,
			outline: successor.details.outline,
			renderedOutline: successor.details.renderedOutline,
		};
		return { content: [...successor.content, { type: "text", text: `Evaluation value: ${JSON.stringify(result.value)}` }], details };
	});
}

// Resolve the actual stored state/root. Extra arguments on a native command must not change its readiness checks.
const browserStateTools = new Set(["act_ui", "inspect_ui", "search_ui", "expand_ui", "wait_for", "read_text"]);
export function toolSurface(tool: string, params: { stateId?: unknown; root?: unknown; kind?: unknown; ref?: unknown } = {}): "browser" | "desktop" | "output" {
	if (tool === "read_text" && typeof params.ref === "string" && params.ref.trim().startsWith("@o")) return isBrowserOutput(params.ref.trim()) ? "browser" : "output";
	if (["launch_browser", "navigate_browser", "evaluate_browser"].includes(tool)) return "browser";
	if (tool === "find_roots") return params.kind === "browser_page" ? "browser" : "desktop";
	if (tool === "observe_ui") return typeof params.root === "string" && runtimeState.browserContextByRoot.has(params.root) ? "browser" : "desktop";
	return browserStateTools.has(tool) && typeof params.stateId === "string" && savedStates.get(params.stateId.trim())?.value.kind === "browser" ? "browser" : "desktop";
}

async function executeTool<P, T>(tool: string, ctx: ExtensionContext, params: P, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
	const session = sessionLifetime.signal;
	const outputRef = tool === "read_text" && trimOrUndefined((params as { ref?: string } | undefined)?.ref)?.startsWith("@o") === true;
	const requestedStateId = outputRef ? undefined : trimOrUndefined((params as { stateId?: string } | undefined)?.stateId);
	const stateRecord = requestedStateId ? savedStates.get(requestedStateId) : undefined;
	if (requestedStateId && !stateRecord) {
		actReason("stale_state");
		throw new Error(`State '${requestedStateId}' is unavailable or was evicted. Observe the root again.`);
	}
	const operation = savedStates.hydrate(stateRecord);
	operation.compactBrowserControls = ctx.compactBrowserControls;
	operation.browserPanelZoom = ctx.browserPanelZoom;
	return await savedStates.operations.run(operation, async () => {
		const surface = toolSurface(tool, params as Record<string, unknown>);
		if (operation.pixelsOnly && tool !== "act_ui" && !(tool === "wait_for" && (params as WaitForParams).visualChange === true)) {
			throw new Error("Screenshot-only state. Use wait_for with visualChange:true to wait for a new picture or observe_ui in pixels mode for another image.");
		}
		if (stateRecord?.value.kind === "browser" && stateRecord.value.snapshot.owner !== browserOwner()) throw new Error("Browser state belongs to another conversation. Observe your browser again.");
		if (surface === "browser") {
			if (stateRecord?.value.kind === "browser" && stateRecord.value.snapshot.pixelsOnly && tool !== "act_ui" && tool !== "navigate_browser"
				&& !(tool === "observe_ui" && (params as ObserveParams).mode === "pixels"
					&& runtimeState.browserContextByRoot.get((params as ObserveParams).root ?? "") === stateRecord.value.snapshot.contextId)) {
				throw new Error("Screenshot-only browser state. Inspect the image or request another with observe_ui.");
			}
			if (!isBrowserUseEnabled()) {
				actReason("policy");
				throw new Error("Browser use is disabled in Computer Use settings.");
			}
		} else if (surface === "desktop") {
			await resourceScheduler.read("session-lifecycle", async () => await ensureReady(ctx, signal));
		}
		throwIfAborted(signal);
		throwIfAborted(session);
		const result = await run();
		throwIfAborted(session);
		persistOperation(operation);
		return result;
	});
}

/** Forsion: see `livePace` in pi-compat.ts and UPSTREAM.md. */
const livePace = new AsyncLocalStorage<boolean | "voice">();
const LIVE_SETTLE = { stepMs: 40, changeMs: 700, capMs: 1_600 };

function makeToolExecutor<P, D>(tool: string, perform: (params: P, signal?: AbortSignal) => Promise<AgentToolResult<D>>) {
	return async (
		_toolCallId: string,
		params: P,
		signal: AbortSignal | undefined,
		_onUpdate: AgentToolUpdateCallback<D> | undefined,
		ctx: ExtensionContext,
	): Promise<AgentToolResult<D>> => {
		const loaded = loadComputerUseConfig(ctx.cwd);
		const policy = ctx.foregroundAllowed === false ? { ...loaded, config: { ...loaded.config, headless: true } } : loaded;
		return livePace.run(ctx.livePace && ctx.voiceSession ? "voice" : ctx.livePace === true, () => operationConfig.run(policy, () => browserConversation.run(ctx.browserOwner ?? "standalone", async () => {
			const browser = toolSurface(tool, params as Record<string, unknown>) === "browser";
			try {
				return applyOutputEnvelope(tool, await executeTool(tool, ctx, params, signal, () => perform(params, signal)), browser);
			} catch (error) {
				throw boundToolError(tool, error, browser);
			}
		})));
	};
}

export const executeFind = makeToolExecutor("find_roots", performListWindows);
export const executeReadText = makeToolExecutor("read_text", performReadText);
export const executeWaitFor = makeToolExecutor("wait_for", performWaitFor);
export const executeObserve = makeToolExecutor("observe_ui", performObserve);
// Jev consumes native identity and outline metadata even for its own vision-grounded actions.
export const executeObserveWithOutline = makeToolExecutor("observe_ui", (params: ObserveParams, signal?: AbortSignal) => performObserve(params, signal, true));
export const executeSearchUi = makeToolExecutor("search_ui", performSearchUi);
export const executeExpandUi = makeToolExecutor("expand_ui", performExpandUi);
export const executeInspectUi = makeToolExecutor("inspect_ui", performInspectUi);
export const executeAct = makeToolExecutor<ActParams, ComputerUseDetails | TerminalDesktopActionDetails | BrowserObservationDetails>("act_ui", performAct);
export const executeNavigateBrowser = makeToolExecutor("navigate_browser", performNavigateBrowser);
export const executeEvaluateBrowser = makeToolExecutor("evaluate_browser", performEvaluateBrowser);
export const executeLaunchBrowser = makeToolExecutor("launch_browser", performLaunchBrowser);

export function reconstructStateFromBranch(ctx: ExtensionContext): void {
	savedStates.clear();
	clearStoredOutputs();
	runtimeState.windowRefs.clear();
	runtimeState.windowRefByIdentity.clear();
	runtimeState.nextRootRefIndex = 1;

	const restoredResources = new Set<string>();
	for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
		if ((entry as any)?.type !== "message") continue;
		const message = (entry as any).message;
		if (!message || message.role !== "toolResult") continue;
		if (!AGENT_TOOL_NAMES.has(message.toolName)) continue;

		const rawDetails = message.details as any;
		if (rawDetails?.tool === "find_roots" && Array.isArray(rawDetails.windows)) {
			for (const window of rawDetails.windows) {
				if (typeof window?.windowRef !== "string" || !Number.isFinite(window?.pid)) continue;
				const record: WindowRefRecord = {
					ref: window.windowRef,
					appName: typeof window.app === "string" ? window.app : "Unknown App",
					bundleId: typeof window.bundleId === "string" ? window.bundleId : undefined,
					pid: Math.trunc(window.pid),
					windowTitle: typeof window.windowTitle === "string" ? window.windowTitle : "(untitled)",
					windowId: Number.isFinite(window.windowId) ? Math.trunc(window.windowId) : undefined,
					nativeWindowRef: typeof window.nativeWindowRef === "string" ? window.nativeWindowRef : undefined,
					framePoints: {
						x: toFiniteNumber(window.framePoints?.x, 0),
						y: toFiniteNumber(window.framePoints?.y, 0),
						w: Math.max(1, toFiniteNumber(window.framePoints?.w, 1)),
						h: Math.max(1, toFiniteNumber(window.framePoints?.h, 1)),
					},
					scaleFactor: Math.max(1, toFiniteNumber(window.scaleFactor, 1)),
					isMinimized: toBoolean(window.isMinimized),
					isOnscreen: toBoolean(window.isOnscreen),
					isMain: toBoolean(window.isMain),
					isFocused: toBoolean(window.isFocused),
				};
				runtimeState.windowRefs.set(record.ref, record);
				runtimeState.windowRefByIdentity.set(windowRecordIdentity(record), record.ref);
				const match = /^@r(\d+)$/.exec(record.ref);
				if (match) runtimeState.nextRootRefIndex = Math.max(runtimeState.nextRootRefIndex, Number(match[1]) + 1);
			}
			continue;
		}

		const details = rawDetails as Partial<ComputerUseDetails> | undefined;
		if (!details?.target || !details?.capture) continue;

		const app = typeof details.target.app === "string" ? details.target.app : undefined;

		if (!app) continue;
		if (!Number.isFinite(details.target.pid) || !Number.isFinite(details.target.windowId)) continue;
		if (typeof details.capture.stateId !== "string") continue;

		const target: CurrentTarget = {
			appName: app,
			bundleId: details.target.bundleId,
			pid: Math.trunc(details.target.pid),
			windowTitle: details.target.windowTitle ?? "(untitled)",
			windowId: Math.trunc(details.target.windowId),
			windowRef: typeof details.target.windowRef === "string" ? details.target.windowRef : undefined,
			nativeWindowRef: typeof (details.target as any).nativeWindowRef === "string" ? (details.target as any).nativeWindowRef : undefined,
		};

		const resourceKey = desktopResourceKey(target);
		if (restoredResources.has(resourceKey)) continue;
		const capture: CurrentCapture = {
			stateId: details.capture.stateId,
			width: Math.max(1, Math.trunc(toFiniteNumber(details.capture.width, 1))),
			height: Math.max(1, Math.trunc(toFiniteNumber(details.capture.height, 1))),
			scaleFactor: Math.max(1, toFiniteNumber(details.capture.scaleFactor, 1)),
			timestamp: Number.isFinite(details.capture.timestamp) ? details.capture.timestamp : Date.now(),
		};
		if (details.outline?.root && typeof details.outline.lookId === "string") {
			const epoch = 0;
			resourceScheduler.restoreEpoch(resourceKey, epoch);
			savedStates.set({
				stateId: capture.stateId,
				resourceKey,
				epoch,
				value: {
					kind: "desktop",
					target,
					capture,
					outline: details.outline,
					look: {
				lookId: details.outline.lookId,
				capturedAt: details.capture.timestamp / 1000,
				window: {
					windowId: Math.trunc(details.target.windowId),
					framePoints: { x: 0, y: 0, w: details.capture.width, h: details.capture.height },
					scaleFactor: details.capture.scaleFactor,
					isModal: false,
					role: "",
					subrole: "",
				},
				image: { jpegBase64: "", width: details.capture.width, height: details.capture.height },
				timings: {},
					},
					note: details.note,
				},
			});
			restoredResources.add(resourceKey);
		}
	}
}
