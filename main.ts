import {
	App,
	EventRef,
	MarkdownView,
	Menu,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	WorkspaceLeaf,
	setIcon,
} from "obsidian";

const LOCAL_GRAPH_VIEW = "localgraph";
const GLOBAL_GRAPH_VIEW = "graph";

// These are the graph options shared by Obsidian's global and local graphs.
// localJumps and close are intentionally excluded because they are local-only.
const SHARED_GRAPH_OPTIONS = [
	"search",
	"showTags",
	"showAttachments",
	"hideUnresolved",
	"showOrphans",
	"colorGroups",
	"showArrow",
	"textFade",
	"nodeSize",
	"lineSize",
	"centerStrength",
	"repelStrength",
	"linkStrength",
	"linkDistance",
] as const;

type GraphOptions = Record<string, unknown>;

interface PluginData {
	localGraphOptionsByFile: Record<string, GraphOptions>;
}

const DEFAULT_DATA: PluginData = {
	localGraphOptionsByFile: {},
};

export default class CustomLocalGraphPlugin extends Plugin {
	private data: PluginData = DEFAULT_DATA;
	private seenLocalLeaves = new WeakSet<WorkspaceLeaf>();
	private hookedLocalLeaves = new WeakSet<WorkspaceLeaf>();
	private saveTimer: number | null = null;
	private saveQueue: Promise<void> = Promise.resolve();
	private unloading = false;
	private lastNativeTabMenuAt = 0;

	async onload(): Promise<void> {
		this.data = this.normalizeData(await this.loadData());
		this.addSettingTab(new CustomLocalGraphSettingTab(this.app, this));

		this.addCommand({
			id: "open-local-graph-for-active-note",
			name: "アクティブなノートのローカルグラフを新しいタブで開く",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return false;
				if (!checking) void this.openLocalGraph(file);
				return true;
			},
		});

		this.addCommand({
			id: "open-tag-global-graph",
			name: "タグのグローバルグラフを新しいタブで開く",
			callback: () => void this.openTagGlobalGraph(),
		});

		this.addCommand({
			id: "sync-global-graph-settings",
			name: "グローバル設定をアクティブなローカルグラフに同期",
			callback: () => void this.syncGlobalSettingsToActiveLocalGraph(),
		});

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file, source, leaf) => {
				if (!(file instanceof TFile) || file.extension !== "md") return;
				const viewType = leaf?.view.getViewType();
				if (viewType !== GLOBAL_GRAPH_VIEW && source !== GLOBAL_GRAPH_VIEW) return;
				this.addOpenLocalGraphItem(menu, file);
			}),
		);

		this.registerTabContextMenuEvent();
		this.registerDomEvent(document, "input", (event) => this.onGraphControlChange(event));
		this.registerDomEvent(document, "change", (event) => this.onGraphControlChange(event));
		this.registerDomEvent(document, "click", (event) => this.onGraphControlChange(event));

		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				window.setTimeout(() => void this.applySavedSettingsToNewLocalGraphs(), 0);
			}),
		);
		this.app.workspace.onLayoutReady(() => void this.applySavedSettingsToNewLocalGraphs());
	}

	onunload(): void {
		this.unloading = true;
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
	}

	async openLocalGraph(file: TFile): Promise<void> {
		const options = this.cloneOptions(this.data.localGraphOptionsByFile[file.path] ?? {});
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.setViewState({
			type: LOCAL_GRAPH_VIEW,
			state: { file: file.path, options },
			active: true,
		});
		this.hookLocalGraphOptions(leaf);
		this.seenLocalLeaves.add(leaf);
	}

	async openTagGlobalGraph(): Promise<void> {
		const globalOptions = await this.readGlobalGraphOptions();
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.setViewState({
			type: GLOBAL_GRAPH_VIEW,
			state: { options: { ...globalOptions, showTags: true } },
			active: true,
		});
	}

	async syncGlobalSettingsToActiveLocalGraph(): Promise<void> {
		const leaf = this.app.workspace.activeLeaf;
		if (!leaf || leaf.view.getViewType() !== LOCAL_GRAPH_VIEW) {
			new Notice("同期するローカルグラフのタブを選択してください。");
			return;
		}

		const current = this.getViewState(leaf);
		const rootPath = this.getRootPath(current);
		if (!rootPath) {
			new Notice("ローカルグラフの起点ノートを特定できませんでした。");
			return;
		}

		const globalOptions = await this.readGlobalGraphOptions();
		if (!globalOptions) {
			new Notice("グローバルグラフの設定を読み込めませんでした。");
			return;
		}

		const options = this.cloneOptions(current.options ?? {});
		for (const key of SHARED_GRAPH_OPTIONS) {
			if (Object.prototype.hasOwnProperty.call(globalOptions, key)) {
				options[key] = this.cloneValue(globalOptions[key]);
			} else {
				delete options[key];
			}
		}

		await this.setViewState(leaf, { ...current, file: rootPath, options });
		this.data.localGraphOptionsByFile[rootPath] = this.cloneOptions(options);
		await this.persistData();
		new Notice("グローバルグラフの設定をローカルグラフに同期しました。");
	}

	private normalizeData(raw: unknown): PluginData {
		if (!raw || typeof raw !== "object") return { ...DEFAULT_DATA };
		const record = raw as Partial<PluginData>;
		const map = record.localGraphOptionsByFile;
		if (!map || typeof map !== "object" || Array.isArray(map)) {
			return { ...DEFAULT_DATA };
		}
		const cleanMap: Record<string, GraphOptions> = {};
		for (const [path, options] of Object.entries(map)) {
			if (options && typeof options === "object" && !Array.isArray(options)) {
				cleanMap[path] = this.cloneOptions(options as GraphOptions);
			}
		}
		return { localGraphOptionsByFile: cleanMap };
	}

	private registerTabContextMenuEvent(): void {
		// This internal event is available in some Obsidian versions. A DOM fallback below
		// keeps the action available when the event is absent or does not fire.
		const workspace = this.app.workspace as unknown as {
			on?: (name: string, callback: (menu: Menu, leaf: WorkspaceLeaf) => void) => EventRef;
		};
		if (workspace.on) {
			this.registerEvent(
				workspace.on("tab-context-menu", (menu, leaf) => {
					const file = this.getMarkdownFileForLeaf(leaf);
					if (file) {
						this.lastNativeTabMenuAt = Date.now();
						this.addOpenLocalGraphItem(menu, file);
					}
				}),
			);
		}

		this.registerDomEvent(
			document,
			"contextmenu",
			(event) => this.onTabHeaderContextMenu(event),
			true,
		);
	}

	private onTabHeaderContextMenu(event: MouseEvent): void {
		const target = event.target;
		if (!(target instanceof Element)) return;
		const header = target.closest<HTMLElement>(".workspace-tab-header");
		if (!header) return;
		const leaf = this.findLeafForTabHeader(header);
		const file = leaf ? this.getMarkdownFileForLeaf(leaf) : null;
		if (!file) return;

		window.setTimeout(() => {
			if (this.unloading || Date.now() - this.lastNativeTabMenuAt < 500) return;
			const menus = Array.from(document.querySelectorAll<HTMLElement>(".menu"));
			const menu = menus.reverse().find((candidate) => candidate.getBoundingClientRect().width > 0);
			if (!menu || menu.querySelector("[data-custom-local-graph-item='true']")) return;

			const item = menu.createDiv({
				cls: "menu-item",
				attr: { "data-custom-local-graph-item": "true" },
			});
			setIcon(item.createDiv({ cls: "menu-item-icon" }), "git-branch");
			item.createDiv({ cls: "menu-item-title", text: "ローカルグラフを新しいタブで開く" });
			item.addEventListener("click", (clickEvent) => {
				clickEvent.preventDefault();
				clickEvent.stopPropagation();
				void this.openLocalGraph(file);
				menu.remove();
			});
		}, 0);
	}

	private findLeafForTabHeader(header: HTMLElement): WorkspaceLeaf | null {
		const datasetLeafId = header.dataset.leafId ?? header.getAttribute("data-leaf-id");
		const leaves = this.getAllLeaves();
		if (datasetLeafId) {
			const byId = leaves.find((leaf) => String((leaf as WorkspaceLeaf & { id?: string }).id) === datasetLeafId);
			if (byId) return byId;
		}
		const viewType = header.dataset.type ?? header.getAttribute("data-type");
		const label =
			header.getAttribute("aria-label") ??
			header.querySelector<HTMLElement>(".workspace-tab-header-inner-title")?.textContent?.trim();
		if (!viewType || !label) return null;
		const matches = leaves.filter((leaf) => {
			if (leaf.view.getViewType() !== viewType) return false;
			return leaf.view.getDisplayText() === label;
		});
		return matches.length === 1 ? matches[0] : null;
	}

	private getAllLeaves(): WorkspaceLeaf[] {
		const leaves: WorkspaceLeaf[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			leaves.push(leaf);
		});
		return leaves;
	}

	private getMarkdownFileForLeaf(leaf: WorkspaceLeaf): TFile | null {
		return leaf.view instanceof MarkdownView ? leaf.view.file : null;
	}

	private addOpenLocalGraphItem(menu: Menu, file: TFile): void {
		menu.addItem((item) =>
			item
				.setTitle("ローカルグラフを新しいタブで開く")
				.setIcon("git-branch")
				.onClick(() => void this.openLocalGraph(file)),
		);
	}

	private onGraphControlChange(event: Event): void {
		const target = event.target;
		if (!(target instanceof Node)) return;
		const localLeaf = this.getAllLeaves().find((leaf) => {
			if (leaf.view.getViewType() !== LOCAL_GRAPH_VIEW) return false;
			return leaf.view.containerEl.contains(target);
		});
		if (!localLeaf) return;

		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.saveLocalGraphOptions(localLeaf);
		}, 200);
	}

	private async applySavedSettingsToNewLocalGraphs(): Promise<void> {
		for (const leaf of this.getAllLeaves()) {
			if (leaf.view.getViewType() !== LOCAL_GRAPH_VIEW) continue;
			this.hookLocalGraphOptions(leaf);
			if (this.seenLocalLeaves.has(leaf)) continue;
			this.seenLocalLeaves.add(leaf);
			const state = this.getViewState(leaf);
			const rootPath = this.getRootPath(state);
			if (!rootPath) continue;
			const saved = this.data.localGraphOptionsByFile[rootPath];
			if (saved) {
				const options = { ...this.cloneOptions(state.options ?? {}), ...this.cloneOptions(saved) };
				await this.setViewState(leaf, { ...state, file: rootPath, options });
			}
		}
	}

	private async saveLocalGraphOptions(leaf: WorkspaceLeaf): Promise<void> {
		if (this.unloading || leaf.view.getViewType() !== LOCAL_GRAPH_VIEW) return;
		const state = this.getViewState(leaf);
		const rootPath = this.getRootPath(state);
		if (!rootPath || !state.options || typeof state.options !== "object") return;
		this.data.localGraphOptionsByFile[rootPath] = this.cloneOptions(state.options);
		await this.persistData();
	}

	private hookLocalGraphOptions(leaf: WorkspaceLeaf): void {
		if (this.hookedLocalLeaves.has(leaf) || leaf.view.getViewType() !== LOCAL_GRAPH_VIEW) return;
		const view = leaf.view as typeof leaf.view & {
			onOptionsChange?: (...args: unknown[]) => void;
		};
		if (typeof view.onOptionsChange !== "function") return;

		const original = view.onOptionsChange;
		view.onOptionsChange = (...args: unknown[]) => {
			original.apply(view, args);
			this.scheduleSaveLocalGraphOptions(leaf);
		};
		this.hookedLocalLeaves.add(leaf);
	}

	private scheduleSaveLocalGraphOptions(leaf: WorkspaceLeaf): void {
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.saveLocalGraphOptions(leaf);
		}, 200);
	}

	private getViewState(leaf: WorkspaceLeaf): Record<string, any> {
		const view = leaf.view as typeof leaf.view & { getState?: () => unknown };
		const state = view.getState?.();
		if (state && typeof state === "object") return state as Record<string, any>;
		const fallback = leaf.getViewState().state;
		return fallback && typeof fallback === "object" ? (fallback as Record<string, any>) : {};
	}

	private async setViewState(leaf: WorkspaceLeaf, state: Record<string, any>): Promise<void> {
		const view = leaf.view as typeof leaf.view & { setState?: (state: unknown) => Promise<void> };
		if (view.setState) {
			await view.setState(state);
			return;
		}
		await leaf.setViewState({ type: leaf.view.getViewType(), state, active: leaf === this.app.workspace.activeLeaf });
	}

	private getRootPath(state: Record<string, any>): string | null {
		const path = state.file ?? state.options?.file;
		return typeof path === "string" && path.length > 0 ? path : null;
	}

	private async readGlobalGraphOptions(): Promise<GraphOptions | null> {
		for (const globalLeaf of this.app.workspace.getLeavesOfType(GLOBAL_GRAPH_VIEW)) {
			const state = this.getViewState(globalLeaf);
			if (state.options && typeof state.options === "object" && Object.keys(state.options).length > 0) {
				return this.cloneOptions(state.options);
			}
		}

		const graphSettingsPath = `${this.app.vault.configDir}/graph.json`;
		try {
			const raw = await this.app.vault.adapter.read(graphSettingsPath);
			const parsed: unknown = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return this.cloneOptions(parsed as GraphOptions);
			}
		} catch (error) {
			console.error("Custom Local Graph: failed to read graph.json", error);
		}
		return null;
	}

	private async persistData(): Promise<void> {
		const snapshot = this.normalizeData(this.data);
		this.saveQueue = this.saveQueue
			.catch((error) => console.error("Custom Local Graph: previous settings save failed", error))
			.then(() => this.saveData(snapshot));
		await this.saveQueue;
	}

	private cloneOptions(options: GraphOptions): GraphOptions {
		return this.cloneValue(options) as GraphOptions;
	}

	private cloneValue<T>(value: T): T {
		return JSON.parse(JSON.stringify(value)) as T;
	}
}

class CustomLocalGraphSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: CustomLocalGraphPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		new Setting(containerEl)
			.setName("グローバルグラフの設定を同期")
			.setDesc("共通設定をアクティブなローカルグラフにコピーします。ローカル専用の設定とグローバルグラフは変更しません。")
			.addButton((button) =>
				button.setButtonText("今すぐ同期").onClick(() => void this.plugin.syncGlobalSettingsToActiveLocalGraph()),
			);
	}
}
