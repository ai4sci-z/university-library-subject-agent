#!/usr/bin/env node

const key = process.env.DEEPSEEK_API_KEY?.trim();
if (!key) {
  console.error(JSON.stringify({ ok: false, category: "not_configured" }));
  process.exit(2);
}

const base = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, "");
const model = process.env.DEEPSEEK_MODEL || "deepseek-v4-flash";
const mode = process.env.DEEPSEEK_THINKING === "enabled" ? "enabled" : "disabled";

function category(status) {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server_error";
  if (status >= 400) return "bad_request";
  return null;
}

async function safeJson(response) {
  try { return await response.json(); } catch { return {}; }
}

const modelStarted = Date.now();
const modelResponse = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` } });
const modelPayload = await safeJson(modelResponse);
const models = Array.isArray(modelPayload.data) ? modelPayload.data.map((item) => item?.id).filter(Boolean) : [];
if (!modelResponse.ok || !models.includes(model)) {
  console.error(JSON.stringify({
    ok: false,
    stage: "models",
    status: modelResponse.status,
    elapsedMs: Date.now() - modelStarted,
    category: category(modelResponse.status),
    models
  }));
  process.exit(1);
}

const chatStarted = Date.now();
const chatResponse = await fetch(`${base}/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({
    model,
    messages: [{ role: "user", content: "只回答：连接正常" }],
    thinking: { type: mode },
    ...(mode === "enabled" ? { reasoning_effort: "high" } : { temperature: 0 }),
    max_tokens: 32,
    stream: false
  })
});
const chatPayload = await safeJson(chatResponse);
const message = chatPayload.choices?.[0]?.message ?? {};
const usage = chatPayload.usage ?? {};
const output = {
  ok: chatResponse.ok && Boolean(message.content),
  stage: "chat",
  status: chatResponse.status,
  elapsedMs: Date.now() - chatStarted,
  model: chatPayload.model ?? model,
  mode,
  contentChars: String(message.content ?? "").length,
  reasoningChars: String(message.reasoning_content ?? "").length,
  finishReason: chatPayload.choices?.[0]?.finish_reason ?? null,
  usage: {
    promptTokens: Number(usage.prompt_tokens ?? 0),
    completionTokens: Number(usage.completion_tokens ?? 0),
    cacheHitTokens: Number(usage.prompt_cache_hit_tokens ?? 0),
    cacheMissTokens: Number(usage.prompt_cache_miss_tokens ?? 0)
  },
  category: category(chatResponse.status)
};
console.log(JSON.stringify(output));
if (!output.ok) process.exit(1);
