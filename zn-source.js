const ZnSource = (() => {
  const workerUrl = typeof document === "undefined" || !document.currentScript ? null : (() => {
    const source = new URL(document.currentScript.src);
    return new URL(`zn-import-worker.js${source.search}`, source);
  })();
  function csvRecords(text, delimiter) {
    const records = [];
    let cells = [];
    let cell = "";
    let quoted = false;
    let closed = false;
    let line = 1;
    let row = 1;
    const pushCell = () => {
      cells.push(cell);
      cell = "";
      closed = false;
    };
    const pushRecord = () => {
      pushCell();
      records.push({ row, cells });
      cells = [];
    };
    for (let k = 0; k < text.length; k++) {
      const char = text[k];
      if (char === '"' && quoted) {
        if (text[k + 1] === '"') {
          cell += '"';
          k++;
        } else {
          quoted = false;
          closed = true;
        }
      } else if (char === '"' && !cell && !closed) {
        quoted = true;
      } else if (char === "\r" || char === "\n") {
        const newline = char === "\r" && text[k + 1] === "\n" ? char + text[++k] : char;
        line++;
        if (quoted) cell += newline;
        else {
          pushRecord();
          row = line;
        }
      } else if (char === delimiter && !quoted) {
        pushCell();
      } else {
        if (!quoted && (closed || char === '"')) throw new Error(`Invalid CSV quoting at line ${line}.`);
        cell += char;
      }
    }
    if (quoted) throw new Error(`Unclosed quotation at line ${row}.`);
    if (cell || cells.length || closed) pushRecord();
    return records;
  }

  function fromText(text, isTsv) {
    const source = text.replace(/^\ufeff/, "");
    if (isTsv) return csvRecords(source, "\t");
    const header = source.split(/\r\n|\n|\r/).find((line) => line.trim()) || "";
    const outsideQuotes = header.replace(/"(?:[^"]|"")*"/g, "");
    const delimiter = ["\t", ";", ","].reduce((best, candidate) =>
      outsideQuotes.split(candidate).length > outsideQuotes.split(best).length ? candidate : best, ",");
    return csvRecords(source, delimiter);
  }

  function table(name, records) {
    const headerIndex = records.findIndex(({ cells }) => cells.some((value) => String(value ?? "").trim()));
    if (headerIndex < 0) return null;
    const headers = records[headerIndex].cells.map((value) => String(value ?? ""));
    const body = records.slice(headerIndex + 1);
    // Keep interior blank rows. They can represent missing samples or breaks.
    while (body.length && body.at(-1).cells.every((value) => value === "" || value == null)) body.pop();
    if (!body.length) return null;
    const width = body.reduce((max, { cells }) => Math.max(max, cells.length), headers.length);
    return { name, headers: Array.from({ length: width }, (_, index) => headers[index] || ""), records: body };
  }

  function readWorkbook(buffer, xlsx, repairRange) {
    const workbook = xlsx.read(buffer, { type: "array", dense: true, cellDates: false, cellText: false, cellHTML: false });
    return workbook.SheetNames.map((name) => {
      const sheet = workbook.Sheets[name];
      if (!Array.isArray(sheet)) repairRange?.(sheet);
      if (!sheet["!ref"]) return null;
      const offset = xlsx.utils.decode_range(sheet["!ref"]).s.r;
      const values = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true, blankrows: true });
      return table(name, values.map((cells, index) => ({ cells, row: offset + index + 1 })));
    }).filter(Boolean);
  }

  async function read(file, xlsx, repairRange) {
    if (/\.xlsx?$/i.test(file.name)) {
      if (!xlsx) throw new Error("Excel reader unavailable.");
      if (/\.xlsx$/i.test(file.name) && file.size > 16 * 1024 ** 2 && workerUrl && /^https?:$/.test(workerUrl.protocol)) {
        return new Promise((resolve, reject) => {
          const worker = new Worker(workerUrl);
          const finish = (callback, value) => {
            worker.terminate();
            callback(value);
          };
          worker.onmessage = ({ data }) => data.error ? finish(reject, new Error(data.error)) : finish(resolve, data.tables);
          worker.onerror = (error) => finish(reject, new Error(error.message || "Workbook reader failed."));
          worker.onmessageerror = () => finish(reject, new Error("Could not receive the parsed workbook."));
          worker.postMessage(file);
        });
      }
      return readWorkbook(await file.arrayBuffer(), xlsx, repairRange);
    }
    if (!/\.(csv|tsv)$/i.test(file.name)) throw new Error("Unsupported file type.");
    const parsed = table("Data", fromText(await file.text(), /\.tsv$/i.test(file.name)));
    return parsed ? [parsed] : [];
  }

  function mapping(table) {
    const headers = table.headers.map((value) => value.trim().replace(/_/g, " ").replace(/[\u00b5\u03bc]/g, "u")
      .replace(/\s*\/\s*(ms|s|min|h|V|mV|A|mA|uA)$/i, " ($1)"));
    function find(regex) {
      const hits = headers.flatMap((header, index) => regex.test(header) ? [index] : []);
      return hits.length === 1 ? hits[0] : null;
    }
    const time = find(/^(?:(?:total|elapsed|experiment|test)\s+time|time elapsed)(?:\s*\W.*)?$/i)
      ?? find(/^(?:seconds|(?:time|t)(?:\s*[([]\s*(?:ms|s|min|h)\s*[\])])?)$/i);
    const voltage = find(/^(?:(?:dc|cell)\s+)?(?:voltage|potential|ewe|e|v)(?:\s*[([]\s*(?:mV|V)\s*[\])])?$/i)
      ?? find(/^(?:dc\s+)?working\s+electrode(?:\s+(?:potential|voltage))?(?:\s*[([]\s*(?:mV|V)\s*[\])])?$/i);
    const current = find(/^(?:(?:dc|measured|cell|working electrode|we)\s+)?(?:current|i|<i>)(?:\s*[([]\s*(?:uA|mA|A)\s*[\])])?$/i);
    const unit = (index, regex) => index === null ? "" : headers[index].match(regex)?.[1]?.toLowerCase() || "";
    const timeUnit = unit(time, /[([]\s*(ms|s|min|h|d|sec(?:onds?)?|hours?|minutes?)\s*[\])]/i);
    const voltageUnit = unit(voltage, /[([]\s*(mV|V)\s*[\])]/i);
    const currentUnit = unit(current, /[([]\s*(uA|mA|A)\s*[\])]/i);
    const timeSamples = time === null ? [] : table.records.slice(0, 30).map(({ cells }) => cells[time])
      .filter((value) => value !== "" && value != null);
    return {
      time, voltage, current,
      step: find(/^step (?:number|id)$/i) ?? find(/^step (?:index|no\.?)$/i),
      type: find(/^(?:step (?:type|name|status)|status|state)$/i),
      cycle: find(/^cycle(?: index| number| id)?$/i),
      timeUnit: /^sec/.test(timeUnit) || headers[time]?.toLowerCase() === "seconds" ? "s"
        : /^hour/.test(timeUnit) ? "h" : /^minute/.test(timeUnit) ? "min" : timeUnit ||
        (timeSamples.length && timeSamples.every((value) => ZnAnalysis.seconds(value, "duration") !== null) ? "duration" : ""),
      voltageUnit: ({ v: "V", mv: "mV" })[voltageUnit] || "",
      currentUnit: ({ a: "A", ma: "mA", ua: "uA" })[currentUnit] || "",
    };
  }

  return { read, table, fromText, readWorkbook, mapping };
})();
