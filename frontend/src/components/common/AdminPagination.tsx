// 管理端通用分页条。
//
// 背景：管理端 7 个列表页都写死 pageSize:100 且无分页控件，
// 库里专家 1314 条却只能看到 100 条——用户以为平台只有 100 位专家。
// 「共 N 条」必须来自服务端 total（真实总数），绝不能用当前页 items.length 冒充。
interface Props {
  page: number;
  pageSize: number;
  total: number;
  onChange: (page: number) => void;
}

export function AdminPagination({ page, pageSize, total, onChange }: Props) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) {
    // 只有一页也要把真实总数亮出来，让「共 N 条」成为数据对齐的证据
    return <div className="pagination"><span className="pagination-info">共 {total.toLocaleString("zh-CN")} 条</span></div>;
  }
  // 页码窗口：首、尾、当前页±2，中间用省略号
  const windowPages: (number | "…")[] = [];
  for (let i = 1; i <= pages; i++) {
    if (i === 1 || i === pages || Math.abs(i - page) <= 2) windowPages.push(i);
    else if (windowPages[windowPages.length - 1] !== "…") windowPages.push("…");
  }
  return (
    <div className="pagination">
      <button type="button" disabled={page <= 1} onClick={() => onChange(page - 1)}>上一页</button>
      {windowPages.map((item, index) => item === "…"
        ? <span key={`gap-${index}`} className="pagination-gap">…</span>
        : <button key={item} type="button" className={item === page ? "active" : ""} onClick={() => onChange(item)}>{item}</button>)}
      <button type="button" disabled={page >= pages} onClick={() => onChange(page + 1)}>下一页</button>
      <span className="pagination-info">共 {total.toLocaleString("zh-CN")} 条 · {pages} 页</span>
    </div>
  );
}
