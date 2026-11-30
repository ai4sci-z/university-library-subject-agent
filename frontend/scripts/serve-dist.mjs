import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const distDirectory = path.resolve(scriptDirectory, "..", "dist");
const indexPath = path.join(distDirectory, "index.html");
const host = "127.0.0.1";
const port = Number(process.env.SUBJECT_AGENT_PORT || 5173);
const idleLimitMs = 4 * 60 * 60 * 1000;
let lastRequestAt = Date.now();

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

function sendFile(response, filePath) {
  fs.readFile(filePath, (error, content) => {
    if (error) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Type": mimeTypes[path.extname(filePath).toLowerCase()] || "application/octet-stream"
    });
    response.end(content);
  });
}

const server = http.createServer((request, response) => {
  lastRequestAt = Date.now();
  const requestUrl = new URL(request.url || "/", `http://${host}:${port}`);

  if (requestUrl.pathname === "/__health") {
    response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("subject-agent-ok");
    return;
  }

  if (requestUrl.pathname.startsWith("/assets/")) {
    const relativePath = decodeURIComponent(requestUrl.pathname.slice(1));
    const assetPath = path.resolve(distDirectory, relativePath);
    if (!assetPath.startsWith(`${distDirectory}${path.sep}`)) {
      response.writeHead(403);
      response.end();
      return;
    }
    sendFile(response, assetPath);
    return;
  }

  sendFile(response, indexPath);
});

server.listen(port, host, () => {
  console.log(`Subject Agent is ready at http://${host}:${port}`);
});

const idleTimer = setInterval(() => {
  if (Date.now() - lastRequestAt >= idleLimitMs) {
    clearInterval(idleTimer);
    server.close(() => process.exit(0));
  }
}, 60_000);

function shutdown() {
  clearInterval(idleTimer);
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
