#!/usr/bin/env python3
"""db_integrity_check.py — 数据库 schema 与数据完整性审计（只读）。

只执行 SELECT 与元数据反射，不做任何写操作。但**仍建议在测试库副本上运行**，
因为大表上的 count(*) 会有性能开销。

依赖：pip install sqlalchemy 及对应驱动
      Postgres: psycopg2-binary   MySQL: pymysql   SQLite: 内置

用法：
    python3 db_integrity_check.py --url postgresql+psycopg2://u:p@localhost/app_test -o qa/db-audit.json
    python3 db_integrity_check.py --url sqlite:///app.db --no-data --print
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

MONEY_RE = re.compile(r"(amount|price|total|balance|fee|cost|salary|money|paid|refund|discount|金额|价格)", re.I)
COUNT_RE = re.compile(r"(stock|quantity|qty|count|num|inventory|库存|数量)", re.I)
UNIQUE_RE = re.compile(r"^(email|e_mail|username|user_name|login|phone|mobile|slug|code|sn|serial|order_no|order_number|uuid|token|isbn|barcode|身份证|手机号)$", re.I)
STATUS_RE = re.compile(r"^(status|state|type|kind|role|level|stage)$", re.I)
FILTER_RE = re.compile(r"^(created_at|updated_at|deleted_at|status|state|user_id|tenant_id|org_id|owner_id|is_deleted)$", re.I)

SEV = {"P0": 0, "P1": 1, "P2": 2, "P3": 3}


class Audit:
    def __init__(self):
        self.findings: list[dict] = []

    def add(self, severity, kind, obj, note, fix=None, evidence=None):
        self.findings.append({
            "severity": severity, "kind": kind, "object": obj,
            "note": note, "fix": fix, "evidence": evidence,
        })


def qname(prep, table, schema=None):
    t = prep.quote(table)
    return f"{prep.quote(schema)}.{t}" if schema else t


def scalar(conn, sql, text):
    try:
        return conn.execute(text(sql)).scalar()
    except Exception as e:                       # 权限/方言差异不应中断整体审计
        return f"ERR:{type(e).__name__}"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", required=True, help="SQLAlchemy 连接串（用测试库！）")
    ap.add_argument("--schema", default=None, help="指定 schema（Postgres 默认 public）")
    ap.add_argument("-o", "--out", default=None)
    ap.add_argument("--print", dest="do_print", action="store_true")
    ap.add_argument("--no-data", action="store_true", help="只做 schema 检查，跳过数据扫描")
    ap.add_argument("--include-table", action="append", default=[], help="只检查这些表，可重复")
    ap.add_argument("--exclude-table", action="append", default=[], help="排除这些表，可重复")
    args = ap.parse_args()

    try:
        from sqlalchemy import create_engine, inspect, text
    except ImportError:
        print("未安装 sqlalchemy。请执行：pip install sqlalchemy（以及数据库驱动）", file=sys.stderr)
        return 3

    engine = create_engine(args.url)
    insp = inspect(engine)
    prep = engine.dialect.identifier_preparer
    dialect = engine.dialect.name
    schema = args.schema or (None if dialect == "sqlite" else insp.default_schema_name)

    tables = insp.get_table_names(schema=schema)
    if args.include_table:
        tables = [t for t in tables if t in args.include_table]
    tables = [t for t in tables if t not in set(args.exclude_table)
              and not re.match(r"^(alembic_version|django_migrations|schema_migrations|sqlite_)", t)]

    A = Audit()
    meta: dict[str, dict] = {}

    # ------------------------------------------------------ 反射
    for t in tables:
        cols = insp.get_columns(t, schema=schema)
        pk = insp.get_pk_constraint(t, schema=schema) or {}
        fks = insp.get_foreign_keys(t, schema=schema) or []
        idxs = insp.get_indexes(t, schema=schema) or []
        try:
            uqs = insp.get_unique_constraints(t, schema=schema) or []
        except NotImplementedError:
            uqs = []
        try:
            cks = insp.get_check_constraints(t, schema=schema) or []
        except NotImplementedError:
            cks = []
        meta[t] = {"columns": cols, "pk": pk, "fks": fks, "indexes": idxs, "uniques": uqs, "checks": cks}

    all_tables = set(tables)

    # ------------------------------------------------------ schema 检查
    for t, m in meta.items():
        colnames = [c["name"] for c in m["columns"]]
        pkcols = m["pk"].get("constrained_columns") or []
        fkcols = {c for fk in m["fks"] for c in fk["constrained_columns"]}
        indexed_first = {tuple(i["column_names"])[0] for i in m["indexes"] if i.get("column_names")}
        indexed_first |= {pkcols[0]} if pkcols else set()
        unique_cols = {tuple(u["column_names"]) for u in m["uniques"]}
        unique_cols |= {tuple(i["column_names"]) for i in m["indexes"] if i.get("unique") and i.get("column_names")}
        unique_single = {c[0] for c in unique_cols if len(c) == 1}
        check_text = " ".join(str(c.get("sqltext", "")) for c in m["checks"])
        has_soft_delete = any(c in colnames for c in ("deleted_at", "is_deleted", "deleted", "del_flag"))

        if not pkcols:
            A.add("P1", "no_primary_key", t,
                  "表没有主键：无法稳定定位行，去重与逻辑复制都会出问题",
                  "增加代理主键（自增整数或 UUID）")

        # 疑似外键但无约束
        for c in m["columns"]:
            name = c["name"]
            if name in pkcols or name in fkcols:
                continue
            if not name.lower().endswith("_id"):
                continue
            base = name[:-3].lower()
            candidates = [x for x in all_tables
                          if x.lower() in (base, base + "s", base + "es", base + "ies")
                          or x.lower().rstrip("s") == base]
            A.add("P1" if candidates else "P2", "missing_foreign_key", f"{t}.{name}",
                  f"疑似外键列但无外键约束"
                  + (f"（目标表可能是 {candidates[0]}）" if candidates else "（未找到明显目标表）")
                  + "：父行被删后此处成为孤儿，之后所有 JOIN 会静默丢数据",
                  f"ALTER TABLE {t} ADD CONSTRAINT fk_{t}_{name} FOREIGN KEY ({name}) "
                  f"REFERENCES {candidates[0] if candidates else '<parent>'}(id) ON DELETE <RESTRICT|CASCADE|SET NULL>; "
                  f"（加约束前先清理已有孤儿行）")

        for fk in m["fks"]:
            cc = fk["constrained_columns"]
            label = f"{t}.{','.join(cc)}"
            ondelete = (fk.get("options") or {}).get("ondelete")
            if not ondelete:
                A.add("P2", "fk_without_ondelete", label,
                      "外键未声明 ON DELETE：默认 NO ACTION，删父行时报错，应用层通常只提示“删除失败”，用户无从判断",
                      "显式选择 RESTRICT（有意阻止）/ CASCADE（子数据无独立意义）/ SET NULL（可选关联）")
            if cc and cc[0] not in indexed_first:
                A.add("P1", "fk_without_index", label,
                      "外键列无索引：级联删除与关联查询会全表扫描，是“功能对但接口越来越慢”的头号原因",
                      f"CREATE INDEX idx_{t}_{cc[0]} ON {t} ({', '.join(cc)});")

        for c in m["columns"]:
            name, ctype = c["name"], str(c["type"]).upper()

            if UNIQUE_RE.match(name) and name not in unique_single:
                covered = any(name in u for u in unique_cols)
                A.add("P1" if not covered else "P2", "missing_unique_constraint", f"{t}.{name}",
                      "疑似业务唯一字段但无唯一约束：应用层“先查后插”在并发下必然产生重复行",
                      f"CREATE UNIQUE INDEX uq_{t}_{name} ON {t} ({name})"
                      + (" WHERE deleted_at IS NULL;（软删除表用部分索引，否则删除后无法复用该值）"
                         if has_soft_delete and dialect == "postgresql" else ";"))

            if MONEY_RE.search(name) and re.search(r"FLOAT|REAL|DOUBLE", ctype):
                A.add("P0", "money_as_float", f"{t}.{name}",
                      f"金额字段使用浮点类型（{ctype}）：累加后必然出现分位误差，且无法可靠比较",
                      "改为 NUMERIC(19,4) / DECIMAL，或统一用整数存最小货币单位（分）")

            if (MONEY_RE.search(name) or COUNT_RE.search(name)) and re.search(r"INT|NUMERIC|DECIMAL", ctype):
                if name not in check_text:
                    A.add("P2", "missing_check_constraint", f"{t}.{name}",
                          "金额/数量字段无 CHECK 约束：任一处代码错误即可写入负值，且不可逆",
                          f"ALTER TABLE {t} ADD CONSTRAINT ck_{t}_{name} CHECK ({name} >= 0);")

            if re.search(r"TIMESTAMP|DATETIME", ctype) and "TZ" not in ctype and "TIME ZONE" not in ctype:
                if dialect == "postgresql":
                    A.add("P2", "timestamp_without_timezone", f"{t}.{name}",
                          "时间列不带时区：跨时区展示与按天聚合的边界都会错",
                          "改为 timestamptz，统一存 UTC，仅在展示层转换")

            if STATUS_RE.match(name) and re.search(r"CHAR|TEXT", ctype) and name not in check_text:
                A.add("P2", "unconstrained_enum", f"{t}.{name}",
                      "状态/类型字段为自由文本且无约束：拼写错误会静默写入，之后所有分支判断落到 else",
                      f"加 CHECK ({name} IN (...)) 或使用枚举类型 / 字典表外键")

            if FILTER_RE.match(name) and name not in indexed_first and name not in fkcols:
                A.add("P3", "unindexed_common_filter", f"{t}.{name}",
                      "常用过滤/排序列无索引：数据量上来后列表接口会超时",
                      f"CREATE INDEX idx_{t}_{name} ON {t} ({name});")

        if has_soft_delete:
            for u in unique_cols:
                if not any(x in ("deleted_at", "is_deleted", "deleted") for x in u):
                    A.add("P2", "soft_delete_unique_conflict", f"{t}.{','.join(u)}",
                          "软删除表上的唯一约束未包含删除标记：记录被软删后该值无法再被使用（例如注销后不能用原邮箱重新注册）",
                          "改为部分唯一索引（... WHERE deleted_at IS NULL）或把删除标记纳入联合唯一键")

    if dialect == "mysql":
        A.add("P3", "charset_check_needed", "database",
              "MySQL 需人工确认字符集为 utf8mb4；utf8 存不了 emoji 与部分汉字，写入时会报错或截断",
              "SHOW VARIABLES LIKE 'character_set_database'; 应为 utf8mb4")

    # ------------------------------------------------------ 数据检查
    data_stats = {}
    if not args.no_data:
        with engine.connect() as conn:
            for t, m in meta.items():
                tq = qname(prep, t, schema)
                n = scalar(conn, f"SELECT count(*) FROM {tq}", text)
                data_stats[t] = n
                if not isinstance(n, int) or n == 0:
                    continue

                # 孤儿行（对已声明的外键做验证，可发现约束被禁用/延迟或历史脏数据）
                for fk in m["fks"]:
                    cc, rc = fk["constrained_columns"], fk["referred_columns"]
                    rt = fk["referred_table"]
                    if len(cc) != 1 or len(rc) != 1 or rt not in meta:
                        continue
                    c0, r0 = prep.quote(cc[0]), prep.quote(rc[0])
                    rq = qname(prep, rt, schema)
                    sql = (f"SELECT count(*) FROM {tq} c LEFT JOIN {rq} p ON c.{c0} = p.{r0} "
                           f"WHERE c.{c0} IS NOT NULL AND p.{r0} IS NULL")
                    v = scalar(conn, sql, text)
                    if isinstance(v, int) and v > 0:
                        A.add("P0", "orphan_rows", f"{t}.{cc[0]} -> {rt}.{rc[0]}",
                              f"存在 {v} 行孤儿数据：引用的父行已不存在，所有 INNER JOIN 都会静默丢掉这些行",
                              "先定位来源（是否有绕过约束的直接 SQL / 约束曾被禁用），清理或补回父行后再收紧约束",
                              evidence=sql)

                # 自然键重复
                colnames = [c["name"] for c in m["columns"]]
                unique_single = {tuple(u["column_names"])[0] for u in m["uniques"] if len(u["column_names"]) == 1}
                unique_single |= {tuple(i["column_names"])[0] for i in m["indexes"]
                                  if i.get("unique") and len(i.get("column_names") or []) == 1}
                for cn in colnames:
                    if not UNIQUE_RE.match(cn) or cn in unique_single:
                        continue
                    cq = prep.quote(cn)
                    sql = (f"SELECT count(*) FROM (SELECT {cq} FROM {tq} WHERE {cq} IS NOT NULL "
                           f"GROUP BY {cq} HAVING count(*) > 1) x")
                    v = scalar(conn, sql, text)
                    if isinstance(v, int) and v > 0:
                        A.add("P1", "duplicate_natural_key", f"{t}.{cn}",
                              f"{v} 个重复值出现在疑似唯一字段上：说明去重只在应用层做且已经失效",
                              "清理重复后建唯一索引；并排查产生重复的并发路径", evidence=sql)

                # 负值
                for c in m["columns"]:
                    cn, ctype = c["name"], str(c["type"]).upper()
                    if not (MONEY_RE.search(cn) or COUNT_RE.search(cn)):
                        continue
                    if not re.search(r"INT|NUMERIC|DECIMAL|FLOAT|REAL|DOUBLE", ctype):
                        continue
                    cq = prep.quote(cn)
                    sql = f"SELECT count(*) FROM {tq} WHERE {cq} < 0"
                    v = scalar(conn, sql, text)
                    if isinstance(v, int) and v > 0:
                        A.add("P0" if COUNT_RE.search(cn) else "P1", "negative_values", f"{t}.{cn}",
                              f"{v} 行为负值：金额/库存出现负数通常意味着并发扣减或退款逻辑已经产生了错误数据",
                              "加 CHECK 约束阻止继续恶化，再回溯业务日志修正历史数据", evidence=sql)

                # 应必填但为 NULL 的高比例列
                for c in m["columns"]:
                    if not c.get("nullable") or c["name"] in ("deleted_at", "updated_at"):
                        continue
                    cq = prep.quote(c["name"])
                    v = scalar(conn, f"SELECT count(*) FROM {tq} WHERE {cq} IS NULL", text)
                    if isinstance(v, int) and v == 0 and n >= 20:
                        A.add("P3", "should_be_not_null", f"{t}.{c['name']}",
                              f"该列可为空但现有 {n} 行全部非空：业务上很可能是必填，缺 NOT NULL 会让下游到处做空判断，"
                              "且 COUNT(col) 等聚合在出现 NULL 后会静默算错",
                              f"ALTER TABLE {t} ALTER COLUMN {c['name']} SET NOT NULL;")

    # ------------------------------------------------------ 输出
    A.findings.sort(key=lambda f: (SEV[f["severity"]], f["kind"], f["object"]))
    by_sev = {s: sum(1 for f in A.findings if f["severity"] == s) for s in ("P0", "P1", "P2", "P3")}
    result = {
        "url": re.sub(r"//[^@/]+@", "//***@", args.url),
        "dialect": dialect, "schema": schema,
        "stats": {"tables": len(tables), "findings": len(A.findings), "bySeverity": by_sev,
                  "rowCounts": data_stats},
        "findings": A.findings,
        "manualChecklist": [
            "写多张表的操作是否在同一事务内（用故障注入测试：mock 第二步抛异常，断言第一步也回滚）",
            "读-改-写模式是否已改为原子更新或加锁（并发下的超卖/丢失更新）",
            "所有查询是否都过滤了软删除标记（漏一处就会展示已删数据）",
            "迁移能否在空库从头执行成功，且有可用的回滚路径",
            "线上 schema 与迁移文件生成的 schema 是否一致（是否存在手工执行过、未进迁移的 SQL）",
            "业务不变量是否有断言（订单总额 = 明细汇总、已支付订单必有成功支付记录）",
            "列表接口是否强制 limit，是否存在 N+1 查询",
        ],
    }

    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(result, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
        print(f"已写入 {out}", file=sys.stderr)

    if args.do_print or not args.out:
        print(f"方言 {dialect} / schema {schema} / 表 {len(tables)} 张")
        print(f"问题 {len(A.findings)} 条  {by_sev}\n")
        for f in A.findings:
            print(f"[{f['severity']}] {f['kind']}  {f['object']}")
            print(f"      {f['note']}")
            if f["fix"]:
                print(f"      修复: {f['fix']}")
            if f["evidence"]:
                print(f"      证据: {f['evidence']}")
        print("\n脚本查不出来的部分，需按 references/database-integrity.md 手工验证：")
        for c in result["manualChecklist"]:
            print(f"  - {c}")
    return 1 if by_sev["P0"] or by_sev["P1"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
