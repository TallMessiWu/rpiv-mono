import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { createMockCtx, createMockPi, createMockUI } from "@juicesharp/rpiv-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetState, registerTodoTool, setActiveRenderSession, type TaskAction } from "./todo.ts";
import { TodoOverlay } from "./todo-overlay.ts";

const identityTheme = {
	fg: (_c: string, s: string) => s,
	bg: (_c: string, s: string) => s,
	bold: (s: string) => s,
	strikethrough: (s: string) => s,
};

interface WidgetHandle {
	render: (w: number) => string[];
	invalidate: () => void;
	handleMouse?: (event: TuiMouseEvent) => { handled?: boolean } | undefined;
}

/**
 * Simulates Pi 1.9+'s fullscreen `TuiAltScreen` + `ScrollView.updateLayout` contract:
 * - `dock` (including our widget) is measured before `transcript.updateLayout()`
 * - `scrollBy()` / `scrollToBottom()` call `this.requestViewRender()` (reusing cached output
 *   unless `requestRender()` flipped `contentChanged = true`)
 * - `ScrollView.updateLayout()` clamps `scrollTop` to `newMaxScrollTop` and re-enables
 *   `followingEnd` if `scrollTop === newMaxScrollTop`
 */
function createFullscreenTuiHarness(
	opts: { contentHeight?: number; screenHeight?: number; baseDockHeight?: number } = {},
) {
	const contentHeight = opts.contentHeight ?? 200;
	const screenHeight = opts.screenHeight ?? 50;
	const baseDockHeight = opts.baseDockHeight ?? 6;

	const sv = {
		contentHeight,
		viewportHeight: screenHeight - baseDockHeight,
		scrollTop: 0,
		isFollowingEnd: true,
	};

	let widget: WidgetHandle | undefined;
	let cachedWidgetLines: string[] = [];
	let contentChanged = true;
	let requestRenderCalls = 0;
	let viewRenderCalls = 0;

	const renderFrame = () => {
		if (widget && contentChanged) {
			cachedWidgetLines = widget.render(120);
		}
		contentChanged = false;

		const nextViewportHeight = Math.max(1, screenHeight - baseDockHeight - cachedWidgetLines.length);
		sv.viewportHeight = nextViewportHeight;
		const maxScrollTop = Math.max(0, sv.contentHeight - sv.viewportHeight);
		if (sv.isFollowingEnd) {
			sv.scrollTop = maxScrollTop;
		} else {
			sv.scrollTop = Math.max(0, Math.min(sv.scrollTop, maxScrollTop));
		}
		if (sv.scrollTop === maxScrollTop) {
			sv.isFollowingEnd = true;
		}
	};

	const origRequestViewRender = () => {
		viewRenderCalls += 1;
		renderFrame();
	};

	const tui = {
		mode: "fullscreen" as const,
		get viewportTop() {
			return sv.scrollTop;
		},
		get isFollowingOutput() {
			return sv.isFollowingEnd;
		},
		currentLayout: { primaryScrollView: sv },
		requestViewRender: origRequestViewRender,
		requestRender(_force?: boolean) {
			requestRenderCalls += 1;
			contentChanged = true;
			this.requestViewRender();
		},
	};

	const scrollBy = (lines: number) => {
		const maxScrollTop = Math.max(0, sv.contentHeight - sv.viewportHeight);
		const start = sv.isFollowingEnd ? maxScrollTop : sv.scrollTop;
		const next = Math.max(0, Math.min(maxScrollTop, start + lines));
		sv.scrollTop = next;
		sv.isFollowingEnd = next === maxScrollTop;
		tui.requestViewRender();
	};

	const scrollToBottom = () => {
		const maxScrollTop = Math.max(0, sv.contentHeight - sv.viewportHeight);
		sv.scrollTop = maxScrollTop;
		sv.isFollowingEnd = true;
		tui.requestViewRender();
	};

	return {
		tui,
		sv,
		origRequestViewRender,
		attachWidget(w: WidgetHandle) {
			widget = w;
			contentChanged = true;
			renderFrame();
		},
		get renderedLines() {
			return cachedWidgetLines;
		},
		get requestRenderCalls() {
			return requestRenderCalls;
		},
		get viewRenderCalls() {
			return viewRenderCalls;
		},
		scrollBy,
		scrollToBottom,
		renderFrame,
	};
}

async function setupWithTui(
	actions: Array<{ action: TaskAction; [k: string]: unknown }>,
	tuiObj: Record<string, unknown>,
) {
	__resetState();
	setActiveRenderSession("test-session");
	const { pi, captured } = createMockPi();
	registerTodoTool(pi);
	const tool = captured.tools.get("todo")!;
	const ctx = createMockCtx();
	for (const p of actions) {
		await tool.execute?.("tc", p as never, undefined as never, undefined as never, ctx as never);
	}
	const ui = createMockUI() as unknown as ExtensionUIContext;
	const overlay = new TodoOverlay();
	overlay.setUICtx(ui);
	overlay.update();
	const setWidget = ui.setWidget as ReturnType<typeof vi.fn>;
	const factory = setWidget.mock.calls[0][1] as (tui: unknown, theme: typeof identityTheme) => WidgetHandle;
	const widget = factory(tuiObj, identityTheme);
	return { widget, tool, ctx, ui, overlay };
}

const threeTasks = [
	{ action: "create" as TaskAction, subject: "Task 1" },
	{ action: "create" as TaskAction, subject: "Task 2" },
	{ action: "create" as TaskAction, subject: "Task 3" },
];

beforeEach(() => {
	__resetState();
});
afterEach(() => {
	__resetState();
	vi.restoreAllMocks();
});

describe("TodoOverlay — auto-hide on fullscreen scroll up", () => {
	it("hides completely once scrolled up past panel height without bounce-back, and restores at bottom", async () => {
		const h = createFullscreenTuiHarness({ contentHeight: 200, screenHeight: 50, baseDockHeight: 6 });
		const { widget } = await setupWithTui(threeTasks, h.tui);
		h.attachWidget(widget);

		// 3 tasks + heading + trailing spacer = 5 lines.
		expect(h.renderedLines.length).toBe(5);
		expect(h.sv.isFollowingEnd).toBe(true);
		const bottomScrollTop = h.sv.scrollTop;

		// Scroll up within panel height (<= 5 lines): stays visible to avoid layout-shrink bounce-back.
		const rendersBeforeSmallScroll = h.requestRenderCalls;
		h.scrollBy(-3);
		expect(h.renderedLines.length).toBe(5);
		expect(h.sv.isFollowingEnd).toBe(false);
		expect(h.requestRenderCalls).toBe(rendersBeforeSmallScroll);

		// Scroll up 3 more lines (total 6 > 5): hides completely to 0 lines!
		const topBeforeHide = h.sv.scrollTop - 3;
		h.scrollBy(-3);
		expect(h.renderedLines).toEqual([]);
		expect(h.sv.isFollowingEnd).toBe(false);
		// Top line stays anchored — zero jump and zero bounce-back!
		expect(h.sv.scrollTop).toBe(topBeforeHide);
		expect(h.requestRenderCalls).toBe(rendersBeforeSmallScroll + 1);

		// Further scrolling while hidden must NOT trigger unnecessary full requestRender calls.
		const rendersWhileHidden = h.requestRenderCalls;
		h.scrollBy(-20);
		h.scrollBy(5);
		expect(h.renderedLines).toEqual([]);
		expect(h.requestRenderCalls).toBe(rendersWhileHidden);

		// Scroll back to bottom: panel immediately reappears with all 5 lines.
		h.scrollToBottom();
		expect(h.renderedLines.length).toBe(5);
		expect(h.sv.isFollowingEnd).toBe(true);
		expect(h.sv.scrollTop).toBe(bottomScrollTop);
		expect(h.requestRenderCalls).toBe(rendersWhileHidden + 1);
	});

	it("preserves manual collapsed state across scroll-hide and ignores toggleCollapse while hidden", async () => {
		const h = createFullscreenTuiHarness({ contentHeight: 200, screenHeight: 50, baseDockHeight: 6 });
		const { widget, overlay } = await setupWithTui(threeTasks, h.tui);
		h.attachWidget(widget);

		// Manually collapse first (heading + hint + trailing spacer = 3 lines).
		overlay.toggleCollapse();
		expect(h.renderedLines.length).toBe(3);

		// Scroll up 4 lines (> 3): hides completely.
		h.scrollBy(-4);
		expect(h.renderedLines).toEqual([]);

		// toggleCollapse while scroll-hidden is a no-op.
		overlay.toggleCollapse();
		expect(h.renderedLines).toEqual([]);

		// Scroll back to bottom: restores in the user's collapsed 3-line state.
		h.scrollToBottom();
		expect(h.renderedLines.length).toBe(3);
	});

	it("does not mark tasks completed while scroll-hidden as already displayed until user returns to bottom", async () => {
		const h = createFullscreenTuiHarness({ contentHeight: 200, screenHeight: 50, baseDockHeight: 6 });
		const { widget, tool, ctx, overlay } = await setupWithTui(threeTasks, h.tui);
		h.attachWidget(widget);

		// Scroll up so overlay hides.
		h.scrollBy(-10);
		expect(h.renderedLines).toEqual([]);

		// Complete Task 1 while user is scrolled up reading history.
		await tool.execute?.(
			"tc",
			{ action: "update", id: 1, status: "completed" } as never,
			undefined as never,
			undefined as never,
			ctx as never,
		);
		overlay.update();
		expect(h.renderedLines).toEqual([]);

		// Next turn starts before user ever scrolled back to see Task 1 completed.
		overlay.hideCompletedTasksFromPreviousTurn();

		// User scrolls back to bottom: Task 1 must still be visible so they actually see it completed.
		h.scrollToBottom();
		expect(h.renderedLines.some((line) => line.includes("Task 1"))).toBe(true);
	});

	it("falls back to public viewportTop delta when primaryScrollView is not exposed", async () => {
		let isFollowing = true;
		let viewportTop = 100;
		let requestRenderCalls = 0;

		const tui = {
			mode: "fullscreen",
			get viewportTop() {
				return viewportTop;
			},
			get isFollowingOutput() {
				return isFollowing;
			},
			requestViewRender() {},
			requestRender() {
				requestRenderCalls += 1;
				this.requestViewRender();
			},
		};

		const { widget } = await setupWithTui(threeTasks, tui);
		// Initial render at bottom (height = 5) captures lastFollowingViewportTop = 100.
		expect(widget.render(120).length).toBe(5);

		// Scroll up 4 lines (<= 5): still visible.
		isFollowing = false;
		viewportTop = 96;
		tui.requestViewRender();
		expect(widget.render(120).length).toBe(5);
		expect(requestRenderCalls).toBe(0);

		// Scroll up 6 lines (> 5): hides.
		viewportTop = 94;
		tui.requestViewRender();
		expect(widget.render(120)).toEqual([]);
		expect(requestRenderCalls).toBe(1);

		// Return to bottom: restores.
		isFollowing = true;
		viewportTop = 100;
		tui.requestViewRender();
		expect(widget.render(120).length).toBe(5);
		expect(requestRenderCalls).toBe(2);
	});

	it("stays visible in regular (non-fullscreen) mode and restores requestViewRender on dispose/clear", async () => {
		const regularRequestViewRender = vi.fn();
		const regularTui = {
			mode: "regular",
			isFollowingOutput: false,
			viewportTop: 0,
			requestViewRender: regularRequestViewRender,
			requestRender: vi.fn(),
		};
		const { widget: regularWidget } = await setupWithTui(threeTasks, regularTui);
		expect(regularTui.requestViewRender).toBe(regularRequestViewRender);
		expect(regularWidget.render(120).length).toBe(5);

		// Fullscreen dispose restores original requestViewRender.
		const h = createFullscreenTuiHarness();
		const { widget, overlay } = await setupWithTui(threeTasks, h.tui);
		h.attachWidget(widget);
		expect(h.tui.requestViewRender).not.toBe(h.origRequestViewRender);
		overlay.dispose();
		expect(h.tui.requestViewRender).toBe(h.origRequestViewRender);
	});
});
