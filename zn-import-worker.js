self.onmessage = async ({ data: file }) => {
  try {
    importScripts("https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js", `zn-source.js${self.location.search}`);
    const tables = ZnSource.readWorkbook(await file.arrayBuffer(), self.XLSX);
    self.postMessage({ tables });
  } catch (error) {
    self.postMessage({ error: error.message || String(error) });
  }
};
