---
name: mobile-ux-fixer
description: "移动端 Web 适配审计与修复：10 个阶段 40+ 项检查，覆盖视口/布局、滚动与视差、动效、图片、触控与表单、排版可读性、Core Web Vitals、SEO/PWA、移动端可访问性、深色模式。用真浏览器（本项目已装的 Playwright）在窄视口逐页取证。当用户说“手机上错位/看着不对”“移动端适配”“窄屏审计”“横向滚动条”“键盘挡住输入框”“按钮太小点不准”“iOS 上放大了”“上线前查一遍手机端”，或英文 'fix mobile'、'mobile audit'、'check mobile'、'looks broken on phone'、'scroll jump'、'core web vitals mobile' 时使用。"
license: MIT
compatibility: "本项目内使用：Phase 0 直接用仓库自带的 @playwright/test（frontend/playwright.config.ts），不需要也不要安装任何 MCP server。Phases 1-10 为纯代码检查，任何环境可跑。"
metadata:
  author: MediaWave
  upstream: https://github.com/mediawave-dev/mobile-ux-fixer
  version: 2.0.0-local.1
  local-changes: "改写 Phase 0 为本仓库 Playwright 套件用法；删除自动安装 MCP server 的指令；补 project-adapter 章节"
---

# Mobile UX Fixer v2.0

> Systematic mobile audit, visual inspection, and auto-fix skill.
> 40+ checks across 10 phases. Every check comes from real production bugs.

---

## When to Use

- After deploying to production and testing on a real phone
- When user reports scroll jumps, layout shifts, or broken visuals on mobile
- Before launch as a pre-flight mobile checklist
- When parallax or animations look wrong on mobile devices
- When Core Web Vitals scores are poor on mobile
- When accessibility issues are reported on mobile

---

## Instructions

### Phase 0: Visual Inspection（本仓库版：用自带的 Playwright，不装 MCP）

> **先在窄视口用真浏览器"看见"页面，再跑代码级检查。**

#### 本项目环境（project adapter）

- 技术栈：React 19 + Vite 7 + TypeScript + Tailwind 3.4 + Radix UI（dialog/dropdown/tabs）+ 大量原生 CSS（`frontend/src/styles/`）。
- 测试：仓库已装 `@playwright/test`，配置在 `frontend/playwright.config.ts`（`testDir: ./e2e`，`baseURL: http://127.0.0.1:5173`，`locale: zh-CN`，桌面默认视口 1280x800）。
- **不要**执行 `claude mcp add`、不要改 `.mcp.json` / `~/.claude.json` / `settings.json`。需要浏览器时，写 Playwright 用例或用已连接的浏览器工具。
- 临时诊断用例写成 `frontend/e2e/tmp-<名字>.spec.ts`（不要以下划线开头，那是 `testIgnore` 的模式），跑完删除。正式回归用例才留在 `e2e/`。
- 需要登录的路由：`user/User12345!`、`expert/Expert123!`、`admin/Admin123!`（登录页需先勾选协议）。

#### Visual Audit Steps

1. 在临时 spec 里用 `test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 })` 打开目标路由（`page.goto('/...')` 走 baseURL）。
2. 逐屏截图：`await page.screenshot({ path: 'test-results/mobile/<route>-<n>.png', fullPage: false })`，配合 `page.mouse.wheel(0, viewportHeight)` 向下滚动重复采集；必要时 `fullPage: true` 取整页。
3. **横向溢出检测**（`page.evaluate`）：
   ```javascript
   const docW = document.documentElement.clientWidth;
   const bad = [];
   document.querySelectorAll('*').forEach(el => {
     const r = el.getBoundingClientRect();
     if (r.width > docW + 1 || r.right > docW + 1 || r.left < -1) {
       bad.push({ tag: el.tagName, cls: String(el.className).slice(0, 80),
                  w: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right) });
     }
   });
   // 只保留"最外层"元素，避免父子重复上报
   bad.filter(x => x.w > docW * 0.5 || x.right > docW + 8);
   ```
   注意：用 `getBoundingClientRect()` 而不是只看 `scrollWidth`，才能抓到被负 margin / 绝对定位推到右侧的元素；同时对 `document.scrollingElement.scrollWidth > clientWidth` 做一次整页断言。
4. **多视口**：320（WCAG 1.4.10 下限）、360、390、412、768 各测一遍。
5. **横屏**：`{ width: 844, height: 390 }`，重点看固定顶栏/底栏是否吃掉过多高度。
6. **触控目标测量**：遍历 `a, button, [role="button"], input, select, textarea, [tabindex]`，记录 `getBoundingClientRect()` 小于 44x44 的元素及其相邻间距。
7. 把每轮结果落到 `test-results/` 下的 JSON，便于修复后做前后对比。

#### What to Look For

- Elements overflowing the viewport
- Text too small to read
- Buttons/links too close together
- Images cropped awkwardly
- Navigation not accessible
- Animations that look broken (compare before/after screenshots)
- Layout shifts (compare sequential screenshots)

---

### Phases 1-10: Code-Level Checks

**For each check below, consult `references/phase-checks.md` for detailed detect patterns and fix code.**

#### Phase 1: Viewport and Layout Stability

| Check | What It Catches |
|-------|----------------|
| 1.1 Address bar scroll jump | JS using `window.innerHeight` during scroll |
| 1.2 dvh vs svh | `100dvh` shifting content when address bar toggles |
| 1.3 Safe areas | Fixed elements hidden behind notch/home indicator |
| 1.4 Body scroll lock (iOS) | Background scrolling through modals on iOS Safari |
| 1.5 Horizontal overflow | Elements wider than viewport |

#### Phase 2: Parallax and Scroll Effects

| Check | What It Catches |
|-------|----------------|
| 2.1 background-attachment: fixed | Broken on iOS Safari |
| 2.2 Ken Burns consistency | Inconsistent scale values across animation variants |
| 2.3 GSAP ScrollTrigger | Pin-spacer height mismatch with mobile address bar |
| 2.4 Framer Motion layout | Missing `layoutScroll` on scrollable containers |
| 2.5 Lenis/smooth scroll | `syncTouch: true` performance issues, wrong GSAP config |
| 2.6 Scroll-snap iOS | iOS caches snap points, fast flick skips items |

#### Phase 3: Animations and Motion

| Check | What It Catches |
|-------|----------------|
| 3.1 Layout-triggering animations | Animating width/height/top/left instead of transform |
| 3.2 will-change overuse | Too many compositor layers exhausting GPU memory |
| 3.3 Reduced motion | Missing `prefers-reduced-motion` (WCAG requirement) |
| 3.4 iOS backdrop-filter bug | White rendering when combining backdrop-filter + bg-color |
| 3.5 Page load flicker | Elements flash before JS initializes animations |
| 3.6 Scroll-driven fallback | `animation-timeline: scroll()` without @supports fallback |

#### Phase 4: Images and Media

| Check | What It Catches |
|-------|----------------|
| 4.1 Image cropping | `object-cover` without `object-position` |
| 4.2 Image loading | Hero with `loading="lazy"` or missing `fetchpriority="high"` |
| 4.3 Missing dimensions (CLS) | Images without width/height causing layout shift |
| 4.4 Modern formats | Using jpg/png instead of WebP/AVIF |
| 4.5 Art direction | Same image crop for desktop and mobile |

#### Phase 5: Touch, Forms, and Interaction

| Check | What It Catches |
|-------|----------------|
| 5.1 Touch target size | Targets under 44x44px (WCAG 2.5.8) |
| 5.2 iOS font zoom | Input font-size under 16px triggers auto-zoom |
| 5.3 Passive listeners | Non-passive touchstart/touchmove/wheel blocking scroll |
| 5.4 Inputmode | Missing `inputmode` showing wrong keyboard |
| 5.5 Virtual keyboard | Fixed bottom elements jumping when keyboard opens |
| 5.6 Overscroll behavior | Scroll chaining through modals, unwanted pull-to-refresh |

#### Phase 6: Typography and Readability

| Check | What It Catches |
|-------|----------------|
| 6.1 Min font sizes | Body text below 16px, any text below 12px |
| 6.2 Fluid typography | Fixed px heading sizes that don't scale |
| 6.3 Line height | Body text with line-height below 1.4 |
| 6.4 Line length | Text lines over 45 characters on mobile |

#### Phase 7: Core Web Vitals (Mobile)

| Check | What It Catches |
|-------|----------------|
| 7.1 LCP | Render-blocking resources, lazy hero images |
| 7.2 CLS from fonts | @font-face without font-display, font reflow |
| 7.3 INP/TBT | Long tasks blocking main thread over 50ms |
| 7.4 Third-party scripts | YouTube embeds, chat widgets blocking render |
| 7.5 Font loading | Using ttf/otf, too many font files, missing crossorigin |

#### Phase 8: SEO, Meta Tags, and PWA

| Check | What It Catches |
|-------|----------------|
| 8.1 Viewport meta | Missing or misconfigured viewport tag |
| 8.2 Theme-color | Missing theme-color meta tag |
| 8.3 Open Graph | Missing og:title, og:description, og:image |
| 8.4 PWA manifest | Missing or incomplete manifest.json |

#### Phase 9: Accessibility on Mobile

| Check | What It Catches |
|-------|----------------|
| 9.1 Hamburger menu a11y | Missing aria-expanded, aria-label, focus trap |
| 9.2 Focus management | Focus styles removed without :focus-visible replacement |
| 9.3 Skip to content | Missing skip navigation link |
| 9.4 ARIA on interactive | Clickable divs/spans without role, tabindex, keyboard |

#### Phase 10: RTL and Dark Mode

| Check | What It Catches |
|-------|----------------|
| 10.1 RTL logical properties | Physical CSS properties instead of logical (margin-left vs margin-inline-start) |
| 10.2 Dark mode | Missing prefers-color-scheme support |

---

## Quick Audit Checklist

Run all checks at once. Report: OK / ISSUE FOUND / SKIPPED.

```
Phase 0: Visual Inspection (Playwright MCP)
  0.1 Mobile screenshots (375px, 390px)     [ ]
  0.2 Scroll-through capture                [ ]
  0.3 Horizontal overflow check             [ ]
  0.4 Landscape test                        [ ]

Phase 1: Viewport and Layout
  1.1 Address bar scroll jump               [ ]
  1.2 dvh vs svh                            [ ]
  1.3 Safe areas                            [ ]
  1.4 Body scroll lock (modals)             [ ]
  1.5 Horizontal overflow                   [ ]

Phase 2: Parallax and Scroll
  2.1 background-attachment: fixed          [ ]
  2.2 Ken Burns consistency                 [ ]
  2.3 GSAP ScrollTrigger mobile             [ ]
  2.4 Framer Motion layout animations       [ ]
  2.5 Lenis/smooth scroll config            [ ]
  2.6 Scroll-snap iOS bugs                  [ ]

Phase 3: Animations and Motion
  3.1 Layout-triggering animations          [ ]
  3.2 will-change overuse                   [ ]
  3.3 Reduced motion                        [ ]
  3.4 iOS backdrop-filter bug               [ ]
  3.5 Page load animation flicker           [ ]
  3.6 Scroll-driven animations fallback     [ ]

Phase 4: Images and Media
  4.1 Image cropping / object-position      [ ]
  4.2 Image loading (lazy/priority)         [ ]
  4.3 Missing image dimensions (CLS)        [ ]
  4.4 Modern formats (WebP/AVIF)            [ ]
  4.5 Art direction (mobile crop)           [ ]

Phase 5: Touch, Forms, Interaction
  5.1 Touch target size (44x44px)           [ ]
  5.2 iOS font zoom (16px min)              [ ]
  5.3 Passive event listeners               [ ]
  5.4 Input type / inputmode                [ ]
  5.5 Virtual keyboard handling             [ ]
  5.6 Overscroll behavior                   [ ]

Phase 6: Typography
  6.1 Minimum font sizes                    [ ]
  6.2 Fluid typography (clamp)              [ ]
  6.3 Line height                           [ ]
  6.4 Line length                           [ ]

Phase 7: Core Web Vitals
  7.1 LCP (hero image, render-blocking)     [ ]
  7.2 CLS from fonts                        [ ]
  7.3 INP/TBT long tasks                    [ ]
  7.4 Third-party scripts                   [ ]
  7.5 Font loading strategy                 [ ]

Phase 8: SEO, Meta, PWA
  8.1 Viewport meta tag                     [ ]
  8.2 Theme-color meta                      [ ]
  8.3 Open Graph tags                       [ ]
  8.4 PWA manifest                          [ ]

Phase 9: Accessibility
  9.1 Hamburger menu a11y                   [ ]
  9.2 Focus management                      [ ]
  9.3 Skip to content                       [ ]
  9.4 ARIA on custom interactive elements   [ ]

Phase 10: RTL and Dark Mode
  10.1 RTL logical properties               [ ]
  10.2 Dark mode support                    [ ]
```

---

## Examples

### Example 1: Full mobile audit

User says: "run mobile audit on this site"

Actions:
1. Set up Playwright MCP if not present
2. Navigate to site, take screenshots at 375px and 390px viewports
3. Scroll through and check for horizontal overflow
4. Run all Phase 1-10 code checks using patterns from `references/phase-checks.md`
5. Report findings with file paths, line numbers, and severity

Result: Full audit report with OK / ISSUE FOUND for each check.

### Example 2: Fix specific issue

User says: "the page jumps when I scroll on mobile"

Actions:
1. Check 1.1 (address bar scroll jump) -- search for `window.innerHeight` in scroll handlers
2. Check 1.2 (dvh vs svh) -- search for `100dvh` or `100vh` in CSS
3. Check 2.3 (GSAP ScrollTrigger) -- search for ScrollTrigger pins
4. Apply fixes from `references/phase-checks.md`

Result: Identified cause and applied fix directly in codebase.

### Example 3: Pre-launch checklist

User says: "check mobile before we deploy"

Actions:
1. Run the Quick Audit Checklist above
2. Focus on critical items: LCP, CLS, touch targets, viewport meta
3. Flag any ISSUE FOUND items with severity (critical/warning/info)
4. Fix critical issues, report warnings for review

Result: Deploy-ready mobile audit with all critical issues resolved.

---

## Troubleshooting

### "It works on Chrome DevTools but not on real phone"
DevTools does NOT simulate: address bar show/hide, iOS Safari quirks, real touch timing, GPU memory limits. 本项目用 `devices['iPhone 15']` / `devices['Pixel 7']` 预设（`import { devices } from '@playwright/test'`）配合 `test.use()`，最终仍需真机复核 iOS Safari 的地址栏与 100vh 行为。

### "Parallax looks smooth on my phone but jumps on others"
Use `requestAnimationFrame` throttling and keep speed values under 0.1. Consider disabling parallax on low-end devices.

### "Everything shifts when the keyboard opens"
Use `visualViewport` API. See Check 5.5 in `references/phase-checks.md`.

### "GSAP ScrollTrigger pins jump on mobile"
Add `ScrollTrigger.normalizeScroll(true)` or disable pins on mobile with `matchMedia`. See Check 2.3.

### "Lenis smooth scroll feels laggy on phone"
Set `syncTouch: false` and adjust `touchMultiplier`. Use `autoRaf: false` with GSAP ticker. See Check 2.5.

### "Animations flash on page load"
Use the double-rAF technique or hide animated elements with CSS until JS is ready. See Check 3.5.

### "Site looks zoomed in after filling a form on iPhone"
Ensure all input font-sizes are >= 16px. Use `text-base md:text-sm` in Tailwind. See Check 5.2.

---

## Reference Files

Detailed detect patterns and fix code for all checks:
- `references/phase-checks.md` -- All detect patterns and fix code for Phases 1-10

Research backing each check:
- `references/mobile-ux-research-2024-2026.md` -- CSS, JS, iOS/Android, forms, typography, images, a11y
- `references/RESEARCH-playwright-mobile-testing.md` -- Playwright MCP setup, visual testing, performance
- `references/RESEARCH-mobile-animation-best-practices.md` -- GSAP, Framer Motion, Lenis, animation bugs
- `references/mobile-web-standards-research-2024-2026.md` -- SEO, PWA, fonts, dark mode, RTL
