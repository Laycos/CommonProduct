/**
 * E2E: serves the bundled playground and drives it in Chromium. The HID
 * scanner is emulated by keyboard input (same events a keyboard-wedge scanner
 * produces); the camera and printers are not exercised here.
 */
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = fileURLToPath(new URL("../examples/playground/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
let browser: Any = null;
let server: Server | null = null;
let url = "";

beforeAll(async () => {
  try {
    browser = await (createRequire(import.meta.url)("playwright") as Any).chromium.launch();
  } catch {
    return;
  }
  execFileSync(process.execPath, [join(dir, "build.mjs")], { stdio: "ignore" });
  server = createServer(async (req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    try {
      const file = join(dir, p === "/" ? "index.html" : p);
      res.writeHead(200, { "content-type": extname(file) === ".html" ? "text/html" : "text/javascript" }).end(await readFile(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  url = `http://localhost:${(server!.address() as { port: number }).port}/`;
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

describe("playground (demo, CommonBase LOCAL)", () => {
  it("scan twice → 2 units → demo sale → stock decremented; unknown code → directory suggestion → draft", async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.goto(url);
    await page.waitForSelector("#stock tr", { timeout: 30_000 });
    expect(await page.textContent(".demo")).toContain("MODE DÉMO");
    const avail = async (sku: string) => page.locator("#stock tr", { hasText: sku }).locator("td").nth(2).textContent();
    expect(await avail("HUILE-5W30-5L")).toBe("8");

    const scan = async (code: string) => {
      await page.focus("#scan");
      await page.keyboard.type(code, { delay: 2 });
      await page.keyboard.press("Enter");
    };
    await scan("4006381333931");
    await page.waitForSelector("#cart tr");
    await scan("4006381333931");
    await page.waitForFunction(() => document.querySelector("#cart tr td.n")?.textContent === "2");
    expect(await page.textContent("#total")).toContain("79.80");
    await page.click("#pay");
    await page.waitForSelector("#sale-msg .ok");
    expect(await page.textContent("#sale-msg")).toContain("isDemo = true");
    await page.waitForFunction(() => [...document.querySelectorAll("#stock tr")].some((tr) => tr.textContent?.includes("HUILE") && tr.querySelectorAll("td")[2]?.textContent === "6"));

    await scan("3017620422003");
    await page.waitForSelector("#unknown #draft");
    expect(await page.textContent("#unknown")).toContain("Liquide de refroidissement");
    await page.fill("#draft-sku", "LDR-1L");
    await page.click("#draft");
    await page.waitForSelector("#unknown .ok");
    expect(await page.locator("#stock tr", { hasText: "LDR-1L" }).textContent()).toContain("DRAFT");

    // label preview renders an SVG barcode
    expect(await page.locator("#label svg").count()).toBeGreaterThan(0);
    await page.screenshot({ path: join(dir, "dist/playground.png"), fullPage: true });
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});
