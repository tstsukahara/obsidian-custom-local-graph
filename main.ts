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
	getLanguage,
} from "obsidian";

const LOCAL_GRAPH_VIEW = "localgraph";
const GLOBAL_GRAPH_VIEW = "graph";

function uiText(japanese: string, english: string): string {
	return getLanguage().toLowerCase().startsWith("ja") ? japanese : english;
}

const OPEN_LOCAL_GRAPH_TITLE = uiText("Custom Local Graph を開く", "Open Custom Local Graph");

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
type GraphNodeColor = { a: number; rgb: number };
type GraphNode = { id: string; color: GraphNodeColor | null };
type LocalGraphRenderer = {
	nodes?: GraphNode[];
	changed?: () => void;
	setData?: (...args: unknown[]) => unknown;
};
type LocalGraphView = View & {
	onOptionsChange?: (...args: unknown[]) => unknown;
	renderer?: LocalGraphRenderer;
};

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

function graphGroupMatchesFile(query: string, file: TFile, app: App): boolean {
	const clauses = query.split(/\s+OR\s+/i);
	return clauses.some((clause) => clause.split(/\s+AND\s+/i).every((rawTerm) => {
		const term = rawTerm.trim();
		if (!term) return true;
		const negate = term.startsWith("-");
		const expression = negate ? term.slice(1).trim() : term;
		const separator = expression.indexOf(":");
		const type = separator < 0 ? "" : expression.slice(0, separator).toLowerCase();
		const value = (separator < 0 ? expression : expression.slice(separator + 1)).trim().replace(/^['\"]|['\"]$/g, "");
		let matches = false;

		if (type === "path" || type === "file") {
			const target = type === "file" ? file.basename : file.path;
			const regex = value.match(/^\/(.*)\/([a-z]*)$/i);
			if (regex) {
				try {
					matches = new RegExp(regex[1], regex[2]).test(target);
				} catch {
					matches = false;
				}
			} else {
				matches = target.toLocaleLowerCase().includes(value.toLocaleLowerCase());
			}
		} else if (type === "tag") {
			const tags = app.metadataCache.getFileCache(file)?.tags?.map((tag) => tag.tag) ?? [];
			matches = tags.some((tag) => tag.toLocaleLowerCase() === value.toLocaleLowerCase());
		} else if (!type) {
			matches = `${file.path} ${file.basename}`.toLocaleLowerCase().includes(value.toLocaleLowerCase());
		}

		return negate ? !matches : matches;
	}));
}

function graphGroupColor(value: unknown): GraphNodeColor | undefined {
	if (!isRecord(value) || typeof value.rgb !== "number") return undefined;
	const alpha = typeof value.a === "number" ? Math.max(0, Math.min(1, value.a)) : 1;
	return { rgb: value.rgb, a: alpha };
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
	private readonly rendererHooks = new Map<LocalGraphRenderer, () => void>();
	private readonly augmentedMenus = new WeakSet<Menu>();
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
			name: uiText("アクティブなノートのローカルグラフを新しいタブで開く", "Open the active note's local graph in a new tab"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (!checking) void this.openLocalGraph(file);
				return true;
			},
		});

		this.addCommand({
			id: "sync-global-graph-settings",
			name: uiText("グローバル設定をローカルグラフに同期", "Sync global graph settings to local graphs"),
			callback: () => void this.syncGlobalSettings(),
		});

		this.registerEvent(this.app.workspace.on("file-menu", (menu, file, source, leaf) => {
			if (!(file instanceof TFile) || file.extension !== "md") return;
			const viewType = leaf?.view.getViewType();
			if (source !== "tab-header" && source !== GLOBAL_GRAPH_VIEW && source !== LOCAL_GRAPH_VIEW && viewType !== GLOBAL_GRAPH_VIEW && viewType !== LOCAL_GRAPH_VIEW) return;
			this.addOpenLocalGraphItem(menu, file);
		}));
		this.patchTabContextMenu();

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
		for (const restore of this.rendererHooks.values()) restore();
		this.rendererHooks.clear();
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
			new Notice(uiText("グローバルグラフの設定を読み込めませんでした。", "Could not read global graph settings."));
			return;
		}
		const options = { ...this.localOptions };
		for (const key of GLOBAL_SYNC_KEYS) {
			if (Object.hasOwn(globalOptions, key)) options[key] = globalOptions[key];
		}
		this.localOptions = clone(options);
		this.scheduleSave();
		await this.reconcileLocalGraphs();
		new Notice(uiText(
			"グローバルグラフの共通設定をローカルグラフに同期しました。",
			"Synced shared settings from the global graph to local graphs.",
		));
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
			const target = event.target;
			if (!plugin.unloading && event.type === "contextmenu" && target instanceof Element) {
				const header = (target as Element).closest<HTMLElement>(".workspace-tab-header");
				if (header?.dataset.type === GLOBAL_GRAPH_VIEW) {
					plugin.addOpenLocalGraphItem(this);
				} else if (header?.dataset.type === "markdown") {
					const file = plugin.getFileForTabHeader(header);
					if (file) plugin.addOpenLocalGraphItem(this, file);
				}
			}
			return original.call(this, event, ...args);
		};
		Menu.prototype.showAtMouseEvent = wrapped;
		this.register(() => {
			if (Menu.prototype.showAtMouseEvent === wrapped) Menu.prototype.showAtMouseEvent = original;
		});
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
						await this.applyFocusedNodeColors();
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
		const liveRenderers = new Set(
			leaves.map((leaf) => (leaf.view as LocalGraphView).renderer).filter(isRecord) as LocalGraphRenderer[],
		);
		for (const [renderer, restore] of this.rendererHooks) {
			if (liveRenderers.has(renderer)) continue;
			restore();
			this.rendererHooks.delete(renderer);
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

	private async applyFocusedNodeColors(): Promise<void> {
		for (const leaf of this.app.workspace.getLeavesOfType(LOCAL_GRAPH_VIEW)) {
			const view = leaf.view as LocalGraphView;
			this.hookRendererData(view);
			const state = this.getGraphState(view);
			const path = state.file ?? state.options?.file;
			const file = typeof path === "string" ? this.app.vault.getAbstractFileByPath(path) : null;
			if (!(file instanceof TFile)) continue;

			// The graph worker can finish after setViewState resolves. Give it a
			// short window to publish the root node before applying its color.
			let renderer = view.renderer;
			let rootNode = renderer?.nodes?.find((node) => node.id === file.path);
			for (let attempt = 0; !rootNode && attempt < 20; attempt++) {
				await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
				const latestView = leaf.view as LocalGraphView;
				renderer = latestView.renderer;
				this.hookRendererData(latestView);
				rootNode = renderer?.nodes?.find((node) => node.id === file.path);
			}
			if (!renderer?.changed) continue;
			if (!rootNode) continue;

			const groups = Array.isArray(state.options?.colorGroups) ? state.options.colorGroups : [];
			const matchingGroup = groups.find((group) =>
				isRecord(group) && typeof group.query === "string" && graphGroupMatchesFile(group.query, file, this.app),
			);
			const color = isRecord(matchingGroup) ? graphGroupColor(matchingGroup.color) : undefined;
			const nextColor = color ?? null;
			if (JSON.stringify(rootNode.color) === JSON.stringify(nextColor)) continue;

			// Obsidian 1.15.1 does not apply color groups to the local graph's
			// focused node. Apply the matching group color to its renderer node.
			rootNode.color = nextColor;
			renderer.changed();
		}
	}

	private hookRendererData(view: LocalGraphView): void {
		const renderer = view.renderer;
		const original = renderer?.setData;
		if (!renderer || typeof original !== "function" || this.rendererHooks.has(renderer)) return;
		const plugin = this;
		const wrapped = function (this: LocalGraphRenderer, ...args: unknown[]): unknown {
			const result = original.apply(this, args);
			queueMicrotask(() => void plugin.applyFocusedNodeColors());
			return result;
		};
		renderer.setData = wrapped;
		this.rendererHooks.set(renderer, () => {
			if (renderer.setData === wrapped) renderer.setData = original;
		});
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
		this.setPlaceholder(uiText("ローカルグラフの起点ノートを選択", "Choose a root note for the local graph"));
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
			.setName(uiText("グローバルグラフの設定を同期", "Sync global graph settings"))
			.setDesc(uiText(
				"グローバルグラフの共通設定を、すべてのローカルグラフにコピーします。",
				"Copy shared settings from the global graph to all local graphs.",
			))
			.addButton((button) => button.setButtonText(uiText("今すぐ同期", "Sync now")).onClick(() => void this.plugin.syncGlobalSettings()));
		new Setting(containerEl)
			.setName(uiText("タグのグローバルグラフ", "Global graph with tags"))
			.setDesc(uiText(
				"タグをノードとして表示するグローバルグラフを新しいタブで開きます。",
				"Open a global graph that displays tags as nodes in a new tab.",
			))
			.addButton((button) => button.setButtonText(uiText("開く", "Open")).onClick(() => void this.plugin.openTagGlobalGraph()));
	}
}
