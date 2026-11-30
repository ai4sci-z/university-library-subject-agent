# 死按钮与无效交互：模式清单

"点不动"是最常见的用户报告，但根因分布很广。这份清单按**发生频率**排序，用于静态审计和根因定位。

## 目录

1. 完全未接线
2. handler 存在但静默失败
3. 事件被拦截
4. 状态机卡死
5. 表单特有问题
6. 异步与竞态
7. 条件渲染与权限
8. 静态扫描的正则模式

---

## 1. 完全未接线（No handler）

最直接的一类。UI 先做好、逻辑后补，然后忘了。

```jsx
// ❌ 纯装饰
<button className="btn-primary">保存</button>

// ❌ 占位符
<button onClick={() => {}}>导出</button>
<button onClick={() => console.log('todo')}>导出</button>
<a href="#">删除</a>
<a href="javascript:void(0)">删除</a>

// ❌ 拼写不匹配：定义了 handleSubmitForm，用的是 handleSubmit
<button onClick={handleSubmit}>提交</button>
```

Vue 对应形式：`<button>保存</button>` 缺 `@click`；`@click=""`；`@click="() => {}"`。

**根因**：缺少"UI 必须与 handler 同时提交"的约束。修复后建议加 lint 规则（见文末）。

## 2. handler 存在但静默失败

比第 1 类更难发现——静态扫描看得到 handler，所以不会报警，但运行时什么也不发生。

```jsx
// ❌ 异常被 catch 吞掉，用户看不到任何反馈
onClick={async () => {
  try { await api.save(data) } catch (e) { /* 空 */ }
}}

// ❌ 提前 return，条件永远为 false
onClick={() => { if (!isReady) return; save() }}   // isReady 从未被置 true

// ❌ 依赖未初始化的值
onClick={() => save(selectedId)}   // selectedId 一直是 undefined，后端 404 但前端不提示

// ❌ 闭包捕获了旧值（stale closure）
useEffect(() => { setHandler(() => () => save(count)) }, [])  // count 永远是初始值
```

**检测**：只有运行时审计能发现——点击后有网络请求但返回 4xx/5xx，或有 console error，或完全无效应。`audit_clickables.mjs` 会同时记录这三类信号。

## 3. 事件被拦截

元素其实是活的，但点击没落到它身上。

- 透明遮罩层覆盖：`position: fixed` 的元素 `z-index` 更高但视觉透明。
- `pointer-events: none` 从父元素继承下来。
- 父元素 `onClick` 调了 `stopPropagation`，或反过来子元素冒泡触发了父级导航导致自身逻辑被打断。
- 元素在视口外或被 `overflow: hidden` 裁掉，Playwright 会报 element not visible，真人则是"点不到"。
- 自定义组件把 `onClick` 当普通 prop 接收却没往下透传到 DOM 元素。

```jsx
// ❌ Button 组件没把 onClick 传给 <button>
function Button({ label, ...rest }) { return <button>{label}</button> }
```

**检测**：Playwright 的 `elementHandle.click()` 失败信息、以及 `page.evaluate(() => document.elementFromPoint(x, y))` 检查该坐标实际命中的元素。

## 4. 状态机卡死

按钮第一次能点，之后永久失效。

```jsx
// ❌ 出错时没有复位 loading
const submit = async () => {
  setLoading(true)
  await api.save()        // 抛异常 → 下一行不执行
  setLoading(false)
}
// 之后 <button disabled={loading}> 永久 disabled
```

正确写法用 `finally`。同类问题：`isSubmitting`、`pending`、模态框 `open` 状态未复位导致后续点击被隐形的遮罩吃掉。

**检测**：审计脚本对同一元素连续点击两次，比较两次的效应差异。

## 5. 表单特有问题

```jsx
// ❌ 缺 preventDefault，页面刷新，看起来像"点了没反应"
<form onSubmit={(e) => save()}>

// ❌ 按钮在 form 内但没写 type，默认 type="submit" 触发了表单提交
<form><button onClick={openDialog}>选择文件</button></form>

// ❌ 原生校验拦住了提交但没有可见提示（自定义样式覆盖了 :invalid 提示）
<input required pattern="..." />
```

这一类**必须整项目搜索**：一个项目里的 form 通常是复制粘贴的，错一个就错一片。

## 6. 异步与竞态

- 请求发出但没有 loading 反馈，用户重复点击 → 重复下单/重复插入。后端缺幂等键时直接产生脏数据。
- 快速切换筛选条件，后到的旧响应覆盖新结果（需要请求取消或序号校验）。
- `useEffect` 依赖数组漏项，导致点击后状态更新了但视图没重渲染。

**检测**：在审计脚本里对提交类按钮做双击测试，统计发出的请求数与数据库新增行数。

## 7. 条件渲染与权限

按钮渲染出来了但逻辑上不该可用，或反之：

- 权限判断只在渲染层（`{isAdmin && <button/>}`），接口无校验 → 见 `auth-and-access-control.md`。
- feature flag 默认关闭，handler 里直接 return。
- 空数据时按钮仍可点，进入后崩在 `undefined.map`。

## 8. 静态扫描的正则模式

`scripts/scan_interactive.py` 使用的核心判据，改脚本时参考：

| 判据 | 模式 | 置信度 |
|---|---|---|
| JSX button 无 handler | `<button` 标签内无 `onClick`/`onMouseDown`/`type="submit"` | 中 |
| 空 handler | `onClick={\s*\(\s*\)\s*=>\s*\{?\s*\}?\s*}` | 高 |
| 占位 href | `href=["'](#|javascript:void\(0\))["']` | 高 |
| TODO handler | handler 体内含 `TODO`/`FIXME`/`未实现`/`暂未` | 高 |
| Vue 无 click | `<button` 无 `@click`/`v-on:click`/`type="submit"` | 中 |
| handler 未定义 | 引用的标识符在同文件与 import 中都找不到 | 中 |
| 空 catch | `catch\s*\([^)]*\)\s*\{\s*\}` | 高（静默失败） |
| loading 无 finally | 函数体内有 `setLoading(true)` 但无 `finally` | 中 |

置信度"中"的必须由运行时审计确认，直接进报告会产生大量假阳性。

## 防回归：加约束而不是加人力

修完之后建立机制，否则同类缺陷会持续产生：

- ESLint：`jsx-a11y/no-static-element-interactions`、`jsx-a11y/anchor-is-valid`（禁掉 `href="#"`）、`no-empty`（禁空 catch）。
- 自定义 lint 规则：form 内的 `<button>` 必须显式写 `type`。
- 约定所有交互元素带 `data-testid`，让审计脚本能稳定定位并统计覆盖率。
- 把 `audit_clickables.mjs` 接入 CI，新增 `SUSPECT_DEAD` 即失败。
