# dsh-xiaoyu-wake 1.0.5

唤醒插件的记忆内核 v4：事件原文、观察条目、锚点、常驻规则，跨窗口接续、跨设备同步。

- 三层记忆：事件（原文）/ 条目（观察与段记忆）/ 锚点（反思）
- 段记忆：事件按会话聚合，只写已经闭合的段；命中时回溯原文。旧 `consolidate` 停写，情节层只有 `episode.mjs` 一处写入
- 第二层蒸馏：同实体累积到阈值后归纳成待审结论；大组先按会话（无会话按日期）拆；结论可带规则草案进 pending，规则草案不会自动写常驻
- 第三层规则：常驻规则每轮进卡（上限 420 字 / 14 条），支持标记退休腾位；`mem_remember(rule:true)` 会同步主档规则区和常驻规则
- 自动回忆：醒来卡接同类别上一窗最后 3 轮（头+尾截断）；跳过自指、群闲置和不回类噪音；语义命中达到阈值时不被稀有词门槛整条丢掉
- 时间：底层事件/锚点存 UTC；醒来卡顶部带当前本地时间，`mem_recall`、`mem_open`、锚点原文、主档日期都按本机时区（含偏移）显示，不再把 UTC 当本地时间
- 使用判据：按 MemUse 的 Influence 口径（当前实现分 acted-on / referenced / none 三档）由 LLM judge 判，只有 acted-on 才加固
- 跨设备同步：事件 + 主档 + 锚点 + 技能，先删 → 再并 → 后传；主档非更新记录节用 `state/main-base.txt` 做基准三方合并，两边都改留冲突件
- 技能带墓碑：删掉的技能名字记进 `state/skill-tombstones.json`（本地与云端各一份），此后不再上传、也不再被别的设备拉回来；要重立同名技能，先把名字从墓碑里删掉
- 面板两个时间：「上次推送 / 上次拉取」分开记，写进 `state/last-sync.json`，重启不丢；只关心里面那个「上次」会被当成同步时间的人，不再被它骗
- 日志按大小切：`plugin.log` 超过 2 MB 就改名成 `plugin.log.1`（覆盖旧的），只留两份，总量封顶 4 MB
- 语义检索：内嵌 bge-small-zh，onnxruntime-web（WASM）+ 纯 JS 分词；运行环境以 `assets/runtime.tar.gz` 随包分发，首次启动解压到 `$DSH_HOME/xiaoyu-wake/runtime`，包版本变化时自动重解

## 发布时的 client.js

`client.js` 第一行的标记区是运行时状态：设备号、条目数、同步桶/前缀、最近锚点标题等。宿主会在安装后的本机回填它，所以它**不能出现在分发包里**。

`npm pack` 会先跑 `prepack` 脚本，把这块剥成 `{"ok":false}`。验包时首行必须是这个空状态，不能把开发目录里运行过的 `client.js` 直接打包。

## 后台模型

段记忆（episode）、蒸馏、使用判据这三处后台任务都通过 **DSH 自己的模型服务** 调用，默认跟随 DSH 当前默认模型，不再直连第三方网关，也不需要额外提供模型 API key。记忆内容只会走用户已经配置的 DSH 模型提供方。

- 想固定模型：在插件配置里写 `llm.provider` / `llm.model`（见下面配置示例），必须是 DSH 里已配置的 provider/model。
- 后台任务默认取该模型支持的最低推理档（例如 `off`/`low`），不跟会话的高推理档走；需要更强推理可写 `llm.reasoningEffort`。
- 没有可用模型服务或模型时：`episode-build` / `distill` 会记录 `NO_LLM` / `NO_MODEL` 错误，`mem_status` 的「模型」项也会显示不可用，不再静默跳过。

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
    openTtlHours: 24        # 可选：悬着的事超过多少小时自动过期（默认 24）
    mainFile: C:/path/to/cos_memory/MEMORY.md   # 可选
    anchorsDir: ...         # 可选，默认 ~/.dsh/xiaoyu-wake/anchors
    dataRoot: ...           # 可选，默认 ~/.dsh/xiaoyu-wake/data
    llm:                    # 可选；不写就用 DSH 当前默认模型
      provider: deepseek-official
      model: deepseek-flash
    sync:
      kind: cos              # cos | folder；不写按 cos
      bucket: 你的桶名       # kind=cos 且要跨设备同步时必填
      region: ap-chongqing
      prefix: xiaoyu/mem-v4/
      folder: D:/path/to/export     # 可选：单向导出主档和锚点（对齐旧版），不参与拉取
      mirror: D:/path/to/sync       # 可选：双向文件夹同步，放 OneDrive/坚果云/手机共享目录
```

- **主后端**：`kind: cos` 走 COS；`kind: folder` 表示只做导出、不跨设备同步。
- **mirror（双向文件夹同步）**：填了目录就是双向同步，没有别的模式。两台设备指同一个目录就能互相同步，不需要 COS。事件按设备分目录存（`archive/events/<设备>/`），不会互相覆盖；主档没有 etag，靠写完回读丢行检测兜底，别让两台设备同时改主档。
- **folder（单向导出）**：只在 push 后把主档和锚点抄过去，不拉回。旧版 folder 客户升级后保留这个行为。
- **旧版升级**：`archiveLocal` 指向的旧主档会在新主档不存在时整份接过来；旧 `mirror` 目录迁过来就是双向同步目录。
- **桶**：`config.sync.bucket` → 环境变量 `DSH_COS_BUCKET` → profile 里 dsh-cos 的 bucket，取第一个非空。都没有就只跑本地，`mem_status` 会写出来。
- **凭据**：宿主 credentials 里要有 `DSH_COS_SECRET_ID` / `DSH_COS_SECRET_KEY`。缺了同样只跑本地。
- **主档**：不存在时自动建目录并从云端整份回填，不需要先放空文件。
- **设备码**：各设备启动时在云端认领自己的 `device code`（固定文件 `device-claims/<code>.json`，首次写入用条件写防抢）。把整份 `dataRoot` 克隆到第二台设备时，后启动的设备会自动换新码，两台不会共用 `state/now/<code>.json` 互相覆盖；同一台设备重启不换码。排障时可用 `device` 配置显式指定，但不要在两台设备上写同一个码。

## 工具

- 记忆：`mem_recall`（按线索翻）、`mem_open`（展开一条原文）、`mem_remember`（写一条锚点；`rule:true` 进常驻规则）、`mem_forget`（立墓碑）、`mem_state`（当场记下在做与悬着的）、`mem_status`（体检）、`mem_sync`（`push` / `pull` / `lint`）
- 蒸馏：`mem_distill`（`run` 跑一轮、`list` 看结论/规则草案）
- 技能：`skill_list`、`skill_save`、`skill_promote`、`skill_used`、`mem_flow`
- 旧名兼容：`anchor_list` / `anchor_save` / `anchor_cloud` / `archive_status` / `journal_log` / `review_done`，都指向新的实现

## 升级注意

- 旧版 profile 里的 `- id: xiaoyu-wake` 配置块，新版启动时自动迁成 `xiaoyu-mem-v4`（先备份成 `cordis.patch.yml.bak-oldid-*`，只做一次）。
- 旧版整份覆盖主档会丢行；新版发现本地主档明显少于云端时，会从 `data/backups/MAIN-*.md` 里恢复行数最多的一份，并写 `main-restored` 日志。
- 新旧版不要长期混用：旧版覆盖主档、新版并集，混着改会丢行。全部设备同一窗口换完再改档。

## 回退

- 旧数据：迁移只读旧库，原目录一直在；备份在 `data/backups/legacy-*.tgz`
- 代码：删掉 `node_modules/dsh-xiaoyu-wake` 重装旧版，重启
- 新数据：`data/` 保留不动，旧版读不到也不影响
