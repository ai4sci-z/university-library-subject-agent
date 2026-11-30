// 通用分页条：服务器端分页配套。数据量再大，浏览器每次也只取当前一页。
export function Pagination({
  page,
  pageSize,
  total,
  onChange
}: {
  page: number;
  pageSize: number;
  total: number;
  onChange: (page: number) => void;
}) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  if (pageCount <= 1) return null;

  // 页码窗口：始终显示首页、末页与当前页附近，避免上万条数据时页码溢出屏幕
  const windowPages: (number | "gap")[] = [];
  const push = (value: number | "gap") => {
    if (value === "gap" && windowPages[windowPages.length - 1] === "gap") return;
    windowPages.push(value);
  };
  for (let index = 1; index <= pageCount; index += 1) {
    if (index === 1 || index === pageCount || Math.abs(index - page) <= 2) push(index);
    else push("gap");
  }

  return (
    <nav className="pagination" aria-label="分页导航">
      <button type="button" disabled={page <= 1} onClick={() => onChange(page - 1)}>上一页</button>
      {windowPages.map((item, index) => item === "gap"
        ? <span key={`gap-${index}`} className="pagination-gap">…</span>
        : <button
            key={item}
            type="button"
            className={item === page ? "active" : ""}
            aria-current={item === page ? "page" : undefined}
            onClick={() => onChange(item)}
          >{item}</button>)}
      <button type="button" disabled={page >= pageCount} onClick={() => onChange(page + 1)}>下一页</button>
      <span className="pagination-info">第 {page} / {pageCount} 页</span>
    </nav>
  );
}
