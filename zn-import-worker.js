importScripts(`zn-analysis.js${self.location.search}`, `zn-source.js${self.location.search}`);
let tables;

self.onmessage = async ({ data: { id, action, params } }) => {
  try {
    if (action === "open") {
      const [file] = params;
      if (/\.xlsx?$/i.test(file.name)) importScripts("https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js");
      tables = await ZnSource.read(file, self.XLSX);
      self.postMessage({ id, value: ZnSource.summary(tables) });
    } else if (action === "analyze") {
      const [sheet, columns, options] = params;
      const { summary, input, transfers } = ZnAnalysis.displayResult(ZnAnalysis.analyze(tables[sheet].records, columns, options), true);
      self.postMessage({ id, value: { summary, input } }, transfers);
    } else if (action === "reanalyze") {
      const { summary, transfers } = ZnAnalysis.displayResult(ZnAnalysis.analyzePrepared(...params));
      self.postMessage({ id, value: summary }, transfers);
    } else if (action === "csv") {
      self.postMessage({ id, value: ZnSource.csvBlob(tables[params[0]], params[1]) });
    }
  } catch (error) {
    self.postMessage({ id, error: error.message || String(error) });
  }
};
