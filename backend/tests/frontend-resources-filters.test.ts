import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readResourcesFilters, resourceTypeOptions, resourcesRequestFilters, sortOfflineResources,
  updateResourcesParams, validateResourceYears
} from "../../frontend/src/pages/resources-filters.ts";

const read = (query: string) => readResourcesFilters(new URLSearchParams(query));

test("普通资源保持五类，统一检索包含跨资源类型导航", () => {
  const expected = ["全部类型", "paper", "textbook", "video", "frontier", "reference"];
  assert.deepEqual(resourceTypeOptions("resources").map((item) => item.value), expected);
  assert.deepEqual(resourceTypeOptions("all").map((item) => item.value), [...expected, "database", "journal", "repository", "platform", "expert"]);
  for (const type of ["database", "journal", "repository", "platform"]) {
    assert.equal(read(`scope=all&type=${type}`).type, type);
    assert.equal(read(`type=${type}`).type, "全部类型");
  }
  assert.equal(read("type=news").type, "news");
  assert.equal(read("scope=all&type=invalid").type, "全部类型");
});

test("年份允许空值、单边区间和相同年份，数值与后端边界一致", () => {
  for (const [fromYear, toYear] of [["", ""], ["1000", ""], ["", "2100"], ["2024", "2024"], ["1000", "2100"]]) {
    assert.equal(validateResourceYears(fromYear!, toYear!), undefined);
    const filters = read(`scope=all&fromYear=${fromYear}&toYear=${toYear}`);
    assert.deepEqual(resourcesRequestFilters(filters), {
      keyword: undefined, subject: "全部学科", type: "全部类型",
      fromYear: fromYear ? Number(fromYear) : undefined,
      toYear: toYear ? Number(toYear) : undefined
    });
  }
});

test("非法年份及反向区间保留在URL表单中供修正，但不能形成查询或导出请求", () => {
  for (const invalid of ["999", "2101", "2024.5", "2e3", "NaN", "Infinity", "-2024", "2024x", " 2024", "２０２４", "0"]) {
    for (const key of ["fromYear", "toYear"]) {
      const filters = read(`scope=all&${key}=${encodeURIComponent(invalid)}`);
      assert.equal(filters[key as "fromYear" | "toYear"], invalid);
      assert.throws(() => resourcesRequestFilters(filters), /四位整数/);
    }
  }
  assert.throws(() => resourcesRequestFilters(read("scope=all&fromYear=2025&toYear=2024")), /结束年份不能早于开始年份/);
});

test("共享URL往返保留组合条件，分页请求与CSV筛选完全一致且导出不带页码", () => {
  const filters = read("scope=all&subject=工学&type=journal&keyword=甲方%20%26%20来源&fromYear=2020&toYear=2024&page=3");
  const restored = readResourcesFilters(updateResourcesParams(filters, { page: 3 }));
  assert.deepEqual(restored, filters);
  const listRequest = { ...resourcesRequestFilters(restored), page: restored.page, pageSize: 18 };
  const exportRequest = { scope: restored.scope, ...resourcesRequestFilters(restored) };
  assert.deepEqual(exportRequest, { scope: "all", keyword: "甲方 & 来源", subject: "工学", type: "journal", fromYear: 2020, toYear: 2024 });
  const { page, pageSize, ...conditions } = listRequest;
  assert.deepEqual(conditions, resourcesRequestFilters(restored));
  assert.equal(page, 3);
  assert.equal(pageSize, 18);
  assert.ok(!("page" in exportRequest) && !("pageSize" in exportRequest));
});

test("任何筛选变更和清除年份重置分页，翻页保留其余条件", () => {
  const filters = read("scope=all&subject=工学&type=paper&keyword=检索&fromYear=2020&toYear=2024&page=3");
  for (const change of [
    { subject: "理学" }, { type: "database" as const }, { keyword: "新的关键词" },
    { fromYear: "2021" }, { toYear: "2023" }, { fromYear: "", toYear: "" }
  ]) {
    const params = updateResourcesParams(filters, change);
    assert.equal(params.has("page"), false);
    assert.deepEqual(readResourcesFilters(params), { ...filters, ...change, page: 1 });
  }
  assert.deepEqual(readResourcesFilters(updateResourcesParams(filters, { page: 2 })), { ...filters, page: 2 });
});

test("切回资源模式清除导航类型与年份，五类资源条件继续保留", () => {
  for (const type of ["database", "journal", "repository", "platform", "paper", "reference"]) {
    const filters = read(`scope=all&subject=工学&type=${type}&keyword=检索&fromYear=2020&toYear=2024&page=3`);
    const params = updateResourcesParams(filters, { scope: "resources" });
    const restored = readResourcesFilters(params);
    assert.equal(params.has("scope") || params.has("fromYear") || params.has("toYear") || params.has("page"), false);
    assert.deepEqual(resourcesRequestFilters(restored), {
      subject: "工学", keyword: "检索", type: ["paper", "reference"].includes(type) ? type : "全部类型"
    });
    assert.equal(restored.page, 1);
  }
  const normal = read("scope=resources&fromYear=invalid&toYear=2024");
  assert.equal(normal.fromYear, "");
  assert.equal(normal.toYear, "");
  assert.equal("fromYear" in resourcesRequestFilters(normal), false);
});

test("无效页码不会传入API，重新进入统一检索不会恢复隐藏年份", () => {
  for (const value of ["NaN", "Infinity", "-1", "0", "1.5", "9007199254740992"]) {
    assert.equal(read(`page=${value}`).page, 1);
  }
  const normal = read("type=paper&fromYear=2024&page=2");
  const unified = readResourcesFilters(updateResourcesParams(normal, { scope: "all" }));
  assert.equal(unified.page, 1);
  assert.equal(unified.type, "paper");
  assert.equal(unified.fromYear, "");
});

test("统一检索排序默认兼容旧URL，仅接受两个年份顺序，默认请求省略sort", () => {
  for (const suffix of ["", "&sort=recent", "&sort=", "&sort=unknown", "&sort=YEAR_ASC"]) {
    const filters = read(`scope=all${suffix}`);
    assert.equal(filters.sort, "recent");
    assert.equal(updateResourcesParams(filters, {}).has("sort"), false);
    assert.equal("sort" in resourcesRequestFilters(filters), false);
  }
  for (const sort of ["year_desc", "year_asc"] as const) {
    assert.equal(read(`scope=all&sort=${sort}`).sort, sort);
    assert.equal(read(`sort=${sort}`).sort, "recent");
    assert.equal("sort" in resourcesRequestFilters(read(`sort=${sort}`)), false);
  }
});

test("排序切换重置页码，分页与URL往返保留排序，列表和CSV共享排序参数", () => {
  const initial = read("scope=all&subject=工学&type=journal&keyword=数据&fromYear=2020&toYear=2024&page=3");
  for (const sort of ["year_desc", "year_asc"] as const) {
    const changed = updateResourcesParams(initial, { sort });
    assert.equal(changed.has("page"), false);
    const filters = readResourcesFilters(changed);
    assert.deepEqual(filters, { ...initial, sort, page: 1 });
    const pageUrl = updateResourcesParams(filters, { page: 2 });
    const restored = read(pageUrl.toString());
    assert.deepEqual(restored, { ...filters, page: 2 });
    const listRequest = { ...resourcesRequestFilters(restored), page: restored.page, pageSize: 18 };
    const exportRequest = { scope: restored.scope, ...resourcesRequestFilters(restored) };
    assert.deepEqual(exportRequest, {
      scope: "all", keyword: "数据", subject: "工学", type: "journal", fromYear: 2020, toYear: 2024, sort
    });
    const { page, pageSize, ...listFilters } = listRequest;
    const { scope, ...exportFilters } = exportRequest;
    assert.deepEqual(listFilters, exportFilters);
    assert.equal(page, 2);
    assert.equal(pageSize, 18);
    assert.equal(scope, "all");
    assert.equal("page" in exportRequest || "pageSize" in exportRequest, false);
    const reset = updateResourcesParams(restored, { sort: "recent" });
    assert.equal(reset.has("sort") || reset.has("page"), false);
    assert.equal("sort" in resourcesRequestFilters(readResourcesFilters(reset)), false);
    // Revisiting an earlier URL restores that entry's sort and page without local state.
    assert.deepEqual(read(pageUrl.toString()), restored);
    assert.deepEqual(read(changed.toString()), filters);
  }
});

test("改变其他筛选保留排序，切回普通资源清除排序且重入不恢复隐藏排序", () => {
  for (const sort of ["year_desc", "year_asc"] as const) {
    const filters = read(`scope=all&subject=工学&type=paper&keyword=数据&sort=${sort}&fromYear=2020&page=3`);
    for (const change of [
      { subject: "理学" }, { type: "database" as const }, { keyword: "知识" },
      { fromYear: "2021" }, { toYear: "2025" }, { fromYear: "", toYear: "" }
    ]) {
      assert.deepEqual(readResourcesFilters(updateResourcesParams(filters, change)), { ...filters, ...change, page: 1 });
    }
    const normalUrl = updateResourcesParams(filters, { scope: "resources" });
    assert.equal(normalUrl.has("sort"), false);
    const normal = readResourcesFilters(normalUrl);
    assert.equal(normal.sort, "recent");
    assert.deepEqual(resourcesRequestFilters(normal), { keyword: "数据", subject: "工学", type: "paper" });
    const reentered = readResourcesFilters(updateResourcesParams(normal, { scope: "all" }));
    assert.equal(reentered.sort, "recent");
    assert.equal("sort" in resourcesRequestFilters(reentered), false);
  }
});

test("排序不能绕过非法年份的查询与导出限制", () => {
  for (const sort of ["recent", "year_desc", "year_asc"]) {
    for (const range of ["fromYear=2e3", "fromYear=2025&toYear=2024"]) {
      assert.throws(() => resourcesRequestFilters(read(`scope=all&sort=${sort}&${range}`)), /年份/);
    }
  }
});

test("离线预览按数组实际年份排序后分页，同年原序、空年份末尾、不修改原数组", () => {
  const items = Object.freeze([
    { id: "missing-first", year: null }, { id: "old", year: 2021 },
    { id: "new-first", year: 2025 }, { id: "new-second", year: 2025 },
    { id: "middle", year: 2023 }, { id: "missing-last", year: null }
  ].map((item) => Object.freeze(item)));
  const ids = (rows: typeof items) => rows.map((item) => item.id);
  assert.deepEqual(sortOfflineResources(items, "recent"), items);
  const descending = sortOfflineResources(items, "year_desc");
  assert.deepEqual(ids(descending), ["new-first", "new-second", "middle", "old", "missing-first", "missing-last"]);
  assert.deepEqual(ids(descending.slice(0, 2)), ["new-first", "new-second"]);
  assert.deepEqual(ids(descending.slice(2, 4)), ["middle", "old"]);
  assert.deepEqual(ids(sortOfflineResources(items, "year_asc")), ["old", "middle", "new-first", "new-second", "missing-first", "missing-last"]);
  assert.deepEqual(ids(items), ["missing-first", "old", "new-first", "new-second", "middle", "missing-last"]);
  for (const sort of ["recent", "year_desc", "year_asc"] as const) {
    assert.deepEqual(sortOfflineResources([], sort), []);
    assert.deepEqual(sortOfflineResources([items[0]!], sort), [items[0]!]);
  }
});
