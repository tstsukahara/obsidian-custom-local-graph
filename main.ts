import {
	App,
	FuzzySuggestModal,
	MarkdownView,
	Menu,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	View,
	WorkspaceLeaf,
} from "obsidian";

const LOCAL_GRAPH_VIEW = "localgraph";
const GLOBAL_GRAPH_VIEW = "graph";
const OPEN_LOCAL_GRAPH_TITLE = "Custom Local Graph を開く";

// These keys are common to the standard global and local graph views.
const GLOBAL_SYNC_KEYS = [
	"search",
	"showTags",
	"showAttachments",
	"hideUnresolved",
	"showOrphans",
	"colorGroups",
	"showArrow",
	"textFadeMultiplier",
	"nodeSizeMultiplier",
	"lineSizeMultiplier",
	"centerStrength",
	"repelStrength",
	"linkStrength",
	"linkDistance",
] as const;

type GraphOptions = Record<string, unknown>;
type GraphState = Record<string, unknown> & { options?: GraphOptions };
type LocalGraphView = View & { onOptionsChange?: (...args: unknown[]) => unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function sharedLocalOptions(options: GraphOptions = {}): GraphOptions {
	return Object.fromEntries(Object.entries(options).filter(([key]) =>
		key !== "file" && key !== "scale" && key !== "close" && !key.startsWith("collapse-"),
	));
}

function changedKeys(previous: GraphOptions, next: GraphOptions): string[] {
	return [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(
		(key) => JSON.stringify(previous[key]) !== JSON.stringify(next[key]),
	);
}

export default class CustomLocalGraphPlugin extends Plugin {
	private localOptions?: GraphOptions;
	private readonly observedOptions = new WeakMap<View, GraphOptions>();
	private readonly openingLeaves = new WeakSet<WorkspaceLeaf>();
	private readonly appliedOptions = new WeakMap<View, GraphOptions>();
	private readonly applyingOptions = new WeakSet<View>();
	private readonly optionHooks = new Map<LocalGraphView, () => void>();
	private readonly augmentedMenus = new WeakSet<Menu>();
	private readonly nativeMenuEvents = new WeakSet<MouseEvent>();
	private lastNativeGraphMenuAt = 0;
	private reconcileTask?: Promise<void>;
	private reconcileRequested = false;
	private saveTimer?: number;
	private saveQueue: Promise<void> = Promise.resolve();
	private unloading = false;

	async onload(): Promise<void> {
		this.localOptions = this.loadLocalOptions(await this.loadData());
		this.addSettingTab(new CustomLocalGraphSettingTab(this.app, this));

		this.addCommand({
			id: "open-local-graph-for-active-note",
			name: "アクティブなノートのローカルグラフを新しいタブで開く",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (!checking) void this.openLocalGraph(file);
				return true;
			},
		});

		this.addCommand({
			id: "sync-global-graph-settings",
			name: "グローバル設定をローカルグラフに同期",
			callback: () => void this.syncGlobalSettings(),
		});

		this.registerEvent(this.app.workspace.on("file-menu", (menu, file, source, leaf) => {
			if (!(file instanceof TFile) || file.extension !== "md") return;
			const viewType = leaf?.view.getViewType();
			if (source !== "tab-header" && source !== GLOBAL_GRAPH_VIEW && viewType !== GLOBAL_GRAPH_VIEW && viewType !== LOCAL_GRAPH_VIEW) return;
			this.addOpenLocalGraphItem(menu, file);
		}));
		this.patchTabContextMenu();
		this.registerDomEvent(document, "contextmenu", (event) => this.openGraphCanvasMenu(event));
		this.registerDomEvent(document, "pointerdown", (event) => this.openGraphCanvasMenuOnRightClick(event as PointerEvent), true);

		for (const event of ["input", "change", "click"] as const) {
			this.registerDomEvent(document, event, (e) => this.onGraphControlChange(e));
		}
		this.registerEvent(this.app.workspace.on("layout-change", () => void this.reconcileLocalGraphs()));
		this.app.workspace.onLayoutReady(() => void this.reconcileLocalGraphs());
	}

	onunload(): void {
		this.unloading = true;
		if (this.saveTimer !== undefined) {
			window.clearTimeout(this.saveTimer);
			this.persistLocalOptions();
		}
		for (const restore of this.optionHooks.values()) restore();
		this.optionHooks.clear();
	}

	async openLocalGraph(file: TFile): Promise<void> {
		const leaf = this.app.workspace.getLeaf("tab");
		this.openingLeaves.add(leaf);
		try {
			await leaf.setViewState({
				type: LOCAL_GRAPH_VIEW,
				state: { file: file.path, options: clone(this.localOptions ?? {}) },
				active: true,
			});
		} finally {
			this.openingLeaves.delete(leaf);
		}
		await this.reconcileLocalGraphs();
	}

	async openTagGlobalGraph(): Promise<void> {
		const globalOptions = await this.readGlobalGraphOptions();
		await this.app.workspace.getLeaf("tab").setViewState({
			type: GLOBAL_GRAPH_VIEW,
			state: { options: { ...globalOptions, showTags: true } },
			active: true,
		});
	}

	async syncGlobalSettings(): Promise<void> {
		const globalOptions = await this.readGlobalGraphOptions();
		if (!globalOptions) {
			new Notice("グローバルグラフの設定を読み込めませんでした。");
			return;
		}
		const options = { ...this.localOptions };
		for (const key of GLOBAL_SYNC_KEYS) {
			if (Object.hasOwn(globalOptions, key)) options[key] = globalOptions[key];
		}
		this.localOptions = clone(options);
		this.scheduleSave();
		await this.reconcileLocalGraphs();
		new Notice("グローバルグラフの共通設定をローカルグラフに同期しました。");
	}

	private loadLocalOptions(raw: unknown): GraphOptions | undefined {
		if (!isRecord(raw)) return undefined;
		if (isRecord(raw.localGraphOptions)) return sharedLocalOptions(raw.localGraphOptions);
		const legacy = raw.localGraphOptionsByFile;
		if (!isRecord(legacy)) return undefined;

		// Legacy data has no timestamps. Prefer the first matching note in
		// Obsidian's recent file history, then fall back to the last stored entry.
		for (const path of this.app.workspace.getLastOpenFiles()) {
			const options = legacy[path];
			if (isRecord(options)) return sharedLocalOptions(options);
		}
		const stored = Object.values(legacy).filter(isRecord).at(-1);
		return stored ? sharedLocalOptions(stored) : undefined;
	}

	private patchTabContextMenu(): void {
		const original = Menu.prototype.showAtMouseEvent;
		const plugin = this;
		const wrapped: Menu["showAtMouseEvent"] = function (event, ...args) {
			plugin.nativeMenuEvents.add(event);
			const target = event.target;
			if (!plugin.unloading && event.type === "contextmenu" && target instanceof Element) {
				const header = (target as Element).closest<HTMLElement>(".workspace-tab-header");
				if (header?.dataset.type === GLOBAL_GRAPH_VIEW) {
					plugin.addOpenLocalGraphItem(this);
				} else if (header?.dataset.type === "markdown") {
					const file = plugin.getFileForTabHeader(header);
					if (file) plugin.addOpenLocalGraphItem(this, file);
				} else if (target.closest("canvas")) {
					const canvas = target.closest("canvas");
					const isGraphCanvas = canvas && plugin.app.workspace
						.getLeavesOfType(GLOBAL_GRAPH_VIEW)
						.concat(plugin.app.workspace.getLeavesOfType(LOCAL_GRAPH_VIEW))
						.some((leaf) => leaf.view.containerEl.contains(canvas));
					if (isGraphCanvas) {
						plugin.lastNativeGraphMenuAt = Date.now();
						plugin.addOpenLocalGraphItem(this);
					}
				}
			}
			return original.call(this, event, ...args);
		};
		Menu.prototype.showAtMouseEvent = wrapped;
		this.register(() => {
			if (Menu.prototype.showAtMouseEvent === wrapped) Menu.prototype.showAtMouseEvent = original;
		});
	}

	private openGraphCanvasMenu(event: MouseEvent): void {
		const target = event.target;
		if (!(target instanceof Element) || !target.closest("canvas")) return;
		const canvas = target.closest("canvas");
		const isGraphCanvas = canvas && this.app.workspace
			.getLeavesOfType(GLOBAL_GRAPH_VIEW)
			.concat(this.app.workspace.getLeavesOfType(LOCAL_GRAPH_VIEW))
			.some((leaf) => leaf.view.containerEl.contains(canvas));
		if (!isGraphCanvas) return;

		window.setTimeout(() => {
			if (this.unloading || this.nativeMenuEvents.has(event) || Date.now() - this.lastNativeGraphMenuAt < 500) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			const menu = new Menu();
			this.addOpenLocalGraphItem(menu);
			menu.showAtMouseEvent(event);
		}, 0);
	}

	private openGraphCanvasMenuOnRightClick(event: PointerEvent): void {
		if (event.button !== 2 || !(event.target instanceof Element) || !event.target.closest("canvas")) return;
		const canvas = event.target.closest("canvas");
		const isGraphCanvas = canvas && this.app.workspace
			.getLeavesOfType(GLOBAL_GRAPH_VIEW)
			.concat(this.app.workspace.getLeavesOfType(LOCAL_GRAPH_VIEW))
			.some((leaf) => leaf.view.containerEl.contains(canvas));
		if (!isGraphCanvas) return;

		window.setTimeout(() => {
			if (this.unloading || Date.now() - this.lastNativeGraphMenuAt < 500) return;
			const menu = new Menu();
			this.addOpenLocalGraphItem(menu);
			menu.showAtMouseEvent(event);
		}, 0);
	}

	private getFileForTabHeader(header: HTMLElement): TFile | null {
		const matchingFiles = new Set<TFile>();
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView) || !view.file) continue;
			// tabHeaderEl is an internal WorkspaceLeaf property.
			if ((leaf as WorkspaceLeaf & { tabHeaderEl?: HTMLElement }).tabHeaderEl === header) return view.file;
			if (view.getDisplayText() === header.getAttribute("aria-label")) matchingFiles.add(view.file);
		}
		return matchingFiles.size === 1 ? [...matchingFiles][0] : null;
	}

	private addOpenLocalGraphItem(menu: Menu, file?: TFile): void {
		if (this.augmentedMenus.has(menu)) return;
		this.augmentedMenus.add(menu);
		menu.addItem((item) => item
			.setTitle(OPEN_LOCAL_GRAPH_TITLE)
			.setIcon("git-branch")
			.onClick(() => {
				if (file) void this.openLocalGraph(file);
				else new GraphRootPicker(this.app, (root) => void this.openLocalGraph(root)).open();
			}),
		);
	}

	private onGraphControlChange(event: Event): void {
		const target = event.target;
		if (!(target instanceof Node)) return;
		const leaf = this.app.workspace.getLeavesOfType(LOCAL_GRAPH_VIEW).find(
			(candidate) => candidate.view.containerEl.contains(target),
		);
		if (leaf) queueMicrotask(() => this.captureOptions(leaf.view));
	}

	private hookLocalGraphOptions(view: LocalGraphView): void {
		const original = view.onOptionsChange;
		if (typeof original !== "function" || this.optionHooks.has(view)) return;
		const wrapped = (...args: unknown[]) => {
			const result = original.apply(view, args);
			this.captureOptions(view);
			return result;
		};
		view.onOptionsChange = wrapped;
		this.optionHooks.set(view, () => {
			if (view.onOptionsChange === wrapped) view.onOptionsChange = original;
		});
	}

	private captureOptions(view: View): void {
		if (this.unloading || this.applyingOptions.has(view)) return;
		const previous = this.observedOptions.get(view);
		if (!previous) return;
		const state = this.getGraphState(view);
		if (typeof (state.file ?? state.options?.file) !== "string" || !isRecord(state.options)) return;
		const next = sharedLocalOptions(state.options);
		const changes = changedKeys(previous, next);
		if (!changes.length) return;

		this.observedOptions.set(view, clone(next));
		const options = { ...this.localOptions };
		for (const key of changes) {
			if (Object.hasOwn(next, key)) options[key] = next[key];
			else delete options[key];
		}
		this.localOptions = clone(options);
		this.scheduleSave();
		void this.reconcileLocalGraphs();
	}

	private reconcileLocalGraphs(): Promise<void> {
		if (this.unloading) return Promise.resolve();
		this.reconcileRequested = true;
		if (!this.reconcileTask) {
			this.reconcileTask = Promise.resolve().then(async () => {
				try {
					while (this.reconcileRequested && !this.unloading) {
						this.reconcileRequested = false;
						await this.applyLocalOptions();
					}
				} finally {
					this.reconcileTask = undefined;
				}
			}).catch((error) => console.error("Custom Local Graph: failed to apply settings", error));
		}
		return this.reconcileTask;
	}

	private async applyLocalOptions(): Promise<void> {
		const leaves = this.app.workspace.getLeavesOfType(LOCAL_GRAPH_VIEW);
		const liveViews = new Set(leaves.map((leaf) => leaf.view));
		for (const [view, restore] of this.optionHooks) {
			if (liveViews.has(view)) continue;
			restore();
			this.optionHooks.delete(view);
		}

		for (const leaf of leaves) {
			const view = leaf.view;
			if (this.unloading || this.openingLeaves.has(leaf) || view.getViewType() !== LOCAL_GRAPH_VIEW) continue;
			const state = this.getGraphState(view);
			const file = state.file ?? state.options?.file;
			if (typeof file !== "string" || !isRecord(state.options)) continue;

			const current = sharedLocalOptions(state.options);
			this.hookLocalGraphOptions(view);
			this.observedOptions.set(view, clone(current));
			this.localOptions ??= clone(current);
			const desired = this.localOptions;
			// setViewState can emit layout-change and may normalize some values.
			if (this.appliedOptions.get(view) === desired) continue;
			this.appliedOptions.set(view, desired);
			const updated = { ...current, ...desired };
			if (!changedKeys(current, updated).length) continue;

			this.applyingOptions.add(view);
			try {
				const options = clone({ ...state.options, ...desired });
				await leaf.setViewState({ type: LOCAL_GRAPH_VIEW, state: { ...state, file, options } });
				this.appliedOptions.set(leaf.view, desired);
				this.observedOptions.set(leaf.view, clone(sharedLocalOptions(this.getGraphState(leaf.view).options)));
			} catch (error) {
				console.error("Custom Local Graph: failed to apply settings to a local graph", error);
			} finally {
				this.applyingOptions.delete(view);
			}
		}
	}

	private getGraphState(view: View): GraphState {
		const state: unknown = view.getState();
		return isRecord(state) ? state as GraphState : {};
	}

	private async readGlobalGraphOptions(): Promise<GraphOptions | null> {
		for (const leaf of this.app.workspace.getLeavesOfType(GLOBAL_GRAPH_VIEW)) {
			const options = this.getGraphState(leaf.view).options;
			if (isRecord(options) && Object.keys(options).length > 0) return options;
		}

		try {
			const raw = await this.app.vault.adapter.read(`${this.app.vault.configDir}/graph.json`);
			const parsed: unknown = JSON.parse(raw);
			return isRecord(parsed) ? parsed : null;
		} catch (error) {
			console.error("Custom Local Graph: failed to read graph.json", error);
			return null;
		}
	}

	private scheduleSave(): void {
		if (this.saveTimer !== undefined) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => this.persistLocalOptions(), 200);
	}

	private persistLocalOptions(): void {
		this.saveTimer = undefined;
		const localGraphOptions = clone(this.localOptions ?? {});
		this.saveQueue = this.saveQueue
			.then(() => this.saveData({ localGraphOptions }))
			.catch((error) => console.error("Custom Local Graph: failed to save settings", error));
	}
}

class GraphRootPicker extends FuzzySuggestModal<TFile> {
	constructor(app: App, private readonly openGraph: (file: TFile) => void) {
		super(app);
		this.setPlaceholder("ローカルグラフの起点ノートを選択");
	}

	getItems(): TFile[] {
		return this.app.vault.getMarkdownFiles();
	}

	getItemText(file: TFile): string {
		return file.path;
	}

	onChooseItem(file: TFile): void {
		this.openGraph(file);
	}
}

class CustomLocalGraphSettingTab extends PluginSettingTab {
	constructor(app: App, private readonly plugin: CustomLocalGraphPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		new Setting(containerEl)
			.setName("グローバルグラフの設定を同期")
			.setDesc("グローバルグラフの共通設定を、すべてのローカルグラフにコピーします。")
			.addButton((button) => button.setButtonText("今すぐ同期").onClick(() => void this.plugin.syncGlobalSettings()));
		new Setting(containerEl)
			.setName("タグのグローバルグラフ")
			.setDesc("タグをノードとして表示するグローバルグラフを新しいタブで開きます。")
			.addButton((button) => button.setButtonText("開く").onClick(() => void this.plugin.openTagGlobalGraph()));
	}
}
