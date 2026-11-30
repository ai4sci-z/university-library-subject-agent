const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * 创建、修改或归档业务数据的 E2E 只能运行在本机隔离环境。
 * 公网验收应使用只读用例或由运维明确创建并回收的专用 canary，
 * 不能让普通 Playwright 用例在生产留下公开内容和不可变审计。
 */
export function requireLocalMutatingTarget(baseURL: string | undefined, scenario: string) {
  const target = new URL(baseURL ?? "http://127.0.0.1:5173");
  if (!LOOPBACK_HOSTS.has(target.hostname)) {
    throw new Error(`${scenario} 会写入业务数据，只允许在本机隔离环境运行；公网请改用只读验收或受控 canary。`);
  }
}
