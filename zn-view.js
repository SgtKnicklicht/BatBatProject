function bindZnView({ xlsx, repairRange, filesFromDropEvent, downloadText, toCsv, safeName }) {
  const get = (name) => document.getElementById(`zn${name}`);
  const view = document.getElementById("zn");
  const canvas = get("PlotCanvas");
  const columns = { time: "Time", voltage: "Voltage", current: "Current", step: "Step", type: "Type", cycle: "CycleColumn" };
  const units = { timeUnit: "TimeUnit", voltageUnit: "VoltageUnit", currentUnit: "CurrentUnit" };
  const inputs = {
    area: "Area", diameter: "Diameter", electrolyte: "Electrolyte", substrate: "Substrate",
    zeroMa: "ZeroMa", maxGap: "MaxGap", startSign: "StartSign", platingSign: "PlatingSign", orientation: "Orientation",
    cutoff: "Cutoff", cutoffTolerance: "CutoffTolerance", coating: "Coating", plateauFrom: "PlateauFrom",
    plateauTo: "PlateauTo", dipWindow: "DipWindow", dipThreshold: "DipThreshold", collapse: "Collapse",
  };
  const defaults = {
    area: "", diameter: "", electrolyte: "", substrate: "", zeroMa: "0", maxGap: "",
    startSign: "", platingSign: "", orientation: "", cutoff: "", cutoffTolerance: "0", coating: true, plateauFrom: "30",
    plateauTo: "70", dipWindow: "25", dipThreshold: "1", collapse: "",
  };
  const colors = { a: "#087f74", b: "#a54f09", pale: "#66758c", refA: "#6d42b0", refB: "#2b62ba", alert: "#cb263f" };
  const areaCapacityUnit = "mAh/cm\u00b2";
  const currentDensityUnit = "mA/cm\u00b2";
  const format = (value) => Number.isFinite(value) ? Number(value.toPrecision(6)).toString() : "";
  const sessions = Object.fromEntries(["asymmetric", "symmetric"].map((mode) => [mode, {
    mode, files: [], selected: "", referenceId: "", loading: false, importStatus: "", columnsOpen: false, plot: "time", focus: false,
  }]));
  let session = sessions.asymmetric;
  let nextId = 1;
  let rendered = null;
  let plotQueue = Promise.resolve();
  let plotVersion = 0;
  let tableKey = "";
  const optionMaps = new WeakMap();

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
    optionsFor(get("Dataset"), files.map(({ id, name }) => [id, name]), selected);
    optionsFor(get("Sheet"), file?.tables.map(({ name }, index) => [index, name]) || [], file?.sheet);
    get("Dataset").disabled = get("Sheet").disabled = get("Remove").disabled = !file;
    get("RawCsv").disabled = !table;
    optionsFor(get("Reference"), [["", "None"], ...files.filter(({ id }) => id !== selected).map(({ id, name }) => [id, name])], referenceId);
    get("Reference").disabled = files.length < 2;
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
  }

  function cacheSettings(file) {
    const table = setupTable(file);
    const m = table.mapping;
    const raw = file.settings;
    const toNumber = ZnAnalysis.number;
    const parsed = Object.fromEntries([
      "area", "diameter", "zeroMa", "maxGap", "cutoff", "cutoffTolerance", "plateauFrom", "plateauTo",
      "dipWindow", "dipThreshold", "collapse",
    ].map((key) => [key, toNumber(raw[key])]));
    const { area, diameter, zeroMa, maxGap, cutoff, cutoffTolerance, plateauFrom, plateauTo, dipWindow, dipThreshold, collapse } = parsed;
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
    if (raw.mode === "asymmetric" && (invalid("cutoff", cutoff !== null) || cutoffTolerance === null || cutoffTolerance < 0 ||
        dipWindow === null || dipWindow <= 0 || dipWindow > 100 || invalid("dipThreshold", dipThreshold > 0))) {
      return { error: "Check the stripping cutoff, nonnegative tolerance and dip window settings." };
    }
    if (raw.mode === "symmetric" && invalid("collapse", collapse > 0)) return { error: "Voltage drop review threshold must be positive." };
    return { ...raw, ...parsed, area: effectiveArea, startSign: toNumber(raw.startSign), platingSign: toNumber(raw.platingSign) };
  }

  function analyzeFile(file) {
    if (!file) return null;
    if (!file.cache) {
      const table = setupTable(file);
      const settings = cacheSettings(file);
      file.cache = { table, settings, result: settings.error ? null : ZnAnalysis.analyze(table.records, table.mapping, settings) };
    }
    return file.cache;
  }

  async function importFiles(incoming, target = session) {
    if (!incoming.length || target.loading) return;
    target.loading = true;
    target.importStatus = "Reading files...";
    if (target === session) get("ImportStatus").textContent = target.importStatus;
    const errors = [];
    let first = null;
    for (const file of incoming) {
      try {
        const tables = await ZnSource.read(file, xlsx, repairRange);
        if (!tables.length) throw new Error("No records found.");
        for (const table of tables) table.mapping = ZnSource.mapping(table);
        const preferred = tables.findIndex((table) => /^record(?:s|[_ -]?\d+)?$/i.test(table.name) &&
          table.mapping.time !== null && table.mapping.current !== null && table.mapping.voltage !== null);
        const suitable = tables.findIndex(({ mapping }) => mapping.time !== null && mapping.voltage !== null && mapping.current !== null);
        const entry = { id: String(nextId++), name: file.name, tables, sheet: Math.max(0, preferred < 0 ? suitable : preferred),
          settings: { ...defaults, mode: target.mode }, cycle: 1 };
        target.files.push(entry);
        first ||= entry;
      } catch (error) {
        errors.push(`${file.name}: ${error.message}`);
      }
    }
    if (first) {
      target.selected = first.id;
      target.referenceId = "";
      const { mapping } = setupTable(first);
      target.columnsOpen = !mapping.timeUnit || !mapping.voltageUnit || !mapping.currentUnit;
    }
    target.importStatus = errors.join(" ");
    target.loading = false;
    if (target === session) {
      get("ImportStatus").textContent = target.importStatus;
      get("Columns").open = target.columnsOpen;
      refreshFields();
      render();
    }
  }

  function labels(settings) {
    return settings.mode === "asymmetric" ? ["Plating", "Stripping"] : ["Positive", "Negative"];
  }

  function phaseFor(row, index, mode) {
    const phases = [row.first, row.second].filter(Boolean);
    return mode === "asymmetric" ? row[index ? "second" : "first"] : phases.find((phase) => phase.kind === (index ? -1 : 1));
  }

  function cycleFor(file, results, field) {
    if (!file || !results?.rows.length) {
      optionsFor(field, [], "");
      field.disabled = true;
      return null;
    }
    const names = results.rows.map((row) => {
      const state = row.complete ? "Paired" : !row.first || !row.second ? "Unpaired" :
        row.status.startsWith("Ambiguous") ? "Ambiguous" : "Incomplete";
      return [row.cycle, `#${row.cycle} - ${state}`];
    });
    file.cycle = Math.min(file.cycle, results.rows.length);
    optionsFor(field, names, file.cycle);
    field.disabled = false;
    return results.rows[file.cycle - 1];
  }

  function normalizeCapacity(value, area) {
    return value == null ? null : value / (area || 1);
  }

  function line(name, x, y, color, { dash = "solid", mode = "lines", customdata, type = "scatter" } = {}) {
    return { type, mode, name, x, y, customdata, connectgaps: false, line: { color, dash, width: 1.7 },
      marker: { color, size: 6 }, hovertemplate: "%{x:.6g}, %{y:.6g}<extra>%{fullData.name}</extra>" };
  }

  function plotFor(file, analysis, focus, plot, areal, reference) {
    const { result, settings } = analysis;
    const name = file.settings.electrolyte || file.name;
    const phaseLabels = labels(settings);
    const styles = reference ? [colors.refA, colors.refB] : [colors.a, colors.b];
    const dash = reference ? "dot" : "solid";
    if (plot === "time") {
      const points = result.points;
      const x = [];
      const y = [];
      const rows = [];
      let prev = null;
      for (const p of points) {
        if (prev && p.t !== null && prev.t !== null &&
            (settings.maxGap !== null && p.t - prev.t > settings.maxGap)) {
          x.push(null); y.push(null); rows.push(null);
        }
        x.push(p.t === null ? null : p.t / 3600);
        y.push(p.v);
        rows.push([p.row, p.i ?? "missing"]);
        prev = p;
      }
      const raw = line(name, x, y, styles[0], { dash,
        mode: settings.maxGap === null ? "markers" : x.length < 1000 ? "lines+markers" : "lines",
        customdata: rows, type: x.length > 30000 ? "scattergl" : "scatter" });
      raw.marker.size = 3;
      raw.hovertemplate = "Time: %{x:.6g} h<br>Voltage: %{y:.6g} mV<br>Current: %{customdata[1]} mA<br>Source row: %{customdata[0]}<extra>%{fullData.name}</extra>";
      const marks = result.phases.filter((phase) => phase.drop).map((phase) => phase.drop);
      const flags = line(`${name} - review`, marks.map((point) => point.t / 3600), marks.map((point) => point.v), colors.alert, { mode: "markers" });
      flags.marker.symbol = "triangle-up";
      return marks.length ? [raw, flags] : [raw];
    }
    if (plot === "ce") {
      return [line(`${name} - ${settings.coating ? "Apparent CE" : "CE"}`, result.rows.map(({ cycle }) => cycle),
        result.rows.map(({ ce }) => ce), styles[0], { mode: "markers" })];
    }
    return phaseLabels.flatMap((label, index) => {
      const traceName = `${name} - ${label}`;
      if (plot === "plateaus" || plot === "polarization") {
        if (plot === "polarization" && !settings.area) return [];
        const phases = result.rows.map((row) => phaseFor(row, index, settings.mode));
        const x = plot === "polarization" ? phases.map((phase) => phase ? Math.abs(phase.current) / settings.area : null) :
          result.rows.map(({ cycle }) => cycle);
        return [line(traceName, x, phases.map((phase) => phase?.window?.voltage ?? null), styles[index], { mode: "markers" })];
      }
      const phase = focus && phaseFor(focus, index, settings.mode);
      if (!phase?.capacity) return [];
      const area = areal ? settings.area : null;
      const trace = line(traceName, phase.capacity.q.map((value) => normalizeCapacity(value?.capacity, area)),
        phase.capacity.q.map((value) => value?.point.v ?? null), styles[index], { dash, mode: "lines+markers",
          customdata: phase.capacity.q.map((value) => value?.point.row ?? null) });
      if (phase.capacity.q.length > 2000) trace.mode = "lines";
      trace.hovertemplate = "Capacity: %{x:.6g}<br>Voltage: %{y:.6g} mV<br>Source row: %{customdata}<extra>%{fullData.name}</extra>";
      return [trace];
    });
  }

  function highlight(focus, plot, settings, areal) {
    const traces = [];
    const shapes = [];
    for (const [index, phase] of [focus?.first, focus?.second].entries()) {
      if (!phase) continue;
      const color = [colors.a, colors.b][index];
      const window = phase.window;
      const plotted = plot === "capacity" ? phase.capacity?.q : null;
      if (window) {
        const observed = plotted?.filter((value) => value && value.point.v !== null &&
          value.point.t >= window.from && value.point.t <= window.to);
        const x = plot === "time" ? [window.from / 3600, window.to / 3600] : observed?.length ?
          [observed[0], observed.at(-1)].map((value) => normalizeCapacity(value.capacity, areal ? settings.area : null)) : null;
        if (x) shapes.push({ type: "rect", xref: "x", yref: "paper", x0: x[0], x1: x[1], y0: 0, y1: 1,
          fillcolor: color, opacity: 0.1, line: { width: 0 }, layer: "below" });
        if (x) shapes.push({ type: "line", xref: "x", yref: "y", x0: x[0], x1: x[1], y0: window.voltage, y1: window.voltage,
          line: { color, width: 1.7, dash: "dash" } });
      }
      if (phase.dip) {
        const { point } = phase.dip;
        const q = plotted?.find((value) => value?.point === point)?.capacity;
        const x = plot === "time" ? point.t / 3600 : normalizeCapacity(q, areal ? settings.area : null);
        if (x !== null && ["capacity", "time"].includes(plot)) {
          const marker = line("Candidate dip", [x], [point.v], colors.alert, { mode: "markers", customdata: [point.row] });
          marker.marker.symbol = "diamond";
          marker.hovertemplate = "Candidate dip: %{y:.6g} mV<br>Source row: %{customdata}<extra></extra>";
          traces.push(marker);
        }
      }
    }
    if (plot === "time" && focus?.restStartTime != null) {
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
        width: canvas.clientWidth, height: canvas.clientHeight, margin: { t: 28, r: 16, b: 108, l: compact ? 59 : 72 },
        paper_bgcolor: "#fff", plot_bgcolor: "#fff", font: { color: "#182435", size: compact ? 11 : 13 },
        xaxis: { title: x, automargin: true, range }, yaxis: { title: y, automargin: true },
        legend: { orientation: "h", y: -0.22, x: 0, maxheight: 0.2 }, shapes, uirevision: revision,
      }, { responsive: true, displaylogo: false, toImageButtonOptions: { filename, format: "png" } });
    }).catch(() => {
      if (version !== plotVersion) return;
      window.Plotly?.purge(canvas);
      canvas.textContent = "Could not render the plot.";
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
      target.append(metric(`${labels(settings)[index]} plateau [mV]`, format(window?.voltage), window ?
        `Rows ${window.startRow}-${window.endRow} | slope ${format(window.slope)} mV/h` :
        "No single-step window with at least 3 distinct valid sample times"));
    }
    if (a?.window && b?.window) {
      target.append(metric("Plateau separation [mV]", format(Math.abs(a.window.voltage - b.window.voltage))));
    }
    if (settings.area) {
      for (const [index, phase] of [a, b].entries()) {
        if (phase) target.append(metric(`${labels(settings)[index]} |j| [${currentDensityUnit}]`, format(Math.abs(phase.current) / settings.area),
          phase.capacity ? `Observed Q: ${format(phase.capacity.total / settings.area)} ${areaCapacityUnit}` : ""));
      }
    }
    if (row.throughput !== null) target.append(metric(`Observed throughput [${settings.area ? areaCapacityUnit : "mAh"}]`,
      format(normalizeCapacity(row.throughput, settings.area)), row.throughputComplete ? "Both directions counted" : "Coverage incomplete; both directions counted"));
    if (row.restStartRow !== null) target.append(metric("Observed rest [s]", format(row.restSeconds),
      `Rows ${row.restStartRow}-${row.restEndRow}`));
    if (asym && a) target.append(metric("Candidate nucleation dip [mV]", format(a.dip?.depth),
      a.dip ? `Raw extremum at row ${a.dip.point.row}` : "No resolved dip under these settings"));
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
    const headings = ["Group", "Source rows", ...labels(settings).map((value) => `${value} [mV]`), "Observed rest [s]"];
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
      const bounds = [row.first?.points[0].row ?? row.second?.points[0].row, (row.second || row.first).points.at(-1).row];
      const values = [bounds.join("-"), ...[0, 1].map((index) => format(phaseFor(row, index, settings.mode)?.window?.voltage)),
        row.restStartRow === null ? "" : format(row.restSeconds)];
      if (settings.mode === "asymmetric") values.push(format(row.ce));
      for (const value of [...values, row.status]) tr.insertCell().textContent = value;
    }
  }

  function render() {
    const file = currentFile();
    const baseline = referenceFile();
    const analysis = analyzeFile(file);
    const ref = analyzeFile(baseline);
    const result = analysis?.result;
    const settings = analysis?.settings;
    const plot = get("Plot").value;
    const focus = cycleFor(file, result, get("Cycle"));
    const reference = cycleFor(baseline, ref?.result, get("ReferenceCycle"));
    get("ReferenceCycleField").hidden = !baseline;
    get("FocusField").hidden = !focus || plot !== "time";
    get("MetricsCsv").disabled = !result?.rows.length;
    const notices = [];
    rendered = null;
    if (!analysis || !result || result.backwards) {
      if (settings?.error) get("Columns").open ||= settings.error.startsWith("Map");
      get("Status").textContent = settings?.error || (result?.backwards ?
        `Elapsed time is negative or resets at source row ${result.backwards.row}. Select total time for one run only.` : "");
      showPlot([], "", "", [], undefined, "", file ? "No valid elapsed time trace" : "No Zn data loaded");
      showReadout(null);
      showTable(null);
      return;
    }
    notices.push(`${result.points.length} source rows | ${result.rows.length} analysis ${result.rows.length === 1 ? "group" : "groups"}`);
    const { missingTime, missingCurrent, missingVoltage } = result;
    if (missingTime || missingCurrent || missingVoltage) notices.push(`Missing/invalid samples: time ${missingTime}, current ${missingCurrent}, voltage ${missingVoltage}`);
    const unknown = result.points.filter(({ kind }) => kind === "unknown").length;
    if (unknown) notices.push(`${unknown} rows with unknown phase`);
    if (settings.mode === "asymmetric" && !settings.platingSign) notices.push("Select plating current sign");
    if (settings.maxGap === null) notices.push("Set max. integration gap for capacity and CE");
    if (settings.mode === "asymmetric" && (settings.cutoff === null || !settings.orientation)) notices.push("Set voltage polarity and stripping cutoff for CE");
    if (result.phases.some((phase) => phase.drop)) notices.push("Voltage drops flagged for review; not a short-circuit diagnosis");
    const overlay = ref?.result && !ref.result.backwards;
    if (baseline && !overlay) notices.push("Reference unavailable for this plot");
    const difference = overlay ? ZnAnalysis.compareRest(focus, reference, settings, ref.settings) : null;
    rendered = result.rows.length ? { file, analysis, focus, difference, baseline, ref, reference } : null;
    // Both samples must use the same X units when placed on the same axis.
    const areal = Boolean(settings.area && (!overlay || ref.settings.area));
    if (plot === "capacity" && overlay && !areal) notices.push("Overlay uses mAh because an electrode area is missing");
    if (plot === "polarization" && overlay && !ref.settings.area) notices.push("Reference has no electrode area");
    const x = { time: "Total elapsed time [h]", capacity: `Observed phase capacity [${areal ? areaCapacityUnit : "mAh"}]`,
      ce: "Analysis group", plateaus: "Analysis group", polarization: `Median current density |j| [${currentDensityUnit}]` }[plot];
    const y = plot === "ce" ? "CE [%]" : "Voltage [mV]";
    const exportedName = `${safeName(file.name)}_zn_${plot}`;
    const highlights = highlight(focus, plot, settings, areal);
    const traces = [
      ...plotFor(file, analysis, focus, plot, areal, false),
      ...(overlay ? plotFor(baseline, ref, reference, plot, areal, true) : []),
      ...highlights.traces,
    ];
    const message = plot === "capacity" && settings.maxGap === null ? "Set an integration gap to view capacity" :
      plot === "ce" ? "No cycle has a verifiable CE" : plot === "polarization" && !settings.area ?
        "Enter the electrode area or diameter" : "No matching measurements";
    let range;
    if (focus && plot === "time" && get("Focus").checked) {
      const start = (focus.first || focus.second).points[0].t / 3600;
      const end = (focus.second || focus.first).points.at(-1).t / 3600;
      const pad = (end - start) * 0.04 || 0.0001;
      range = [Math.max(0, start - pad), end + pad];
    }
    get("Status").textContent = notices.join(" | ");
    showPlot(traces, x, y, highlights.shapes, exportedName,
      `${file.id}:${file.sheet}:${plot}:${areal}:${plot === "capacity" || range ? focus?.cycle : ""}:${Boolean(range)}`, message, range);
    showReadout(focus, settings, difference);
    showTable(analysis, focus);
  }

  function rawCsv() {
    const file = currentFile();
    if (!file) return;
    const table = setupTable(file);
    downloadText(`${safeName(file.name)}_${safeName(table.name)}_zn_raw.csv`, toCsv([
      ["Source row", ...table.headers],
      ...table.records.map(({ row, cells }) => [row, ...Array.from({ length: table.headers.length }, (_, index) => cells[index])]),
    ]));
  }

  function metricsCsv() {
    if (!rendered) return;
    const { file, analysis: { table, settings, result }, focus, difference, baseline, ref, reference } = rendered;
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
      "Dip window [% first step]", "Min dip [mV]", "Review threshold [mV]", "First direction",
      "Time column", "Time source unit", "Voltage column", "Voltage source unit", "Current column", "Current source unit",
      "Step ID column", "Step type column", "Device cycle column",
    ];
    const columnName = (column) => column == null ? null : `${column + 1}. ${table.headers[column]}`;
    const asym = settings.mode === "asymmetric";
    const rows = result.rows.flatMap((row) => [row.first, row.second].filter(Boolean).map((phase) => {
      const first = phase.points[0];
      const last = phase.points.at(-1);
      const cap = phase.capacity;
      const window = phase.window;
      const groupSummary = phase === (row.second || row.first);
      const useReference = groupSummary && row === focus && difference !== null;
      const joined = (values) => [...new Set(values.filter(Boolean))].join(" | ");
      const phaseName = asym ? (phase.kind === result.firstSign ? "Plating" : "Stripping") : phase.kind > 0 ? "Positive" : "Negative";
      return [
        "Zn v1: raw samples; bounded trapezoids within steps", file.name, table.name, settings.mode,
        settings.electrolyte, settings.substrate, settings.area, row.cycle, row.status, row.complete, phaseName, phase.kind,
        joined(phase.points.map(({ cycle }) => cycle)), joined(phase.steps.map(({ id }) => id)), joined(phase.steps.map(({ type }) => type)),
        first.row, last.row, first.t, last.t, phase.current, settings.area ? Math.abs(phase.current) / settings.area : null,
        cap?.total, settings.area ? normalizeCapacity(cap?.total, settings.area) : null, cap?.covered, cap?.maxInterval,
        cap?.omitted, phase.beforeGap, phase.afterGap, phase.throughput, phase.throughputComplete, window?.voltage,
        window?.slope, window?.count, window?.startRow, window?.endRow, window?.from, window?.to, phase.dip?.depth, phase.dip?.point.row,
        groupSummary && row.first?.window && row.second?.window ? Math.abs(row.first.window.voltage - row.second.window.voltage) : null,
        settings.area ? normalizeCapacity(phase.throughput, settings.area) : null,
        phase.drop?.row, groupSummary && row.restStartRow !== null ? row.restSeconds : null,
        groupSummary ? row.restStartRow : null, groupSummary ? row.restEndRow : null, groupSummary ? row.ce : null,
        asym ? settings.coating ? "Apparent: coating may contribute charge" : "Stripping divided by plating" : null,
        ...(useReference ? [baseline.name, ref.table.name, reference.cycle, reference.ce, difference] : [null, null, null, null, null]),
        phaseName === "Stripping" ? phase.reachedCutoff : null, last.v, asym ? settings.cutoff : null,
        asym ? settings.cutoffTolerance : null, asym ? settings.orientation : null, settings.zeroMa, settings.maxGap,
        settings.plateauFrom, settings.plateauTo, asym ? settings.dipWindow : null, asym ? settings.dipThreshold : null,
        !asym ? settings.collapse : null, result.firstSign,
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
    file.cache = null;
    tableKey = "";
    refreshFields();
    render();
  });
  get("Remove").addEventListener("click", () => {
    const { files, selected } = session;
    files.splice(files.findIndex(({ id }) => id === selected), 1);
    session.selected = files[0]?.id || "";
    if (session.referenceId === session.selected) session.referenceId = "";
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
      else file.settings[key] = field.type === "checkbox" ? field.checked : field.value.trim();
      file.cache = null;
      tableKey = "";
      render();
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
  get("Table").addEventListener("click", (event) => {
    const trigger = event.target.closest("button[data-cycle]");
    if (!trigger) return;
    currentFile().cycle = Number(trigger.dataset.cycle);
    render();
    get("Cycle").focus({ preventScroll: true });
  });
  get("Plot").addEventListener("change", render);
  get("Focus").addEventListener("change", render);
  get("Results").addEventListener("toggle", render);
  get("RawCsv").addEventListener("click", rawCsv);
  get("MetricsCsv").addEventListener("click", metricsCsv);
  const plotResize = new ResizeObserver(() => {
    if (canvas.clientWidth > 0 && canvas.layout &&
        (canvas.layout.width !== canvas.clientWidth || canvas.layout.height !== canvas.clientHeight)) render();
  });
  plotResize.observe(canvas);
  refreshFields();

  function show(mode) {
    if (mode !== session.mode) {
      session.plot = get("Plot").value;
      session.focus = get("Focus").checked;
      session.columnsOpen = get("Columns").open;
      session = sessions[mode];
      get("Plot").value = session.plot;
      get("Focus").checked = session.focus;
      get("Columns").open = session.columnsOpen;
    }
    get("Heading").textContent = mode === "asymmetric" ? "Anode Free" : "Symmetrical";
    get("ImportStatus").textContent = session.importStatus;
    refreshFields();
    render();
  }

  return { show };
}
