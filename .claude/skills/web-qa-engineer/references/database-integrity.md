# 数据库完整性

"数据库管理不扎实"通常不是一个 bug，而是一类结构性缺陷：**约束缺失，导致应用层任何疏漏都会直接变成永久性脏数据**。约束是最后一道防线，也是成本最低的一道。

## 目录

1. Schema 审计项
2. 数据审计项
3. 事务与原子性
4. 并发与丢失更新
5. 软删除
6. 类型与精度
7. 迁移
8. 性能相关缺陷

---

## 1. Schema 审计项

`scripts/db_integrity_check.py` 自动检查以下项，逐条说明为什么重要：

**无主键的表** — 无法稳定定位行，无法安全删除重复数据，逻辑复制会失败。修：加代理主键。

**`*_id` 列缺外键约束** — 最高频问题。应用删除父行时子行成为孤儿，之后所有 JOIN 都会静默丢数据。修：`ALTER TABLE child ADD CONSTRAINT fk FOREIGN KEY (parent_id) REFERENCES parent(id) ON DELETE ...`。加之前先清理已有孤儿行。

**外键未声明 `ON DELETE` 行为** — 默认 `NO ACTION`，删父行时报错，应用层通常只捕获异常并提示"删除失败"，用户困惑。显式选择：`CASCADE`（子数据无独立意义，如订单明细）、`RESTRICT`（有意阻止，需给用户明确提示）、`SET NULL`（可选关联）。

**外键列缺索引** — Postgres 不自动为外键建索引。后果是级联删除与关联查询全表扫描，数据量上来后接口超时。这是"功能对但很慢"类问题的头号原因。

**疑似唯一字段缺唯一约束** — `email`、`username`、`slug`、`order_no`、`(user_id, product_id)` 之类。仅靠应用层 "先查后插" 在并发下必然产生重复。修：唯一索引（含必要的部分索引，如 `WHERE deleted_at IS NULL`）。

**缺 `NOT NULL`** — 业务上必填的字段允许 NULL，导致下游到处 `if x is None`，聚合结果错误（`COUNT(col)` 会跳过 NULL）。

**缺 `CHECK` 约束** — 金额/数量/库存应有 `CHECK (amount >= 0)`；状态字段应有枚举约束或引用字典表。没有约束时，任何一处代码错误都能写入负库存。

## 2. 数据审计项

对现有数据跑一遍，判断历史损坏程度：

```sql
-- 孤儿行
SELECT count(*) FROM orders o LEFT JOIN users u ON o.user_id = u.id WHERE u.id IS NULL;

-- 自然键重复
SELECT email, count(*) FROM users GROUP BY email HAVING count(*) > 1;

-- 非法值
SELECT count(*) FROM products WHERE stock < 0;
SELECT count(*) FROM orders WHERE status NOT IN ('draft','paid','shipped','done','cancelled');

-- 状态与关联不一致（业务规则）
SELECT count(*) FROM orders WHERE status = 'paid'
  AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = orders.id AND p.status='success');

-- 金额守恒
SELECT o.id FROM orders o
  JOIN (SELECT order_id, sum(price*qty) s FROM order_items GROUP BY order_id) t ON t.order_id=o.id
 WHERE abs(o.total - t.s) > 0.001;
```

最后两类是**业务不变量（invariant）**检查，必须结合项目语义手写。它们是发现"数据库管理不扎实"的最有力证据——把它们固化成定时任务或测试，任何破坏不变量的代码改动都会立刻暴露。

## 3. 事务与原子性

判据：**任何需要写多张表才能保持一致的操作，必须在同一事务内。**

常见错误：

```python
# ❌ 中间失败会留下没有明细的订单
order = Order.create(...)          # 已提交
for item in cart: OrderItem.create(order_id=order.id, ...)   # 第二条抛异常
inventory.decrease(...)            # 从未执行
```

测试方法（故障注入）：mock 掉第二步让它抛异常，然后断言第一步的数据也不存在。

```python
def test_order_creation_is_atomic(db, monkeypatch):
    monkeypatch.setattr(inventory, "decrease", lambda *a, **k: (_ for _ in ()).throw(RuntimeError()))
    with pytest.raises(RuntimeError):
        create_order(user_id=1, items=[...])
    assert db.query("select count(*) from orders where user_id=1")[0] == 0
    assert db.query("select count(*) from order_items")[0] == 0
```

另外要检查：
- ORM 的自动提交是否被无意打开（Django `ATOMIC_REQUESTS`、SQLAlchemy `autocommit`）。
- 事务里是否有外部 IO（发邮件、调第三方支付）。有的话事务会被长时间占用，且外部调用无法回滚——正确做法是先提交本地事务，再通过消息/任务表异步触发外部动作。
- 隔离级别是否与代码假设一致。MySQL 默认 `REPEATABLE READ`、Postgres 默认 `READ COMMITTED`，同一段代码在两者上行为不同。

## 4. 并发与丢失更新

经典错误模式：

```python
# ❌ 读-改-写，两个请求并发时其中一次更新丢失
p = db.get(Product, id)
p.stock = p.stock - 1
db.commit()
```

三种正确写法：

```sql
-- 1. 原子更新 + 检查影响行数（最简单，推荐）
UPDATE products SET stock = stock - 1 WHERE id = ? AND stock >= 1;
-- rowcount == 0 → 库存不足，返回 409

-- 2. 悲观锁
SELECT stock FROM products WHERE id = ? FOR UPDATE;

-- 3. 乐观锁（版本号）
UPDATE products SET stock = stock-1, version = version+1 WHERE id = ? AND version = ?;
```

测试写法见 `api-contract-testing.md` 第 5 节的并发用例。要测的不只是库存：计数器、余额、唯一编号生成（`max(id)+1` 在并发下必冲突，应用序列/UUID）、状态机跃迁（同一订单被并发支付两次）。

## 5. 软删除

软删除是脏数据的高发区，逐项检查：

- 所有查询是否都过滤了 `deleted_at IS NULL`？漏一处就会展示已删数据。检查手段：全库搜索该表名的查询，或用 ORM 的全局过滤器/默认 scope 统一处理。
- 唯一约束是否考虑了软删除？删掉 `a@b.com` 后能否重新注册同邮箱？需要部分唯一索引 `UNIQUE (email) WHERE deleted_at IS NULL`（Postgres）或用 `deleted_at` 参与联合唯一键。
- 父行软删除后，子行是否仍被视为有效？级联行为需要显式定义。
- 统计/聚合是否排除了软删除行？报表数字对不上通常来自这里。

## 6. 类型与精度

- **金额用浮点数** — `float`/`double` 存钱必然产生 0.01 误差并在累加后暴露。修：`NUMERIC(19,4)` 或整数分。这是 P0 级问题。
- **时间戳不带时区** — `timestamp` 而非 `timestamptz`，且应用层混用本地时间与 UTC。症状是跨时区用户看到错误时间、按天聚合的边界错误。约定：数据库存 UTC + `timestamptz`，只在展示层转换。
- **字符集** — MySQL 用 `utf8` 而非 `utf8mb4`，emoji 和部分汉字写入报错或被截断。
- **枚举用字符串且无约束** — 拼写错误静默写入，之后分支判断全部落到 else。
- **`varchar` 长度与前端校验不一致** — 超长时数据库报错变成 500。

## 7. 迁移

- 迁移必须可在空库从头执行成功（CI 里跑一遍 `migrate` on 空库）。
- 每个迁移应有 `down`/回滚路径，且回滚后再前滚仍能成功。
- 破坏性迁移（删列、改类型、加 `NOT NULL`）在有数据的表上会失败或锁表。加 `NOT NULL` 的正确顺序是：加可空列 → 回填 → 加约束。
- 检查是否有"只在某人机器上手工执行过"的 SQL 没进迁移文件——判断方法是对比线上/开发库 schema 与迁移生成的 schema（Django `makemigrations --check`、Alembic `--autogenerate` 后应无 diff）。这是"数据库管理不扎实"最典型的表现。
- 迁移与代码部署顺序：新代码依赖新列时，必须先迁移再发代码；删列则相反。

## 8. 性能相关缺陷

功能"正常"但会在数据量上来后变成故障，属于必须报告的缺陷：

- **N+1 查询** — 列表页每行都发一次查询。检测：在测试里统计一次请求的 SQL 条数并设上限（Django `assertNumQueries`、SQLAlchemy 事件钩子计数）。
- **无索引的高频过滤/排序列** — 用 `EXPLAIN (ANALYZE)` 看是否 Seq Scan；`pg_stat_statements` 找最耗时语句。
- **无上限的查询** — 列表接口不强制 `limit`，数据涨到十万行时超时。
- **在 SQL 里做不必要的 `SELECT *`** — 拉大字段（长文本、blob）拖慢一切。

给每类都留一个断言型测试（查询条数上限、响应时间上限），比事后优化便宜得多。
