import { expect, test, type Page, type Route } from "@playwright/test";

const graphOverview = {
  version: 11,
  ready: true,
  nodesByType: {
    subject: 12,
    expert: 348,
    journal: 96,
    resource: 1200,
    event: 84,
    news: 407,
    area: 123456,
    institution: 236
  },
  nodeCount: 1276,
  edgeCount: 2810,
  communityCount: 0
};

const graphNeighborhood = {
  version: 11,
  nodes: [
    { key: "subject:哲学", nodeType: "subject", entityId: "哲学", label: "哲学", subject: "哲学", degree: 2, weight: 2, year: null, communityId: null, hop: 0 },
    { key: "area:1", nodeType: "area", entityId: "1", label: "知识组织与长期数字保存", subject: "哲学", degree: 1, weight: 1, year: null, communityId: null, hop: 1 }
  ],
  edges: [
    { source: "subject:哲学", target: "area:1", edgeType: "subject_area", edgeLabel: "研究方向", weight: 1, confidence: 1 }
  ],
  clusters: [],
  stats: { returned: 2, truncated: false }
};

function procedures(route: Route): string[] {
  const path = decodeURIComponent(new URL(route.request().url()).pathname);
  return (path.split("/trpc/")[1] ?? "").split(",").filter(Boolean);
}

function fixtureFor(procedure: string): unknown {
  if (procedure === "auth.oauthMe") return { user: null };
  if (procedure === "localAuth.currentUser") return null;
  if (procedure === "notifications.listMine") return [];
  if (procedure === "partners.list") return { items: [] };
  if (procedure === "reviews.featured") return { items: [] };
  if (procedure === "resources.list") return { items: [], page: 1, pageSize: 18, total: 0 };
  if (procedure === "events.list") return { items: [], page: 1, pageSize: 10, total: 0 };
  if (procedure === "frontier.list") return { items: [], page: 1, pageSize: 12, total: 0 };
  if (procedure === "experts.list") return { items: [], page: 1, pageSize: 12, total: 0 };
  if (procedure === "graph.overview") return graphOverview;
  if (procedure === "graph.communities") return { version: 11, items: [] };
  if (procedure === "graph.neighborhood") return graphNeighborhood;
  if (procedure === "graph.nodeDetail") return { summary: "测试研究方向", neighborsByType: { subject: 1 } };
  return null;
}

async function installPublicFixtures(page: Page) {
  await page.route("**/trpc/**", async (route) => {
    const body = procedures(route).map((procedure) => ({ result: { data: fixtureFor(procedure) } }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body)
    });
  });
}

async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const root = document.scrollingElement ?? document.documentElement;
    return root.scrollWidth <= document.documentElement.clientWidth + 1;
  })).toBe(true);
}

test("主页新闻动态与热门功能在桌面和 320-768px 保持明确文字层级", async ({ page }) => {
  await installPublicFixtures(page);

  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    await page.goto("/");
    const section = page.locator(".home-public-services");
    await expect(section).toBeAttached();
    await section.scrollIntoViewIfNeeded();

    const hierarchy = await section.evaluate((node) => {
      const style = (selector: string) => getComputedStyle(node.querySelector(selector)!);
      const size = (selector: string) => Number.parseFloat(style(selector).fontSize);
      const weight = (selector: string) => Number.parseInt(style(selector).fontWeight, 10);
      const tone = (selector: string) => {
        const channels = style(selector).color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [0, 0, 0];
        return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
      };
      const color = (selector: string) => style(selector).color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [0, 0, 0];
      return {
        sectionTitleSize: size(".home-public-heading h3"),
        sectionActionSize: size(".home-public-heading a"),
        sectionTitleWeight: weight(".home-public-heading h3"),
        sectionActionWeight: weight(".home-public-heading a"),
        newsTitleSize: size(".home-news-title"),
        newsSummarySize: size(".home-news-summary"),
        newsDateSize: size(".home-news-date"),
        newsTitleWeight: weight(".home-news-title"),
        newsSummaryWeight: weight(".home-news-summary"),
        newsActionWeight: weight(".home-news-action"),
        titleTone: tone(".home-news-title"),
        summaryTone: tone(".home-news-summary"),
        dateTone: tone(".home-news-date"),
        actionColor: color(".home-news-action"),
        featureTitleSize: size(".home-feature-title"),
        featureSummarySize: size(".home-feature-summary"),
        featureTitleWeight: weight(".home-feature-title"),
        featureSummaryWeight: weight(".home-feature-summary"),
        featureTitleTone: tone(".home-feature-title"),
        featureSummaryTone: tone(".home-feature-summary"),
        resourceIndexSize: size(".home-resource-index-title")
      };
    });

    expect(hierarchy.sectionTitleSize).toBeGreaterThan(hierarchy.sectionActionSize);
    expect(hierarchy.sectionTitleSize).toBeGreaterThan(hierarchy.newsTitleSize);
    expect(hierarchy.sectionTitleWeight).toBeGreaterThan(hierarchy.sectionActionWeight);
    expect(hierarchy.newsTitleSize).toBeGreaterThan(hierarchy.newsSummarySize);
    expect(hierarchy.newsTitleSize).toBeGreaterThan(hierarchy.featureTitleSize);
    expect(hierarchy.newsSummarySize).toBeGreaterThan(hierarchy.newsDateSize);
    expect(hierarchy.newsTitleWeight).toBeGreaterThan(hierarchy.newsSummaryWeight);
    expect(hierarchy.newsActionWeight).toBeGreaterThan(hierarchy.newsSummaryWeight);
    expect(hierarchy.titleTone).toBeLessThan(hierarchy.summaryTone);
    expect(hierarchy.summaryTone).toBeLessThan(hierarchy.dateTone);
    expect(hierarchy.actionColor[2]).toBeGreaterThan(hierarchy.actionColor[0]);
    expect(hierarchy.featureTitleSize).toBeGreaterThan(hierarchy.featureSummarySize);
    expect(hierarchy.featureTitleWeight).toBeGreaterThan(hierarchy.featureSummaryWeight);
    expect(hierarchy.featureTitleTone).toBeLessThan(hierarchy.featureSummaryTone);
    expect(hierarchy.resourceIndexSize).toBeGreaterThanOrEqual(hierarchy.featureSummarySize);
    await expectNoHorizontalOverflow(page);
  }
});

test("知识图谱 320/390px 实体名称承担收缩且计数固定不溢出", async ({ page }) => {
  await installPublicFixtures(page);

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/graph?subject=哲学");
    const row = page.locator(".graph-types label", { hasText: "研究方向" });
    await expect(row).toBeVisible();
    const geometry = await row.evaluate((label) => {
      const name = label.querySelector<HTMLElement>(".graph-type-label")!;
      const count = label.querySelector<HTMLElement>(".graph-type-count")!;
      const labelBox = label.getBoundingClientRect();
      const nameBox = name.getBoundingClientRect();
      const countBox = count.getBoundingClientRect();
      return {
        labelRight: labelBox.right,
        nameRight: nameBox.right,
        countLeft: countBox.left,
        countRight: countBox.right,
        nameMinWidth: getComputedStyle(name).minWidth,
        nameFlexShrink: Number(getComputedStyle(name).flexShrink),
        countFlexShrink: Number(getComputedStyle(count).flexShrink),
        countWhiteSpace: getComputedStyle(count).whiteSpace
      };
    });
    expect(geometry.nameMinWidth).toBe("0px");
    expect(geometry.nameFlexShrink).toBeGreaterThan(0);
    expect(geometry.countFlexShrink).toBe(0);
    expect(geometry.countWhiteSpace).toBe("nowrap");
    expect(geometry.nameRight).toBeLessThanOrEqual(geometry.countLeft + 1);
    expect(geometry.countRight).toBeLessThanOrEqual(geometry.labelRight + 1);
    await expectNoHorizontalOverflow(page);
  }
});

test("四类公共筛选器在 320/390px 使用同一铺满式响应布局", async ({ page }) => {
  await installPublicFixtures(page);

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const route of ["/resources", "/events", "/frontier", "/experts"]) {
      await page.goto(route);
      const pageRoot = page.locator(".public-filter-page");
      await expect(pageRoot).toBeVisible();
      const groups = pageRoot.locator(".filter-line, .subject-tabs");
      expect(await groups.count(), `${route} 应提供公共筛选器`).toBeGreaterThan(0);

      for (let index = 0; index < await groups.count(); index += 1) {
        const layout = await groups.nth(index).evaluate((group) => {
          const groupBox = group.getBoundingClientRect();
          const buttons = [...group.querySelectorAll<HTMLElement>("button")].map((button) => button.getBoundingClientRect());
          const firstY = buttons[0]?.y ?? 0;
          const firstRow = buttons.filter((box) => Math.abs(box.y - firstY) <= 1);
          const last = firstRow.at(-1);
          const style = getComputedStyle(group);
          return {
            display: style.display,
            columnCount: style.gridTemplateColumns.split(" ").filter(Boolean).length,
            firstRowCount: firstRow.length,
            firstLeft: firstRow[0]?.left ?? 0,
            lastRight: last?.right ?? 0,
            groupLeft: groupBox.left,
            groupRight: groupBox.right,
            minButtonHeight: Math.min(...buttons.map((box) => box.height))
          };
        });
        expect(layout.display).toBe("grid");
        expect(layout.columnCount).toBeGreaterThanOrEqual(2);
        expect(layout.firstRowCount).toBeGreaterThanOrEqual(2);
        expect(Math.abs(layout.firstLeft - layout.groupLeft)).toBeLessThanOrEqual(1);
        expect(Math.abs(layout.lastRight - layout.groupRight)).toBeLessThanOrEqual(1);
        expect(layout.minButtonHeight).toBeGreaterThanOrEqual(41.5);
      }
      await expectNoHorizontalOverflow(page);
    }
  }
});
