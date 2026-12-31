import { getComputerUseConfig } from "../../config.ts";
import { nativeCaptureStart, parseLookResponse, type LookResponse } from "../../outline.ts";
import { toBoolean, toFiniteNumber, toOptionalString } from "../coerce.ts";
import type { ComputerUsePlatformBackend, FramePoints, HelperActResult, PlatformActRequest, PlatformApp, PlatformFocusWindowResult, PlatformFrontmostResult, PlatformObserveRequest, PlatformReadTextRequest, PlatformReadTextResponse, PlatformRoot, PlatformRootKind, PlatformRootQuery, PlatformTarget, PlatformWaitForRequest, PlatformWaitForResponse } from "../types.ts";
import { macosHelper } from "./helper.ts";
import { currentOverlayRunId, overlayActExtras, withOverlayActExtras } from "../../../overlayState.ts";

function parseApps(result: unknown): PlatformApp[] {
	const array = Array.isArray(result) ? result : (result as any)?.apps;
	if (!Array.isArray(array)) return [];

	return array
		.map((raw) => {
			const pid = Math.trunc(toFiniteNumber((raw as any)?.pid, NaN));
			if (!Number.isFinite(pid) || pid <= 0) return undefined;
			const appName = toOptionalString((raw as any)?.appName) ?? "Unknown App";
			const appNames = Array.isArray(raw?.appNames)
				? raw.appNames.filter((name: unknown) => typeof name === "string" && name.trim())
				: [];
			return {
				appName,
				...(appNames.length ? { appNames } : {}),
				bundleId: toOptionalString((raw as any)?.bundleId),
				pid,
				isFrontmost: toBoolean((raw as any)?.isFrontmost),
			} as PlatformApp;
		})
		.filter((item): item is PlatformApp => Boolean(item));
}

function parseFramePoints(raw: unknown): FramePoints {
	const frame = (raw as any)?.framePoints ?? {};
	return {
		x: toFiniteNumber(frame.x, 0),
		y: toFiniteNumber(frame.y, 0),
		w: Math.max(1, toFiniteNumber(frame.w, 1)),
		h: Math.max(1, toFiniteNumber(frame.h, 1)),
	};
}

function parseRoots(result: unknown): PlatformRoot[] {
	const array = Array.isArray(result) ? result : (result as any)?.roots;
	if (!Array.isArray(array)) return [];

	return array.map((raw) => {
		const metadata = typeof (raw as any)?.metadata === "object" && (raw as any).metadata !== null ? (raw as any).metadata as Record<string, unknown> : {};
		const kind = ["window", "menu", "sheet", "popover", "dialog"].includes((raw as any)?.kind) ? (raw as any).kind as PlatformRootKind : "window";
		return {
			kind,
			rootRef: toOptionalString((raw as any)?.rootRef ?? (raw as any)?.windowRef),
			windowRef: toOptionalString((raw as any)?.windowRef ?? (raw as any)?.rootRef),
			windowId: Number.isFinite((raw as any)?.windowId) ? Math.trunc((raw as any).windowId) : undefined,
			pid: Number.isFinite((raw as any)?.pid) ? Math.trunc((raw as any).pid) : undefined,
			appName: toOptionalString((raw as any)?.appName),
			bundleId: toOptionalString((raw as any)?.bundleId),
			title: toOptionalString((raw as any)?.title) ?? "",
			role: toOptionalString((raw as any)?.role),
			subrole: toOptionalString((raw as any)?.subrole),
			framePoints: parseFramePoints(raw),
			scaleFactor: Math.max(1, toFiniteNumber((raw as any)?.scaleFactor, 1)),
			zOrder: Math.trunc(toFiniteNumber((raw as any)?.zOrder, 0)),
			isMinimized: toBoolean((raw as any)?.isMinimized),
			isOnscreen: toBoolean((raw as any)?.isOnscreen),
			isMain: toBoolean((raw as any)?.isMain),
			isFocused: toBoolean((raw as any)?.isFocused),
			isModal: toBoolean((raw as any)?.isModal),
			metadata,
		};
	});
}

function helperAction(request: PlatformActRequest): Record<string, unknown> {
	if (!("focus" in request.target)) return { ...request };
	return { ...request, target: request.target.focus, params: { ...request.params, preserveFocus: true } };
}

export const macosBackend: Pick<ComputerUsePlatformBackend, "listApps" | "listRoots" | "getFrontmost" | "focusWindow" | "activateWindow" | "observe" | "act" | "actBatch" | "readText" | "waitFor"> = {
	async listApps(signal?: AbortSignal): Promise<PlatformApp[]> {
		return parseApps(await macosHelper.command<unknown>("listApps", {}, { signal }));
	},

	async listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]> {
		return parseRoots(await macosHelper.command<unknown>("listRoots", {
			...(Number.isFinite(query.pid) ? { pid: Math.trunc(query.pid!) } : {}),
			...(query.title?.trim() ? { title: query.title.trim() } : {}),
		}, { signal }));
	},

	async getFrontmost(signal?: AbortSignal, requireExactWindow = false): Promise<PlatformFrontmostResult> {
		const result = await macosHelper.command<any>("getFrontmost", { requireExactWindow }, { signal });
		const pid = Math.trunc(toFiniteNumber(result?.pid, NaN));
		if (!Number.isFinite(pid) || pid <= 0) {
			throw new Error("No frontmost app was available for screenshot targeting.");
		}
		return {
			appName: toOptionalString(result?.appName) ?? "Unknown App",
			bundleId: toOptionalString(result?.bundleId),
			pid,
			windowTitle: toOptionalString(result?.windowTitle),
			windowId: Number.isFinite(result?.windowId) ? Math.trunc(result.windowId) : undefined,
		};
	},

	async focusWindow(target: PlatformTarget, signal?: AbortSignal): Promise<PlatformFocusWindowResult> {
		return await macosHelper.command<PlatformFocusWindowResult>("focusWindow", { ...target }, { signal });
	},

	async activateWindow(target: { pid: number; windowId: number; windowRef?: string; recoverBackgroundClick?: boolean }, signal?: AbortSignal): Promise<boolean> {
		const activated = await macosHelper.command<{ appRestored?: boolean; offSpace?: boolean }>("restoreUserFocus", { pid: target.pid, windowId: target.windowId, recoverBackgroundClick: target.recoverBackgroundClick, runId: currentOverlayRunId() }, { signal });
		if (target.recoverBackgroundClick) return activated.appRestored === true;
		if (activated.offSpace) return false;
		if (!activated.appRestored) return false;
		const focus = await macosHelper.command<PlatformFocusWindowResult>("focusWindow", { ...target, requireOnscreen: true }, { signal });
		return focus.focused === true;
	},

	async observe(request: PlatformObserveRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<LookResponse> {
		if (request.sampleOnly) {
			// windowImage captures the exact CG window without touching AX, the action look cache, or Agent Desk.
			const { windowId, windowRef } = request.target;
			const image = await macosHelper.command("windowImage", { windowId, expectedPid: request.target.pid, maxDimension: request.maxDimension }, options);
			return parseLookResponse({ lookId: "sample-only", window: { windowId, rootRef: windowRef }, image });
		}
		const pixels = request.screenshotOnly && request.includeImage && !request.scopeRef && request.readText === "never";
		const started = Date.now();
		const raw = await macosHelper.command<{ capturedAt?: unknown; window?: { windowId?: unknown } }>("look", {
			baseLookId: request.baseLookId,
			windowId: request.target.windowId || undefined,
			expectedPid: request.target.pid,
			windowRef: request.target.windowRef ?? request.target.rootRef,
			maxDimension: request.maxDimension,
			readText: request.readText,
			scopeRef: request.scopeRef,
			includeImage: request.includeImage,
			...(pixels ? { screenshotOnly: true } : {}),
			flushWeb: request.flushWeb,
			outlineMs: request.outlineMs,
			...(request.voiceSession ? { voiceSession: true } : {}),
			...(request.preserveLiveTarget ? { preserveLiveTarget: true } : {}),
		}, options);
		const received = Date.now();
		const look = parseLookResponse(raw);
		if (request.voiceSession && pixels) {
			// The helper checks expectedPid and records Unix seconds immediately before taking the picture.
			// Never promote a parsed default, a different window or a timestamp outside this request.
			const { pid, windowId } = request.target;
			const at = typeof raw?.capturedAt === "number" ? Math.floor(raw.capturedAt * 1000) : NaN;
			if (!pid || !Number.isSafeInteger(pid) || pid <= 0 || !windowId || !Number.isSafeInteger(windowId) || windowId <= 0 ||
				raw?.window?.windowId !== windowId || look.window.windowId !== windowId ||
				!Number.isSafeInteger(at) || at < started || at > received) {
				throw new Error("Cannot verify the window and capture time of this voice screenshot.");
			}
			look[nativeCaptureStart] = at;
		}
		return look;
	},

	// Forsion patch (helper protocol 20): withOverlayActExtras() fills in the overlay fields (clickAfterArrival, colours, runId)
	// the caller did not set; fields the caller set explicitly are kept as they are.
	async act(request: PlatformActRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult> {
		return await macosHelper.command<HelperActResult>("act", withOverlayActExtras({ ...helperAction(request), cursorOverlay: getComputerUseConfig().cursor_overlay }), options);
	},

	async actBatch(requests: PlatformActRequest[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult> {
		const cursorOverlay = getComputerUseConfig().cursor_overlay;
		const extras = overlayActExtras();
		return await macosHelper.command<HelperActResult>("actBatch", { actions: requests.map((request) => withOverlayActExtras({ ...helperAction(request), cursorOverlay }, extras)) }, options);
	},

	async readText(args: PlatformReadTextRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformReadTextResponse> {
		return await macosHelper.command("axReadText", { ...args }, options);
	},

	async waitFor(args: PlatformWaitForRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformWaitForResponse> {
		return await macosHelper.command("axWaitFor", { ...args }, options);
	},
};
