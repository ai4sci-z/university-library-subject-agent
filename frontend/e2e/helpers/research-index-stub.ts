import { createServer } from "node:http";
import { expect } from "@playwright/test";

const FAKE_TEST_KEY = "local-index-contract-key";

// Fixed vectors validate the local API protocol and job lifecycle, not semantic quality.
export async function startResearchIndexEmbeddingStub() {
  let failure: "server" | "timeout" | "disconnect" | null = "server";
  let requests = 0;
  const textRequests = new Map<string, number>();
  const server = createServer(async (request, response) => {
    if (request.url !== "/v1/embeddings" || request.method !== "POST"
      || request.headers.authorization !== ["Bearer", FAKE_TEST_KEY].join(" ")) {
      response.writeHead(400).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; input: string[] };
    if (body.model !== "local-index-contract" || !Array.isArray(body.input)) {
      response.writeHead(400).end();
      return;
    }
    for (const text of body.input) textRequests.set(text, (textRequests.get(text) ?? 0) + 1);
    requests += 1;
    response.setHeader("Content-Type", "application/json");
    if (failure === "timeout" || failure === "disconnect") {
      response.writeHead(200, { "content-length": "1000" });
      response.write('{"data":[', () => { if (failure === "disconnect") response.destroy(); });
      return;
    }
    if (failure === "server") {
      response.writeHead(503).end(JSON.stringify({ error: { message: "private-provider-detail-must-not-render" } }));
      return;
    }
    response.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0.5, 0.25] })) }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(8792, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  expect(server.address()).toMatchObject({ address: "127.0.0.1", port: 8792 });
  return {
    setFailure: (value: boolean | "timeout" | "disconnect") => {
      failure = value === true ? "server" : value === false ? null : value;
    },
    requestCount: () => requests,
    requestCountContaining: (text: string) => [...textRequests].reduce((sum, [input, count]) => input.includes(text) ? sum + count : sum, 0),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
}
