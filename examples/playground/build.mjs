// Bundles the playground with esbuild. Usage: node examples/playground/build.mjs [--serve]
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
await build({
  entryPoints: [join(dir, "main.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "browser",
  outdir: join(dir, "dist"),
  entryNames: "app",
  splitting: true, // ZXing fallback stays a lazy chunk, loaded only without BarcodeDetector
  sourcemap: true,
  // CommonBase CLOUD (Firebase) is never used by the playground (LOCAL demo only)
  external: ["firebase/app", "firebase/auth", "firebase/firestore"],
  logLevel: "info",
});

if (process.argv.includes("--serve")) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".map": "application/json" };
  const port = Number(process.env.PORT ?? 5180);
  createServer(async (req, res) => {
    const path = normalize(new URL(req.url ?? "/", "http://x").pathname).replace(/^(\.\.[/\\])+/, "");
    const file = join(dir, path === "/" ? "index.html" : path);
    if (!file.startsWith(dir)) return void res.writeHead(403).end();
    try {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  }).listen(port, "127.0.0.1", () => console.log(`Playground: http://localhost:${port}  (camera requires localhost or HTTPS)`));
}
