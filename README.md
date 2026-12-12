# Custom Local Graph

![Custom Local Graph demo: sync global settings, then open a local graph from the global graph](images/custom-local-graph-sync-flow.gif)

**English** · Save local graph settings across tabs, open custom local graphs from notes, and sync shared settings from the global graph on demand.

## Features

- Share filters, depth, display, color groups, and force settings across local graph tabs.
- Open a note's Custom Local Graph in a new tab from a note tab, a global graph, or another local graph. The new tab is pinned to its root note. Right-click a global graph tab to choose a root note.
- Apply color-group colors to the root note as well as other graph nodes.
- Copy shared settings from the global graph to all local graphs with the **Sync now** button or the **Sync global graph settings to local graphs** command. Sync is manual and one-way; later local changes stay local.
- Open a global graph with tags from the plugin settings.

## 日本語

ローカルグラフの設定をタブ間で共有し、ノートやグラフから起点ノートのカスタムローカルグラフを新しいタブで開くプラグインです。

### 主な機能

- フィルタ、深度、表示、色グループ、力の設定を、開いているローカルグラフ間で共有します。
- ノートタブ、グローバルグラフ、別のローカルグラフでノートを右クリックし、「Custom Local Graph を開く」を選ぶと、新しいタブで開きます。新しいタブはピン留めされ、選んだノートが起点になります。グローバルグラフのタブから開く場合は、起点ノートを選択します。
- 起点ノードにも、条件に一致した色グループの色を適用します。
- 設定画面の「今すぐ同期」ボタン、または「グローバル設定をローカルグラフに同期」コマンドから、グローバルグラフの共通設定をローカルグラフへコピーできます。同期は手動かつ一方向です。同期後にローカルで変更した設定はローカルに保持します。
- 設定画面から、タグをノードとして表示するグローバルグラフを開けます。

## Compatibility and limitations

Custom Local Graph targets Obsidian 1.15.1 and later. The plugin was manually checked on Obsidian 1.15.1 (Installer 1.7.5).

Obsidian does not document all graph view state or renderer properties used by this plugin. Tab context menus also depend on Obsidian's internal `Menu.showAtMouseEvent` method. An Obsidian update may change these interfaces and require a plugin update. The plugin uses Obsidian's `file-menu` event for graph node menus.

Right-click menus are available on desktop. On mobile, use the command palette and plugin settings.

## 開発

```sh
npm install
npm run build
```

生成された `main.js` と `manifest.json` を、Vaultの `.obsidian/plugins/custom-local-graph/` に配置してプラグインを有効にします。
