import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/useAuth";

// 登录态切换（登录/退出/换账号）时清空全部查询缓存：
// 防止后退/前进时展示上一个账号的个人数据（通知、收藏、咨询等），杜绝会话间信息泄漏。
export function AuthCacheBoundary() {
  const { user } = useAuth();
  const client = useQueryClient();
  const previousId = useRef<string | null>(user?.id ?? null);
  useEffect(() => {
    const currentId = user?.id ?? null;
    if (previousId.current !== currentId) {
      previousId.current = currentId;
      client.clear();
      // 换账号或退出登录时，对话内容一并作废，避免下一个人看到上一个人的问答
      try { window.sessionStorage.removeItem("library-subject-agent-chat"); } catch { /* 忽略存储受限 */ }
    }
  }, [user?.id, client]);
  return null;
}
