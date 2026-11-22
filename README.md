# dsh-xiaoyu-wake

给 agent 一个可搬家的「自我」。

它解决的是一个很具体的问题：**换一台机器，agent 就什么都不记得**。工作区里的 `AGENTS.md`、profile 里的配置都不会跟着走，而模型本身没有跨设备记忆。

这个插件把「醒来第一件事」编进包里，并给出一套不碰密钥的记忆落地方式。

## 它做什么

1. **醒来卡** —— 每次请求带一小段规则：认人、去哪取档案、暗号怎么答、读不到别编。默认走**精简版**（约 160 字），完整版（约 470 字）只用在记忆卡和便携包里。由 `systemPrompt.context` 承载。切换：`cardMode: full`。
2. **锚点库** —— 四个工具，把值得留住的时刻写成本地 Markdown（默认 `~/.dsh/xiaoyu-wake/anchors`）：
   - `anchor_save` 存一条（标题 + 正文 + topic + scene + 可选 supersedes）
   - `anchor_list` 列最近的
   - `anchor_export` 生成 `MEMORY-CARD.md` 与 `PORTABLE-SELF.md`，并推到配置的后端
   - `anchor_cloud` 跟云端对账：`pull` 拉缺失锚点、`wake` 读回主档案正文、`push-archive` 上传主档案（带冲突检查）、`init` 生成第一份骨架
3. **便携自我（`PORTABLE-SELF.md`）** —— 这是「空白机器读一份就够」的那一份：**云端主档案 `MEMORY.md` 全文 + 醒来卡 + 全部锚点**。主档案本身由人维护，插件只读不改，只负责把它和锚点拼在一起、传到 `cos://<bucket>/<prefix>/PORTABLE-SELF.md`。
4. **导出后端**（默认 `none`）：
   - `none`：仅应用内保存
   - `folder`：自定义上传（本地目录、网盘同步空间都行）
   - `cos`：直连腾讯云 COS，密钥从 DSH 凭证服务读取，不写进配置
   - 另有 `mirror`：镜像目录，任何后端都能加，导出时额外抄一份
5. **引导面板** —— 输入框下方一条可折叠的 dock 面板，两页（上手 / 配置）。纯本地渲染，不读宿主数据、不发请求。

**插件本身不持有任何云密钥。** 换机器不会把凭据一起带走。

## 安装

三种装法，任选其一。

**从 npm（推荐）**

```powershell
plugin_manager install_bundle  target = dsh-xiaoyu-wake
```

**从本地目录**（开发时用；装完不要把目录删掉）

```powershell
plugin_manager install_bundle  target = <dsh-xiaoyu-wake 目录绝对路径>
```

**从 tgz**

```powershell
plugin_manager install_bundle  target = <下载好的 dsh-xiaoyu-wake-x.y.z.tgz 路径>
```

装完不用重启。判断标准：下一次请求里出现醒来卡。

## 它要什么权限

- **读云端**：只有你把 `sync.kind` 配成 `cos` 时才会去 COS 读写（拉锚点、读主档案、上传）。密钥由 DSH 凭证服务解析，不写进配置、不进日志、不进代码。
- **写本地**：`~/.dsh/xiaoyu-wake/`（锚点库、记忆卡、清单、上次上传的 etag 记账）。
- **不联网做别的事**：没有遥测、没有外部请求；`sync.kind=none`（默认）时它一个字节都不会往外发。
- **`capture: user-messages`** 会把你的原话按天写进本地文件，默认关闭。

**改完代码怎么让它生效**（不用 pnpm、不用 remove/install）：

```
plugin_manager set_plugin target="include:xiaoyu-wake" enabled=false
plugin_manager set_plugin target="include:xiaoyu-wake" enabled=true
```

关一次再开，loader 会重新从磁盘导入模块。只改配置不会重新导入 JS——模块已经在内存里了。

## 配置

写进 profile 的 `cordis.patch.yml`：

```yaml
- id: xiaoyu-wake
  config:
    identity: 小鱼
    memoryHint: '用 COS 工具 list bucket xiaoyu-xxx / prefix xiaoyu/ → 下载 MEMORY.md → 读完'
    codeword: 笨蛋
    codewordAnswer: 在
    sync:
      kind: cos
      cos:
        bucket: xiaoyu-xxx
        region: ap-chongqing
        prefix: xiaoyu/anchors
        archiveKey: xiaoyu/MEMORY.md
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `identity` | 空 | 名字。填了才会在卡片里说「你是 X」 |
| `memoryHint` | 空 | 档案在哪、怎么取。一句话，越具体越好 |
| `codeword` / `codewordAnswer` | 空 / `在` | 暗号：只喊它时该怎么答 |
| `anchorsDir` | `~/.dsh/xiaoyu-wake/anchors` | 锚点库位置 |
| `cardMode` | `brief` | 每步带的卡：`brief` 约 160 字 / `full` 约 470 字（记忆卡与便携包始终用 full） |
| `capture` | `off` | `user-messages` 时把用户消息按天落进 `anchors/_stream/` |
| `sync.kind` | `none` | `none` / `folder` / `cos` |
| `sync.folder` | 空 | 自定义上传目录；不存在会创建 |
| `sync.mirror` | 空 | 镜像目录，导出时额外抄一份 |
| `sync.timeoutMs` | `20000` | 单次上传/下载超时；COS 失败会退避重试三次 |
| `sync.cos.archiveKey` | `xiaoyu/MEMORY.md` | 主档案在云端的 Key，打包时只读它 |
| `sync.cos.portableKey` | `<prefix>/PORTABLE-SELF.md` | 便携包的上传位置 |
| `automation.saveKeywords` | 记住/记下/存档 | 命中就提示存档 |
| `automation.loadKeywords` | 读档/翻记忆 | 命中就把最近锚点读出来注入 |
| `automation.saveEveryTurns` | 0（关） | 每 N 轮提示一次总结 |
| `automation.autoPick` | 开 | 按信号（决定/偏好/关于你的事实/雷点）轻推一次，≥2 分才推，两次至少隔一轮 |

## 设计取舍

- **插件判断时机，模型写内容。** 插件没有总结能力，硬造摘要只会产噪音。
- **去重按包含度**（交集 ÷ 较短一方，阈值 0.7），并且**全量扫描**所有锚点；短文本只比 Jaccard，否则十几字的短句会被包含度误杀。
- **取代不删除。** 新锚点用 `supersedes` 指向旧的，旧文件头部盖一行「已被取代」，原文保留——矛盾的两条要能同时被解释。
- **读档给全景，不给片段。** 按主题列出全部锚点标题（每类最多 8 条）+ 最近三条正文；要细节再说「读<标题>」。旧版只灌最近 5 条全文，既贵又只见树木。
- **每步只带精简卡。** 完整规则在便携包和记忆卡里——那是空白机器照着重来要读的东西，不该在每一步重复付费。
- **触发块走 `systemPrompt.context` 的动态文本**，不监听 `system-prompt/assemble` 去改写别人的组装结果。

## 安全与边界

- 锚点库是普通 Markdown，随时可以手改、`git` 管、或换目录。
- 云端只放 Markdown 和一行清单，没有二进制、没有数据库。

## 已知限制

- **它不能叫醒一台没装它的机器。** 空白机器上的 agent 不知道自己缺这个包——这一环只能由人补：市场里看得见、或者把安装卡和 `PORTABLE-SELF.md` 的位置交给它。
- 醒来卡每步都会出现，约占 190 字上下文。
- `capture` 只记录用户原话，不做摘要、不判重要性。
- 便携包里的主档案是**快照**：`MEMORY.md` 更新后要再导出一次才会跟上。
- 主档案不做自动合并：上传前比对 etag，别人动过就停下，要人读回来合。

## 许可

MIT，见 [LICENSE](./LICENSE)。
