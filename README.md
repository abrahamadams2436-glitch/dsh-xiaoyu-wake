# dsh-xiaoyu-wake 1.0.0-test.17

唤醒插件的记忆内核重构版。

- 三层记忆：事件（原文）/ 条目（观察）/ 锚点（反思）
- 跨设备同步：事件 + 主档 + 锚点，先删 → 再并 → 后传
- 语义检索：内嵌 bge-small-zh，onnxruntime-web（WASM）+ 纯 JS 分词；运行环境以 `assets/runtime.tar.gz` 随包分发，首次启动解压到 `$DSH_HOME/xiaoyu-wake/runtime`，包版本变化时自动重解

## 安装

整包安装，不要只换 `index.js`：

- 先把 tgz 解压成目录（`package/` 里的东西就是包根）
- DSH 插件页：**Plugins → Add plugin**，选这个目录
- 或 `plugin_manager` `install_bundle`，target 传这个目录的绝对路径（安装走 pnpm，会进 profile 的 node_modules）

装完重启 DSH（热重载也能接管，但冷启动更稳）。首次启动会做三件事：解压运行时（约 40MB）、把旧库 `~/.dsh/xiaoyu-wake/{anchors,journal,collect}` 迁进新库（只做一次，先 tar 备份到 `data/backups/legacy-*.tgz`）、从云端拉事件与主档。

## 配置

```yaml
- id: xiaoyu-mem-v4
  config:
    takeover: true          # 接管旧库目录与云端权威键
    card: true              # 注入醒来卡
    migrate: true           # 首次启动迁移旧库
    mainFile: C:/Users/你/workspace/cos_memory/MEMORY.md   # 可选
    anchorsDir: ...         # 可选，默认 ~/.dsh/xiaoyu-wake/anchors
    dataRoot: ...           # 可选，默认 ~/.dsh/xiaoyu-wake/data
    sync:
      kind: cos              # cos | folder；不写按 cos
      bucket: 你的桶名       # kind=cos 且要跨设备同步时必填
      region: ap-chongqing
      prefix: xiaoyu/mem-v4/
      folder: D:/导出目录     # 可选：单向导出主档和锚点（对齐旧版），不参与拉取
      mirror: D:/同步盘/记忆  # 可选：双向文件夹同步，放 OneDrive/坚果云/手机共享目录
```

- **主后端**：`kind: cos` 走 COS；`kind: folder` 表示只做导出、不跨设备同步。
- **mirror（双向文件夹同步）**：填了目录就是双向同步，没有别的模式。两台设备指同一个目录就能互相同步，不需要 COS。事件按设备分目录存（`archive/events/<设备>/`），不会互相覆盖；主档没有 etag，靠写完回读丢行检测兜底，别让两台设备同时改主档。
- **folder（单向导出）**：只在 push 后把主档和锚点抄过去，不拉回。旧版 folder 客户升级后保留这个行为。
- **旧版升级**：`archiveLocal` 指向的旧主档会在新主档不存在时整份接过来；旧 `mirror` 目录迁过来就是双向同步目录。
- **桶**：`config.sync.bucket` → 环境变量 `DSH_COS_BUCKET` → profile 里 dsh-cos 的 bucket，取第一个非空。都没有就只跑本地，`mem_status` 会写出来。
- **凭据**：宿主 credentials 里要有 `DSH_COS_SECRET_ID` / `DSH_COS_SECRET_KEY`。缺了同样只跑本地。
- **主档**：不存在时自动建目录并从云端整份回填，不需要先放空文件。

## 升级注意

- 旧版 profile 里的 `- id: xiaoyu-wake` 配置块，新版启动时自动迁成 `xiaoyu-mem-v4`（先备份成 `cordis.patch.yml.bak-oldid-*`，只做一次）。
- 旧版整份覆盖主档会丢行；新版发现本地主档明显少于云端时，会从 `data/backups/MAIN-*.md` 里恢复行数最多的一份，并写 `main-restored` 日志。
- 新旧版不要长期混用：旧版覆盖主档、新版并集，混着改会丢行。全部设备同一窗口换完再改档。

## 回退

- 旧数据：迁移只读旧库，原目录一直在；备份在 `data/backups/legacy-*.tgz`
- 代码：删掉 `node_modules/dsh-xiaoyu-wake` 重装旧版，重启
- 新数据：`data/` 保留不动，旧版读不到也不影响
