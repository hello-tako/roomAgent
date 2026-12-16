import { createRequire } from "node:module";
import { readFile, writeFile, mkdir, cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { themes, tokens } from "../packages/brand/src/tokens.ts";
const root = fileURLToPath(new URL("../", import.meta.url)),
  src = path.join(root, "packages/brand/assets");
const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { chromium } = require("@playwright/test");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--single-process", "--no-zygote"],
});
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const svg = await readFile(path.join(src, "icon.svg"), "utf8");
  const data = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
  const output = path.join(root, "apps/web/public/brand");
  await mkdir(output, { recursive: true });
  for (const icon of ["icon", "lockup", "wordmark", "monochrome"])
    await cp(path.join(src, icon + ".svg"), path.join(output, icon + ".svg"));
  const raster = async (w, h, html) => {
    await page.setViewportSize({ width: w, height: h });
    await page.setContent(
      "<style>*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%}img{display:block}</style>" +
        html,
    );
    await page.locator("img").evaluateAll((imgs) => Promise.all(imgs.map((i) => i.decode())));
    return page.screenshot({ omitBackground: true });
  };
  const icons = [];
  for (const n of [16, 32, 48, 180, 192, 512]) {
    const img = await raster(n, n, `<img src="${data}" width="${n}" height="${n}">`);
    if (n <= 48) icons.push([n, img]);
    else
      await writeFile(path.join(output, n === 180 ? "apple-touch-icon.png" : `icon-${n}.png`), img);
  }
  const ico = Buffer.alloc(6 + 16 * icons.length);
  ico.writeUInt16LE(1, 2);
  ico.writeUInt16LE(icons.length, 4);
  let offset = ico.length;
  for (const [i, [size, bytes]] of icons.entries()) {
    const end = 6 + i * 16;
    ico[end] = ico[end + 1] = size;
    ico.writeUInt16LE(1, end + 4);
    ico.writeUInt16LE(32, end + 6);
    ico.writeUInt32LE(bytes.length, end + 8);
    ico.writeUInt32LE(offset, end + 12);
    offset += bytes.length;
  }
  await writeFile(
    path.join(output, "favicon.ico"),
    Buffer.concat([ico, ...icons.map((i) => i[1])]),
  );
  await writeFile(
    path.join(output, "maskable-512.png"),
    await raster(
      512,
      512,
      `<body style="background:${tokens.indigo};display:grid;place-items:center"><img width="280" src="${data}">`,
    ),
  );
  const font = (
    await readFile(path.join(root, "packages/brand/fonts/space-grotesk-bold.woff2"))
  ).toString("base64");
  await writeFile(
    path.join(output, "og-image.png"),
    await raster(
      1200,
      630,
      `<style>@font-face{font-family:K;src:url(data:font/woff2;base64,${font})}body{background:${themes.light.bgWarm};color:${themes.light.text};display:flex;align-items:center;justify-content:center;gap:48px;font:700 128px K,sans-serif}small{display:block;font-size:34px}</style><img width="210" src="${data}"><div>Kumiro<small>One room. Many agents. One rhythm.</small></div>`,
    ),
  );
} finally {
  await browser.close();
}
