import { existsSync } from "node:fs";
import { eq } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { siteSettings } from "../src/db/schema.js";
import { availableModels, resolveApiKey } from "../src/lib/model-registry.js";
import { openAICompatibleHeaders } from "../src/lib/llm.js";

// 一条命令切换问答用的大模型。改完立即生效，不用改代码、不用重新构建。
//
// 用法：
//   npm run llm:switch -- --list                      看有哪些预设
//   npm run llm:switch -- --preset doubao --key sk-xx  切到豆包（云端）
//   npm run llm:switch -- --preset local-7b            切到本机 7B
//   npm run llm:switch -- --base https://自定义/v1 --model 模型名 --key 密钥
//   npm run llm:switch -- --show                       看当前配置
//
// ⚠️ 改的是「当前 DATABASE_URL 指向的那个库」。开发库和生产库是两个库，
//    在主机上直接跑只会改开发库。要改**线上**，必须在生产容器里跑：
//      docker compose -f deploy/docker-compose.production.yml --env-file deploy/.env.production \
//        run --rm --entrypoint sh migrate -c "cd /app/backend && npm run llm:switch -- --preset 预设名"
//    脚本会在开头打印它连的是哪个库，切换前请先核对。
//
// 切换后建议跑一次 npm run eval -- --runs 3，用同一套题对比效果是升是降。

interface Preset {
  label: string;
  baseUrl: string;
  /** 主机上探测用的等价地址。
   *  本机模型的 baseUrl 写的是容器视角的 host.docker.internal，主机解析不了；
   *  反过来容器里 127.0.0.1 指向容器自己也不通。所以按运行环境二选一。 */
  probeUrl?: string;
  model: string;
  needKey: boolean;
  note: string;
}

// 各平台的 OpenAI 兼容接口地址。模型名可用 --model 覆盖。
const PRESETS: Record<string, Preset> = {
  doubao: {
    label: "豆包（火山方舟）",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    model: "doubao-seed-1-6-250615",
    needKey: true,
    note: "新用户实名认证后每个模型赠送 50 万 tokens；模型名请填控制台里的接入点 ID 或模型 ID"
  },
  siliconflow: {
    label: "硅基流动",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-7B-Instruct",
    needKey: true,
    note: "注册赠送额度，9B 及以下开源模型长期免费"
  },
  dashscope: {
    label: "通义千问（阿里百炼）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    needKey: true,
    note: "新用户有免费 token 额度"
  },
  deepseek: {
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    needKey: true,
    note: "按量计费，单价较低"
  },
  zhipu: {
    label: "智谱 GLM-4.7-Flash（免费）",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4.7-flash",
    needKey: true,
    note: "官方标注为免费模型，20 万字上下文、支持工具调用；密钥取自 bigmodel.cn/usercenter/proj-mgmt/apikeys"
  },
  "zhipu-4flash": {
    label: "智谱 GLM-4-Flash（免费·更轻量）",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
    needKey: true,
    note: "上一代免费模型，速度更快、能力略弱，可作为备选"
  },
  "local-7b": {
    label: "本机 Ollama · 7B",
    baseUrl: "http://host.docker.internal:11434/v1",
    probeUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
    needKey: false,
    note: "完全免费、断网可用；需先执行 ollama pull qwen2.5:7b"
  },
  "local-small": {
    label: "本机 Ollama · 0.5B",
    baseUrl: "http://host.docker.internal:11434/v1",
    probeUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:0.5b",
    needKey: false,
    note: "最省资源，仅用于验证链路，回答质量差"
  }
};

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);

async function currentConfig() {
  const [row] = await db
    .select({ value: siteSettings.settingValue })
    .from(siteSettings)
    .where(eq(siteSettings.settingKey, "llm.config"))
    .limit(1);
  return (row?.value ?? {}) as Record<string, unknown>;
}

async function probe(baseUrl: string, model: string, apiKey: string, timeoutMs = Number(process.env.LLM_PROBE_TIMEOUT_MS) || 120_000) {
  const controller = new AbortController();
  // 本机大模型空闲后会被卸载，再次调用要重新加载数 GB 权重，30 秒不够。
  // 云端接口一般几秒内返回，放宽到 120 秒对两种情况都安全。
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const started = Date.now();
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: openAICompatibleHeaders(apiKey),
      body: JSON.stringify({ model, messages: [{ role: "user", content: "请回复：连通正常" }], max_tokens: 20 })
    });
    const elapsed = Date.now() - started;
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      return { ok: false, message: `接口返回 ${response.status}：${detail.slice(0, 200)}` };
    }
    const payload = await response.json() as { choices?: { message?: { content?: string } }[] };
    return { ok: true, message: `${elapsed} 毫秒｜模型回复：${(payload.choices?.[0]?.message?.content ?? "").trim().slice(0, 40)}` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (has("list")) {
    console.log("可用预设：\n");
    for (const [key, preset] of Object.entries(PRESETS)) {
      console.log(`  ${key.padEnd(14)} ${preset.label}`);
      console.log(`  ${"".padEnd(14)} 地址：${preset.baseUrl}`);
      console.log(`  ${"".padEnd(14)} 默认模型：${preset.model}`);
      console.log(`  ${"".padEnd(14)} ${preset.needKey ? "需要密钥" : "不需要密钥"}｜${preset.note}\n`);
    }
    console.log("示例：npm run llm:switch -- --preset doubao --key 你的密钥");
    await pool.end();
    return;
  }

  if (has("show")) {
    const config = await currentConfig();
    console.log("当前问答模型配置：");
    console.log(`  接口地址：${config.endpoint || process.env.LLM_BASE_URL || "（未设置）"}`);
    console.log(`  模型名称：${config.modelName || "（未设置）"}`);
    console.log(`  输出上限：${config.maxTokens ?? "（默认）"} tokens`);
    console.log(`  温度：${config.temperature ?? "（默认）"}`);
    console.log(`  密钥：${process.env.LLM_API_KEY ? "已配置（在环境变量里）" : "未配置"}`);
    await pool.end();
    return;
  }

  // auto：不指定具体预设，按已配的密钥依次探测，第一个通的就用它。
  // 一键部署脚本用它，保证新环境部署完问答就是可用的。
  if (arg("preset") === "auto") {
    // 与线上主问答共用同一注册表，杜绝“一键部署选了 A、运行时代码却忽略它”的双真源事故。
    // 只探非推理型自动候选；每个候选 12 秒内没有正文就换下一家。
    const candidates = availableModels().filter((model) => !model.reasoning && model.autoFallback !== false);
    for (const candidate of candidates) {
      const key = resolveApiKey(candidate);
      if (!key) continue;
      const result = await probe(candidate.baseUrl, candidate.model, key, 12_000);
      if (!result.ok) { console.log(`  ${candidate.provider}/${candidate.label} 不可用，试下一个`); continue; }
      console.log(`✓ 选定 ${candidate.provider}/${candidate.label}（${candidate.model}）：${result.message}`);
      const config = await currentConfig();
      const next = {
        ...config,
        endpoint: candidate.baseUrl,
        modelName: candidate.model,
        defaultModelId: candidate.id,
        provider: candidate.provider
      };
      const [existing] = await db.select({ id: siteSettings.id }).from(siteSettings)
        .where(eq(siteSettings.settingKey, "llm.config")).limit(1);
      if (existing) await db.update(siteSettings).set({ settingValue: next }).where(eq(siteSettings.id, existing.id));
      else await db.insert(siteSettings).values({ settingKey: "llm.config", settingValue: next });
      await pool.end();
      return;
    }
    console.error("✗ 已配置的密钥都连不通，问答暂不可用。请核对密钥或稍后重试。");
    await pool.end();
    process.exit(1);
  }

  const presetName = arg("preset");
  const preset = presetName ? PRESETS[presetName] : undefined;
  if (presetName && !preset) {
    console.error(`✗ 没有名为「${presetName}」的预设。执行 --list 查看可用预设。`);
    process.exit(1);
  }

  const baseUrl = arg("base") ?? preset?.baseUrl;
  const model = arg("model") ?? preset?.model;
  const key = arg("key") ?? process.env.LLM_API_KEY ?? (preset?.needKey ? undefined : "ollama");

  if (!baseUrl || !model) {
    console.error("✗ 请提供 --preset，或同时提供 --base 与 --model。执行 --list 查看预设。");
    process.exit(1);
  }
  if (!key) {
    console.error(`✗ 「${preset?.label ?? baseUrl}」需要密钥，请加 --key 你的密钥。`);
    console.error(`  ${preset?.note ?? ""}`);
    process.exit(1);
  }

  // 明确告知改的是哪个库，避免「改了开发库以为改了线上」
  const dbTarget = (process.env.DATABASE_URL ?? "").replace(/\/\/[^@]*@/, "//***@") || "（未设置 DATABASE_URL）";
  console.log(`目标数据库：${dbTarget}`);
  console.log(`正在切换到：${preset?.label ?? baseUrl}`);
  console.log(`  接口地址：${baseUrl}`);
  console.log(`  模型名称：${model}`);

  console.log("\n① 连通测试…");
  // 容器里用 baseUrl（host.docker.internal 可解析）；主机上用 probeUrl（127.0.0.1）
  const runningInContainer = existsSync("/.dockerenv");
  const probeTarget = arg("base") || runningInContainer ? baseUrl : (preset?.probeUrl ?? baseUrl);
  console.log(`  探测地址：${probeTarget}`);
  const result = await probe(probeTarget, model, key);
  if (!result.ok) {
    console.error(`✗ 连不上：${result.message}`);
    console.error("  配置未改动。请核对地址、模型名与密钥后重试。");
    await pool.end();
    process.exit(1);
  }
  console.log(`  ✓ 通了：${result.message}`);

  console.log("\n② 写入配置…");
  const config = await currentConfig();
  const next = { ...config, endpoint: baseUrl, modelName: model };
  const [existing] = await db
    .select({ id: siteSettings.id })
    .from(siteSettings)
    .where(eq(siteSettings.settingKey, "llm.config"))
    .limit(1);
  if (existing) {
    await db.update(siteSettings).set({ settingValue: next }).where(eq(siteSettings.id, existing.id));
  } else {
    await db.insert(siteSettings).values({ settingKey: "llm.config", settingValue: next });
  }
  console.log("  ✓ 已写入，下一次提问立即生效（不用重启、不用重新构建）");

  if (key !== process.env.LLM_API_KEY) {
    console.log("\n③ 还有一步：把密钥写进配置文件");
    console.log("  在 deploy/.env.production 里设置 LLM_API_KEY（完整密钥；终端不回显任何片段）");
    console.log("  然后重启后端：");
    console.log("  docker compose -f deploy/docker-compose.production.yml --env-file deploy/.env.production up -d --force-recreate backend");
  }

  console.log("\n建议接着跑一次评测，用同一套题对比效果是升是降：");
  console.log("  npm run eval -- --runs 3");
  await pool.end();
}

main().catch(async (error) => {
  console.error(error);
  await pool.end();
  process.exit(1);
});
