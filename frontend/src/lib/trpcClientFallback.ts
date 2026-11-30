type LinkOptions = {
  url: string;
  headers?: () => Record<string, string>;
  fetch?: typeof fetch;
};

export function httpBatchLink(options: LinkOptions) {
  return options;
}

function unwrapResponse(payload: any) {
  if (payload?.error) throw new Error(payload.error.message ?? "后端请求失败");
  return payload?.result?.data?.json ?? payload?.result?.data ?? payload;
}

export function createTRPCClient<T>({ links }: { links: LinkOptions[] }): T {
  const link = links[0];
  const makeProxy = (segments: string[]): any => new Proxy(() => undefined, {
    get(_target, property) {
      if (property === "query" || property === "mutate") {
        return async (input?: unknown) => {
          const procedure = segments.join(".");
          const headers = { "content-type": "application/json", ...(link.headers?.() ?? {}) };
          if (property === "query") {
            const encoded = encodeURIComponent(JSON.stringify({ json: input ?? null }));
            const request = link.fetch ?? fetch;
            const response = await request(`${link.url}/${procedure}?input=${encoded}`, { headers });
            return unwrapResponse(await response.json());
          }
          const request = link.fetch ?? fetch;
          const response = await request(`${link.url}/${procedure}`, {
            method: "POST",
            headers,
            body: JSON.stringify({ json: input ?? null })
          });
          return unwrapResponse(await response.json());
        };
      }
      return makeProxy([...segments, String(property)]);
    }
  });
  return makeProxy([]) as T;
}
