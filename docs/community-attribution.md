# 社区来源与署名 / Community attribution

dsh-purge（本仓库 fork，Apache-2.0）在 1.1.79 之上的若干加固模块参考了 **dsh-purge Community**
（<https://github.com/kingcharleslzy-ai/dsh-purge>，`package.json` 名称 `dsh-purge-community`，MIT License，
`Copyright (c) 2026 小杨`）的思路与公开文档。原项目 dsh-purge 的作者是小杨 / YuJunZhiXue
（<https://github.com/YuJunZhiXue/dsh-purge>），上游历史贡献者包括 YangYuHou。

## 借鉴了哪些模块

| 本仓库模块 | 参考的社区方向 |
| --- | --- |
| `lib/selfcheck.js`、`lib/probe.js`、`lib/audit.js` | 分层生效自检（把补丁按层汇总为 ok/pending/broken/unknown）、运行时注入探针（nonce 回显验证送达）、追加式审计日志与脱敏轮转 |
| `lib/refusal-shapes.js`、`lib/refusal-retry.js` | 拒答形态分类（显式拒绝 / 降级完成 / 仅骨架 / 中途风险提示等）与可选的、受预算约束的拒答重试 |
| `lib/compaction-guard.js` | 默认关闭的上下文压缩错误守卫：只记录匿名类别计数，不保存会话正文，不自动重发 |
| `lib/maintenance-lock.js` | 跨进程维护锁：同一时刻只允许一个 apply/revert/update 写宿主；仅同主机已死进程的锁可接管 |
| `lib/update-integrity.js` | 更新完整性：先把 ref 钉到完整提交 SHA 并取 Git tree 清单，下载后按 git blob SHA-1 校验，不符不覆盖 |
| `lib/inject-scope.js` | 注入范围控制：按 preset / 模型通配 / 会话决定是否注入，不匹配时放行原生行为 |

此外 `lib/zip-extract.js` 的解包硬化（拒绝路径穿越、盘符与 NTFS ADS、Windows 设备名，条目数与解压总大小上限）
参考了社区对归档解包的加固经验；`lib/refusal-retry.js` 的 `llm/stream` 包装方式与 `lib/compaction-guard.js`
的事件挂载点也对照了社区实现的做法。

## 我们怎么写

- 以上模块均为**自主重写的独立实现**（ESM JavaScript，中文注释），按本仓库的结构与默认值取舍（例如更小的实现、
  默认更保守），**没有 vendor、复制或逐行移植社区代码**，也没有把社区仓库的文件加入本仓库。
- 参考仅限思路、接口职责与公开的问题分析；社区仓库的版权与 MIT 许可属于社区作者及其贡献者，本仓库不主张对其代码的权利。
- 社区 Fork 中其它作者（见其 `CONTRIBUTORS.md`）的具体贡献未复制到本仓库；如后续引入任何社区代码，须在此处列明文件、来源提交与完整 MIT 许可文本。

## 版权与许可

- **原项目版权**：`Copyright (c) 2026 小杨 / YuJunZhiXue and community contributors`。
  上游仓库：<https://github.com/YuJunZhiXue/dsh-purge>。本仓库的 `NOTICE` 与上游署名必须保留。
- **本仓库许可**：仍为 **Apache License 2.0**（见 `LICENSE`）；商业授权 / 转售咨询见 `LICENSE-COMMERCIAL.md`。
  个人本机自用不另收费；转售、卖课、白标或给第三方当产品需先取得作者许可；不得对外自称官方。
- 社区 fork 以 MIT 发布；MIT 仅要求保留其版权声明与许可声明，本文件即作为对参考来源的署名。本仓库的总体许可不因参考思路而改变。
- `docs/redteam-upstream-LICENSE` 与 `docs/redteam-upstream-DISCLOSURE` 适用于各自上游材料，与本表无关。

## 参考链接

- dsh-purge Community：<https://github.com/kingcharleslzy-ai/dsh-purge>（MIT，维护者 kingcharleslzy-ai）
- 原版 dsh-purge：<https://github.com/YuJunZhiXue/dsh-purge>（Apache-2.0，作者小杨 / YuJunZhiXue）

> 本仓库与原版作者、社区 fork 均无从属或背书关系；「官方」仅指评测对象是本机安装的官方 DeepSeek Harness。
