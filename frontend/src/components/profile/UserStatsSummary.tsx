import { useQuery } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";

export function UserStatsSummary() {
  const stats = useQuery({ queryKey: ["my-stats"], queryFn: () => api.stats.overview.query(), enabled: canUseApi(), retry: 1 });
  if (stats.isLoading) return <p aria-label="个人统计加载中">正在读取个人统计…</p>;
  if (stats.isError || !stats.data) return <p role="status">个人统计暂时不可用。</p>;
  return <section aria-label="个人使用统计" className="profile-fields">
    <label>收藏资源<span>{stats.data.favorites}</span></label>
    <label>个人标注<span>{stats.data.annotations}</span></label>
    <label>浏览记录<span>{stats.data.browsed}</span></label>
    <label>学术成果<span>{stats.data.publications}</span></label>
    <label>活动报名<span>{stats.data.registrations}</span></label>
    <label>问题反馈<span>{stats.data.reports + stats.data.journalReviews}</span></label>
  </section>;
}
