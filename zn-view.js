function bindZnView({ xlsx, repairRange, filesFromDropEvent, downloadText, downloadBlob, toCsv, safeName }) {
  const get = (name) => document.getElementById(`zn${name}`);
  const view = document.getElementById("zn");
  const canvas = get("PlotCanvas");
  const columns = { time: "Time", voltage: "Voltage", current: "Current", step: "Step", type: "Type", cycle: "CycleColumn" };
  const units = { timeUnit: "TimeUnit", voltageUnit: "VoltageUnit", currentUnit: "CurrentUnit" };
  const inputs = {
    area: "Area", diameter: "Diameter", electrolyte: "Electrolyte", substrate: "Substrate",
    zeroMa: "ZeroMa", maxGap: "MaxGap", startSign: "StartSign", platingSign: "PlatingSign", orientation: "Orientation",
    cutoff: "Cutoff", cutoffTolerance: "CutoffTolerance", coating: "Coating", plateauFrom: "PlateauFrom",
    plateauTo: "PlateauTo", plateauMethod: "PlateauMethod", plateauDrift: "PlateauDrift",
    dipWindow: "DipWindow", dipThreshold: "DipThreshold", collapse: "Collapse",
  };
  const defaults = {
    area: "", diameter: "", electrolyte: "", substrate: "", zeroMa: "0", maxGap: "",
    startSign: "", platingSign: "", orientation: "", cutoff: "", cutoffTolerance: "0", coating: true, plateauFrom: "30",
    plateauTo: "70", plateauMethod: "fixed", plateauDrift: "5", dipWindow: "25", dipThreshold: "1", collapse: "",
  };
  const colors = { a: "#087f74", b: "#a54f09", pale: "#66758c", alert: "#cb263f" };
  const seriesColors = [colors.a, "#2866b1", "#b54914", "#7848ad", "#536e19", "#ad3369", "#88591a", "#323f59"];
  const areaCapacityUnit = "mAh/cm\u00b2";
  const currentDensityUnit = "mA/cm\u00b2";
  const format = (value) => Number.isFinite(value) ? Number(value.toPrecision(6)).toString() : "";
  const sessions = Object.fromEntries(["asymmetric", "symmetric"].map((mode) => [mode, {
    mode, files: [], selected: "", referenceId: "", comparisons: new Map(), loading: false, importStatus: "", plot: "time", focus: false,
    comparisonEdited: false, plotEdited: false, importQueue: [], paletteIndex: 0,
    plotStyle: { width: 2, markers: "auto", legend: true, phase: "both" },
  }]));
  let session = sessions.asymmetric;
  let nextId = 1;
  let rendered = null;
  let overlaySources = [];
  let plottedMetrics = [];
  let timeDisplay = null;
  let zoomRequest = 0;
  let plotQueue = Promise.resolve();
  let plotVersion = 0;
  let tableKey = "";
  let comparisonKey = "";
  const optionMaps = new WeakMap();
  const seriesCache = new WeakMap();

  function divergingFields() {
    const asym = session.mode === "asymmetric";
    for (const id of ["SubstrateField", "PlatingField", "OrientationField", "CutoffField",
      "CutoffToleranceField", "CoatingField", "DipWindowField", "DipThresholdField"]) {
      get(id).hidden = !asym;
    }
    for (const id of ["StartField", "CollapseField"]) get(id).hidden = asym;
    const ceOption = get("Plot").querySelector('[value="ce"]');
    ceOption.disabled = ceOption.hidden = !asym;
    if (!asym && get("Plot").value === "ce") get("Plot").value = "time";
  }

  function optionsFor(select, options, value) {
    const key = JSON.stringify(options);
    if (optionMaps.get(select) !== key) {
      select.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
      optionMaps.set(select, key);
    }
    select.value = String(value ?? "");
  }

  function setupTable(file) {
    return file?.tables[file.sheet];
  }

  function refreshFields() {
    const { files, selected, referenceId } = session;
    const file = currentFile();
    const table = setupTable(file);
    optionsFor(get("Dataset"), files.map((entry) => [entry.id, datasetLabel(entry)]), selected);
    optionsFor(get("Sheet"), file?.tables.map(({ name }, index) => [index, name]) || [], file?.sheet);
    const partCount = file?.parts?.length || 0;
    get("Parts").textContent = partCount > 1 && file.sheet === file.parts[0].sheet ? `${partCount} files joined` : "";
    get("Remove").textContent = partCount > 1 ? "Remove dataset" : "Remove file";
    get("Dataset").disabled = get("Sheet").disabled = get("Remove").disabled = !file;
    get("RawCsv").disabled = !table;
    optionsFor(get("Reference"), [["", "None"], ...files.filter(({ id }) => id !== selected).map((entry) => [entry.id, datasetLabel(entry)])], referenceId);
    get("Reference").disabled = files.length < 2;
    get("ReferenceField").hidden = session.mode !== "asymmetric";
    get("CellLabel").value = file?.label ?? "";
    get("CellLabel").disabled = !file;
    for (const [key, id] of Object.entries(inputs)) {
      const field = get(id);
      if (field.type === "checkbox") field.checked = file?.settings[key] ?? defaults[key];
      else field.value = file?.settings[key] ?? defaults[key];
      field.disabled = !file;
    }
    divergingFields();
    const choices = table?.headers.map((value, index) => [index, `${index + 1}. ${value || "(unnamed)"}`]) || [];
    for (const [key, id] of Object.entries(columns)) {
      const field = get(id);
      optionsFor(field, [["", "Not mapped"], ...choices], table?.mapping[key]);
      field.disabled = !table;
    }
    for (const [key, id] of Object.entries(units)) {
      get(id).value = table?.mapping[key] ?? "";
      get(id).disabled = !table;
    }
    const mapping = table?.mapping;
    const canMap = file && (!mapping || !mapping.timeUnit || !mapping.voltageUnit || !mapping.currentUnit);
    get("Columns").hidden = !canMap && !file?.manualMapping;
    get("Columns").open = Boolean(canMap || file?.manualMapping);
    const styled = files.find(({ id }) => id === get("StyleDataset").value) || file;
    optionsFor(get("StyleDataset"), files.map((entry) => [entry.id, datasetLabel(entry)]), styled?.id);
    for (const id of ["StyleDataset", "Color", "Dash"]) get(id).disabled = !styled;
    get("Color").value = styled?.color || seriesColors[0];
    get("Dash").value = styled?.dash || "solid";
    get("LineWidth").value = session.plotStyle.width;
    get("Markers").value = session.plotStyle.markers;
    get("Legend").checked = session.plotStyle.legend;
  }

  function cacheSettings(file) {
    const table = setupTable(file);
    const m = table.mapping;
    const raw = file.settings;
    const toNumber = ZnAnalysis.number;
    const parsed = Object.fromEntries([
      "area", "diameter", "zeroMa", "maxGap", "cutoff", "cutoffTolerance", "plateauFrom", "plateauTo",
      "dipWindow", "dipThreshold", "collapse", "plateauDrift",
    ].map((key) => [key, toNumber(raw[key])]));
    const { area, diameter, zeroMa, maxGap, cutoff, cutoffTolerance, plateauFrom, plateauTo, dipWindow, dipThreshold, collapse, plateauDrift } = parsed;
    const effectiveArea = area ?? (diameter > 0 ? Math.PI * (diameter / 20) ** 2 : null);
    const [time, voltage, current] = [m.time, m.voltage, m.current];
    if ([time, voltage, current].some((value) => value === null) ||
        !m.timeUnit || !m.voltageUnit || !m.currentUnit || new Set([time, voltage, current]).size !== 3) {
      return { error: "Map distinct elapsed time, voltage and measured current columns with their units." };
    }
    const invalid = (key, valid) => raw[key] !== "" && !valid;
    if (invalid("area", area > 0) || invalid("diameter", diameter > 0) || (area !== null && diameter !== null)) {
      return { error: "Enter either a positive electrode area or a positive disc diameter." };
    }
    if (!(zeroMa >= 0 && zeroMa !== null) || invalid("maxGap", maxGap > 0)) {
      return { error: "Rest tolerance must be nonnegative and max. integration gap must be positive." };
    }
    if (plateauFrom === null || plateauTo === null || plateauFrom < 0 || plateauTo > 100 || plateauFrom >= plateauTo) {
      return { error: "Set a plateau window between 0 and 100% with start below end." };
    }
    if (raw.plateauMethod === "auto" && (!(plateauDrift > 0) || plateauTo - plateauFrom < 20)) {
      return { error: "Set a positive voltage spread and a search window at least 20% of the phase." };
    }
    if (raw.mode === "asymmetric" && (invalid("cutoff", cutoff !== null) || cutoffTolerance === null || cutoffTolerance < 0 ||
        dipWindow === null || dipWindow <= 0 || dipWindow > 100 || invalid("dipThreshold", dipThreshold > 0))) {
      return { error: "Check the stripping cutoff, nonnegative tolerance and dip window settings." };
    }
    if (raw.mode === "symmetric" && invalid("collapse", collapse > 0)) return { error: "Voltage drop review threshold must be positive." };
    return { ...raw, ...parsed, area: effectiveArea, startSign: toNumber(raw.startSign),
      platingSign: toNumber(raw.platingSign), capacitySamples: false };
  }

  async function analyzeFile(file) {
    const table = setupTable(file);
    const settings = cacheSettings(file);
    const cache = { table, settings, result: null, pending: !settings.error };
    file.cache = cache;
    if (cache.pending) {
      try {
        cache.result = await file.source.analyze(file.sheet, table.mapping, settings);
      } catch (error) {
        cache.settings = { error: error.message || "Could not analyze workbook." };
      } finally {
        cache.pending = false;
      }
    }
  }

  function refreshAnalysis(file) {
    const done = analyzeFile(file);
    tableKey = "";
    comparisonKey = "";
    render();
    const target = session;
    done.then(() => {
      if (target !== session || !view.classList.contains("active")) return;
      tableKey = "";
      comparisonKey = "";
      render();
    });
  }

  async function mergeContinuation(target, entry, errors) {
    const suffix = ZnSource.partName(entry.name);
    if (!suffix) return entry;
    const related = target.files.filter((file) => ZnSource.partName(file.name)?.key === suffix.key);
    const roots = related.filter(({ name }) => ZnSource.partName(name).index === 0);
    if (roots.length !== 1) return entry;
    const [base] = roots;
    const partOf = (file) => ({ name: file.name, source: file.source, table: setupTable(file), sheet: file.sheet });
    const parts = base.parts ? [...base.parts] : [partOf(base)];
    const added = [];
    for (let index = parts.length; ; index++) {
      const candidates = related.filter(({ name }) => ZnSource.partName(name).index === index);
      if (candidates.length !== 1) break;
      const next = candidates[0];
      const part = partOf(next);
      if (!next.cache.result || next.cache.result.backwards || !ZnSource.continuous(parts.at(-1).table, part.table)) {
        errors.push(`${next.name}: continuation not confirmed; kept separate.`);
        break;
      }
      parts.push(part);
      added.push(next);
    }
    if (!added.length || !base.cache.result || base.cache.result.backwards) return entry;
    const merged = { ...base, parts, source: ZnSource.joined(parts), label: base.label || added.find((file) => file.label)?.label };
    await analyzeFile(merged);
    if (![base, ...added].every((file) => target.files.includes(file))) return entry;
    if (!merged.cache.result || merged.cache.result.backwards ||
        merged.cache.result.series.t.length !== parts.reduce((sum, { table }) => sum + table.count, 0)) {
      errors.push(`${base.name}: joined analysis could not be verified; kept separate.`);
      return entry;
    }
    const excluded = new Set(added.map(({ id }) => id));
    if (excluded.has(target.selected)) target.selected = merged.id;
    if (excluded.has(target.referenceId)) target.referenceId = target.selected === merged.id ? "" : merged.id;
    for (const id of excluded) {
      if (target.comparisons.has(id) && !target.comparisons.has(merged.id)) target.comparisons.set(merged.id, 0);
      target.comparisons.delete(id);
    }
    target.files = target.files.filter(({ id }) => !excluded.has(id)).map((file) => file === base ? merged : file);
    tableKey = "";
    comparisonKey = "";
    return entry === base || excluded.has(entry.id) ? merged : entry;
  }

  async function importFiles(incoming, target = session) {
    target.importQueue.push(...incoming);
    if (!target.importQueue.length || target.loading) return;
    target.loading = true;
    target.importStatus = "Reading files...";
    if (target === session) get("ImportStatus").textContent = target.importStatus;
    const errors = [];
    let index = 0;
    while (target.importQueue.length) {
      const file = target.importQueue.shift();
      index++;
      target.importStatus = `Reading ${index}/${index + target.importQueue.length}: ${file.name}`;
      if (target === session) get("ImportStatus").textContent = target.importStatus;
      let source;
      try {
        source = await ZnSource.open(file, xlsx, repairRange);
        const { tables } = source;
        if (!tables.length) throw new Error("No records found.");
        const preferred = tables.findIndex((table) => /^record(?:s|[_ -]?\d+)?$/i.test(table.name) &&
          table.mapping.time !== null && table.mapping.current !== null && table.mapping.voltage !== null);
        const suitable = tables.findIndex(({ mapping }) => mapping.time !== null && mapping.voltage !== null && mapping.current !== null);
        const preset = target.mode === "symmetric" ? { plateauMethod: "auto", plateauFrom: "10", plateauTo: "90" } : {};
        let entry = { id: String(nextId++), name: file.name, source, tables, sheet: Math.max(0, preferred < 0 ? suitable : preferred),
          settings: { ...defaults, ...preset, mode: target.mode }, cycle: 1,
          color: seriesColors[target.paletteIndex++ % seriesColors.length], dash: "solid" };
        await analyzeFile(entry);
        source.release();
        target.files.push(entry);
        entry = await mergeContinuation(target, entry, errors);
        if (!target.selected || (!target.comparisonEdited && entry.cache.result?.rows.length &&
            !target.files.find(({ id }) => id === target.selected)?.cache.result?.series.t.length)) target.selected = entry.id;
        if (!target.comparisonEdited && target.comparisons.size < 4 && entry.cache.result && !entry.cache.result.backwards) {
          target.comparisons.set(entry.id, 0);
          if (target.comparisons.size === 2 && !target.plotEdited && target.files.filter((file) =>
            target.comparisons.has(file.id) && file.cache.result?.rows.length).length >= 2) target.plot = "overlay";
        }
        if (target === session && view.classList.contains("active")) {
          get("Plot").value = target.plot;
          refreshFields();
          render();
        }
      } catch (error) {
        source?.close();
        errors.push(`${file.name}: ${error.message}`);
      }
    }
    target.importStatus = errors.join(" ");
    target.loading = false;
    if (target === session && view.classList.contains("active")) {
      get("Plot").value = target.plot;
      get("ImportStatus").textContent = target.importStatus;
      refreshFields();
      render();
    }
  }

  function labels(settings) {
    return settings.mode === "asymmetric" ? ["Plating", "Stripping"] : ["Positive", "Negative"];
  }

  function cellName(file) {
    return file.label || file.name;
  }

  function datasetLabel(file) {
    return file.label ? `${file.label} (${file.name.replace(/\.[^.]+$/, "")})` : file.name;
  }

  function phaseFor(row, index, mode) {
    const phases = [row.first, row.second].filter(Boolean);
    return mode === "asymmetric" ? row[index ? "second" : "first"] : phases.find((phase) => phase.kind === (index ? -1 : 1));
  }

  function groupOptions(results) {
    return results?.rows.map((row) => {
      const state = row.complete ? "Paired" : !row.first || !row.second ? "Unpaired" : "Incomplete";
      const current = Math.abs((row.first || row.second).current);
      return [row.cycle, `#${row.cycle} - ${state} | ${Number(current.toPrecision(3))} mA`];
    }) ?? [];
  }

  function cycleFor(file, results, field) {
    if (!file || !results?.rows.length) {
      optionsFor(field, [], "");
      field.disabled = true;
      return null;
    }
    file.cycle = Math.min(file.cycle, results.rows.length);
    optionsFor(field, groupOptions(results), file.cycle);
    field.disabled = false;
    return results.rows[file.cycle - 1];
  }

  function normalizeCapacity(value, area) {
    return value == null ? null : value / (area || 1);
  }

  function line(name, x, y, color, { dash = "solid", mode = "lines", customdata, type = "scatter" } = {}) {
    return { type, mode, name, x, y, customdata, connectgaps: false, line: { color, dash, width: session.plotStyle.width, simplify: false },
      marker: { color, size: 6 }, hovertemplate: "%{x:.6g}, %{y:.6g}<extra>%{fullData.name}</extra>" };
  }

  function lineMode(automatic) {
    return session.plotStyle.markers === "on" || (session.plotStyle.markers === "auto" && automatic)
      ? "lines+markers" : "lines";
  }

  function groupBounds(group) {
    return [(group.first || group.second).startIndex, (group.second || group.first).endIndex + 1];
  }

  function sampleTime({ series, bounds, gap, relative }, range) {
    const { t, v, i, kind } = series;
    const [start, end] = bounds;
    const origin = relative ? t[start] : 0;
    const key = `${start}:${end}:${origin}:${gap}:${range || ""}`;
    const cache = seriesCache.get(series) || new Map();
    if (cache.has(key)) return cache.get(key);
    let lo = start;
    let hi = end;
    if (range) {
      const lower = origin + Math.min(...range) * 3600;
      const upper = origin + Math.max(...range) * 3600;
      while (lo < hi && !(t[lo] >= lower)) lo++;
      lo = Math.max(start, lo - 1);
      hi = lo;
      while (hi < end && !(t[hi] > upper)) hi++;
      hi = Math.min(end, hi + 1);
    }
    const x = [];
    const y = [];
    const current = [];
    const push = (index) => {
      x.push(index < 0 ? null : (t[index] - origin) / 3600);
      y.push(index < 0 ? null : v[index]);
      current.push(index < 0 || !Number.isFinite(i[index]) ? null : i[index]);
    };
    // Keep only measured values, including extrema and both sides of any gaps.
    const width = hi - lo <= 3500 ? 1 : Math.ceil((hi - lo) / 850);
    let first = -1;
    let low, high, last;
    let previous = -1;
    const flush = () => {
      if (first < 0) return;
      push(first);
      if (last !== first) {
        const a = Math.min(low, high);
        const b = Math.max(low, high);
        if (a !== first && a !== last) push(a);
        if (b !== a && b !== first && b !== last) push(b);
        push(last);
      }
      first = -1;
    };
    for (let k = lo; k < hi; k++) {
      if (!Number.isFinite(t[k]) || !Number.isFinite(v[k])) {
        flush();
        if (x.length && x.at(-1) !== null) push(-1);
        previous = -1;
        continue;
      }
      if (previous >= 0 && t[k] - t[previous] > (gap ?? 0)) {
        flush();
        push(-1);
      } else if ((k - lo) % width === 0 || (previous >= 0 && kind[k] !== kind[previous])) {
        flush();
      }
      if (first < 0) first = low = high = k;
      if (v[k] < v[low]) low = k;
      if (v[k] > v[high]) high = k;
      last = previous = k;
    }
    flush();
    const value = { x, y, current };
    if (cache.size >= 8) cache.delete(cache.keys().next().value);
    cache.set(key, value);
    seriesCache.set(series, cache);
    return value;
  }

  function timeTrace(source, range) {
    const { name, gap, color, dash, relative } = source;
    const { x, y, current } = sampleTime(source, range);
    const raw = line(name, x, y, color, { dash,
      mode: lineMode(gap === null || x.length < 1000),
      customdata: current });
    raw.marker.size = 3;
    const axis = relative ? "Cycle time" : "Time";
    raw.hovertemplate = `${axis}: %{x:.6g} h<br>Voltage: %{y:.6g} mV<br>Current: %{customdata} mA<extra>%{fullData.name}</extra>`;
    return raw;
  }

  function phaseSelection(plot) {
    const phase = session.plotStyle.phase;
    return phase === "difference" && plot !== "plateaus" ? "both" : phase;
  }

  function metricYLabel(plot) {
    if (plot === "ce") return "CE [%]";
    return phaseSelection(plot) === "difference" ? "Plateau difference [mV]" : "Voltage [mV]";
  }

  function metricFileTag(plot) {
    return phaseSelection(plot) === "difference" ? "plateau_difference" : plot;
  }

  function plotFor(file, analysis, plot, name) {
    const { result, settings } = analysis;
    const { color, dash } = file;
    if (plot === "ce") {
      return [line(`${name} - ${settings.coating ? "Apparent CE" : "CE"}`, result.rows.map(({ cycle }) => cycle),
        result.rows.map(({ ce }) => ce), color, { dash, mode: lineMode(true) })];
    }
    if (plot === "polarization" && !settings.area) return [];
    const phase = phaseSelection(plot);
    const phaseLabels = labels(settings);
    if (phase === "difference") {
      const customdata = result.rows.map((row) => phaseLabels.map((_, index) =>
        phaseFor(row, index, settings.mode)?.window?.voltage ?? null));
      const trace = line(name, result.rows.map(({ cycle }) => cycle), result.rows.map(({ plateauDifference }) => plateauDifference),
        color, { dash, mode: lineMode(true), customdata });
      trace.hovertemplate = `Group %{x}<br>Plateau difference: %{y:.5g} mV<br>${phaseLabels[0]}: %{customdata[0]:.5g} mV<br>` +
        `${phaseLabels[1]}: %{customdata[1]:.5g} mV<extra>%{fullData.name}</extra>`;
      return [trace];
    }
    return phaseLabels.flatMap((label, index) => {
      if (phase !== "both" && Number(phase) !== index) return [];
      const phases = result.rows.map((row) => phaseFor(row, index, settings.mode));
      const x = plot === "polarization" ? phases.map((phase) => phase ? Math.abs(phase.current) / settings.area : null) :
        result.rows.map(({ cycle }) => cycle);
      const customdata = phases.map((phase, k) => [result.rows[k].cycle, phase?.current ?? null, phase?.window?.method ?? ""]);
      const trace = line(`${name} - ${label}`, x, phases.map((phase) => phase?.window?.voltage ?? null), color,
        { dash, customdata, mode: plot === "polarization" ? "markers" : lineMode(true) });
      trace.marker.symbol = index ? "diamond-open" : "circle";
      trace.marker.size = 5;
      trace.hovertemplate = "Group %{customdata[0]}<br>%{y:.5g} mV<br>%{customdata[1]:.5g} mA<br>%{customdata[2]}<extra>%{fullData.name}</extra>";
      return [trace];
    });
  }

  function highlight(focus) {
    const traces = [];
    const shapes = [];
    for (const [index, phase] of [focus?.first, focus?.second].entries()) {
      if (!phase) continue;
      const color = [colors.a, colors.b][index];
      const window = phase.window;
      if (window) {
        const x = [window.from / 3600, window.to / 3600];
        shapes.push({ type: "rect", xref: "x", yref: "paper", x0: x[0], x1: x[1], y0: 0, y1: 1,
          fillcolor: color, opacity: 0.1, line: { width: 0 }, layer: "below" });
        shapes.push({ type: "line", xref: "x", yref: "y", x0: x[0], x1: x[1], y0: window.voltage, y1: window.voltage,
          line: { color, width: 1.7, dash: "dash" } });
      }
      if (phase.dip) {
        const { point } = phase.dip;
        const marker = line("Candidate dip", [point.t / 3600], [point.v], colors.alert, { mode: "markers", customdata: [point.row] });
        marker.marker.symbol = "diamond";
        marker.hovertemplate = "Candidate dip: %{y:.6g} mV<br>Source row: %{customdata}<extra></extra>";
        traces.push(marker);
      }
    }
    if (focus?.restStartTime != null) {
      shapes.push({ type: "rect", xref: "x", yref: "paper", x0: focus.restStartTime / 3600,
        x1: focus.restEndTime / 3600, y0: 0, y1: 1, fillcolor: colors.pale, opacity: 0.12, line: { width: 0 }, layer: "below" });
    }
    return { shapes, traces };
  }

  function showPlot(traces, x, y, shapes = [], filename = "zn_cycling", revision = "", message = "No matching measurements", range) {
    const version = ++plotVersion;
    plotQueue = plotQueue.catch(() => {}).then(async () => {
      if (version !== plotVersion || !view.classList.contains("active")) return;
      if (!window.Plotly || !traces.some((trace) => trace.y.some((value, index) => value != null && trace.x[index] != null))) {
        window.Plotly?.purge(canvas);
        canvas.textContent = window.Plotly ? message : "Plotting library unavailable";
        return;
      }
      if (!canvas.data) canvas.replaceChildren();
      const compact = canvas.clientWidth < 480;
      await window.Plotly.react(canvas, traces, {
        width: canvas.clientWidth, height: canvas.clientHeight, margin: { t: 28, r: 16, b: session.plotStyle.legend ? 108 : 58, l: compact ? 59 : 72 },
        paper_bgcolor: "#fff", plot_bgcolor: "#fff", font: { color: "#182435", size: compact ? 11 : 13 },
        xaxis: { title: x, automargin: true, range }, yaxis: { title: y, automargin: true },
        showlegend: session.plotStyle.legend, legend: { orientation: "h", y: -0.22, x: 0, maxheight: 0.2 }, shapes, uirevision: revision,
      }, { responsive: true, displaylogo: false, toImageButtonOptions: { filename, format: "png" } });
      canvas.removeListener?.("plotly_relayout", refineZoom);
      canvas.on("plotly_relayout", refineZoom);
    }).catch(() => {
      if (version !== plotVersion) return;
      window.Plotly?.purge(canvas);
      canvas.textContent = "Could not render the plot.";
    });
  }

  function refineZoom(event) {
    const display = timeDisplay;
    if (!display || canvas.layout?.uirevision !== display.revision) return;
    const range = event["xaxis.range"] || [event["xaxis.range[0]"], event["xaxis.range[1]"]];
    const reset = event["xaxis.autorange"] === true;
    if (!reset && !range.every(Number.isFinite)) return;
    cancelAnimationFrame(zoomRequest);
    zoomRequest = requestAnimationFrame(() => {
      if (display !== timeDisplay || canvas.layout?.uirevision !== display.revision || !view.classList.contains("active")) return;
      const traces = display.sources.map((source) => sampleTime(source, reset ? undefined : range));
      window.Plotly.restyle(canvas, { x: traces.map(({ x }) => x), y: traces.map(({ y }) => y),
        customdata: traces.map(({ current }) => current) }, traces.map((_, k) => k))
        .catch(() => {});
    });
  }

  function metric(label, value, detail = "") {
    const item = document.createElement("div");
    const name = document.createElement("span");
    name.textContent = label;
    const text = document.createElement("strong");
    text.textContent = value === "" ? "Not available" : value;
    item.append(name, text);
    if (detail) {
      const small = document.createElement("small");
      small.textContent = detail;
      item.append(small);
    }
    return item;
  }

  function showReadout(row, settings, difference) {
    const target = get("Readout");
    target.replaceChildren();
    if (!row) return;
    const asym = settings.mode === "asymmetric";
    const [a, b] = [phaseFor(row, 0, settings.mode), phaseFor(row, 1, settings.mode)];
    for (const [index, phase] of [a, b].entries()) {
      if (!phase) continue;
      const window = phase.window;
      const auto = settings.plateauMethod === "auto";
      target.append(metric(`${labels(settings)[index]} ${auto ? "plateau" : "window median"} [mV]`, format(window?.voltage), window ?
        [window.spread == null ? "" : `Spread ${format(window.spread)} mV`, `Slope ${format(window.slope)} mV/h`].filter(Boolean).join(" | ") :
        auto ? "No stable segment found" : "No valid window within a single step"));
    }
    if (row.plateauDifference !== null) {
      target.append(metric(settings.plateauMethod === "auto" ? "Plateau separation [mV]" : "Window separation [mV]",
        format(row.plateauDifference)));
    }
    if (settings.area) {
      for (const [index, phase] of [a, b].entries()) {
        if (phase) target.append(metric(`${labels(settings)[index]} |j| [${currentDensityUnit}]`, format(Math.abs(phase.current) / settings.area),
          phase.capacity ? `Observed Q: ${format(phase.capacity.total / settings.area)} ${areaCapacityUnit}` : ""));
      }
    }
    if (row.throughput !== null) target.append(metric(`Observed throughput [${settings.area ? areaCapacityUnit : "mAh"}]`,
      format(normalizeCapacity(row.throughput, settings.area)), row.throughputComplete ? "Both directions counted" : "Coverage incomplete; both directions counted"));
    if (row.restStartRow !== null) target.append(metric("Observed rest [s]", format(row.restSeconds)));
    if (asym && a) target.append(metric("Candidate nucleation dip [mV]", format(a.dip?.depth),
      a.dip ? "" : "No resolved dip under these settings"));
    if (asym) target.append(metric(settings.coating ? "Apparent CE [%]" : "CE [%]", format(row.ce),
      row.ce === null ? row.complete ? "Requires integrated charge and a stripping endpoint meeting the cutoff" : row.status
        : `From observed intervals; ${format((a?.unobserved ?? 0) + (b?.unobserved ?? 0))} s of summed phase boundary/step gaps flagged`));
    if (difference !== null) target.append(metric("CE difference after rest [pp]", format(difference),
      "Selected no-rest reference minus selected paused test"));
  }

  function showTable(analysis, focus) {
    const target = get("Table");
    const key = `${session.selected}:${focus?.cycle}:${get("Results").open}`;
    if (!get("Results").open || !analysis?.result.rows.length) {
      target.replaceChildren();
      tableKey = "";
      return;
    }
    if (key === tableKey) return;
    tableKey = key;
    const { settings, result } = analysis;
    const headings = ["Group", ...labels(settings).map((value) => `${value} [mV]`), "Observed rest [s]"];
    if (settings.mode === "asymmetric") headings.push(settings.coating ? "Apparent CE [%]" : "CE [%]");
    headings.push("Status");
    const tableHead = target.createTHead();
    tableHead.replaceChildren(document.createElement("tr"));
    for (const value of headings) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = value;
      tableHead.rows[0].append(th);
    }
    while (target.tBodies.length) target.tBodies[0].remove();
    const body = target.createTBody();
    for (const row of result.rows) {
      const tr = body.insertRow();
      if (row === focus) tr.className = "zn-table-focus";
      const trigger = document.createElement("button");
      trigger.textContent = `#${row.cycle}`;
      trigger.type = "button";
      trigger.dataset.cycle = row.cycle;
      tr.insertCell().append(trigger);
      const values = [...[0, 1].map((index) => format(phaseFor(row, index, settings.mode)?.window?.voltage)),
        row.restStartRow === null ? "" : format(row.restSeconds)];
      if (settings.mode === "asymmetric") values.push(format(row.ce));
      for (const value of [...values, row.status]) tr.insertCell().textContent = value;
    }
  }

  function renderComparison(file, plot) {
    const others = session.files.filter((entry) => entry !== file);
    const panel = get("Comparison");
    panel.hidden = !file || !others.length;
    if (panel.hidden) return;
    const selected = others.filter(({ id }) => session.comparisons.has(id));
    get("ComparisonSummary").textContent = `Compare datasets (${selected.length + 1}/${session.files.length})`;
    get("CompareAll").disabled = selected.length === others.length;
    get("CompareNone").disabled = !selected.length;
    get("CompareCycles").setAttribute("aria-pressed", String(plot === "overlay"));
    get("CompareTime").setAttribute("aria-pressed", String(plot === "time"));
    get("ComparePlateaus").setAttribute("aria-pressed", String(plot === "plateaus"));
    const key = JSON.stringify([plot, others.map(({ id, name, label, sheet, cache, color }) =>
      [id, label || name, sheet, color, session.comparisons.get(id), cache?.result?.rows.length])]);
    if (comparisonKey === key) return;
    comparisonKey = key;
    get("CompareList").replaceChildren(...others.map((entry) => {
      const row = document.createElement("div");
      row.className = "zn-compare-row";
      const label = document.createElement("label");
      label.className = "toggle-row";
      label.title = entry.name;
      const box = document.createElement("input");
      box.type = "checkbox";
      box.dataset.cell = entry.id;
      box.checked = session.comparisons.has(entry.id);
      const title = document.createElement("span");
      title.textContent = cellName(entry);
      const swatch = document.createElement("span");
      swatch.className = "zn-swatch";
      swatch.style.backgroundColor = entry.color;
      swatch.setAttribute("aria-hidden", "true");
      label.append(box, swatch, title);
      const picker = document.createElement("select");
      picker.dataset.cycleFor = entry.id;
      picker.setAttribute("aria-label", `Group for ${cellName(entry)}`);
      picker.disabled = plot !== "overlay" || !box.checked || !entry.cache?.result?.rows.length;
      picker.hidden = plot !== "overlay";
      row.classList.toggle("zn-compare-row-simple", picker.hidden);
      const group = session.comparisons.get(entry.id);
      const items = box.checked ? groupOptions(entry.cache?.result) : [];
      optionsFor(picker, [["", "Same group"], ...items], group || "");
      if (group && !picker.value) optionsFor(picker, [["", "Same group"], ...items, [group, `#${group} unavailable`]], group);
      row.append(label, picker);
      return row;
    }));
  }

  function distinctName(file, files) {
    const name = cellName(file);
    if (!files.some((entry) => entry !== file && cellName(entry) === name)) return name;
    const label = datasetLabel(file);
    return files.some((entry) => entry !== file && datasetLabel(entry) === label) ? `${label} [${files.indexOf(file) + 1}]` : label;
  }

  function buildOverlay(file, analysis, focus, notices, relative, baseline, ref) {
    if (relative && !focus) return [];
    const entries = [{ file, analysis, focus }];
    for (const entry of session.files) {
      if (entry === file || (!session.comparisons.has(entry.id) && (relative || entry !== baseline))) continue;
      const comparison = entry === baseline ? ref : entry.cache;
      const cycle = session.comparisons.get(entry.id) || focus?.cycle;
      const match = comparison?.result?.rows[cycle - 1];
      if (relative && !match) notices.push(`${cellName(entry)}: group #${cycle} unavailable`);
      else if (!comparison?.result || comparison.result.backwards) notices.push(`${cellName(entry)}: voltage trace unavailable`);
      else entries.push({ file: entry, analysis: comparison, focus: match });
    }
    if (relative && entries.length > 1) {
      const firstPhase = focus.first || focus.second;
      if (entries.some(({ focus: match }) => {
        const phase = match.first || match.second;
        return phase.kind !== firstPhase.kind ||
          Math.abs(phase.current - firstPhase.current) > 0.05 * Math.max(Math.abs(phase.current), Math.abs(firstPhase.current));
      })) notices.push("Overlay includes different starting current directions or levels");
      if (entries.some(({ focus: match }) => !match.complete)) notices.push("Overlay includes unpaired or incomplete groups");
    }
    const compared = entries.map(({ file }) => file);
    return entries.map(({ file: entry, analysis: data, focus: match }) => {
      return {
        name: `${distinctName(entry, compared)}${relative ? ` #${match.cycle}` : ""}`,
        series: data.result.series, bounds: relative ? groupBounds(match) : [0, data.result.series.t.length],
        gap: data.result.plotGap, relative,
        color: entry.color, dash: entry.dash,
      };
    });
  }

  function render() {
    const file = currentFile();
    const baseline = referenceFile();
    const analysis = file?.cache;
    const ref = baseline?.cache;
    const result = analysis?.result;
    const settings = analysis?.settings;
    const plot = get("Plot").value;
    const phaseLabels = session.mode === "symmetric" ? ["Positive", "Negative"] : ["Plating", "Stripping"];
    get("PhaseField").hidden = !["plateaus", "polarization"].includes(plot);
    const phaseOptions = [["both", "Both"], ["0", phaseLabels[0]], ["1", phaseLabels[1]]];
    if (plot === "plateaus") phaseOptions.push(["difference", "Difference (absolute)"]);
    optionsFor(get("Phase"), phaseOptions, phaseSelection(plot));
    const focus = cycleFor(file, result, get("Cycle"));
    const reference = cycleFor(baseline, ref?.result, get("ReferenceCycle"));
    get("ReferenceCycleField").hidden = !baseline;
    get("FocusField").hidden = !focus || plot !== "time";
    get("MetricsCsv").disabled = !result?.rows.length;
    get("PlateauDriftField").hidden = get("PlateauMethod").value !== "auto";
    get("OverlayCsv").hidden = !["overlay", "plateaus", "polarization", "ce"].includes(plot);
    get("OverlayCsv").disabled = true;
    overlaySources = [];
    plottedMetrics = [];
    timeDisplay = null;
    const notices = [];
    rendered = null;
    if (!analysis || !result || result.backwards) {
      if (file && (settings?.error?.startsWith("Map") || result?.backwards)) {
        file.manualMapping = true;
        get("Columns").hidden = false;
        get("Columns").open = true;
      }
      renderComparison(file, plot);
      get("Status").textContent = analysis?.pending ? "Analyzing dataset..." : settings?.error || (result?.backwards ?
        `Elapsed time is negative or resets at source row ${result.backwards.row}. Select total time for one run only.` : "");
      showPlot([], "", "", [], undefined, "", file ? "No valid elapsed time trace" : "No Zn data loaded");
      showReadout(null);
      showTable(null);
      return;
    }
    notices.push(`${result.series.t.length} source rows | ${result.rows.length} analysis ${result.rows.length === 1 ? "group" : "groups"}`);
    const { missingTime, missingCurrent, missingVoltage } = result;
    if (missingTime || missingCurrent || missingVoltage) notices.push(`Missing/invalid samples: time ${missingTime}, current ${missingCurrent}, voltage ${missingVoltage}`);
    const { unknown } = result;
    if (unknown) notices.push(`${unknown} rows with unknown phase`);
    if (settings.mode === "asymmetric" && !settings.platingSign) notices.push("Select plating current sign");
    if (settings.maxGap === null && plot === "ce") notices.push("Set max. integration gap for CE");
    if (settings.mode === "asymmetric" && (settings.cutoff === null || !settings.orientation)) notices.push("Set voltage polarity and stripping cutoff for CE");
    if (result.drops.length) notices.push("Voltage drops flagged for review; not a short-circuit diagnosis");
    const overlay = ref?.result && !ref.result.backwards;
    if (baseline && !overlay) notices.push("Reference unavailable for this plot");
    const difference = overlay ? ZnAnalysis.compareRest(focus, reference, settings, ref.settings) : null;
    rendered = result.rows.length ? { file, analysis, focus, difference, baseline, ref, reference } : null;
    renderComparison(file, plot);
    if (plot === "overlay" || plot === "time") {
      const relative = plot === "overlay";
      const sources = buildOverlay(file, analysis, focus, notices, relative, baseline, ref);
      overlaySources = relative ? sources : [];
      if (overlaySources.length) notices.unshift(`${overlaySources.length} ${overlaySources.length === 1 ? "curve" : "curves"}`);
      else if (sources.length > 1) notices.unshift(`${sources.length} curves`);
      get("OverlayCsv").disabled = !overlaySources.length;
      get("Status").textContent = notices.join(" | ");
      const highlights = relative ? { shapes: [], traces: [] } : highlight(focus);
      const marks = relative ? [] : result.drops;
      if (marks.length) {
        const flags = line(`${cellName(file)} - review`, marks.map(({ t }) => t / 3600), marks.map(({ v }) => v), colors.alert, { mode: "markers" });
        flags.marker.symbol = "triangle-up";
        highlights.traces.push(flags);
      }
      let range;
      if (!relative && focus && get("Focus").checked) {
        const start = (focus.first || focus.second).start.t / 3600;
        const end = (focus.second || focus.first).end.t / 3600;
        const pad = (end - start) * 0.04 || 0.0001;
        range = [Math.max(0, start - pad), end + pad];
      }
      const revision = `${file.id}:${file.sheet}:${plot}:${sources.map(({ name }) => name).join("|")}:${range || ""}`;
      timeDisplay = { sources, revision };
      showPlot([...sources.map((source) => timeTrace(source, range)), ...highlights.traces],
        relative ? "Elapsed time from group start [h]" : "Total elapsed time [h]", "Voltage [mV]",
        highlights.shapes, `${safeName(file.name)}_zn_${plot}`, revision, "No voltage trace available", range);
      showReadout(focus, settings, difference);
      showTable(analysis, focus);
      return;
    }
    const compared = [file, ...session.files.filter((entry) => entry !== file && session.comparisons.has(entry.id))];
    for (const entry of compared) {
      if (!entry.cache?.result?.rows.length || entry.cache.result.backwards) notices.push(`${cellName(entry)}: no analysis groups`);
      else if (plot === "polarization" && !entry.cache.settings.area) notices.push(`${cellName(entry)}: no electrode area`);
    }
    const x = plot === "polarization" ? `Median current density |j| [${currentDensityUnit}]` : "Analysis group";
    const y = metricYLabel(plot);
    const traces = compared.flatMap((entry) => entry.cache?.result && !entry.cache.result.backwards
      ? plotFor(entry, entry.cache, plot, distinctName(entry, compared)) : []);
    plottedMetrics = traces;
    get("OverlayCsv").disabled = !traces.some((trace) => trace.y.some(Number.isFinite));
    if (compared.length > 1 && plot === "plateaus") notices.unshift("Compared by group number, not by current");
    const message = plot === "ce" ? "No cycle has a verifiable CE" :
      plot === "polarization" ? "No matching measurements with an electrode area" :
      phaseSelection(plot) === "difference" ? "No groups with two valid plateau values" : "No matching measurements";
    get("Status").textContent = notices.join(" | ");
    showPlot(traces, x, y, [], `${safeName(file.name)}_zn_${metricFileTag(plot)}`,
      `${file.id}:${file.sheet}:${plot}:${compared.map(({ id }) => id).join("|")}:${phaseSelection(plot)}`, message);
    showReadout(focus, settings, difference);
    showTable(analysis, focus);
  }

  async function rawCsv() {
    const file = currentFile();
    if (!file) return;
    const table = setupTable(file);
    try {
      downloadBlob(`${safeName(file.name)}_${safeName(table.name)}_zn_raw.csv`, await file.source.rawCsv(file.sheet));
    } catch (error) {
      get("Status").textContent = error.message || "Raw CSV export failed.";
    }
  }

  function overlayCsv() {
    if (plottedMetrics.length) {
      const plot = get("Plot").value;
      const xLabel = plot === "polarization" ? "|j| [mA/cm^2]" : "Analysis group";
      const yLabel = metricYLabel(plot);
      const headings = plottedMetrics.flatMap(({ name }) => [`${name} - ${xLabel}`, `${name} - ${yLabel}`]);
      const count = Math.max(...plottedMetrics.map(({ x }) => x.length));
      const rows = Array.from({ length: count }, (_, i) => plottedMetrics.flatMap(({ x, y }) => [x[i], y[i]]));
      downloadText(`${safeName(currentFile().name)}_zn_${metricFileTag(plot)}.csv`, toCsv([headings, ...rows]));
      return;
    }
    if (!overlaySources.length) return;
    const traces = overlaySources.map(({ name, series: { t, v }, bounds: [start, end], gap }) => {
      const x = [];
      const y = [];
      for (let k = start; k < end; k++) {
        if (k > start && t[k] - t[k - 1] > (gap ?? 0)) { x.push(null); y.push(null); }
        x.push(Number.isFinite(t[k]) ? (t[k] - t[start]) / 3600 : null);
        y.push(Number.isFinite(v[k]) ? v[k] : null);
      }
      return { name, x, y };
    });
    const headings = traces.flatMap(({ name }) => [`${name} - Time [h]`, `${name} - Voltage [mV]`]);
    const count = Math.max(...traces.map(({ x }) => x.length));
    const rows = Array.from({ length: count }, (_, i) => traces.flatMap(({ x, y }) => [x[i], y[i]]));
    downloadText(`${safeName(currentFile().name)}_zn_overlay.csv`, toCsv([headings, ...rows]));
  }

  function symmetricMetrics(file, analysis) {
    const { result, settings } = analysis;
    const type = settings.plateauMethod === "auto" ? "Plateau" : "Fixed window median";
    const headings = ["Cell", "Group", "Status", "Positive current [mA]", "Negative current [mA]",
      `Positive ${type} [mV]`, `Negative ${type} [mV]`, "Separation [mV]", "Rest [s]",
      "Positive window start [s]", "Positive window end [s]", "Negative window start [s]", "Negative window end [s]",
      "Positive window spread [mV]", "Negative window spread [mV]"];
    if (settings.area) headings.push("Positive |j| [mA/cm^2]", "Negative |j| [mA/cm^2]");
    if (settings.maxGap !== null) {
      headings.push("Positive observed capacity [mAh]", "Negative observed capacity [mAh]",
        "Observed throughput [mAh]", "Throughput coverage complete");
      if (settings.area) headings.push("Positive observed capacity [mAh/cm^2]", "Negative observed capacity [mAh/cm^2]",
        "Observed throughput [mAh/cm^2]");
    }
    if (settings.collapse !== null) headings.push("Voltage drop review time [s]");
    const rows = result.rows.map((row) => {
      const positive = phaseFor(row, 0, settings.mode);
      const negative = phaseFor(row, 1, settings.mode);
      const a = positive?.window;
      const b = negative?.window;
      const values = [cellName(file), row.cycle, row.status, positive?.current, negative?.current, a?.voltage, b?.voltage,
        row.plateauDifference, row.restStartRow === null ? null : row.restSeconds,
        a?.from, a?.to, b?.from, b?.to, a?.spread, b?.spread];
      if (settings.area) values.push(positive ? Math.abs(positive.current) / settings.area : null,
        negative ? Math.abs(negative.current) / settings.area : null);
      if (settings.maxGap !== null) {
        const q = [positive?.capacity?.total, negative?.capacity?.total, row.throughput];
        values.push(...q, row.throughputComplete);
        if (settings.area) values.push(...q.map((value) => normalizeCapacity(value, settings.area)));
      }
      if (settings.collapse !== null) values.push(row.first?.drop?.t ?? row.second?.drop?.t);
      return values;
    });
    downloadText(`${safeName(file.name)}_zn_metrics.csv`, toCsv([headings, ...rows]));
  }

  function metricsCsv() {
    if (!rendered) return;
    const { file, analysis: { table, settings, result }, focus, difference, baseline, ref, reference } = rendered;
    if (settings.mode === "symmetric") return symmetricMetrics(file, rendered.analysis);
    const headings = [
      "Analysis method", "File", "Sheet", "Cell type", "Electrolyte ID", "Collector", "Area [cm^2]", "Analysis group",
      "Pair status", "Paired complete", "Phase", "Current sign", "Device cycle IDs", "Device step IDs", "Device step labels",
      "Source first row", "Source last row", "Elapsed start [s]", "Elapsed end [s]", "Median current [mA]",
      "Median absolute current density [mA/cm^2]", "Observed phase capacity [mAh]", "Observed phase capacity [mAh/cm^2]",
      "Integrated time [s]", "Max within-phase interval [s]", "Omitted within-phase intervals [s]", "Before phase gap [s]",
      "After phase gap [s]", "Observed cumulative absolute throughput [mAh]", "Throughput coverage complete", "Plateau median [mV]",
      "Plateau slope [mV/h]", "Plateau samples", "Plateau first source row", "Plateau last source row",
      "Plateau window start [s]", "Plateau window end [s]", "Candidate dip [mV]", "Candidate dip source row",
      "Plateau separation [mV]", "Observed cumulative absolute throughput [mAh/cm^2]",
      "Review flag source row (not diagnosis)", "Observed paired rest [s]", "Rest start source row", "Rest end source row",
      "CE [%]", "CE basis", "No-rest reference file", "No-rest reference sheet", "No-rest reference group", "No-rest reference CE [%]",
      "Reference minus paused CE [pp]", "Stripping endpoint met cutoff", "Endpoint voltage [mV]", "Stripping cutoff [mV]", "Cutoff tolerance [mV]",
      "Voltage polarity", "Rest tolerance [mA]", "Max integration gap [s]", "Plateau from [% time]", "Plateau to [% time]",
      "Dip window [% first step]", "Min dip [mV]", "Review threshold [mV]", "First direction", "Window method", "Window spread [mV]",
      "Time column", "Time source unit", "Voltage column", "Voltage source unit", "Current column", "Current source unit",
      "Step ID column", "Step type column", "Device cycle column",
    ];
    const columnName = (column) => column == null ? null : `${column + 1}. ${table.headers[column]}`;
    const asym = settings.mode === "asymmetric";
    const rows = result.rows.flatMap((row) => [row.first, row.second].filter(Boolean).map((phase) => {
      const { start: first, end: last } = phase;
      const cap = phase.capacity;
      const window = phase.window;
      const groupSummary = phase === (row.second || row.first);
      const useReference = groupSummary && row === focus && difference !== null;
      const joined = (values) => [...new Set(values.filter(Boolean))].join(" | ");
      const phaseName = asym ? (phase.kind === result.firstSign ? "Plating" : "Stripping") : phase.kind > 0 ? "Positive" : "Negative";
      return [
        "Zn v1: raw samples; bounded trapezoids within steps", file.name, table.name, settings.mode,
        settings.electrolyte, settings.substrate, settings.area, row.cycle, row.status, row.complete, phaseName, phase.kind,
        joined(phase.cycles), joined(phase.steps.map(({ id }) => id)), joined(phase.steps.map(({ type }) => type)),
        first.row, last.row, first.t, last.t, phase.current, settings.area ? Math.abs(phase.current) / settings.area : null,
        cap?.total, settings.area ? normalizeCapacity(cap?.total, settings.area) : null, cap?.covered, cap?.maxInterval,
        cap?.omitted, phase.beforeGap, phase.afterGap, phase.throughput, phase.throughputComplete, window?.voltage,
        window?.slope, window?.count, window?.startRow, window?.endRow, window?.from, window?.to, phase.dip?.depth, phase.dip?.point.row,
        groupSummary ? row.plateauDifference : null,
        settings.area ? normalizeCapacity(phase.throughput, settings.area) : null,
        phase.drop?.row, groupSummary && row.restStartRow !== null ? row.restSeconds : null,
        groupSummary ? row.restStartRow : null, groupSummary ? row.restEndRow : null, groupSummary ? row.ce : null,
        asym ? settings.coating ? "Apparent: coating may contribute charge" : "Stripping divided by plating" : null,
        ...(useReference ? [baseline.name, ref.table.name, reference.cycle, reference.ce, difference] : [null, null, null, null, null]),
        phaseName === "Stripping" ? phase.reachedCutoff : null, last.v, asym ? settings.cutoff : null,
        asym ? settings.cutoffTolerance : null, asym ? settings.orientation : null, settings.zeroMa, settings.maxGap,
        settings.plateauFrom, settings.plateauTo, asym ? settings.dipWindow : null, asym ? settings.dipThreshold : null,
        !asym ? settings.collapse : null, result.firstSign, window?.method, window?.spread,
        ...["time", "voltage", "current"].flatMap((key) => [columnName(table.mapping[key]), table.mapping[`${key}Unit`]]),
        ...["step", "type", "cycle"].map((key) => columnName(table.mapping[key])),
      ];
    }));
    downloadText(`${safeName(file.name)}_${safeName(table.name)}_zn_metrics.csv`, toCsv([headings, ...rows]));
  }

  get("Files").addEventListener("change", (event) => {
    const incoming = [...event.target.files];
    event.target.value = "";
    importFiles(incoming);
  });
  for (const type of ["dragover", "dragleave", "drop"]) {
    get("Drop").addEventListener(type, async (event) => {
      event.preventDefault();
      get("Drop").classList.toggle("dragover", type === "dragover");
      if (type === "drop") {
        const target = session;
        importFiles(await filesFromDropEvent(event), target);
      }
    });
  }
  const currentFile = () => session.files.find(({ id }) => id === session.selected);
  const referenceFile = () => session.files.find(({ id }) => id === session.referenceId);
  get("Dataset").addEventListener("change", () => {
    session.selected = get("Dataset").value;
    if (session.referenceId === session.selected) session.referenceId = "";
    refreshFields();
    render();
  });
  get("Sheet").addEventListener("change", () => {
    const file = currentFile();
    file.sheet = Number(get("Sheet").value);
    file.cycle = 1;
    refreshFields();
    refreshAnalysis(file);
  });
  get("Remove").addEventListener("click", () => {
    const { files, selected } = session;
    const [removed] = files.splice(files.findIndex(({ id }) => id === selected), 1);
    removed.source.close();
    session.comparisons.delete(selected);
    session.selected = files[0]?.id || "";
    if (session.referenceId === selected || session.referenceId === session.selected) session.referenceId = "";
    refreshFields();
    render();
  });
  for (const [key, id] of Object.entries({ ...columns, ...units, ...inputs })) {
    get(id).addEventListener("change", (event) => {
      const file = currentFile();
      if (!file) return;
      const field = event.target;
      if (key in columns) setupTable(file).mapping[key] = field.value === "" ? null : Number(field.value);
      else if (key in units) setupTable(file).mapping[key] = field.value;
      else {
        file.settings[key] = field.type === "checkbox" ? field.checked : field.value.trim();
        if (key === "plateauMethod") {
          const auto = field.value === "auto";
          file.settings.plateauFrom = get("PlateauFrom").value = auto ? "10" : "30";
          file.settings.plateauTo = get("PlateauTo").value = auto ? "90" : "70";
        }
      }
      refreshAnalysis(file);
    });
  }
  get("Cycle").addEventListener("change", () => {
    currentFile().cycle = Number(get("Cycle").value);
    render();
  });
  get("Reference").addEventListener("change", () => {
    session.referenceId = get("Reference").value;
    render();
  });
  get("ReferenceCycle").addEventListener("change", () => {
    const baseline = referenceFile();
    if (baseline) baseline.cycle = Number(get("ReferenceCycle").value);
    render();
  });
  get("CellLabel").addEventListener("change", () => {
    currentFile().label = get("CellLabel").value.trim();
    refreshFields();
    render();
  });
  get("StyleDataset").addEventListener("change", refreshFields);
  for (const [id, key] of [["Color", "color"], ["Dash", "dash"]]) {
    get(id).addEventListener("change", () => {
      const file = session.files.find(({ id }) => id === get("StyleDataset").value);
      if (!file) return;
      file[key] = get(id).value;
      render();
    });
  }
  for (const [id, key] of [["LineWidth", "width"], ["Markers", "markers"], ["Legend", "legend"], ["Phase", "phase"]]) {
    get(id).addEventListener("change", () => {
      const field = get(id);
      session.plotStyle[key] = field.type === "checkbox" ? field.checked :
        field.type === "number" ? Math.min(6, Math.max(1, Number(field.value) || 2)) : field.value;
      if (field.type === "number") field.value = session.plotStyle[key];
      render();
    });
  }
  get("CompareList").addEventListener("change", ({ target }) => {
    session.comparisonEdited = true;
    if (target.dataset.cell) {
      if (target.checked) {
        session.comparisons.set(session.selected, session.comparisons.get(session.selected) || 0);
        session.comparisons.set(target.dataset.cell, 0);
      }
      else session.comparisons.delete(target.dataset.cell);
    } else session.comparisons.set(target.dataset.cycleFor, Number(target.value));
    render();
    const field = target.dataset.cell ? "cell" : "cycle-for";
    get("CompareList").querySelector(`[data-${field}="${target.dataset.cell || target.dataset.cycleFor}"]`)?.focus();
  });
  get("CompareAll").addEventListener("click", () => {
    session.comparisonEdited = true;
    for (const { id } of session.files) if (!session.comparisons.has(id)) session.comparisons.set(id, 0);
    render();
  });
  get("CompareNone").addEventListener("click", () => {
    session.comparisonEdited = true;
    session.comparisons.clear();
    render();
  });
  function choosePlot(plot) {
    session.plot = get("Plot").value = plot;
    session.plotEdited = true;
  }
  for (const [id, plot] of [["CompareCycles", "overlay"], ["CompareTime", "time"], ["ComparePlateaus", "plateaus"]]) {
    get(id).addEventListener("click", () => {
      choosePlot(plot);
      render();
    });
  }
  get("Table").addEventListener("click", (event) => {
    const trigger = event.target.closest("button[data-cycle]");
    if (!trigger) return;
    currentFile().cycle = Number(trigger.dataset.cycle);
    render();
    get("Cycle").focus({ preventScroll: true });
  });
  get("Plot").addEventListener("change", () => {
    choosePlot(get("Plot").value);
    render();
  });
  get("Focus").addEventListener("change", () => {
    session.focus = get("Focus").checked;
    render();
  });
  get("Results").addEventListener("toggle", render);
  get("RawCsv").addEventListener("click", rawCsv);
  get("OverlayCsv").addEventListener("click", overlayCsv);
  get("MetricsCsv").addEventListener("click", metricsCsv);
  const plotResize = new ResizeObserver(() => {
    if (canvas.clientWidth > 0 && canvas.layout &&
        (canvas.layout.width !== canvas.clientWidth || canvas.layout.height !== canvas.clientHeight)) render();
  });
  plotResize.observe(canvas);
  refreshFields();

  function show(mode) {
    if (mode !== session.mode) {
      session = sessions[mode];
      get("Comparison").open = false;
    }
    get("Plot").value = session.plot;
    get("Focus").checked = session.focus;
    get("Heading").textContent = mode === "asymmetric" ? "Anode Free" : "Symmetrical";
    get("ImportStatus").textContent = session.importStatus;
    refreshFields();
    render();
  }

  return { show };
}
