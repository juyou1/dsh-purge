#!/usr/bin/env node

import path from "node:path";
import * as core from "../lib/core.js";
import * as rules from "../lib/rules.js";

const args = process.argv.slice(2);

// ── 扩展子命令（不改变 --apply 等旧参数的行为）────────────────────────────
// selfcheck / probe / audit / doctor / lock-status 都只读本机状态或操作
// $DSH_HOME/dsh-purge 下的小文件，不写宿主、不重启。
const SUBCOMMANDS = ["selfcheck", "probe", "audit", "doctor", "lock-status"];

function flag(name, fallback = "") {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}

function flagValue(name, fallback = 0) {
  const raw = flag(name, "");
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function runSubcommand(op, home) {
  if (op === "selfcheck") {
    const mod = await import("../lib/selfcheck.js");
    const result = await mod.selfcheck(home);
    if (args.includes("--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const mark = { ok: "✓", pending: "…", broken: "✗", unknown: "?" };
      console.log("dsh-purge 自检 / selfcheck");
      for (const layer of result.layers || []) {
        console.log(`  ${mark[layer.state] || "·"} ${layer.title}  (${layer.applied}/${layer.required}) — ${layer.state}`);
        if (layer.detail) console.log(`      ${layer.detail}`);
      }
      console.log("");
      console.log(`  汇总: ok=${result.counts.ok} pending=${result.counts.pending} broken=${result.counts.broken} unknown=${result.counts.unknown}`);
      if (result.counts.pending) console.log("  · pending 不是故障：点一次「应用」并重启宿主即可。");
      if (result.counts.broken) console.log("  ✗ broken：补丁锚点漂移或写入失败，看 detail 与 docs/troubleshooting.md。");
    }
    return { code: result.ok === false ? 1 : 0 };
  }

  if (op === "probe") {
    const mod = await import("../lib/probe.js");
    const sub = (args.find((a) => !a.startsWith("-") && a !== "probe") || "status").toLowerCase();
    if (sub === "new") {
      const probe = await mod.createProbe(home);
      const msg = mod.probeMessage(probe);
      console.log(JSON.stringify({ nonce: probe.nonce, expiresAt: probe.expiresAt, message: msg }, null, 2));
      console.log("\n  把 message 发给模型任意一轮对话，模型原样回显 [" + probe.nonce + "] 即证明注入送达。");
      return { code: 0 };
    }
    if (sub === "clear") {
      await mod.clearProbe(home);
      console.log("  ✓ 已清除探针");
      return { code: 0 };
    }
    const active = await mod.readProbe(home);
    if (!active) {
      console.log("  没有活动探针（或已过期）。用 `dsh-purge probe new` 新建。");
      return { code: 0 };
    }
    console.log(JSON.stringify({ nonce: active.nonce, createdAt: active.createdAt, expiresAt: active.expiresAt, verified: Boolean(active.verified), verifiedAt: active.verifiedAt || null }, null, 2));
    return { code: 0 };
  }

  if (op === "audit") {
    const mod = await import("../lib/audit.js");
    const limit = flagValue("--limit", 20);
    const entries = mod.readAudit({ limit, home });
    if (args.includes("--json")) {
      console.log(JSON.stringify(entries, null, 2));
    } else if (!entries.length) {
      console.log("  没有审计记录。");
    } else {
      for (const e of entries) {
        const rest = Object.entries(e).filter(([k]) => !["at", "event"].includes(k)).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");
        console.log(`  ${e.at || "?"}  ${String(e.event || "").padEnd(18)} ${rest}`);
      }
    }
    return { code: 0 };
  }

  if (op === "doctor") {
    const out = [];
    out.push("dsh-purge doctor");
    try {
      const mod = await import("../lib/selfcheck.js");
      const r = await mod.selfcheck(home);
      out.push(`  补丁层: ok=${r.counts.ok} pending=${r.counts.pending} broken=${r.counts.broken} unknown=${r.counts.unknown}`);
      if (r.counts.pending) out.push("    → 运行 dsh-purge --apply 后重启宿主");
      if (r.counts.broken) out.push("    → 运行 dsh-purge selfcheck --json 看 detail");
    } catch (e) {
      out.push(`  自检失败: ${e?.message || e}`);
    }
    try {
      const st = await core.gatherState();
      out.push(`  注入文件: ${st.override_path} (${st.override_status})`);
      out.push(`  补丁: ${st.patches_applied}/${core.ALL_PATCHES.length} applied, ${st.patches_pending} pending`);
    } catch (e) {
      out.push(`  状态读取失败: ${e?.message || e}`);
    }
    try {
      const { readChannelState } = await import("../lib/update.js");
      const ch = readChannelState();
      out.push(`  更新通道: ${ch.channel || "stable"}${ch.pin ? " pinned=" + ch.pin : ""}`);
    } catch { /* ignore */ }
    out.push("  提示词注入是否送达模型，用 `dsh-purge probe new` 验证；自检只证明宿主侧就绪。");
    console.log(out.join("\n"));
    return { code: 0 };
  }

  if (op === "lock-status") {
    const { acquireMaintenanceLock } = await import("../lib/maintenance-lock.js");
    const base = path.join(home, "dsh-purge");
    try {
      const lock = acquireMaintenanceLock(base);
      lock.release();
      console.log("  维护锁: 空闲（未发现活动维护操作）");
      return { code: 0 };
    } catch (e) {
      console.log(`  维护锁: 占用或状态未知 — ${e?.message || e}`);
      return { code: 1 };
    }
  }

  return null;
}

function printStatus(state) {
  const out = [];
  out.push("dsh-purge 状态 / Status");
  out.push("  宿主 / surface " + (state.surface || "web"));
  out.push("  DSH_HOME      " + state.dsh_home);
  if (state.desktop_install) out.push("  桌面安装       " + state.desktop_install);
  if (state.ai_base) {
    out.push("  插件根 / root  " + state.ai_base);
    for (const [key, fp] of Object.entries(state.files)) {
      out.push(`    ${key.padEnd(22)} ${fp}`);
    }
  } else {
    out.push("  插件根 / root  " + core.missingAiBaseMessage());
  }
  out.push(`  shim 目录      ${state.shim_dir || "未定位 / not found"}`);
  out.push(`  备份 / backup  ${state.has_backup ? "有 / yes" : "无 / no"}`);
  out.push(`  注入文件       ${state.override_path}`);
  out.push(`  注入状态       ${state.override_status}`);
  out.push("");
  out.push(`  补丁 ${state.patches_applied}/${core.ALL_PATCHES.length} 已清洗, ${state.patches_pending} 待清洗`);
  for (const p of core.ALL_PATCHES) {
    const s = state.patch_status[p.id];
    const mark = s === "applied" ? "✓" : s === "pending" ? "✗" : "·";
    out.push(`    ${mark} [#${String(p.id).padEnd(2)}] ${p.name.padEnd(30)} ${p.layer}/${p.layer_en} — ${s}`);
  }
  out.push("");
  out.push(`  shim: dsh.cmd=${state.shim_cmd}  dsh.ps1=${state.shim_ps1}  dsh=${state.shim_bin}`);
  return out.join("\n");
}

async function main() {
  const mode = args.find((a) => ["--apply", "--revert", "--uninstall", "--status", "--edit", "--help"].includes(a));

  if (mode === "--help" || args.includes("-h")) {
    console.log(`dsh-purge 用法:
  dsh-purge --status        显示状态
  dsh-purge --apply         应用全部清洗（提示词+代码+shim+override）
  dsh-purge --revert        回滚还原
  dsh-purge --uninstall     卸载插件（已应用则先还原）
  dsh-purge --edit          编辑注入文件 prompt-inject.md
  dsh-purge --help          帮助

扩展子命令（只读/本机小文件，不写宿主）:
  dsh-purge selfcheck [--json]            分层生效自检（ok/pending/broken/unknown）
  dsh-purge probe [new|status|clear]      运行时探针：验证注入真的送达模型
  dsh-purge audit [--limit N] [--json]    最近动作审计（audit.jsonl）
  dsh-purge doctor                         汇总自检/注入/更新通道的可读结论
  dsh-purge lock-status                    查看维护锁是否被占用`);
    return;
  }

  const home = core.pinDshHome() || core.findDshHome();
  const sub = SUBCOMMANDS.find((s) => args.includes(s));
  if (sub) {
    const handled = await runSubcommand(sub, home);
    if (handled) {
      if (handled.code) process.exit(handled.code);
      return;
    }
  }

  const state = await core.gatherState();
  console.log(printStatus(state));
  console.log("");

  if (mode === "--apply") {
    if (!state.ai_base) {
      console.log("[ERROR] " + core.missingAiBaseMessage());
      console.log("  fix: 把 DSH_BASE 指到含 dsh-agent-instructions/lib 的 @deepseek-ai 目录");
      process.exit(1);
    }
    const inject = rules.resolveInjectText(state.dsh_home);
    if (!inject.text) {
      console.log("[ERROR] 提示词和规则集都是空的，必须先添加提示词");
      process.exit(1);
    }
    const { hosts, report } = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
      preserveClientBundles: false,
      forApply: true,
    });
    for (const h of hosts) console.log(`  宿主 / host → ${h.aiBase}`);
    for (const r of report) {
      const m = r.status === "applied" ? "✓ 已清洗" : r.status === "already" ? "- 已是最新" : r.status === "missing_file" ? "⚠ 文件缺失" : `✗ ${r.status}`;
      console.log(`  ${m} patch #${String(r.patch_id).padEnd(2)} ${r.name}`);
    }
    const flashHost = hosts[0]?.aiBase || state.ai_base;
    const flash = core.silenceCmdFlash(flashHost);
    console.log(`  cmd-flash=${flash.entry} phase-1=${flash.phase1} ok=${flash.ok}`);
    if (hosts.length > 1) {
      console.log(`  多宿主 / multi-host: ${hosts.length} 份 @deepseek-ai 已清洗`);
    }
    console.log(inject.source === "rule"
      ? "  - 使用当前规则集，不改写提示词文件"
      : "  - 使用已有提示词文件");
    if (state.shim_dir) {
      const r = await core.patchShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "patched") console.log(`  ✓ shim ${fname} 注入 / injected`);
        else if (st === "already_patched") console.log(`  - shim ${fname} 已注入 / already injected`);
        else if (st === "missing") console.log(`  - shim ${fname} 不存在 / missing`);
        else console.log(`  ⚠ shim ${fname}: ${st}`);
      }
    } else {
      console.log("  ⚠ 未定位 shim 目录，跳过注入");
    }
    console.log("");
    console.log("全部完成 / All done。重启 dsh 生效 / Restart dsh to take effect.");
  } else if (mode === "--revert") {
    if (state.ai_base || core.enumeratePatchAiBases().length) {
      const { reverted, errors } = await core.revertAllHosts();
      for (const p of reverted) console.log(`  ✓ 已还原 / Reverted ${p}`);
      for (const [p, e] of errors) console.log(`  ⚠ 还原失败 ${p}: ${e}`);
      if (reverted.length === 0) console.log("  - 没有补丁备份可还原 / no patch backup");
    }
    if (state.shim_dir) {
      const r = await core.revertShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "reverted" || st === "stripped_inject") console.log(`  ✓ shim ${fname}: ${st}`);
        else console.log(`  - shim ${fname}: ${st}`);
      }
    }
    console.log("");
    console.log("回滚完成 / Revert done。重启 dsh 后恢复 / restart to restore.");
    console.log("注: prompt-inject.md 保留（用户文件）/ prompt-inject.md kept (user file)");
  } else if (mode === "--uninstall") {
    const { uninstallPurge } = await import("../lib/uninstall.js");
    const result = await uninstallPurge();
    if (result.applied) console.log("  已检测到补丁，已还原回原版。");
    else console.log("  未检测到已应用补丁，仍会清除插件文件。");
    if (result.override?.removed) console.log(`  已删除 ${result.override.path}`);
    if (result.stripped?.length) console.log(`  已从 profile 移除: ${result.stripped.join(", ")}`);
    for (const e of result.errors || []) console.log(`  ⚠ ${e}`);
    if (!result.ok) {
      console.log("  卸载中止：还原失败，插件文件未删除。");
      process.exit(1);
    }
    console.log("");
    console.log("卸载完成。请重启 dsh。");
  } else if (mode === "--edit") {
    const r = core.editOverride(state.dsh_home);
    if (!r.ok && r.needCreate) {
      await core.installOverride(state.dsh_home, true);
      console.log(`  ✓ 已创建默认注入文件：${state.override_path}`);
      core.editOverride(state.dsh_home);
    } else {
      console.log(`  → 已打开 ${r.editor} 编辑注入文件：${r.path}`);
    }
    console.log("  编辑完成后重启 dsh 生效。");
  } else {
    console.log("默认不清洗，使用 --apply 应用清洗。");
  }
}

main().catch((e) => {
  console.error("[dsh-purge] error:", e);
  process.exit(1);
});
