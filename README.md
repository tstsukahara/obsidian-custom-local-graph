# Custom Local Graph

![Custom Local Graph demo: sync global settings, then open a local graph from the global graph](images/custom-local-graph-sync-flow.gif)

**English** · Sync shared settings from the global graph, save local graph settings, and open a local graph from a note in another local graph.

## Features

- Sync shared settings from the global graph to local graphs on demand.
- Automatically save local graph settings and reuse them when reopening a local graph.
- Right-click a note in a local graph and choose **Open Custom Local Graph** to open that note's local graph in a new tab.

## 日本語

グローバルグラフの設定をローカルグラフに同期し、ローカルグラフの設定を保存できます。ローカルグラフ上のノートから、そのノートのローカルグラフを開くこともできます。

### 主な機能

- グローバルグラフの共通設定を、必要なときにローカルグラフへ同期できます。
- ローカルグラフの設定は自動で保存され、次に開いたときも引き継がれます。
- ローカルグラフ上のノートを右クリックし、**Custom Local Graph を開く**を選ぶと、そのノートのローカルグラフが新しいタブで開きます。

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
