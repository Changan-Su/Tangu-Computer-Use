import { beginWindowsView, endWindowsView, recordWindowsAction } from '../../../windowsLiveView.ts';
import { currentOverlayRunId, withOverlayActExtras } from '../../../overlayState.ts';
import { getComputerUseConfig } from '../../config.ts';
import { parseLookResponse, type LookResponse } from "../../outline.ts";
import { toBoolean, toFiniteNumber, toOptionalString } from "../coerce.ts";
import type { ComputerUsePlatformBackend, FramePoints, HelperActResult, PlatformActRequest, PlatformApp, PlatformFocusWindowResult, PlatformFrontmostResult, PlatformObserveRequest, PlatformReadTextRequest, PlatformReadTextResponse, PlatformReadyState, PlatformRoot, PlatformRootKind, PlatformRootQuery, PlatformTarget, PlatformWaitForRequest, PlatformWaitForResponse } from "../types.ts";
import { WINDOWS_HELPER_PROTOCOL_VERSION, windowsHelper, type WindowsHelperClient } from "./helper.ts";
import { assertPlatformArchitecture } from "../architecture.ts";

function normalizedProcessName(appName: string): string {
	return appName.toLowerCase().replace(/\.exe$/i, "");
}

function classifyBrowser(appName: string): false | "chrome" | "edge" | "brave" | "firefox" | "vivaldi" | "opera" {
	switch (normalizedProcessName(appName)) {
		case "chrome":
		case "chromium":
			return "chrome";
		case "msedge":
		case "edge":
			return "edge";
		case "brave":
		case "brave-browser":
			return "brave";
		case "firefox":
			return "firefox";
		case "vivaldi":
			return "vivaldi";
		case "opera":
		case "opera_gx":
			return "opera";
		default:
			return false;
	}
}

function parseFramePoints(raw: unknown): FramePoints {
	const frame = (raw as any)?.framePoints ?? (raw as any)?.bounds ?? {};
	return {
		x: toFiniteNumber(frame.x, 0),
		y: toFiniteNumber(frame.y, 0),
		w: Math.max(1, toFiniteNumber(frame.w ?? frame.width, 1)),
		h: Math.max(1, toFiniteNumber(frame.h ?? frame.height, 1)),
	};
}

function parseRootKind(raw: unknown): PlatformRootKind {
	return raw === "menu" || raw === "dialog" || raw === "popover" || raw === "window" ? raw : "window";
}

function parseRoots(result: unknown): PlatformRoot[] {
	const array = Array.isArray(result) ? result : (result as any)?.roots;
	if (!Array.isArray(array)) return [];
	return array.map((raw: any, index): PlatformRoot => {
		return {
			kind: parseRootKind(raw?.kind),
			rootRef: toOptionalString(raw?.rootRef ?? raw?.windowRef ?? raw?.ref),
			windowRef: toOptionalString(raw?.windowRef ?? raw?.rootRef ?? raw?.ref),
			windowId: Number.isFinite(raw?.windowId) ? Math.trunc(raw.windowId) : undefined,
			pid: Number.isFinite(raw?.pid) ? Math.trunc(raw.pid) : undefined,
			appName: toOptionalString(raw?.appName ?? raw?.processName),
			bundleId: toOptionalString(raw?.bundleId),
			title: toOptionalString(raw?.title) ?? "",
			role: toOptionalString(raw?.role),
			subrole: toOptionalString(raw?.subrole),
			zOrder: Math.trunc(toFiniteNumber(raw?.zOrder, index)),
			framePoints: parseFramePoints(raw),
			scaleFactor: Math.max(1, toFiniteNumber(raw?.scaleFactor, 1)),
			isOnscreen: raw?.isOnscreen === undefined ? true : toBoolean(raw?.isOnscreen),
			isFocused: toBoolean(raw?.isFocused),
			isMinimized: toBoolean(raw?.isMinimized),
			isMain: toBoolean(raw?.isMain ?? raw?.isFocused),
			isModal: toBoolean(raw?.isModal),
			metadata: raw?.metadata,
		};
	});
}

function appsFromRoots(roots: PlatformRoot[]): PlatformApp[] {
	const seen = new Set<number>();
	return roots.flatMap((root) => {
		if (!root.pid || seen.has(root.pid)) return [];
		seen.add(root.pid);
		return [{ appName: root.appName ?? "Unknown", bundleId: root.bundleId, pid: root.pid, isFrontmost: root.isFocused }];
	});
}

function helperAction(request: PlatformActRequest): Record<string, unknown> {
	const action = "focus" in request.target
		? { ...request, target: request.target.focus, params: { ...request.params, preserveFocus: true } }
		: { ...request };
	return withOverlayActExtras({ ...action, cursorOverlay: getComputerUseConfig().cursor_overlay });
}

const sampleClients = new WeakMap<AbortSignal, { client: WindowsHelperClient; closing?: Promise<void> }>();

async function sampleWindow(request: PlatformObserveRequest, signal: AbortSignal | undefined, timeoutMs?: number): Promise<LookResponse> {
	const { pid, windowId, windowRef } = request.target;
	if (!signal || !pid || !windowId) throw new Error("Window sampling requires a PID, window handle and wait lifetime.");
	signal.throwIfAborted();
	let session = sampleClients.get(signal);
	if (!session) {
		const entry = { client: windowsHelper.createSampleClient(), closing: undefined as Promise<void> | undefined };
		signal.addEventListener("abort", () => {
			entry.closing = entry.client.retireSampleClient();
			sampleClients.delete(signal);
		}, { once: true });
		session = entry;
		sampleClients.set(signal, entry);
	}
	try {
		const options = { signal, timeoutMs };
		const roots = parseRoots(await session.client.command("listRoots", { pid }, options));
		const exact = roots.find(root => root.pid === pid && root.windowId === windowId);
		if (!exact?.rootRef) throw new Error("The sampled window is no longer available.");
		const look = parseLookResponse(await session.client.command("look", {
			windowRef: exact.rootRef, includeImage: true, readText: "never", maxDimension: request.maxDimension,
		}, options));
		if (look.window.windowId !== windowId || look.window.rootRef !== exact.rootRef) {
			throw new Error("The sample came from a different window.");
		}
		// Only the image and its geometry are used. Keep process-local refs out of the caller's state.
		look.window.rootRef = windowRef;
		return look;
	} finally {
		if (session.closing) await session.closing;
	}
}

async function ensureReady(_ctx: unknown, state: PlatformReadyState, signal?: AbortSignal): Promise<PlatformReadyState> {
	await windowsHelper.ensureInstalled(signal);
	const diagnostics = await windowsHelper.command<any>("diagnostics", {}, { signal, timeoutMs: 5_000 });
	if (diagnostics?.protocolVersion !== WINDOWS_HELPER_PROTOCOL_VERSION) {
		throw new Error(`Windows helper protocol mismatch: expected ${WINDOWS_HELPER_PROTOCOL_VERSION}, got ${diagnostics?.protocolVersion ?? "unknown"}. Restart Tangu to use the installed helper.`);
	}
	assertPlatformArchitecture("Windows", diagnostics);
	return { ...state, lastPermissionCheckAt: Date.now(), helperDiagnostics: diagnostics };
}

export const windowsBackend: ComputerUsePlatformBackend = {
	name: "windows",
	shutdown(): void { endWindowsView(); windowsHelper.dispose(); },
	ensureReady,
	async listApps(signal?: AbortSignal): Promise<PlatformApp[]> {
		return appsFromRoots(parseRoots(await windowsHelper.command("listRoots", {}, { signal })));
	},
	async listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]> {
		const roots = parseRoots(await windowsHelper.command("listRoots", {
			...(Number.isFinite(query.pid) ? { pid: Math.trunc(query.pid!) } : {}),
			...(query.includeAppNames ? { includeAppNames: true } : {}),
		}, { signal }));
		const title = query.title?.trim().toLowerCase();
		return title ? roots.filter((root) => root.title.trim().toLowerCase().includes(title)) : roots;
	},
	async getFrontmost(signal?: AbortSignal, requireExactWindow = false): Promise<PlatformFrontmostResult> {
		const roots = parseRoots(await windowsHelper.command("listRoots", {}, { signal }));
		const focused = roots.find((root) => root.isFocused) ?? (requireExactWindow ? undefined : roots[0]);
		if (!focused?.pid) throw new Error("No frontmost window was available.");
		return { appName: focused.appName ?? "Unknown", bundleId: focused.bundleId, pid: focused.pid, windowTitle: focused.title, windowId: focused.windowId, rootRef: focused.rootRef };
	},
	async focusWindow(target: PlatformTarget, signal?: AbortSignal): Promise<PlatformFocusWindowResult> {
		return await windowsHelper.command<PlatformFocusWindowResult>("focusWindow", { ...target, runId: currentOverlayRunId() }, { signal });
	},
	async observe(request: PlatformObserveRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<LookResponse> {
		if (request.sampleOnly) return sampleWindow(request, options?.signal, options?.timeoutMs);
		const pendingView = !request.preserveLiveTarget && !request.scopeRef ? beginWindowsView(currentOverlayRunId()) : undefined;
		const look = parseLookResponse(await windowsHelper.command("look", { ...request.target, baseLookId: request.baseLookId, maxDimension: request.maxDimension, readText: request.readText, scopeRef: request.scopeRef, includeImage: request.includeImage }, options));
		pendingView?.(look.lookId, request.target.pid, look.window.windowId, look.image);
		return look;
	},
	async act(request: PlatformActRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult> {
		// An older helper must report unsupported, never interpret an address
		// step as an ordinary unfenced keyboard event.
		const result = await windowsHelper.command<HelperActResult>(request.windowsAddress ? "actChromeAddress" : "act", helperAction(request), options);
		recordWindowsAction(currentOverlayRunId(), request, result);
		return result;
	},
	async actBatch(requests: PlatformActRequest[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult> {
		if (requests.some(request => request.windowsAddress)) throw new Error("Chrome address navigation needs one verified action per screenshot.");
		const result = await windowsHelper.command<HelperActResult>("actBatch", { actions: requests.map(helperAction) }, options);
		result.steps?.forEach((step, i) => {
			if (requests[i]) recordWindowsAction(currentOverlayRunId(), requests[i], step);
		});
		return result;
	},
	async readText(args: PlatformReadTextRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformReadTextResponse> {
		return await windowsHelper.command("uiaReadText", { ...args }, options);
	},
	async waitFor(args: PlatformWaitForRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformWaitForResponse> {
		return await windowsHelper.command("uiaWaitFor", { ...args }, options);
	},
	isBrowserApp(appName: string): boolean { return classifyBrowser(appName) !== false; },
	isChromeFamilyApp(appName: string): boolean { return classifyBrowser(appName) === "chrome" || classifyBrowser(appName) === "edge" || classifyBrowser(appName) === "brave"; },
	async openBrowserLocation(target: { appName: string; bundleId?: string }, url: string, signal?: AbortSignal): Promise<boolean> {
		await windowsHelper.command("openBrowserLocation", { ...target, url }, { signal, timeoutMs: 10_000 });
		return true;
	},
};
