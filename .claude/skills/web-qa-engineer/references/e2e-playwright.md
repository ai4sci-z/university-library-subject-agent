# Playwright E2E：搭建、稳定性、CI

目标不是写一堆用例，而是**用最少的维护成本获得可信信号**。不稳定的测试比没有测试更糟——它会训练团队忽略失败。

## 目录

1. 安装与最小配置
2. 登录态复用
3. 选择器策略
4. 等待与断言（消除 flake）
5. 数据隔离
6. 点击审计脚本的使用与调参
7. 关键流程用例结构
8. CI 集成

---

## 1. 安装与最小配置

```bash
npm i -D @playwright/test
npx playwright install chromium
```

`playwright.config.ts`：

```ts
import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './qa/tests',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [['html', { outputFolder: 'qa/playwright-report' }], ['list']],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:3000',
    trace: 'on-first-retry',      // 失败时留下可回放的 trace，定位效率最高的开关
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:3000',
    reuseExistingServer: !process.env.CI,
  },
})
```

`trace: 'on-first-retry'` 是投入产出比最高的一项：失败时能逐帧回看 DOM、网络、console，不需要靠猜。

## 2. 登录态复用

每个用例都走一遍登录 UI 会让套件慢十倍且脆弱。登录一次、存盘、复用：

```ts
// qa/tests/auth.setup.ts
import { test as setup } from '@playwright/test'

const roles = [
  { name: 'userA', email: 'a@test.local', pw: 'Test1234!' },
  { name: 'userB', email: 'b@test.local', pw: 'Test1234!' },
  { name: 'admin', email: 'admin@test.local', pw: 'Test1234!' },
]

for (const r of roles) {
  setup(`login ${r.name}`, async ({ page }) => {
    await page.goto('/login')
    await page.getByLabel('邮箱').fill(r.email)
    await page.getByLabel('密码').fill(r.pw)
    await page.getByRole('button', { name: '登录' }).click()
    await page.waitForURL('**/dashboard')
    await page.context().storageState({ path: `qa/.auth/${r.name}.json` })
  })
}
```

在 config 里用 `dependencies: ['setup']` 让它先跑；用例里 `test.use({ storageState: 'qa/.auth/userA.json' })`。

若鉴权用的是 httpOnly cookie，`storageState` 同样能存；若用 localStorage 里的 JWT 也能存。若 token 有效期极短，改为在 setup 里直接调登录 API 拿 token 再注入。

## 3. 选择器策略

优先级从高到低。越靠上越不容易因为改样式/改文案而断裂：

1. `page.getByTestId('submit-order')` — 需要项目约定 `data-testid`，最稳定。
2. `page.getByRole('button', { name: '提交订单' })` — 语义化，同时顺带验证无障碍属性。
3. `page.getByLabel('邮箱')` / `getByPlaceholder` — 表单首选。
4. `page.getByText('提交订单', { exact: true })` — 可用但文案一改就断。
5. CSS/XPath 路径 — 仅在审计脚本自动生成时使用，人工写的路径选择器不要进代码库。

绝对避免：`nth-child` 链、随机生成的 class（`css-1x2y3z`）、依赖 DOM 层级深度的 XPath。

## 4. 等待与断言（消除 flake）

flake 的根源几乎都是"用固定 sleep 代替条件等待"。

```ts
// ❌ 不要
await page.waitForTimeout(2000)

// ✅ 等状态，不等时间
await expect(page.getByRole('alert')).toContainText('保存成功')
await expect(page.getByTestId('row')).toHaveCount(3)
await page.waitForResponse(r => r.url().includes('/api/orders') && r.status() === 200)
await expect(page.getByRole('button', { name: '提交' })).toBeEnabled()
```

Playwright 的 `expect` 自带自动重试轮询，写成断言就自动获得等待语义。

其他反 flake 手段：
- 断言"最终状态"而非中间态；loading 出现与否不要作为断言目标。
- 有动画时用 `expect(...).toBeStable()` 思路：断言元素位置不再变化，或在测试环境关闭 CSS 动画（注入 `* { transition: none !important; animation: none !important }`）。
- 时间相关逻辑用 `page.clock` 固定时间，不要依赖真实时钟。
- 每个用例自带数据，不依赖其他用例留下的状态。

## 5. 数据隔离

并行执行时最容易互相踩踏。三种可选策略，按项目规模选：

- **每用例唯一数据**：所有创建的实体名字带 `crypto.randomUUID()` 前缀。改动最小，推荐默认采用。
- **每 worker 独立库**：`process.env.TEST_WORKER_INDEX` 决定连哪个 schema/database。适合写操作密集的套件。
- **事务回滚**：每个用例包在事务里最后 rollback。只适用于测试进程与应用共享数据库连接的场景，E2E 一般做不到。

无论哪种，都必须在 `afterEach`/`afterAll` 清理，或者接受"测试库可随时重建"的前提。

## 6. 点击审计脚本的使用与调参

`scripts/audit_clickables.mjs` 是本 skill 的主力工具。用法：

```bash
node scripts/audit_clickables.mjs \
  --base-url http://localhost:3000 \
  --routes qa/routes.json \          # 或 --route /dashboard --route /orders
  --storage-state qa/.auth/userA.json \
  --settle 1500 \                    # 点击后观察窗口 ms，慢应用调大
  --max-per-route 80 \               # 单页元素上限，防止无限列表拖死
  --skip-text '退出|注销|logout|支付|付款|删除账户' \
  --headed \                         # 需要肉眼观察时
  -o qa/click-audit
```

工作原理与注意点：

- **每个元素独立重载页面**：避免前一次点击改变了 DOM 导致后续选择器失效。这让脚本慢但可信。页面多时用 `--max-per-route` 控制规模。
- **选择器由页面内生成的 CSS path**：不依赖人工约定，但若元素带 `data-testid`/`id` 会优先使用。
- **观察四个信号**：MutationObserver 计数、网络请求、URL 变化、console/pageerror。四者全无 → `SUSPECT_DEAD`。
- **破坏性操作**：默认跳过匹配 `--skip-text` 的元素。**删除类操作建议在专用测试库里放开测试**，因为"删除按钮没接线"和"删除删错了行"都是高频缺陷。
- **假阳性来源**：`disabled`/`aria-disabled`/`aria-current` 元素脚本会自动标为 `SKIPPED_DISABLED`；纯展开动画（仅 CSS class 变化）会被 MutationObserver 捕获所以不会误报。
- 输出 `report.json` 供程序消费，`report.md` 供人读，`screenshots/` 存每个可疑元素点击前后的截图。

## 7. 关键流程用例结构

审计脚本负责广度，关键业务流程需要手写深度用例。选流程的标准：**失败会导致钱或数据出问题的路径**。

```ts
test('下单后订单落库且库存扣减一次', async ({ page, request }) => {
  const sku = await seedProduct({ stock: 1 })

  await page.goto(`/product/${sku.id}`)
  await page.getByRole('button', { name: '立即购买' }).click()
  await expect(page.getByRole('heading', { name: '订单确认' })).toBeVisible()
  await page.getByRole('button', { name: '提交订单' }).click()

  // 断言 UI
  await expect(page.getByText(/下单成功/)).toBeVisible()

  // 断言持久层——UI 成功不代表数据对，这一步是最常被省略也最重要的
  const orders = await db.query('select * from orders where sku_id=$1', [sku.id])
  expect(orders).toHaveLength(1)
  const p = await db.query('select stock from products where id=$1', [sku.id])
  expect(p[0].stock).toBe(0)
})
```

每个关键流程都要有"UI 断言 + 持久层断言"两段。只断言 UI 的测试放不住"提交后数据没存进去"这类缺陷，而这正是用户描述的典型症状。

## 8. CI 集成

```yaml
- run: npx playwright install --with-deps chromium
- run: npx playwright test
- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: playwright-report
    path: qa/playwright-report
```

门禁建议：关键流程用例失败即阻断合并；点击审计的 `SUSPECT_DEAD` 数量设阈值，只允许下降不允许上升（存一份基线 JSON 做 diff），这样既能挡新缺陷，又不会因为历史遗留问题让 CI 长期红着。
