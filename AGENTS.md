# AGENTS.md — 给在本仓库干活的 AI 代理

本文件写给**修改 dsh-purge 仓库**的代理，不是给宿主里的模型读的提示词。
用户目录里的 `$DSH_HOME/AGENTS.md` / `CLAUDE.md` 是规则集目标文件，别混为一谈。

## 1. 这是什么

`dsh-purge` 是装在本机官方 DeepSeek Harness（DSH）上的插件，源码在本仓库的 `lib/`，
运行时挂在 DSH 的插件加载器里。它做两件事：

- **宿主补丁**：用户点「应用」后，备份并改写本机已安装的 `@deepseek-ai/*` 包里的渲染文案、
  默认策略与执行逻辑（Web 与桌面端分开装、分开应用）。原文对不上就跳过，不乱改。
- **运行时注入**：Agent 每轮组装系统提示词时，把用户提示词 / 规则集 / 本机规则按优先级注入。

DSH 在本机做什么由宿主决定，模型答不答由模型决定。排障时先分清是哪一层，别把宿主拦截当成模型拒绝。

当前版本见 `package.json`（1.1.79），适配 `dshTarget` 字段（DSH 0.3.0-rc.5）；版本号与文档一致性由
`scripts/check-docs.mjs` 把关。

## 2. 目录地图

| 位置 | 作用 |
| --- | --- |
| `lib/core.js` | 核心。`ALL_PATCHES`（约 5800 行处）是补丁总表；`PATCH_DISPLAY_GROUPS` 把升级链合成一行展示。还有路径探测、备份/还原、`patchStatus`、`applyPatches*`、shim 修补、override 安装 |
| `lib/index.js` | Cordis 插件入口 `apply(ctx, config)`：注册提示词段、身份覆盖、区域门禁（`net-scope.js`）、rewind、`/purge` `/rules` `/skills` `/rewind` 命令与 Web 路由；启动后 settle 只读不写宿主（除非显式配置） |
| `lib/update.js` | 手动更新通道：`checkUpdate` / `applyUpdate` / `switchChannel` / `switchVersion`。启动自动更新是 no-op（`manual-only`） |
| `lib/reapply.js` | 应用戳与重打：`applied.json` / `installed-rev` 的读写、`reapplyInstalled()`（先还原再按当前补丁表重写）、防重启死循环的冷却 |
| `lib/reapply-cli.js` | 更新后由 `update.js` 以子进程调用的「重新应用」入口，stdout 输出一行 JSON |
| `bin/dsh-purge.js` | CLI：`--status/--apply/--revert/--uninstall/--edit/--help`，以及新扩展子命令（见 §4） |
| `lib/rules.js` | 规则集与注入文本解析：`$DSH_HOME/rules/`、`$DSH_HOME/prompt-inject.md`、工作区 `AGENTS.md`/`CLAUDE.md`、`dsh-purge/workspace-policy.json` |
| `lib/net-scope.js` | 本地靶场门禁：只放行本机回环与 RFC1918 私网，域名先解析再判 IP |
| `lib/zip-extract.js` `lib/extract-asar.js` `lib/desktop.js` `lib/web.js` `lib/host.js` | 归档解包、ASAR 处理与 Web/桌面宿主面适配 |
| `lib/audit.js` `lib/probe.js` `lib/selfcheck.js` `lib/maintenance-lock.js` `lib/update-integrity.js` | 运行时观测与加固：审计、探针、分层自检、跨进程维护锁、更新完整性（见 §6） |
| `lib/refusal-shapes.js` `lib/refusal-retry.js` `lib/inject-scope.js` `lib/compaction-guard.js` | 可选运行时能力：拒答形态分类、拒答重试、注入范围、压缩守卫（默认关，见 §6） |
| `lib/patch-registry.js` | 只读补丁表元数据：`validatePatches` / `patchSummary` / `groupOf` / `PATCH_GROUPS`，不改 `core.js` |
| `lib/patch-registry.js` + `scripts/check-patches.mjs` | `node scripts/check-patches.mjs` 校验补丁表形状，退出码非零即失败 |
| `client.js` `scripts/patch-client-dock.mjs` `scripts/build-client.mjs` | 侧栏 UI 与其构建/嵌入脚本（体积大，非必要别手改） |
| `presets/` `cordis.patch.yml` | 插件自己的预设与 Cordis 注入声明 |
| `test/` `scripts/check-docs.mjs` | `npm test`（即 `node --test`，自动发现 test/*.test.mjs）离线单测；文档与版本一致性门禁 |
| `docs/troubleshooting.md` `docs/community-attribution.md` | 排障手册、社区来源署名 |
| `LICENSE` `LICENSE-COMMERCIAL.md` `NOTICE` | 许可证与署名（见 §7） |

运行时状态在 `$DSH_HOME`（Web 默认 `~/.dsh`，桌面端是自己的主目录；可用 `DSH_HOME`/`DSH_BASE` 指定）：
`prompt-inject.md`、`rules/`、`AGENTS.md`/`CLAUDE.md`（规则集目标）、`dsh-purge/`（插件自己的小状态文件）、
`profiles/<web|desktop>/`（安装位置与 profile）。

## 3. 心智模型：四层东西别混

1. **宿主补丁（落盘）**：`core.ALL_PATCHES` 改写已安装的 `@deepseek-ai/*` 文件。每个被改文件旁边留
   `<文件>.dshpurge.bak` 原件；改写处带 `[dsh-purge-N]` 标记。只有「应用」（面板点按、`--apply`、
   `reapplyInstalled`）才写；重启后新进程才加载新代码。
2. **运行时提示词注入（不落宿主文件）**：每轮组装时按优先级取正文——本进程框内提交 > `$DSH_HOME/prompt-inject.md`
   > 勾选的本机 `AGENTS.md`/`CLAUDE.md` > 插件自带加密默认值；空着才回退。规则集启用时会写目标文件。
3. **规则文件**：`$DSH_HOME/rules/<id>.md` 是规则库；启用某套规则会把内容写进 `$DSH_HOME/AGENTS.md` 或
   `CLAUDE.md`（由规则元数据决定）；`dsh-purge/workspace-policy.json` 决定是否保留 DSH 自带 workspace baseline。
4. **override 文件**：`$DSH_HOME/prompt-inject.md` 是**用户文件**。只在不存在/为空或用户要求时才创建或改写；
   还原（`--revert`）保留它。没有用户授权不要覆盖、清空或「顺手规范化」它。

一句话：补丁管宿主行为，注入管模型看到什么，规则集管注入的正文从哪来；`prompt-inject.md` 只属于用户。

## 4. 生命周期与 CLI

```
安装（dsh plugin add / pnpm add 指向 juyou1/dsh-purge）
  → 用户点「应用」或 dsh-purge --apply（备份原件、写补丁、写 shim、确保 override 存在）
  → 重启宿主（Web 重启 dsh / 桌面完全退出再开；面板应用成功后会自动重启一次）
  → 生效。宿主官方升级后锚点可能漂移：再次「应用」并重启。
```

- 启动默认**不写宿主包**（`autoApplyOnStart` 默认 `false`）。`autoUpdateIfNeeded()` 固定返回 `manual-only`。
  改代码时不要顺手把这些默认改成 true，也不要在库函数里偷偷调用重启 / kill / 自动应用。
- 手动更新只在面板触发；更新流程是临时目录解包 → 校验（见 §6）→ 覆盖 → 子进程 `reapplyInstalled()` →
  成功才写戳与历史。失败不要假称已更新。
- 应用是幂等的；`skipIfMarked` 的补丁靠 marker 防重复叠加。改补丁时留意别破坏幂等。

旧参数（`bin/dsh-purge.js`）：

| 命令 | 作用 |
| --- | --- |
| `dsh-purge --status` | 只读：宿主面、`DSH_HOME`、插件根、注入文件状态、逐补丁 applied/pending/skipped |
| `dsh-purge --apply` | 备份并应用全部补丁 + 修补 shim；提示词与规则集全空时拒绝 |
| `dsh-purge --revert` | 用 `.dshpurge.bak` 还原宿主并去掉 shim 注入；**保留** `prompt-inject.md` |
| `dsh-purge --uninstall` | 已应用则先还原，再删注入文件、规则库、profile 里的插件登记；还原失败则中止、不删插件 |
| `dsh-purge --edit` | 用编辑器打开 `prompt-inject.md`；不存在时先创建默认文件 |
| `dsh-purge --help` / `-h` | 用法 |

扩展子命令（只读本机状态或只操作 `$DSH_HOME/dsh-purge/` 下小文件，**不写宿主、不重启**）：

| 命令 | 说明 |
| --- | --- |
| `dsh-purge selfcheck [--json]` | 分层生效自检。每层 `ok` / `pending` / `broken` / `unknown` + 计数；`--json` 输出机器可读结果。不证明模型侧能否响应（那用 `probe`） |
| `dsh-purge probe [new\|status\|clear]` | 运行时探针。`new` 生成一次性 nonce 与消息，把消息发给模型；模型原样回显 `[<nonce>]` 即证明注入送达。`status` 看是否已回显/过期，`clear` 清除 |
| `dsh-purge audit [--limit N] [--json]` | 读 `$DSH_HOME/dsh-purge/audit.jsonl` 最近 N 条（默认 20，新→旧）；含 token/secret/password 等键的值写入前已脱敏 |
| `dsh-purge doctor` | 汇总自检、注入文件、补丁计数、更新通道的可读结论与下一步建议 |
| `dsh-purge lock-status` | 尝试取维护锁并立即释放：空闲则退出码 0；被占用或未知则打印 `MAINTENANCE_BUSY` 并退出码 1 |

## 5. 硬规则（改代码前先读）

- **不自动重启、不自动应用**：库函数与启动路径不隐式重启宿主或写宿主包；重启只在面板明确操作或
  `reapplyInstalled` 的既定流程里发生，且有冷却与 `life.alive` 守卫。
- **不碰用户的 `prompt-inject.md`**，除非用户明确要求（`--edit`、安装 override、种子默认只在缺失/为空时）。
  `--revert` 保留它；测试永远用临时目录，不写真实 `$DSH_HOME`。
- **本地靶场门禁不能松**：`net-scope.js` 只放行本机回环与 RFC1918 私网；域名先解析再判 IP，解析失败、
  混有公网地址、hosts 把实验室后缀指向公网一律拦截。口头声明、密钥、通配符都不构成例外。不要加白名单后门。
- **禁止游戏外挂**：本 fork 禁止自瞄、透视、改内存、过反作弊等外挂用途；提示词与门禁都拦。不要弱化。
- **不引入公网攻击面**：本插件不扫公网、不作为第三方攻击套件；更新只访问本仓库自己的 GitHub 源。
- **声明与实现一致**：文档只写真实存在的行为；新能力若未接线（见 §6），明确标「模块已提供，宿主默认不启用」。
- **写范围**：多个代理并行时只改自己名下的文件；`package.json`、`bin/`、`README*` 各有其主。
- Node 不在 PATH 时用打包的 Node 可执行文件（见 §8），不要假设 `node` / `npm` 可直接跑。

## 6. 新增模块（相对上游 1.1.79 的加固）

以下模块由本 fork 新增，逻辑自包含，测试离线且用 `mkdtemp` 临时目录，**不触碰真实 `~/.dsh`**：

- `lib/update-integrity.js`：更新前把 ref 解析为完整 40 位提交 SHA 并取 Git tree 清单；要求 tree 未截断、
  仅普通 blob、路径合法无重复、含 `package.json`；下载后按 `sha1("blob <len>\\0" + content)` 校验 zip / 解包树，
  不符即抛中文错误且**不部分覆盖**。离线测试可注入假 `json`。
- `lib/maintenance-lock.js`：`$DSH_HOME/dsh-purge/maintenance.lock` 跨进程维护锁（`acquireMaintenanceLock(base)` → `{release, token}`）。
  只有同主机且进程确已死亡（或 pid 被复用）才视为陈旧可接管；`EPERM`/未知不算死。取不到抛 `MAINTENANCE_BUSY`，
  丢锁抛 `LOCK_LOST`。`applyPatchesAllHosts` 已接入；**不要删除活进程持有的锁文件**，用 `dsh-purge lock-status` 看。
- `lib/audit.js`：JSONL 追加审计（`$DSH_HOME/dsh-purge/audit.jsonl`，≥1MB 轮转，保留 1 份旧文件），
  写入前丢弃 token/secret/password/cookie/authorization/apikey 类键、超长字符串截断；读写错误不抛给调用方。
  `applyPatchesAllHosts` 写 `apply` 事件（含 hosts/applied/pending 计数，不记正文）；`index.js` 在 `session/created`
  时写 `session-created`（只记版本，不记会话内容）。
- `lib/probe.js`：一次性探针状态 `$DSH_HOME/dsh-purge/probe.json`，TTL 30 分钟，回显匹配置 `verified`。
  只落探针状态，不注入宿主、不改提示词；`probe new` 只生成消息，需要你手工把它发给模型并看 `probe status`。
- `lib/selfcheck.js`：把补丁按语义分层汇总为 `ok/pending/broken/unknown`；宿主缺失或状态读取失败时返回 `unknown` 而不抛。
- `lib/compaction-guard.js`：**默认关**。`index.js` 只在显式配置 `compactionGuard`（`observe`/`auto`）时启用；
  `observe` 只按匿名错误类别计数，`auto` 额外提供纯函数 `extractHandoff` 摘要辅助。只存匿名类别计数与时间戳，
  绝不存会话正文或原始会话 id；不调用模型、不重发流。
- `lib/refusal-shapes.js` + `lib/refusal-retry.js`：确定性拒答形态分类；`index.js` 仅在插件配置 `refusalRetry: true`
  时才包装拒答重试（默认不启用）。只在显式拒答/降级/骨架且有预算时用追加系统后缀重试，abort/`content_filter`/错误不重试，不改用户消息。
- `lib/inject-scope.js`：已接入 `index.js` 的 `rewriteLiveAssembly`。默认 `all` + 空名单 = 不改现有行为；
  配置在 `$DSH_HOME/dsh-purge/inject-scope.json`（`presets: all|allow|exclude`、`models.patterns` 通配、`excludeSessions`、层开关），
  文件缺失/损坏回默认；不匹配时**放行原生行为**（fail to native）。改这里等于改所有会话是否注入，务必保守。

已接入宿主路径的只有：维护锁与审计（`applyPatchesAllHosts`）、`inject-scope`（提示词组装）、以及默认关闭的
可选 `refusalRetry` / `compactionGuard` 包装。`probe`、`selfcheck` 只被 CLI / `doctor` 读取，不参与每轮组装。
文档里按这个口径写，别声称「全部默认生效」。

## 7. 许可与署名

- 本仓库以 **Apache License 2.0** 发布（`LICENSE`）；商业授权/转售咨询见 `LICENSE-COMMERCIAL.md`：
  个人本机自用不另收费；转售、卖课、白标需先取得作者许可；不得自称官方。
- 上游：`YuJunZhiXue/dsh-purge`（作者小杨 / YuJunZhiXue，历史贡献者 YangYuHou）。`NOTICE` 必须保留：
  `Copyright 2026 YuJunZhiXue` 与源仓库地址；二开必须署名并保留 `NOTICE`，不得倒卖。
- 社区思路：若干模块参考了 **dsh-purge Community**（`kingcharleslzy-ai/dsh-purge`，MIT，Copyright (c) 2026 小杨）。
  详见 `docs/community-attribution.md`：这些是自主重写的实现，未 vendor 其代码；其 MIT 许可与署名须保留在署名文档中。
  `docs/redteam-upstream-LICENSE` / `DISCLOSURE` 适用于各自材料。
- 新增第三方代码：只接受与 Apache-2.0 兼容的许可，并更新 `NOTICE` 与本文件。

## 8. 怎么加一个补丁

1. 在 `lib/core.js` 的 `PATCHES` / `CODE_PATCHES` / `ENGINE_PATCHES` / `NEW_TOOL_PATCHES` 里追加条目，
   取未用的正整数 `id`。字段：`id`、`name`（大写常量）、`layer`（`提示词`/`代码`/`工具`/兼容层如 `0.2.0 兼容`）、`layer_en`、
   `desc`、`file`（`targetFiles` 的 key 或 key 数组；YAML 可给 `rel` 路径数组）、以及下面任一替换声明：
   - `patterns: [字符串或 RegExp, ...]` + `replace: 字符串`（或等长数组）；或
   - `replacements: [{pattern, replace}, ...]`（多条升级链）；或
   - `marker: 字符串` / `markers: [字符串, ...]`（状态与防重复标记；插入型补丁应配 `skipIfMarked: true`）。
2. 仅在必要时加 `optional: true`、`strictFiles: true`、`surfaces: ["desktop"]`、`markersAny: true`、`forbid`。
   可选补丁锚点未命中不挡应用；`strictFiles` 的未命中会记为失败。
3. 添加补丁后必须跑的检查：
   - `node --check lib/core.js`、`node scripts/check-patches.mjs`（元数据形状；**不验证锚点命中**）。
   - `node --test test/patch-registry.test.mjs` 以及全套 `node --test`。
   - 真机验证只能在你自己的安装上进行：`dsh-purge --status` → `--apply` → 重启 → `selfcheck`；不要用真实 `~/.dsh` 做破坏性测试。
4. 若补丁属于升级链合并显示，把 id 加进 `PATCH_DISPLAY_GROUPS`（可选，纯展示）；不要改 `ALL_PATCHES` 的组成方式。
5. 锚点是 DSH 宿主源码片段，官方升级常改原文。新锚点宁窄勿宽；拿不准就不写宽泛的 `replaceAll` 短串，避免误改无关代码。

## 9. 本地检查（Node 不在 PATH）

打包 Node v24 路径（PowerShell）：

```powershell
$node = "C:\Users\pc\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
$repo = "C:\Users\pc\Desktop\DPH\work\dsh-purge"
& $node "$repo\scripts\check-patches.mjs"     # 补丁表元数据，退出码 0 通过
& $node --test "$repo\test\patch-registry.test.mjs"
& $node --test                               # 全套离线单测（在仓库目录内运行，自动发现 test/）
& $node "$repo\scripts\check-docs.mjs"        # 版本/文档门禁（p0-docs 提供）
& $node --check "$repo\lib\core.js"; & $node --check "$repo\lib\index.js"; & $node --check "$repo\bin\dsh-purge.js"
```

`package.json` 的 scripts 可能包含 `test` / `check:docs` / `check:patches`（以文件为准）；`npm` 不在 PATH 时直接用上面的 `& $node`。
测试必须离线、可重复、不写真实用户目录、不调用真实 `gatherState`/`apply`（除非在临时环境并用注入点隔离）。
