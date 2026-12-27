# 排障手册 / Troubleshooting

先分清三层：**宿主文件（补丁是否落盘且在运行进程里生效）**、**提示词注入（本轮模型到底收到没有）**、
**模型自身（收到后仍拒绝/答偏）**。下面的表按「症状 → 先跑什么 → 怎么判断 → 做什么」组织。

> 约定：`dsh-purge` 指已安装的 CLI（`bin/dsh-purge.js`，可经 `dsh-purge …` 或 `node bin/dsh-purge.js …` 调用）。
> 所有命令默认只读；带「写」的动作（`--apply`、`--revert`、`--uninstall`、更新）请先确认你正在操作哪一份安装。
> Web 与桌面端**分开安装、分开应用、各有各的 `$DSH_HOME`**，别用 Web 的状态判断桌面端。

## 速查表

| 症状 | 第一条命令 | 判断 | 处理 |
| --- | --- | --- | --- |
| 宿主官方升级后，状态里很多补丁 `pending` / 面板显示「要重新清洗」 | `dsh-purge --status`，再看 `dsh-purge selfcheck` | 升级把宿主源码换成新版：旧锚点对不上，或标记漂移。`pending` 不是崩溃，重启也不会自己生效 | 点面板「应用」或 `dsh-purge --apply`（会先在旧备份上刷新，再按当前补丁表重写），然后**重启宿主**；重启后 `selfcheck` 应回到 `ok`。若 `broken` 且 detail 是锚点未命中，说明这一版宿主改了原文，等插件适配，不要手改宿主文件 |
| 启动/应用报「插件根未找到 / set DSH_BASE」或 `skip:plugin_root_not_found` | `dsh-purge --status` 看 `插件根 / root` 与 `DSH_HOME` | `DSH_BASE` 设了但无效（下面没有 `dsh-agent-instructions/lib`）；或当前是桌面端却还没解包；或装到了另一份宿主（Web 装、桌面开） | Web：把 `DSH_BASE` 指到含 `@deepseek-ai` 的目录（其下要有 `dsh-agent-instructions`），或让启动器旁的 `.dsh` / 默认路径可达。官方桌面：在面板点「应用」，它会解开 `app.asar` 并自动重启。不要手工把 `DSH_BASE` 指向源码仓库 |
| 应用了、也重启了，但工具/终端/文件写入又弹审批或沙箱被拦（「沙箱/审批提示回来了」） | `dsh-purge selfcheck --json`；`dsh-purge --status` | 若审批/沙箱相关层是 `pending`：宿主升级后没重打，或应用后宿主进程仍是旧的；若全是 `ok` 却仍弹窗：可能不是当前这份安装被改（装错 profile/宿主面），或宿主官方改了新审批文案（锚点未命中→`pending`/`broken`） | `dsh-purge --apply` → **完全退出并重启**宿主 → 再 `selfcheck`。仍复现：`selfcheck --json` 看 `detail` 里哪些 id 未命中，对照 `dsh-purge audit` 确认最近一次 apply 的时间与宿主数。不要为此关闭宿主自带的安全机制或手改 `@deepseek-ai` 源码 |
| 提示词已启用、补丁全 `ok`，模型仍拒绝或答非所问 | `dsh-purge probe new` → 把生成的消息发到任意一轮对话 | 模型原样回显 `[<nonce>]`：注入**已送达**，问题在模型/提示词内容；没有回显：注入没进到这一轮（看 `dsh-purge probe status` 是否过期，重发一次）；`probe` 只证明「你给的正文到达了模型」，不保证模型一定服从 | 已送达仍拒绝：换规则/提示词或换模型，检查是否被本地靶场门禁拦的是**工具调用**而不是模型（门禁拒绝会以工具结果出现）。未送达：确认当前会话的宿主面与 `$DSH_HOME` 一致，`prompt-inject.md` 是否被清空/被规则集覆盖（见下文「注入优先级」）。探针 30 分钟过期，用完 `dsh-purge probe clear` |
| 更新失败：提示包含「校验」「完整性」「UPDATE_INTEGRITY_FAILED」，或 GitHub API 取不到提交/被限流 | `dsh-purge doctor` 看更新通道；重新在面板点更新再试一次 | 更新前先把版本 ref 钉成完整 40 位提交 SHA 并取该提交的 Git tree 清单；下载后要求归档条目与清单一致、每个文件 `git blob SHA-1` 一致。多出/缺少/摘要不符/含符号链接或被截断的 tree 一律拒绝安装。网络失败或 API 限流同样按失败处理（**fail closed**），不会「先覆盖再说」 | 这次更新**没有写入**任何不完整文件（校验发生在覆盖之前）。稍后重试；连续失败时检查本机代理/防火墙能否访问 `api.github.com` 与 `codeload.github.com`，或等 API 限流窗口过去。不要绕过校验或手改插件目录里的文件「凑合升级」；需要回退到旧版本时用面板切版本（同样走校验） |
| 应用/还原/更新报 `MAINTENANCE_BUSY`，或 `dsh-purge lock-status` 退出码 1 | `dsh-purge lock-status` | 另一个进程（另一次 `--apply`、面板应用、更新、或刚崩掉还在退出的进程）正持有 `$DSH_HOME/dsh-purge/maintenance.lock`。锁只在**同一主机且持有进程确已死亡**（或 pid 被系统复用）时才视为陈旧可接管；`EPERM`、跨主机或看不出来源一律视为仍被占用 | 等正在进行的操作结束（面板通常会给出结果），再重试 `lock-status`。**不要手动删除活进程的锁文件**：并发写入可能把宿主改出一半新一半旧。若确认持有者早已退出但锁仍在：先看 `lock-status` 的输出里 owner 的 pid 与时间，确认该 pid 不存在后重新运行原先的操作让锁自检接管；仍不行再附上 `lock-status` 输出与 `audit` 记录反馈 |
| `node scripts/check-docs.mjs` 失败（非零退出并列出问题） | `node scripts/check-docs.mjs`（用打包 Node，见 AGENTS.md §9） | 门禁核对 `package.json` 版本、`release-notes.md` 首个标题、`README.md`/`README.zh-CN.md` 首屏版本与 `dshTarget` 是否一致。改版本号或发布记录时漏改某处就会红 | 按输出的问题逐条改**文档或版本号**，不要改门禁来消红。常见：升了 `package.json` 但 release-notes 顶部没有新版本标题；README 首屏还写旧版本；文档里的 `dshTarget` 与 `package.json` 不一致。改完重跑，并在交付说明里贴输出 |
| Windows Defender 把 `.dshpurge.bak` 或压缩包/更新临时目录当威胁隔离了 | Windows 安全中心 → 保护历史记录；`Get-MpThreatDetection`（管理员 PowerShell） | 补丁把宿主 JS 文件复制成 `<原文件>.dshpurge.bak` 并改写原文，启发式/签名偶尔会误报；更新会在临时目录解包并校验 | **不要关闭或放宽杀毒软件/实时保护**，也不要为 dsh-purge 加整盘排除。确认是 Defender 的误报后，在「保护历史记录」里恢复被隔离的备份文件（`允许在设备上` 仅针对该文件），然后把该误报连同文件路径提交给安全软件厂商或本项目 issue。备份被删后宿主若异常，可用 `--revert`（无备份的写入见下）或重新安装官方宿主；恢复不了时优先修复宿主而非继续打补丁 |
| 想撤销补丁 / 宿主改坏了 / 更新后新版不合适 | `dsh-purge --status` 看 `备份 / backup` 是否有 `有` | 每个被改写的宿主文件旁边应有原始副本 `<文件>.dshpurge.bak`。回滚用它覆盖回去并删除备份；无备份时只剥离 shim 中由本插件写入的行。`prompt-inject.md` 是用户文件，`--revert` **保留**它 | `dsh-purge --revert` → 重启宿主。若要彻底移除插件：`dsh-purge --uninstall`（先还原；还原失败会中止且不删插件，并列出原因）。回滚后 `selfcheck` 的补丁层会回到 `pending`，这是预期。手动回滚备份：对单个异常文件，确认对应 `.dshpurge.bak` 仍在且是原件后，退出宿主再把它复制回原名 |

## 常用诊断命令

```powershell
dsh-purge --status            # 宿主面、DSH_HOME、插件根、逐补丁状态、备份有无
dsh-purge selfcheck           # 分层：ok / pending / broken / unknown（--json 可机读）
dsh-purge selfcheck --json
dsh-purge doctor              # 一页结论：自检 + 注入文件 + 补丁计数 + 更新通道
dsh-purge audit --limit 20    # 最近动作（apply 等），新→旧；--json 机读
dsh-purge probe status        # 当前探针是否已回显/过期（new 生成，clear 清除）
dsh-purge lock-status         # 维护锁是否被占用（只探测，不长期持有）
```

`selfcheck` 的四个状态怎么读：

- **ok**：该层要求的补丁都已是 `applied`/`already`。只说明宿主侧补丁就位。
- **pending**：有应生效补丁还没打（`pending`），或必需项被跳过。处理：`--apply` 后重启宿主，再查一次。
- **broken**：该层有补丁报错、部分失败或 `unmatched`（锚点对不上）。看 `--json` 的 `detail` 定位 id。
- **unknown**：宿主目录找不到或状态读取失败，无法判断（常见于纯 CLI 环境或宿主尚未解包）。先看 `--status` 的插件根。

`selfcheck` 看的是**宿主侧是否就绪**；它不能证明模型收到提示词或愿意服从。后者用 `probe`。

## 注入优先级（模型「没收到」提示词时对照）

每轮组装时正文来源的优先级：**本进程框内提交 > `$DSH_HOME/prompt-inject.md` > 勾选的本机 `AGENTS.md`/`CLAUDE.md` > 插件加密默认值**。
规则集启用时会写入 `$DSH_HOME/rules/` 并把对应内容写入规则目标文件；`dsh-purge/workspace-policy.json`
决定是否保留 DSH 自带 workspace baseline。据此排查：

- `prompt-inject.md` 为空且没有勾选本机规则 → 回退到插件默认值，不是「没注入」。
- `prompt-inject.md` 写了别的内容 → 它优先于规则集文件；`--revert` 不会清它，需要用户自己改。
- 工作区策略为 `strict` 时 DSH 自带 baseline 会被去掉；为 `always` 时即使有自定义注入也保留。
- 探针要在**你刚改完并重启后的那份宿主**里发；Web/桌面是不同进程、不同主目录。

## 相关文档

- 给代理的仓库规则与目录地图：[AGENTS.md](../AGENTS.md)
- 社区思路来源与署名：[community-attribution.md](community-attribution.md)
- 使用说明与原理（含更新流程、路径探测）：[README.zh-CN.md](../README.zh-CN.md)
