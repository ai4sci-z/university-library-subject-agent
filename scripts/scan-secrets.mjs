#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { formatSecretFindings, runSecretScan } from "./secret-scan-lib.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const baselineIndex = args.indexOf("--history-baseline");
if (args.includes("--help")) {
  console.log("用法：node scripts/scan-secrets.mjs [--history-baseline <git-ref>]");
  process.exit(0);
}
if (args.some((arg, index) => arg.startsWith("-") && arg !== "--history-baseline" && index !== baselineIndex + 1)) {
  console.error("不支持的密钥扫描参数");
  process.exit(2);
}
const historyBaseline = baselineIndex >= 0 ? args[baselineIndex + 1] : undefined;
if (baselineIndex >= 0 && (!historyBaseline || historyBaseline.startsWith("-"))) {
  console.error("--history-baseline 必须显式指定单个 Git ref；本门禁不会扫描完整历史");
  process.exit(2);
}

try {
  const findings = runSecretScan(root, { historyBaseline });
  if (findings.length) {
    console.error(formatSecretFindings(findings));
    console.error(`密钥泄漏门禁失败：${findings.length} 个未核销项（仅显示路径、规则名和脱敏指纹）。`);
    process.exit(1);
  }
  console.log(historyBaseline
    ? `密钥泄漏基线扫描通过：${historyBaseline}（单一快照，未扫描完整 Git 历史）。`
    : "密钥泄漏门禁通过：tracked/staged、前端与测试产物、有效 Docker build context（含未跟踪文本）均无未核销项。");
} catch (error) {
  console.error(`密钥泄漏门禁无法完成：${error instanceof Error ? error.message : "未知错误"}`);
  process.exit(2);
}
