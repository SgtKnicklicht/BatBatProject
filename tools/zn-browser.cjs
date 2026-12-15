// Optional browser smoke test with Playwright and the two libraries pinned in index.html.
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { readFile, readdir } = require("node:fs/promises");
const { runInNewContext } = require("node:vm");
const { parseArgs } = require("node:util");
const { values: flags } = parseArgs({ options: {
  module: { type: "string" }, channel: { type: "string" }, assets: { type: "string" }, screenshot: { type: "string" },
  url: { type: "string" }, references: { type: "string" }, split: { type: "string" },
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
    page.on("crash", () => process.stderr.write("Browser page crashed during the test.\n"));
    if (assetDir) {
      await page.context().route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/(?:xlsx|plotly\.js-dist-min)@/, (route) =>
        route.fulfill({ contentType: "application/javascript", path: join(assetDir,
          route.request().url().includes("xlsx@") ? "batbat-xlsx-0.18.5.min.js" : "batbat-plotly-2.35.2.min.js") }));
    }
    await page.goto(flags.url || pathToFileURL(join(root, "index.html")).href);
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
    await page.waitForFunction(() => document.getElementById("znDataset").options.length === 2);
    await page.waitForFunction(() => document.querySelectorAll("#znPlotCanvas .scatterlayer .point").length >= 22);
    assert.ok(!(await page.locator("#znCutoff").isVisible()));
    await page.locator("#znProtocol summary").first().click();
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
    assert.equal(await page.locator('#znPlot option[value="capacity"]').count(), 0);
    await page.selectOption("#znPlot", "ce");
    await page.waitForFunction(() => Math.round(document.getElementById("znPlotCanvas").data?.[0]?.y[0]) === 90);
    await page.selectOption("#znDataset", "2");
    await page.selectOption("#znPlatingSign", "-1");
    await page.selectOption("#znDataset", "1");
    await page.selectOption("#znPlot", "plateaus");
    await page.waitForFunction(() => {
      const { data } = document.getElementById("znPlotCanvas");
      return data?.length === 4 && data.map(({ y }) => y[0]).every(Number.isFinite);
    });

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
    assert.equal(stripping[names.indexOf("Plateau separation [mV]")], "22");
    await page.selectOption("#znPhase", "difference");
    await page.waitForFunction(() => {
      const { data, layout } = document.getElementById("znPlotCanvas");
      return layout?.yaxis.title.text === "Plateau difference [mV]" && data?.length === 2 &&
        data.every(({ y }) => y[0] === 22);
    });
    const anodeDifference = source.fromText(await download("#znOverlayCsv"), false);
    assert.equal(anodeDifference[0].cells.length, 4);
    assert.equal(anodeDifference[0].cells[1], "test.xlsx - Plateau difference [mV]");
    assert.deepEqual(Array.from(anodeDifference[1].cells), ["1", "22", "1", "22"]);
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
    const symmetricRows = Array.from({ length: 404 }, (_, t) => [
      t, Math.floor(t / 101) % 2 ? 18 + t * 0.001 : -21 + t * 0.001,
      Math.floor(t / 101) % 2 ? 1 : -1, Math.floor(t / 101), "CC", Math.floor(t / 202),
    ]);
    const csvFiles = (names) => names.map((name) => {
      const records = name === "extra-4.csv" ? symmetricRows.slice(0, 303) :
        name === "extra-3.csv" ? symmetricRows.map(([t, , ...rest]) => [t, 0, ...rest]) : symmetricRows;
      return { name, mimeType: "text/csv", buffer: Buffer.from([header, ...records].map((r) => r.join(",")).join("\n")) };
    });
    await page.locator("#znFiles").setInputFiles(csvFiles(["zn-zn.csv", "reference-1.csv", "reference-2.csv"]));
    await page.waitForFunction(() => document.getElementById("znDataset").options.length === 3);
    await page.waitForFunction(() => document.getElementById("znReadout").textContent.includes("Positive plateau"));
    assert.ok(!(await page.locator("#znReadout").textContent()).includes("CE [%]"));
    assert.equal(await page.locator("#znDataset option").count(), 3);
    assert.ok(!(await page.locator("#znColumns").isVisible()));
    assert.ok(!(await page.locator("#znReference").isVisible()));
    assert.equal(await page.locator("#znPlot").inputValue(), "overlay");
    await page.locator("#znComparisonSummary").click();
    assert.equal(await page.locator('#znCompareList select[aria-label="Group for reference-1.csv"]').inputValue(), "");
    await page.selectOption('#znCompareList select[aria-label="Group for reference-2.csv"]', "2");
    await page.waitForFunction(() => {
      const { data, layout } = document.getElementById("znPlotCanvas");
      return layout?.xaxis.title.text.includes("from group start") && data?.length === 3 &&
        data[2].name === "reference-2.csv #2" && data.every(({ x, mode }) => x[0] === 0 && mode.includes("lines"));
    });
    const overlayCsv = await download("#znOverlayCsv");
    const csvRows = source.fromText(overlayCsv, false).map(({ cells }) => cells);
    assert.equal(csvRows[0].length, 6);
    assert.ok(csvRows[0][4].includes("reference-2.csv #2"));
    assert.equal(csvRows[1][0], "0");
    assert.ok(!((await download("#znMetricsCsv")).includes("Source row")));
    await page.click("#znCompareTime");
    await page.waitForFunction(() => {
      const { data, layout } = document.getElementById("znPlotCanvas");
      return layout?.xaxis.title.text.includes("Total elapsed") && data?.length === 3 &&
        data[2].name === "reference-2.csv";
    });
    await page.locator("#znFiles").setInputFiles(csvFiles(Array.from({ length: 5 }, (_, k) => `extra-${k}.csv`)));
    await page.waitForFunction(() => document.getElementById("znDataset").options.length === 8);
    await page.click("#znComparePlateaus");
    await page.click("#znCompareAll");
    await page.waitForFunction(() => document.getElementById("znPlotCanvas").data?.length === 16);
    assert.equal(await page.locator("#znPlot").inputValue(), "plateaus");
    const lines = await page.locator("#znPlotCanvas").evaluate(({ data }) => data.map(({ line }) => line));
    assert.equal(new Set(lines.map(({ color }) => color)).size, 8);
    assert.ok(lines.every(({ dash }) => dash === "solid"));
    await enter("#znCellLabel", "Battery AS1");
    assert.equal(await page.locator("#znDataset option:checked").textContent(), "Battery AS1 (zn-zn)");
    await page.locator("#znStyle summary").click();
    await page.locator("#znColor").evaluate((field) => {
      field.value = "#223344";
      field.dispatchEvent(new Event("change"));
    });
    await page.selectOption("#znDash", "dot");
    await enter("#znLineWidth", "3");
    await page.selectOption("#znPhase", "1");
    await page.waitForFunction(() => {
      const { data } = document.getElementById("znPlotCanvas");
      return data?.length === 8 && data[0].name === "Battery AS1 - Negative" && data[0].line.color === "#223344" &&
        data[0].line.dash === "dot" && data[0].line.width === 3;
    });
    const plateauCsv = source.fromText(await download("#znOverlayCsv"), false);
    assert.equal(plateauCsv[0].cells.length, 16);
    assert.ok(plateauCsv[0].cells[1].includes("Battery AS1 - Negative"));
    await page.selectOption("#znPhase", "difference");
    await page.waitForFunction(() => {
      const { data, layout } = document.getElementById("znPlotCanvas");
      return layout?.yaxis.title.text === "Plateau difference [mV]" && data?.length === 8 &&
        data[0].name === "Battery AS1" && data[7].y[1] === null;
    });
    const differences = source.fromText(await download("#znOverlayCsv"), false);
    assert.equal(differences[0].cells.length, 16);
    assert.equal(differences[0].cells[1], "Battery AS1 - Plateau difference [mV]");
    assert.ok(Number(differences[1].cells[1]) > 39 && Number(differences[1].cells[1]) < 40);
    assert.equal(differences[1].cells[13], "0");
    assert.equal(differences[2].cells[14], "2");
    assert.equal(differences[2].cells[15], "");
    await page.selectOption("#znPlot", "polarization");
    assert.equal(await page.locator("#znPhase").inputValue(), "both");
    await page.selectOption("#znPlot", "plateaus");
    assert.equal(await page.locator("#znPhase").inputValue(), "difference");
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
    process.stdout.write("Desktop/mobile: workbook and CSV imports, Plotly traces, CE, source rows, multi-cell overlay and downloads passed.\n");

    await page.setViewportSize({ width: 1400, height: 900 });
    await page.locator('[data-view="symmetrical"]').click();
    await page.reload();
    const splitBooks = await page.evaluate(({ header, rows }) => {
      const create = (from, to) => {
        const wb = XLSX.utils.book_new();
        const points = rows.slice(from, to).map((cells, k) => [from + k + 1, ...cells]);
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["DataPoint", ...header], ...points]), "record");
        return XLSX.write(wb, { bookType: "xlsx", type: "base64" });
      };
      return [create(0, 7), create(7, rows.length)];
    }, { header, rows });
    for (const [k, name] of ["run.xlsx", "run_1.xlsx"].entries()) {
      await page.locator("#znFiles").setInputFiles({
        name, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: Buffer.from(splitBooks[k], "base64"),
      });
      if (k === 0) await page.waitForFunction(() => document.getElementById("znStatus").textContent.includes("7 source rows"));
    }
    await page.waitForFunction(() => document.getElementById("znStatus").textContent.includes("22 source rows"));
    assert.equal(await page.locator("#znDataset option").count(), 1);
    const joined = source.fromText(await download("#znRawCsv"), false).map(({ cells }) => cells);
    assert.equal(joined.length, 23);
    assert.deepEqual(Array.from(joined[0].slice(0, 3)), ["Source file", "Source row", "DataPoint"]);
    assert.deepEqual(Array.from(joined[7].slice(0, 3)), ["run.xlsx", "8", "7"]);
    assert.deepEqual(Array.from(joined[8].slice(0, 3)), ["run_1.xlsx", "2", "8"]);

    if (flags.split) {
      assert.ok(flags.url, "HTTP URL required to test the original split workbooks.");
      await page.setViewportSize({ width: 1400, height: 900 });
      await page.locator('[data-view="symmetrical"]').click();
      await page.reload();
      const firstPart = join(flags.split, "270119-1-3-362.xlsx");
      const secondPart = join(flags.split, "270119-1-3-362_1.xlsx");
      await page.locator("#znFiles").setInputFiles([secondPart, firstPart]);
      await page.waitForFunction(() => !document.getElementById("znImportStatus").textContent.startsWith("Reading"), null, { timeout: 240000 });
      assert.equal(await page.locator("#znDataset option").count(), 1, await page.locator("#znImportStatus").textContent());
      assert.equal(await page.locator("#znParts").textContent(), "2 files joined");
      assert.match(await page.locator("#znStatus").textContent(), /1368827 source rows/);
      assert.equal(await page.locator("#znDataset option:checked").textContent(), "270119-1-3-362.xlsx");
      await page.selectOption("#znPlot", "plateaus");
      await page.waitForFunction(() => document.getElementById("znPlotCanvas").data?.[0]?.x.length > 144);
      process.stdout.write(`Original split workbooks joined: ${await page.locator("#znStatus").textContent()}\n`);
    }

    if (flags.references) {
      assert.ok(flags.url, "HTTP URL required to test the large workbook worker.");
      const paths = (await readdir(flags.references)).filter((name) => /^(?:50|100|150) 270119-.*\.xlsx$/.test(name))
        .map((name) => join(flags.references, name));
      assert.equal(paths.length, 6);
      await page.setViewportSize({ width: 1400, height: 900 });
      await page.locator('[data-view="symmetrical"]').click();
      await page.reload();
      await page.locator("#znFiles").setInputFiles(paths.slice(0, 1));
      await page.waitForFunction(() => document.getElementById("znImportStatus").textContent.startsWith("Reading"));
      await page.locator("#znFiles").setInputFiles(paths.slice(1));
      await page.waitForFunction(() => document.getElementById("znDataset").options.length >= 2, null, { timeout: 180000 });
      await page.waitForFunction(() => document.getElementById("znPlotCanvas").data?.length >= 2);
      await page.waitForFunction(() => !document.getElementById("znImportStatus").textContent.startsWith("Reading"), null, { timeout: 420000 });
      assert.equal(await page.locator("#znDataset option").count(), 6, await page.locator("#znImportStatus").textContent());
      assert.ok(!(await page.locator("#znColumns").isVisible()));
      assert.equal(await page.locator("#znPlot").inputValue(), "overlay");
      await page.waitForFunction(() => document.getElementById("znPlotCanvas").data?.length === 4);
      const timings = await page.locator("#znPlotCanvas").evaluate(async (plot) => {
        const cycle = document.getElementById("znCycle");
        const timings = [];
        for (const id of ["2", "6", "5", "1"]) {
          const begin = performance.now();
          const painted = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(`Group ${id} did not reach the plot`)), 4000);
            const read = () => {
              if (!plot.data?.every(({ name }) => name.endsWith(`#${id}`))) return requestAnimationFrame(read);
              clearTimeout(timeout);
              resolve(Math.round(performance.now() - begin));
            };
            requestAnimationFrame(read);
          });
          cycle.value = id;
          cycle.dispatchEvent(new Event("change"));
          timings.push(await painted);
        }
        return timings;
      }, null, { timeout: 8000 });
      assert.ok(timings.every((ms) => ms < 500), `Slow cycle switches: ${timings.join(", ")} ms`);
      await page.locator("#znPlotCanvas").evaluate((plot) => Plotly.relayout(plot, { "xaxis.range": [0.2, 0.3] }));
      await page.waitForFunction(() => {
        const { data } = document.getElementById("znPlotCanvas");
        return data?.length === 4 && data.every(({ x }) => x[0] > 0.19 && x[0] <= 0.2 && x.at(-1) >= 0.3 && x.length > 350);
      });
      await page.locator("#znComparisonSummary").click();
      await page.click("#znCompareTime");
      await page.waitForFunction(() => {
        const { data, layout } = document.getElementById("znPlotCanvas");
        return layout?.xaxis.title.text.includes("Total elapsed") && data?.length === 4;
      });
      await page.click("#znCompareCycles");
      await page.click("#znCompareAll");
      await page.waitForFunction(() => document.getElementById("znPlotCanvas").data?.length === 6, null, { timeout: 120000 });
      assert.ok(!(await page.locator("#znStatus").textContent()).includes("unavailable"));
      assert.ok((await page.locator("#znReadout").textContent()).includes("Spread "));
      const curves = await page.locator("#znPlotCanvas").evaluate(({ data }) =>
        data.map(({ name, x, y }) => ({ name, count: x.length, start: x[0], min: Math.min(...y), max: Math.max(...y) })));
      assert.ok(curves.every(({ start, count, min, max }) => start === 0 && count < 4000 && min < 0 && max > 0));
      const exported = source.fromText(await download("#znOverlayCsv"), false);
      assert.equal(exported[0].cells.length, 12);
      assert.equal(exported.length, 14464);
      const png = await page.locator("#znPlotCanvas").evaluate((plot) => Plotly.toImage(plot, { format: "png" }).then((data) => data.length));
      assert.ok(png > 20000, "Overlay PNG is missing or unexpectedly small.");
      if (flags.screenshot) {
        await page.locator("#znComparisonSummary").click();
        await page.locator("#znPlotCanvas").screenshot({ path: flags.screenshot.replace(/\.png$/, "-references.png") });
      }
      assert.deepEqual(errors, []);
      process.stdout.write(`Four original workbooks: cycle switch ${timings.join("/")} ms; zoom and total-time overlay passed. Six-file overlay CSV includes ${exported.length - 1} samples per curve.\n`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
