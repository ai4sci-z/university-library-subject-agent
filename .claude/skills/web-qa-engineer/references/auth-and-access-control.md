# 权限、越权与会话测试

这一类缺陷用手工点击几乎测不出来（因为你只会用自己的账号点自己的数据），但后果最严重。自动化后成本极低：只要有两个账号，就能覆盖绝大部分。

## 目录

1. 权限矩阵法
2. IDOR（越权访问对象）
3. 前端隐藏 ≠ 后端防护
4. 会话与 Token
5. 越权的写入面
6. 多租户隔离

---

## 1. 权限矩阵法

构造矩阵：行是"角色"，列是"接口"，格子里是期望状态码。然后让测试自动遍历全部格子。

```python
ROLES = {"anon": None, "userA": TOKEN_A, "userB": TOKEN_B, "admin": TOKEN_ADMIN}

# (method, path 模板, 资源属主, {角色: 期望状态码})
MATRIX = [
    ("GET",    "/api/items/{a_item}",  {"anon": 401, "userA": 200, "userB": 404, "admin": 200}),
    ("PUT",    "/api/items/{a_item}",  {"anon": 401, "userA": 200, "userB": 404, "admin": 200}),
    ("DELETE", "/api/items/{a_item}",  {"anon": 401, "userA": 204, "userB": 404, "admin": 204}),
    ("GET",    "/api/admin/users",     {"anon": 401, "userA": 403, "userB": 403, "admin": 200}),
]

@pytest.mark.parametrize("method,path,expect", MATRIX)
@pytest.mark.parametrize("role", list(ROLES))
def test_access_matrix(client, method, path, expect, role, ids):
    r = client.request(method, path.format(**ids), headers=auth_header(ROLES[role]))
    assert r.status_code == expect[role], \
        f"{role} {method} {path} → {r.status_code}，期望 {expect[role]}"
```

矩阵的价值在于**遗漏会变得可见**：新增接口时必须往矩阵里加一行，否则一眼能看出没覆盖。这比"记得给每个接口加装饰器"可靠得多。

补充要点：
- 未登录一律 `401`，登录但无权一律 `403`，越权访问他人资源用 `404`（隐藏存在性）或 `403`，但全站必须一致。
- 管理员能访问不等于管理员能任意修改——高危操作（改角色、改余额、删账号）需要单独审计与二次确认。

## 2. IDOR（越权访问对象）

最常被忽略的一类。凡是 URL、请求体、查询参数里出现资源 ID 的地方，都要用**别人的 ID** 试一次。

系统化做法：
1. 用账号 A 走一遍完整业务流程，抓取所有请求，提取出现的所有 ID（路径参数、body 字段、query 参数）。
2. 用账号 B 的 token 重放这些请求。
3. 任何返回 2xx 的都是缺陷，定 P0。

容易漏掉的位置：
- 嵌套路由的父级 ID 没校验：`/api/projects/{other_project}/tasks/{my_task}` — 只校验了 task 属主。
- 请求体里的 ID：`POST /api/comments {"post_id": <他人的>}`。
- 批量接口：`POST /api/items/batch-delete {"ids": [1,2,3]}` — 逐个校验了还是只校验第一个？
- 导出/下载：`/api/export?order_id=` 与 `/files/{uuid}` — 静态文件路由常完全没有鉴权。
- 顺序自增 ID 让枚举变得容易；改用 UUID 降低危害，但**这不是修复**，鉴权才是修复。

## 3. 前端隐藏 ≠ 后端防护

对每一个"只对管理员显示"的按钮，做这个测试：用普通用户的 token 直接调它背后的接口。

```python
def test_hidden_admin_action_is_enforced_server_side(client, auth_user):
    r = client.post("/api/users/5/promote", json={"role": "admin"}, headers=auth_user)
    assert r.status_code == 403
    assert db_role(5) != "admin"      # 同时断言副作用没发生
```

注意第二条断言：有些实现返回 403 但操作已经执行了（校验放在写入之后）。只断言状态码不够。

另一变体：**接口信任请求体里的身份字段**。

```python
# 服务端从 body 取 user_id → 可以冒充任何人
client.post("/api/orders", json={"user_id": 999, "amount": 1}, headers=auth_a)
# 服务端从 body 取 price/role/is_admin → 可以任意改价/提权
client.post("/api/checkout", json={"price": 0.01}, headers=auth_a)
```

身份与价格必须来自会话与数据库，不能来自客户端。这类缺陷定 P0。

## 4. 会话与 Token

- **登出后 token 是否失效**：登出，然后用旧 token 调接口，应 401。纯 JWT 无状态实现通常做不到——需要黑名单或短过期 + refresh。
- **改密码后旧会话是否失效**：应失效，否则被盗号后无法自救。
- **过期时间是否生效**：把系统时间推到过期后（或签一个已过期 token）验证被拒。
- **签名是否被校验**：篡改 payload（改 `role`、改 `sub`）后请求应 401；`alg: none` 攻击应被拒。
- **cookie 属性**：`HttpOnly`、`Secure`、`SameSite=Lax/Strict`。可用 Playwright 直接断言：
  ```ts
  const c = (await context.cookies()).find(c => c.name === 'session')!
  expect(c.httpOnly && c.secure && c.sameSite !== 'None').toBe(true)
  ```
- **CSRF**：若用 cookie 鉴权，检查是否有 CSRF token 或 `SameSite` 防护；构造跨站表单提交验证被拒。纯 Bearer token（不放 cookie）不受 CSRF 影响。
- **登录限流**：连续错误密码 20 次是否被限制；无限制则定 P1（撞库风险）。
- **枚举泄露**：登录失败提示应统一（"账号或密码错误"），注册接口不应通过响应差异暴露某邮箱已注册。

## 5. 越权的写入面

读越权容易想到，写越权更严重但更易漏：

- 修改他人资源的**部分字段**：`PATCH` 接口是否白名单了可改字段？`PATCH /api/users/me {"role":"admin","balance":9999}` 是经典利用点。**修复方式是显式白名单，不是黑名单。**
- 状态机跃迁是否校验来源状态：能否把 `cancelled` 订单直接改成 `paid`？能否跳过审批直接置为 `approved`？
- 关联关系是否校验归属：把自己的 task 挂到别人的 project 下。
- 上传：文件类型/大小/路径是否校验？能否用 `../` 穿越？上传的文件能否被解析执行（`.html`/`.svg` 存在 XSS 风险）？

## 6. 多租户隔离

若系统有组织/团队概念，租户隔离是最高优先级的测试对象。**每个查询都必须带 tenant 条件**。

自动化思路：在测试库里为租户 A 和 B 各造一份完整数据，然后用 A 的身份遍历所有 GET 接口，断言返回结果中不出现任何属于 B 的 ID。这个测试能一次性覆盖所有"忘加 `where tenant_id=`"的位置。

```python
def test_tenant_isolation(client, auth_a, b_ids):
    for path in ALL_LIST_ENDPOINTS:
        body = client.get(path, headers=auth_a).text
        for bid in b_ids:
            assert str(bid) not in body, f"{path} 泄露了租户 B 的数据 {bid}"
```

更强的保障是在数据库层面加行级安全（Postgres RLS）或在 ORM 层强制注入租户条件，让"忘记加条件"从可能变成不可能。测试用于验证这层保障真的生效。
