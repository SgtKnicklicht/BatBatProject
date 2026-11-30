// Optional browser smoke test with Playwright and the two libraries pinned in index.html.
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { readFile } = require("node:fs/promises");
const { runInNewContext } = require("node:vm");
const { parseArgs } = require("node:util");
const { values: flags } = parseArgs({ options: {
  module: { type: "string" }, channel: { type: "string" }, assets: { type: "string" }, screenshot: { type: "string" },
} });
const { chromium } = require(flags.module || "playwright");
const root = join(__dirname, "..");
const assetDir = flags.assets;

const rows = [
  ...Array.from({ length: 11 }, (_, i) => [i, [-12, -60, -12][i] ?? -10, -3.6, "P", "CC", 1]),
  ...Array.from({ length: 11 }, (_, i) => [i + 10, i === 10 ? 100 : 12, 3.24, "S", "CC", 2]),
];
const header = ["Total Time (s)", "Voltage [mV]", "Current (mA)", "Step Number", "Step Type", "Cycle Index"];

async function main() {
  const browser = await chromium.launch({ channel: flags.channel, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    if (assetDir) {
      await page.route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/(?:xlsx|plotly\.js-dist-min)@/, (route) =>
        route.fulfill({ contentType: "application/javascript", path: join(assetDir,
          route.request().url().includes("xlsx@") ? "batbat-xlsx-0.18.5.min.js" : "batbat-plotly-2.35.2.min.js") }));
    }
    await page.goto(pathToFileURL(join(root, "index.html")).href);
    await page.evaluate(() => localStorage.setItem("batbat.activeView.v1", "zn"));
    await page.reload();
    assert.ok(await page.getByRole("heading", { name: "Anode Free" }).isVisible());
    const workbook = await page.evaluate(({ header, rows }) => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[], [], header, ...rows]), "record");
      return XLSX.write(wb, { bookType: "xlsx", type: "base64" });
    }, { header, rows });
    await page.locator("#znFiles").setInputFiles([
      { name: "test.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: Buffer.from(workbook, "base64") },
      { name: "bare-cu.csv", mimeType: "text/csv", buffer: Buffer.from([header, ...rows].map((r) => r.join(",")).join("\n")) },
    ]);
    await page.waitForFunction(() => document.getElementById("znStatus").textContent.includes("22 source rows"));
    await page.waitForFunction(() => document.querySelectorAll("#znPlotCanvas .scatterlayer .point").length >= 22);
    assert.ok(await page.locator("#znCutoff").isVisible());
    await page.selectOption("#znPlatingSign", "-1");
    await page.selectOption("#znOrientation", "min");
    const enter = async (id, value) => {
      await page.fill(id, value);
      await page.locator(id).blur();
    };
    await enter("#znCutoff", "100");
    await enter("#znMaxGap", "1,01");
    await enter("#znArea", "1");
    await page.waitForFunction(() => document.getElementById("znReadout").textContent.includes("Apparent CE [%]90"));
    await page.selectOption("#znPlot", "capacity");
    await page.waitForFunction(() => document.getElementById("znPlotCanvas").layout?.xaxis.title.text.includes("mAh/cm\u00b2"));
    assert.ok(await page.locator("#znPlotCanvas .scatterlayer .js-line").count() >= 2);

    const download = async (id) => {
      const event = page.waitForEvent("download");
      await page.click(id);
      return readFile(await (await event).path(), "utf8");
    };
    const metrics = await download("#znMetricsCsv");
    const source = runInNewContext(await readFile(join(root, "zn-source.js"), "utf8") + "\nZnSource;");
    const [names, plating, stripping] = source.fromText(metrics, false).map(({ cells }) => cells);
    assert.equal(names.length, plating.length);
    assert.equal(names.length, stripping.length);
    assert.equal(plating[names.indexOf("Source first row")], "4");
    assert.equal(stripping[names.indexOf("Source last row")], "25");
    assert.equal(plating[names.indexOf("CE [%]")], "");
    assert.equal(Math.round(Number(stripping[names.indexOf("CE [%]")])), 90);
    const raw = await download("#znRawCsv");
    assert.ok(raw.includes("5,1,-60,-3.6,P,CC,1"));

    await page.selectOption("#znPlot", "time");
    await page.check("#znFocus");
    await page.selectOption("#znReference", "2");
    await page.waitForFunction(() => document.getElementById("znPlotCanvas").data?.some(({ name }) => name === "bare-cu.csv"));
    await page.locator('[data-view="symmetrical"]').click();
    assert.ok(await page.getByRole("heading", { name: "Symmetrical" }).isVisible());
    assert.ok(!(await page.locator("#znCutoff").isVisible()));
    assert.equal(await page.locator("#znDataset option").count(), 0);
    await page.locator("#znFiles").setInputFiles({
      name: "zn-zn.csv", mimeType: "text/csv", buffer: Buffer.from([header, ...rows].map((r) => r.join(",")).join("\n")),
    });
    await page.waitForFunction(() => document.getElementById("znReadout").textContent.includes("Positive plateau"));
    assert.ok(!(await page.locator("#znReadout").textContent()).includes("CE [%]"));
    assert.equal(await page.locator("#znDataset option").count(), 1);
    await page.selectOption("#znPlot", "plateaus");
    await page.locator('[data-view="anode-free"]').click();
    assert.ok(await page.getByRole("heading", { name: "Anode Free" }).isVisible());
    assert.equal(await page.locator("#znDataset option").count(), 2);
    assert.equal(await page.locator("#znReference").inputValue(), "2");
    assert.equal(await page.locator("#znPlot").inputValue(), "time");
    assert.ok(await page.locator("#znFocus").isChecked());
    await page.locator("#znResults summary").click();
    await page.locator("#znTable td").first().waitFor();
    await page.setViewportSize({ width: 390, height: 840 });
    await page.locator("#znPlotCanvas").scrollIntoViewIfNeeded();
    const mobileSize = await page.waitForFunction(() => {
      const { width } = document.getElementById("znPlotCanvas").getBoundingClientRect();
      const graph = document.getElementById("znPlotCanvas")._fullLayout;
      return graph && width < 400 && width > 200 && Math.abs(graph.width - width) < 3;
    }, null, { timeout: 5000 }).catch(() => page.evaluate(() => {
      const plot = document.getElementById("znPlotCanvas");
      return {
        viewport: window.innerWidth, document: document.documentElement.scrollWidth,
        layout: plot.closest(".zn-layout").getBoundingClientRect().width, plot: plot.getBoundingClientRect().width,
        parent: plot.parentElement.getBoundingClientRect().width, graph: plot._fullLayout?.width,
      };
    }));
    if (flags.screenshot) await page.screenshot({ path: flags.screenshot });
    assert.ok(typeof mobileSize.dispose === "function", JSON.stringify(mobileSize));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.deepEqual(errors, []);
    process.stdout.write("Desktop/mobile: workbook and CSV imports, Plotly traces, CE, source rows, overlay and downloads passed.\n");
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
