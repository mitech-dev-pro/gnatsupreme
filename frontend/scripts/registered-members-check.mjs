import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { chromium } from "@playwright/test";
import { preview } from "vite";
const samplePath = new URL("../../temp/registered-members-sample.csv", import.meta.url);
const sample = await fs.readFile(samplePath, "utf8");
const server = await preview({ preview: { host: "127.0.0.1", port: 4193, strictPort: true } });
const browser = await chromium.launch({
  channel: process.platform === "win32" ? "msedge" : undefined,
  headless: true,
});
const results = [];
try {
  for (const width of [390, 1440]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      acceptDownloads: true,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    let exports = 0;
    await context.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/member-auth/refresh")) return route.fulfill({ status: 401, json: {} });
      if (path.endsWith("/auth/refresh"))
        return route.fulfill({
          json: {
            accessToken: "mock",
            user: {
              id: 1,
              role: "REGIONAL_ADMIN",
              fullName: "Sample Administrator",
              email: "sample@example.test",
              setupRequired: false,
              regionIds: [1],
              districtIds: [],
            },
          },
        });
      if (path.endsWith("/reports/registered-members.csv")) {
        exports++;
        return route.fulfill({
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="registered-members.csv"',
          },
          body: sample,
        });
      }
      await route.fulfill({
        json: {
          success: true,
          data: path.endsWith("/notifications/unread-count") ? { count: 0 } : [],
        },
      });
    });
    await page.goto("http://127.0.0.1:4193/reports");
    const heading = page.getByRole("heading", { name: "Registered Members", exact: true });
    await heading.waitFor();
    const card = heading.locator("../..");
    const downloadPromise = page.waitForEvent("download");
    await card.getByRole("button", { name: "Download CSV", exact: true }).click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), "registered-members.csv");
    const downloaded = new URL(
      `../../temp/registered-members-browser-${width}.csv`,
      import.meta.url,
    );
    await download.saveAs(downloaded.pathname.replace(/^\/([A-Za-z]:)/, "$1"));
    assert.equal(await fs.readFile(downloaded, "utf8"), sample);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      true,
    );
    assert.equal(exports, 1);
    assert.deepEqual(errors, []);
    results.push({
      width,
      download: download.suggestedFilename(),
      rows: sample.trim().split("\r\n").length - 1,
      errors,
    });
    await context.close();
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}
console.log(JSON.stringify(results, null, 2));
