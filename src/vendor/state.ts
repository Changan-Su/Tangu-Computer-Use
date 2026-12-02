import { AsyncLocalStorage } from "node:async_hooks";
import type { CdpPageSnapshot } from "./cdp.ts";
import type { ImageMode } from "./contract.ts";
import type { WindowNote } from "./note.ts";
import { restoreOutline, serializeOutline, type LookResponse, type Outline, type SerializedOutline } from "./outline.ts";
import { StateStore, type StoredState } from "./runtime.ts";

interface StateTargetSnapshot {
	pid: number;
	windowId: number;
	windowRef?: string;
}

export interface CurrentTarget {
	provisionalId?: boolean;
	appName: string;
	bundleId?: string;
	pid: number;
	windowTitle: string;
	windowId: number;
	windowRef?: string;
	nativeWindowRef?: string;
}

export interface CurrentCapture {
	stateId: string;
	width: number;
	height: number;
	scaleFactor: number;
	timestamp: number;
	overlays?: number;
}

type BackgroundTextPoint = { x: number; y: number; run: string };

export interface OperationState {
	/** Per transaction only. A multi-action batch can intentionally change the captured image. */
	verifyTextScreenshot?: boolean;
	backgroundTextPoint?: BackgroundTextPoint;
	compactBrowserControls?: boolean;
	browserPanelZoom?: boolean;
	pixelsOnly?: boolean;
	currentTarget?: CurrentTarget;
	currentCapture?: CurrentCapture;
	currentStateTarget?: StateTargetSnapshot;
	currentImageMode?: ImageMode;
	currentLook?: LookResponse;
	currentOutline?: Outline;
	currentNote?: WindowNote;
	resourceKey?: string;
	epoch?: number;
	lastSearchOcrEscalatedLookId?: string;
	browserSnapshot?: CdpPageSnapshot;
	contextId?: string;
}

interface DesktopObservation {
	backgroundTextPoint?: BackgroundTextPoint;
	pixelsOnly?: boolean;
	kind: "desktop";
	target: CurrentTarget;
	capture: CurrentCapture;
	look: Omit<LookResponse, "parsedOutline" | "outline">;
	outline: SerializedOutline;
	note?: WindowNote;
	imageMode?: ImageMode;
}

interface BrowserObservation {
	view?: string;
	kind: "browser";
	snapshot: CdpPageSnapshot;
	outline: SerializedOutline;
}

export type UiObservation = DesktopObservation | BrowserObservation;

export class SavedStates {
	readonly store = new StateStore<UiObservation>(128);
	readonly operations = new AsyncLocalStorage<OperationState>();

	current(): OperationState {
		const state = this.operations.getStore();
		if (!state) throw new Error("Computer-use operation state is unavailable.");
		return state;
	}

	get(stateId: string): StoredState<UiObservation> | undefined {
		return this.store.get(stateId);
	}

	set(record: StoredState<UiObservation>): void {
		this.store.set(record);
	}

	clear(): void {
		this.store.clear();
	}

	hydrate(record: StoredState<UiObservation> | undefined): OperationState {
		if (!record) return {};
		if (record.value.kind === "browser") {
			const outline = restoreOutline(record.value.outline);
			return {
				currentCapture: { stateId: record.stateId, width: 0, height: 0, scaleFactor: 1, timestamp: record.value.snapshot.capturedAt },
				currentLook: {
					lookId: record.value.snapshot.snapshotId,
					capturedAt: record.value.snapshot.capturedAt / 1000,
					window: { windowId: 0, framePoints: { x: 0, y: 0, w: 1, h: 1 }, scaleFactor: 1, isModal: false, role: "document", subrole: "" },
					outline: outline.root,
					timings: {},
					parsedOutline: outline,
				},
				currentOutline: outline,
				resourceKey: record.resourceKey,
				epoch: record.epoch,
				browserSnapshot: record.value.snapshot,
				contextId: record.value.snapshot.contextId,
			};
		}
		const outline = restoreOutline(record.value.outline);
		return {
			pixelsOnly: record.value.pixelsOnly,
			backgroundTextPoint: record.value.backgroundTextPoint,
			currentTarget: { ...record.value.target },
			currentCapture: { ...record.value.capture },
			currentStateTarget: { pid: record.value.target.pid, windowId: record.value.target.windowId, windowRef: record.value.target.windowRef },
			currentImageMode: record.value.imageMode,
			currentLook: { ...record.value.look, outline: outline.root, parsedOutline: outline },
			currentOutline: outline,
			currentNote: record.value.note ? structuredClone(record.value.note) : undefined,
			resourceKey: record.resourceKey,
			epoch: record.epoch,
		};
	}

	saveDesktop(state: OperationState, resourceKey: string, epoch: number): void {
		if (!state.currentTarget || !state.currentCapture || !state.currentLook || !state.currentOutline) return;
		this.store.set({
			stateId: state.currentCapture.stateId,
			resourceKey,
			epoch,
			value: {
				kind: "desktop",
				backgroundTextPoint: state.backgroundTextPoint,
				target: { ...state.currentTarget },
				capture: { ...state.currentCapture },
				look: {
					lookId: state.currentLook.lookId,
					capturedAt: state.currentLook.capturedAt,
					window: structuredClone(state.currentLook.window),
					image: state.currentLook.image ? { ...state.currentLook.image } : undefined,
					timings: { ...state.currentLook.timings },
					readText: state.currentLook.readText ? { ...state.currentLook.readText } : undefined,
				},
				outline: serializeOutline(state.currentOutline),
				note: state.currentNote ? structuredClone(state.currentNote) : undefined,
				imageMode: state.currentImageMode,
					pixelsOnly: state.pixelsOnly,
			},
		});
	}
}
