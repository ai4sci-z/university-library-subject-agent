import { useEffect } from "react";
import { api, canUseApi } from "@/lib/api";
import { useAuth } from "@/hooks/useAuth";

// 登录用户访问详情页时，把该条目写入个人中心「浏览记录」（同条目重复访问只刷新时间）。
export function useBrowseRecord(
  module: "学科资源" | "期刊导航" | "学术活动" | "专家学者" | "前沿动态",
  itemId: string | undefined,
  title: string | undefined,
  subject?: string
) {
  const { isAuthed } = useAuth();
  useEffect(() => {
    if (canUseApi() && isAuthed && itemId && title) {
      api.browse.record.mutate({ module, itemId, title, subject }).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [module, itemId, title, isAuthed]);
}
