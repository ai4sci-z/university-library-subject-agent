import assert from "node:assert/strict";
import { test } from "node:test";
import { buildResearchSearchQuery, evidenceTrace, evidenceYearHints, freshnessInstruction, isAuthoritativeFreshSource, isCorrectionChallenge, requiresFreshSources, requiresResearchSources, researchInstruction, selectAuthoritativeFreshEvidence } from "../src/lib/freshness.ts";
import { validateHarnessOutput } from "../src/lib/harness-output.ts";

test("现在、最新、最先进等问题强制进入新鲜来源路径", () => {
  for (const question of ["qwen现在最先进的模型是什么", "最新版本是什么", "这个 API 还能用吗", "截至今年排名第一的是谁"]) {
    assert.equal(requiresFreshSources(question), true, question);
  }
  assert.equal(requiresFreshSources("什么是量子计算流体力学"), false);
});

test("用户指出错误或要求复查时，所有模型都必须进入统一核验路径", () => {
  for (const question of ["2226年你是不是说错了", "你确定吗，可是今年是2026年", "请重新核实上一轮回答"]) {
    assert.equal(isCorrectionChallenge(question), true, question);
    assert.equal(requiresFreshSources(question), true, question);
  }
});

test("纠错轮次缺少新鲜证据时明确撤回旧结论而不是继续强辩", () => {
  const result = validateHarnessOutput({
    answer: "确定是2226年。",
    citations: [],
    requireFreshEvidence: true,
    freshEvidenceCount: 0,
    correctionRequested: true,
    currentYear: 2026
  });
  assert.equal(result.action, "replace");
  assert.match(result.answer, /上一轮结论.*撤回/);
  assert.doesNotMatch(result.answer, /2226/);
});

test("没有联网证据时拒绝输出具体的当前型号与排名", () => {
  const result = validateHarnessOutput({
    answer: "Qwen3.7-Max 于 2226 年发布，是国内第一。",
    citations: [{ title: "本地知识库文章", documentId: 1 }],
    requireFreshEvidence: true,
    freshEvidenceCount: 0,
    currentYear: 2026
  });
  assert.equal(result.action, "replace");
  assert.match(result.answer, /未取得可核验的最新一手来源/);
  assert.doesNotMatch(result.answer, /Qwen3\.7|2226|国内第一/);
  assert.match(result.validationCode, /fresh_evidence_missing/);
});

test("有新鲜来源时仍中和明显不可能的未来年份", () => {
  const result = validateHarnessOutput({
    answer: "该型号于 2226 年正式发布。",
    citations: [{ title: "厂商官网", url: "https://example.com/release" }],
    allowedCitationUrls: ["https://example.com/release"],
    requireFreshEvidence: true,
    freshEvidenceCount: 1,
    currentYear: 2026
  });
  assert.doesNotMatch(result.answer, /2226/);
  assert.match(result.answer, /年份异常/);
  assert.match(result.validationCode, /implausible_future_year/);
});

test("时效提示明确今天日期并禁止无依据补写", () => {
  const instruction = freshnessInstruction(true, 1, new Date("2026-08-04T00:00:00Z"));
  assert.match(instruction, /2026-08-04/);
  assert.match(instruction, /不得杜撰/);
});

test("纠错轮次有来源但没有明确复查结论时仍拒绝含糊带过", () => {
  const result = validateHarnessOutput({
    answer: "Qwen 有多个模型系列，能力都很强。",
    citations: [{ title: "官网", url: "https://example.com" }],
    allowedCitationUrls: ["https://example.com"],
    requireFreshEvidence: true,
    freshEvidenceCount: 1,
    correctionRequested: true,
    currentYear: 2026
  });
  assert.equal(result.action, "replace");
  assert.match(result.validationCode, /correction_not_addressed/);
  assert.doesNotMatch(result.answer, /能力都很强/);
});

test("当前事实只保留权威一手来源，拒绝新闻转载和自媒体伪发布", () => {
  const selected = selectAuthoritativeFreshEvidence("qwen最新的模型", [
    { title: "Qwen 官方博客", url: "https://qwenlm.github.io/blog/release", snippet: "Qwen release" },
    { title: "Qwen3.7-Max 正式发布", url: "https://www.aitoollab.cn/fake", snippet: "Qwen 排名第一" },
    { title: "腾讯新闻转载", url: "https://news.qq.com/qwen", snippet: "Qwen3.6" }
  ]);
  assert.deepEqual(selected.map((item) => item.url), ["https://qwenlm.github.io/blog/release"]);
  assert.equal(isAuthoritativeFreshSource("https://www.aitoollab.cn/fake"), false);
  assert.equal(isAuthoritativeFreshSource("https://www.gov.cn/policy"), true);
});

test("详细调研和技术演进进入研究来源路径", () => {
  for (const question of ["详细调研一下他的技术演进", "系统梳理 World Action Model 的发展脉络", "这个领域的研究进展如何"]) {
    assert.equal(requiresResearchSources(question), true, question);
  }
  assert.equal(requiresResearchSources("什么是 World Action Model"), true);
  assert.equal(requiresResearchSources("什么是有限元方法"), false);
  assert.equal(requiresResearchSources("比较系统综述与叙述性综述，给出两项核心差异"), false);
  assert.equal(requiresResearchSources("请围绕循证医学做一篇系统综述"), true);
  assert.match(researchInstruction(true, 2), /原始主题/);
  assert.match(researchInstruction(true, 0), /没有取得/);
});

test("纯中文研究主题拒绝权威域名上的无关英文论文", () => {
  const selected = selectAuthoritativeFreshEvidence("有限元方法研究进展", [
    {
      title: "Genome evolution in an endangered freshwater mussel",
      url: "https://pubmed.ncbi.nlm.nih.gov/40160445/",
      snippet: "Population genetics and genome evolution in endangered species."
    },
    {
      title: "有限元方法研究进展",
      url: "https://example.edu.cn/papers/fem-review",
      snippet: "本文综述有限元方法在结构力学中的理论与应用进展。"
    }
  ]);
  assert.deepEqual(selected.map((item) => item.title), ["有限元方法研究进展"]);
});

test("研究来源接受论文和官方研发资料，拒绝博客与泛化条目", () => {
  const selected = selectAuthoritativeFreshEvidence("World Action Model 技术演进", [
    { title: "From World Models to World Action Models", url: "https://arxiv.org/abs/2607.00836", snippet: "World Action Models robotics" },
    { title: "The Rise of World Action Models", url: "https://developer.nvidia.com/blog/world-action-models", snippet: "World Action Models" },
    { title: "泛化技术演进", url: "https://blog.csdn.net/fake", snippet: "2G 3G 4G 技术演进" }
  ]);
  assert.deepEqual(selected.map((item) => item.url), [
    "https://arxiv.org/abs/2607.00836",
    "https://developer.nvidia.com/blog/world-action-models"
  ]);
});

test("研究来源要求主题实体完整命中并去重同一 arXiv 论文", () => {
  const selected = selectAuthoritativeFreshEvidence("World Action Model 技术演进", [
    { title: "World Action Models: A Survey", url: "https://arxiv.org/abs/2606.20781", snippet: "World action model taxonomy" },
    { title: "World Action Models: A Survey HTML", url: "https://arxiv.org/html/2606.20781v1", snippet: "World action model taxonomy" },
    { title: "World Action Models: A Survey mirror", url: "https://huggingface.co/papers/2606.20781", snippet: "World action model taxonomy" },
    { title: "Generic Action Model", url: "https://arxiv.org/abs/2601.00001", snippet: "Action model without the target phrase" }
  ]);
  assert.deepEqual(selected.map((item) => item.url), ["https://arxiv.org/abs/2606.20781"]);
});

test("研究型问题无一手证据时阻止用无关领域内容拼接", () => {
  const result = validateHarnessOutput({
    answer: "2G、3G、4G 系统鉴权技术不断演进。",
    citations: [],
    requireResearchEvidence: true,
    researchEvidenceCount: 0
  });
  assert.equal(result.action, "replace");
  assert.doesNotMatch(result.answer, /2G|3G|4G/);
  assert.match(result.answer, /论文或官方技术资料/);
  assert.match(result.validationCode, /research_evidence_missing/);
});

test("研究追问检索只保留原始主题并从 arXiv 编号提取年份", () => {
  const query = buildResearchSearchQuery("讲一下具身智能领域的world action model\n用户追问：详细调研一下他的技术演进");
  assert.equal(query, "world action model 技术演进 survey evolution arxiv");
  assert.equal(buildResearchSearchQuery("什么是 World Action Model"), "World Action Model academic survey arxiv official");
  const evidence = [{ title: "World Action Models: A Survey", url: "https://arxiv.org/abs/2606.20781", snippet: "A taxonomy" }];
  assert.deepEqual(evidenceYearHints(evidence), [2026]);
  assert.match(evidenceTrace(evidence[0]!), /arXiv:2606\.20781.*2026/);
});

test("研究终稿中和来源未支持的年份与机构实体", () => {
  const result = validateHarnessOutput({
    answer: "复旦大学团队在2023年正式提出 WAM，2026年综述总结了该范式。",
    citations: [{ title: "WAM Survey", url: "https://arxiv.org/abs/2606.20781" }],
    requireResearchEvidence: true,
    researchEvidenceCount: 1,
    researchEvidenceYears: [2026],
    researchEvidenceText: "World Action Models: A Survey arXiv:2606.20781 submitted 2026",
    researchEvidenceItems: [{
      title: "World Action Models: A Survey（arXiv:2606.20781；提交年份 2026）",
      snippet: "WAMs make a forecast of the future available to action.",
      year: 2026
    }]
  });
  assert.doesNotMatch(result.answer, /复旦大学|2023/);
  assert.match(result.answer, /基于一手来源|World Action Models: A Survey|2026|证据边界/);
  assert.match(result.validationCode, /research_year_unsupported/);
  assert.match(result.validationCode, /research_entity_unsupported/);
});
