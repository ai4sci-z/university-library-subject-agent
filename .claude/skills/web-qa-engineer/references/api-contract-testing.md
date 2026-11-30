# API 契约测试

前端能跑通只证明 happy path 通了。接口层的缺陷会在别人调用、参数异常、并发时爆发，而且往往直接导致脏数据。

## 目录

1. 每个接口的测试矩阵
2. 状态码正确性
3. 输入校验
4. 错误响应契约
5. 幂等与并发
6. 分页、排序、筛选
7. 实现骨架

---

## 1. 每个接口的测试矩阵

对每个 `(method, path)` 至少覆盖这些格子。写成参数化用例，不要一个个复制粘贴：

| 类别 | 用例 | 期望 |
|---|---|---|
| Happy path | 合法请求 | 2xx + 符合 schema 的 body |
| 缺参 | 逐个删除必填字段 | 400，指明哪个字段 |
| 类型错误 | 数字传字符串、字符串传对象、数组传标量 | 400，不是 500 |
| 边界 | 0、负数、极大值、空字符串、空数组 | 明确行为，不崩 |
| 超长 | 字符串 10KB、数组 10k 元素 | 400 或截断，不超时不 OOM |
| 特殊字符 | emoji、`'`、`<script>`、`\u0000`、多字节截断 | 正确存取，不注入 |
| 未认证 | 不带 token | 401 |
| 认证但无权 | 错误角色 | 403 |
| 越权 | 他人资源 ID | 404 或 403，绝不能 200 |
| 不存在 | 随机 UUID / 极大 ID | 404，不是 500 |
| 重复提交 | 同一请求发两次 | 幂等或明确 409 |
| 并发 | 同时发 N 个 | 无超卖、无重复行 |
| 方法错误 | GET 打 POST 接口 | 405 |

优先级：**越权、并发、类型错误导致 500** 这三类先做，它们的期望收益最高。

## 2. 状态码正确性

最常见的四个错误，逐个检查：

- **出错返回 200**：body 里塞 `{"success": false, "msg": "..."}`。前端于是必须解析 body 才知道成败，监控和重试逻辑全部失效。判定标准：语义失败必须用 4xx/5xx。
- **一律返回 500**：入参非法本该 400，异常没捕获直接冒到框架。既误导调用方，又会把校验问题掩盖成"服务器故障"。
- **权限问题返回 404 vs 403 混乱**：可以选择用 404 隐藏资源存在性（这是合理的安全策略），但必须**全站一致**，否则可通过状态码差异枚举资源。
- **创建成功返回 200 而非 201、删除返回 200 而非 204**：影响小，但反映契约不严谨，顺手记为 P3。

## 3. 输入校验

**核心判定：前端校验必须在后端有对应实现。** 逐个前端校验规则（必填、长度、格式、范围、枚举）去打接口验证。

高频缺陷：
- 邮箱格式只在前端校验，接口能存 `"abc"`。
- 金额/数量前端限制正数，接口接受负数 → 负数量下单变成退款。
- 枚举字段接口不校验，能写入任意字符串 → 之后所有分支判断失效。
- 前端 `maxLength=50`，数据库 `varchar(50)`，接口不校验 → 超长时报数据库错误 500 并泄露 SQL。
- 服务端信任前端传来的价格/角色/userId 字段（应当从会话或数据库取，而不是从请求体取）。最后这一项本质是安全缺陷，定 P0。

## 4. 错误响应契约

错误响应也是契约，需要断言：

```
{
  "error": { "code": "VALIDATION_FAILED", "message": "可展示给用户的文案",
             "details": [{"field": "email", "reason": "格式错误"}] }
}
```

要断言的点：
- 全站结构一致（否则前端无法统一处理，只能到处写 if）。
- **不泄露内部信息**：堆栈、SQL 语句、文件路径、依赖版本一律不得出现在响应里。生产环境下尤其要测。这类泄露定 P1。
- 有稳定的机器可读 `code`，前端不靠匹配中文文案来判断错误类型。
- 校验失败要指明字段，否则用户不知道改哪。

## 5. 幂等与并发

用户抱怨的"重复数据""数量不对"通常出在这里。

**重复提交**：同一请求连发两次，断言只产生一条记录。修复手段是幂等键（客户端生成 `Idempotency-Key`，服务端唯一索引）或业务唯一约束。仅靠前端 disable 按钮不算修复——刷新、双开页面、直接调接口都能绕过。

**并发竞态**：

```python
import asyncio, httpx

async def test_no_oversell():
    # 库存 1，同时 20 个请求下单，只能有 1 个成功
    async with httpx.AsyncClient(base_url=BASE) as c:
        rs = await asyncio.gather(*[
            c.post("/api/orders", json={"sku": SKU, "qty": 1}, headers=AUTH)
            for _ in range(20)
        ], return_exceptions=True)
    ok = [r for r in rs if getattr(r, "status_code", 0) < 300]
    assert len(ok) == 1, f"超卖：{len(ok)} 个请求成功"
    assert db_stock(SKU) == 0
```

典型根因是 `SELECT` 然后 `UPDATE` 之间没有加锁。正确做法：数据库层原子更新（`UPDATE ... SET stock = stock - 1 WHERE id=? AND stock >= 1` 并检查影响行数）、`SELECT FOR UPDATE`、或唯一约束兜底。**不要用应用层内存锁**，多进程/多实例下无效。

同类要测的场景：并发创建同名资源（应有唯一约束）、并发转账（金额守恒）、并发点赞计数（无丢失更新）。

## 6. 分页、排序、筛选

这三个参数几乎总有缺陷，且很容易自动化验证：

- `page`/`limit` 传 0、负数、超大值、非数字 → 应 400 或钳制，不能崩也不能一次返回全表（性能与内存风险）。
- 翻页结果不重不漏：翻完所有页收集 ID，断言集合大小等于 total 且无重复。**若排序字段不唯一（如 `created_at` 有并列），必然出现跨页重复/丢失**，需加次级排序键（通常是主键）。这是极常见但几乎从不被发现的缺陷。
- `sort` 参数是否被真的应用（传 `asc`/`desc` 结果应相反；传非法字段应 400 而不是拼进 SQL）。
- `sort` 字段直接拼 SQL → SQL 注入，定 P0。
- 筛选条件组合：多个条件应是 AND 语义且都生效；断言"加了条件后结果集是原结果集的子集"。
- `total` 与实际条数一致（分页 count 查询与数据查询的 where 条件经常不同步）。

## 7. 实现骨架

Python（pytest + httpx）示例，重点是参数化让矩阵覆盖成本降到最低：

```python
import pytest, httpx

BASE = "http://localhost:8000"

@pytest.fixture
def client(): return httpx.Client(base_url=BASE, timeout=10)

VALID = {"title": "t", "amount": 10, "status": "draft"}

@pytest.mark.parametrize("field", list(VALID))
def test_missing_required_field(client, field, auth):
    body = {k: v for k, v in VALID.items() if k != field}
    r = client.post("/api/items", json=body, headers=auth)
    assert r.status_code == 400, f"缺少 {field} 时未返回 400，实际 {r.status_code}"
    assert field in r.text

@pytest.mark.parametrize("bad", [
    {"amount": "abc"}, {"amount": -1}, {"amount": 10**18},
    {"title": "x" * 10_000}, {"status": "not_an_enum"},
    {"title": None}, {"title": {"$ne": None}},
])
def test_invalid_input_rejected(client, bad, auth):
    r = client.post("/api/items", json={**VALID, **bad}, headers=auth)
    assert 400 <= r.status_code < 500, f"非法输入未被拒绝：{bad} → {r.status_code}"
    assert "Traceback" not in r.text and "SELECT" not in r.text.upper()

def test_cross_tenant_access_denied(client, auth_a, auth_b):
    item = client.post("/api/items", json=VALID, headers=auth_a).json()
    for method in ("get", "put", "delete"):
        r = getattr(client, method)(f"/api/items/{item['id']}", headers=auth_b)
        assert r.status_code in (403, 404), f"用户 B 可以 {method} 用户 A 的资源"
```

若项目有 OpenAPI/Swagger 文档，用 `schemathesis` 自动按 schema 生成上述大部分用例，成本极低：

```bash
pip install schemathesis
schemathesis run http://localhost:8000/openapi.json --checks all -H "Authorization: Bearer $TOKEN"
```

它会自动发现"文档说 400 实际 500""响应不符合声明的 schema"这类问题。若项目没有 OpenAPI，补一份的收益通常大于手写用例。
