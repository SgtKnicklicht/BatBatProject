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
      return readWorkbook(await file.arrayBuffer(), xlsx, repairRange);
    }
    if (!/\.(csv|tsv)$/i.test(file.name)) throw new Error("Unsupported file type.");
    const parsed = table("Data", fromText(await file.text(), /\.tsv$/i.test(file.name)));
    return parsed ? [parsed] : [];
  }

  function csvBlob(table, { sourceFile, includeHeader = true } = {}) {
    const cell = (value) => {
      const text = String(value ?? "");
      return /[",\r\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const chunks = [];
    const prefix = sourceFile === undefined ? [] : [sourceFile];
    let lines = includeHeader ? [[...(prefix.length ? ["Source file"] : []), "Source row", ...table.headers].map(cell).join(",")] : [];
    for (const { row, cells } of table.records) {
      lines.push([...prefix, row, ...Array.from({ length: table.headers.length }, (_, k) => cells[k])].map(cell).join(","));
      if (lines.length === 8192) {
        chunks.push(lines.join("\n") + "\n");
        lines = [];
      }
    }
    if (lines.length) chunks.push(lines.join("\n") + (sourceFile === undefined ? "" : "\n"));
    return new Blob(chunks, { type: "text/csv;charset=utf-8" });
  }

  function summary(tables) {
    return tables.map((table) => {
      const { name, headers, records } = table;
      const columns = mapping(table);
      const point = headers.findIndex((header) => /^data\s*point(?:\s*(?:id|no\.?))?$/i.test(header.trim()));
      const boundary = ({ cells }) => ({ point: ZnAnalysis.number(cells[point]), time: ZnAnalysis.seconds(cells[columns.time], columns.timeUnit) });
      const first = boundary(records[0]);
      const last = boundary(records.at(-1));
      const sequential = Number.isSafeInteger(first.point) && Number.isSafeInteger(last.point) &&
        records.every(({ cells }, k) => ZnAnalysis.number(cells[point]) === first.point + k);
      return { name, headers, mapping: columns, first, last, sequential, count: records.length };
    });
  }

  function partName(name) {
    const match = /^(.*?)(?:_([1-9]\d*))?\.xlsx$/i.exec(name);
    return match && { key: match[1].toLowerCase(), index: Number(match[2] || 0) };
  }

  function continuous(before, after) {
    return /^record$/i.test(before.name) && /^record$/i.test(after.name) &&
      before.headers.length === after.headers.length &&
      before.headers.every((name, k) => name.trim().toLowerCase() === after.headers[k].trim().toLowerCase()) &&
      before.mapping.timeUnit === after.mapping.timeUnit && before.mapping.voltageUnit === after.mapping.voltageUnit &&
      before.mapping.currentUnit === after.mapping.currentUnit &&
      before.sequential && after.sequential && after.first.point === before.last.point + 1 &&
      before.last.time !== null && after.first.time !== null && after.first.time >= before.last.time;
  }

  function workerClient() {
    const worker = new Worker(workerUrl);
    const pending = new Map();
    let next = 0;
    let stopped = false;
    const close = (message = "Workbook was closed.") => {
      worker.terminate();
      stopped = true;
      for (const { reject } of pending.values()) reject(new Error(message));
      pending.clear();
    };
    worker.onmessage = ({ data: { id, error, value } }) => {
      const task = pending.get(id);
      pending.delete(id);
      if (error) task?.reject(new Error(error));
      else task?.resolve(value);
    };
    worker.onerror = ({ message }) => close(message || "Workbook worker failed.");
    worker.onmessageerror = () => close("Could not receive workbook data.");
    const call = (action, params) => new Promise((resolve, reject) => {
      if (stopped) return reject(new Error("Workbook worker is no longer available. Reimport to continue."));
      const id = ++next;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, action, params });
    });
    return { call, close };
  }

  let parseQueue = Promise.resolve();

  async function borrowWorkbook(file) {
    const previous = parseQueue;
    let unlock;
    parseQueue = new Promise((resolve) => { unlock = resolve; });
    await previous;
    let client;
    function release() {
      client?.close();
      unlock();
    }
    try {
      client = workerClient();
      const tables = await client.call("open", [file]);
      return { tables, call: client.call, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  async function open(file, xlsx, repairRange) {
    if (file.size < 4 * 1024 ** 2 || !workerUrl || !/^https?:$/.test(workerUrl.protocol) || typeof Worker !== "function") {
      const tables = await read(file, xlsx, repairRange);
      return { tables: summary(tables),
        analyze: (sheet, columns, settings) => ZnAnalysis.displayResult(ZnAnalysis.analyze(tables[sheet].records, columns, settings)).summary,
        prepare(sheet, columns, settings) {
          const { summary: result, input } = ZnAnalysis.displayResult(ZnAnalysis.analyze(tables[sheet].records, columns, settings), true);
          return { series: result.series, input };
        },
        rawCsv: (sheet, options) => csvBlob(tables[sheet], options), release() {}, close() {} };
    }
    // Expanded XLSX cells exist only during one import. Normalized columns survive in compact buffers.
    let parsed = await borrowWorkbook(file);
    const { tables } = parsed;
    let prepared = null;
    let closed = false;
    let analyses = Promise.resolve();
    function release() {
      parsed?.release();
      parsed = null;
    }
    function analyze(sheet, columns, settings) {
      const key = JSON.stringify([sheet, columns]);
      const next = analyses.then(async () => {
        if (closed) throw new Error("Workbook was closed.");
        if (prepared?.key === key) {
          const worker = workerClient();
          try {
            const result = await worker.call("reanalyze", [prepared.data, settings]);
            prepared.data.series = result.series;
            return result;
          } finally {
            worker.close();
          }
        }
        const workbook = parsed || await borrowWorkbook(file);
        parsed = null;
        try {
          const { summary: result, input } = await workbook.call("analyze", [sheet, columns, settings]);
          prepared = { key, data: { series: result.series, input } };
          return result;
        } finally {
          workbook.release();
        }
      });
      analyses = next.catch(() => {});
      return next;
    }
    async function prepare(sheet, columns, settings) {
      if (prepared?.key !== JSON.stringify([sheet, columns])) await analyze(sheet, columns, settings);
      return prepared.data;
    }
    async function rawCsv(sheet, options) {
      const workbook = await borrowWorkbook(file);
      try {
        return await workbook.call("csv", [sheet, options]);
      } finally {
        workbook.release();
      }
    }
    return { tables, analyze, prepare, rawCsv, release, close() { closed = true; release(); prepared = null; } };
  }

  function joined(parts) {
    const base = parts[0];
    return {
      async analyze(sheet, columns, settings) {
        if (sheet !== base.sheet) return base.source.analyze(sheet, columns, settings);
        const prepared = [];
        for (const part of parts) prepared.push(await part.source.prepare(part.sheet, columns, settings));
        if (!workerUrl || !/^https?:$/.test(workerUrl.protocol) || typeof Worker !== "function") {
          return ZnAnalysis.displayResult(ZnAnalysis.analyzePrepared(prepared, settings)).summary;
        }
        const worker = workerClient();
        try {
          return await worker.call("reanalyze", [prepared, settings]);
        } finally {
          worker.close();
        }
      },
      async rawCsv(sheet) {
        if (sheet !== base.sheet) return base.source.rawCsv(sheet);
        const chunks = [];
        for (const [k, part] of parts.entries()) {
          chunks.push(await part.source.rawCsv(part.sheet, { sourceFile: part.name, includeHeader: k === 0 }));
        }
        return new Blob(chunks, { type: "text/csv;charset=utf-8" });
      },
      close() { for (const part of parts) part.source.close(); },
    };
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

  return { open, read, table, fromText, readWorkbook, mapping, summary, csvBlob, partName, continuous, joined };
})();
