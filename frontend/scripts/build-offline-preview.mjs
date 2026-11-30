import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(scriptDirectory, "..");
const distDirectory = path.join(projectDirectory, "dist");
const assetsDirectory = path.join(distDirectory, "assets");
const fallbackClient = path.join(projectDirectory, "src", "lib", "trpcClientFallback.ts");

fs.mkdirSync(assetsDirectory, { recursive: true });

await build({
  entryPoints: [path.join(projectDirectory, "src", "app", "main.tsx")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  outfile: path.join(assetsDirectory, "offline-preview.js"),
  alias: {
    "@trpc/client": fallbackClient,
    "@": path.join(projectDirectory, "src")
  },
  define: {
    "import.meta.env.VITE_API_URL": JSON.stringify("http://127.0.0.1:8787/trpc"),
    "import.meta.env.VITE_DEMO_MODE": JSON.stringify("true")
  },
  minify: true,
  sourcemap: false,
  logLevel: "warning"
});

const cssPath = path.join(assetsDirectory, "offline-preview.css");
const stylesheet = fs.existsSync(cssPath)
  ? '<link rel="stylesheet" href="./assets/offline-preview.css">'
  : "";
const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>高校图书馆学科智能体平台</title>
    ${stylesheet}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./assets/offline-preview.js"></script>
  </body>
</html>`;

fs.writeFileSync(path.join(distDirectory, "index.html"), html);
console.log("Offline preview build created.");
