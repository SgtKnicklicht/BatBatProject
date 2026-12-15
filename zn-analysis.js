/* Scientific calculations are independent of Plotly, file parsing, and the rest of BatBat. */
const ZnAnalysis = (() => {
  const secondFactors = { ms: 0.001, s: 1, min: 60, h: 3600, d: 86400 };
  const voltageFactors = { V: 1000, mV: 1 };
  const currentFactors = { A: 1000, mA: 1, uA: 0.001 };

  function number(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const text = String(value ?? "").trim();
    if (!/^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
    const parsed = Number(text.replace(",", "."));
    return Number.isFinite(parsed) ? parsed : null;
  }

  function seconds(value, unit) {
    if (unit === "duration") {
      const match = String(value ?? "").trim().match(/^(?:(\d+)[. ](\d{1,2})|(\d+)):(\d{2}):(\d{2})(?:[.,](\d+))?$/);
      if (!match) return null;
      const [, days, dayHours, hours, minutes, secs, fraction = "0"] = match;
      if (Number(minutes) >= 60 || Number(secs) >= 60 || (days && Number(dayHours) >= 24)) return null;
      return Number(days || 0) * 86400 + Number(hours || dayHours) * 3600 + Number(minutes) * 60 + Number(secs) + Number(`0.${fraction}`);
    }
    return scaled(value, secondFactors[unit]);
  }

  function scaled(value, factor) {
    const parsed = number(value);
    if (parsed === null || !factor) return null;
    const converted = parsed * factor;
    return Number.isFinite(converted) ? converted : null;
  }

  function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function cadenceLimit(points) {
    const intervals = [];
    const stride = Math.max(1, Math.floor(points.length / 4096));
    for (let k = 1; k < points.length; k += stride) {
      const { t } = points[k - 1];
      const next = points[k].t;
      if (t !== null && next !== null && next > t) intervals.push(next - t);
    }
    // Plot continuity and plateau coverage use observed cadence, not a charge integration assumption.
    return intervals.length >= 3 ? 5 * median(intervals) : null;
  }

  function readPoints(records, columns, zeroMa) {
    let previousTime = null;
    let missingTime = 0;
    let missingCurrent = 0;
    let missingVoltage = 0;
    const points = [];
    for (const { cells, row } of records) {
      const t = seconds(cells[columns.time], columns.timeUnit);
      const v = scaled(cells[columns.voltage], voltageFactors[columns.voltageUnit]);
      const i = scaled(cells[columns.current], currentFactors[columns.currentUnit]);
      const step = String(cells[columns.step] ?? "").trim();
      const type = String(cells[columns.type] ?? "").trim();
      const cycle = String(cells[columns.cycle] ?? "").trim();
      const rest = /^(?:rest(?:ing)?|ocv|oce|open[ -]?circuit(?: voltage)?|pause|idle)(?:\b|$)/i.test(type);
      const activeLabel = /(?:\b(?:cc|cv|chg|dchg|charge|discharge|plating|stripping)\b|(?:dis)?charge$)/i.test(type);
      const sign = i === null ? null : Math.abs(i) <= zeroMa ? 0 : Math.sign(i);
      // Disagreement is retained as unknown, not forced into the nearest phase.
      const kind = t === null || sign === null || (rest && sign !== 0) || (activeLabel && sign === 0)
        ? "unknown" : sign === 0 ? "rest" : sign;
      if (t === null) missingTime++;
      if (i === null) missingCurrent++;
      if (v === null) missingVoltage++;
      const backwards = t !== null && (t < 0 || (previousTime !== null && t < previousTime));
      if (t !== null) previousTime = t;
      points.push({ t, v, i, step, type, cycle, kind, row, backwards });
    }
    return { points, missingTime, missingCurrent, missingVoltage, backwards: points.find((point) => point.backwards) };
  }

  function splitPhases(points) {
    const phases = [];
    for (const [index, point] of points.entries()) {
      let phase = phases[phases.length - 1];
      if (!phase || phase.kind !== point.kind) {
        phase = { kind: point.kind, points: [], steps: [], startIndex: index };
        phases.push(phase);
      }
      let step = phase.steps[phase.steps.length - 1];
      if (!step || step.id !== point.step || step.type !== point.type) {
        step = { id: point.step, type: point.type, points: [] };
        phase.steps.push(step);
      }
      step.points.push(point);
      phase.points.push(point);
      phase.endIndex = index;
    }
    return phases;
  }

  function measureWindow(phase, options) {
    const points = phase.points;
    const first = points[0].t;
    const duration = points[points.length - 1].t - first;
    if (!(duration > 0)) return null;
    const from = first + duration * options.plateauFrom / 100;
    const to = first + duration * options.plateauTo / 100;
    const step = phase.steps.find(({ points: samples }) => samples[0].t <= from && samples.at(-1).t >= to);
    if (!step) return null;
    const window = step.points.filter(({ t, v }) => t >= from && t <= to && v !== null);
    if (new Set(window.map(({ t }) => t)).size < 3) return null;
    if (options.maxGap !== null && window.some(({ t }, index) => index > 0 && t - window[index - 1].t > options.maxGap)) return null;
    return { from, to, startRow: window[0].row, endRow: window.at(-1).row, count: window.length,
      voltage: median(window.map(({ v }) => v)), slope: slope(window, from), method: "Fixed time window" };
  }

  function slope(points, from) {
    const avgT = points.reduce((sum, p) => sum + (p.t - from), 0) / points.length;
    const avgV = points.reduce((sum, p) => sum + p.v, 0) / points.length;
    let covariance = 0;
    let variance = 0;
    for (const { t, v } of points) {
      const dx = (t - from) - avgT;
      covariance += dx * (v - avgV);
      variance += dx * dx;
    }
    return 3600 * covariance / variance;
  }

  function findPlateau(phase, options) {
    const start = phase.points[0].t;
    const duration = phase.points.at(-1).t - start;
    if (!(duration > 0)) return null;
    const limit = options.plateauDrift;
    const binCount = 40;
    const width = duration / binCount;
    const windowBins = 8; // A plateau must occupy about one fifth of the observed phase.
    const lower = start + duration * options.plateauFrom / 100;
    const upper = start + duration * options.plateauTo / 100;
    let best = null;
    for (const { points } of phase.steps) {
      const gap = options.maxGap ?? cadenceLimit(points);
      if (gap === null) continue;
      const bins = Array.from({ length: binCount }, () => null);
      let run = 0;
      let previous = null;
      for (const p of points) {
        if (p.t < lower || p.t > upper) continue;
        if (p.v === null || (previous && p.t - previous.t > gap)) run++;
        previous = p;
        if (p.v === null) continue;
        const index = Math.min(binCount - 1, Math.floor((p.t - start) / width));
        const bin = bins[index] ??= { first: p, last: p, run, voltages: [], minI: Infinity, maxI: 0 };
        bin.invalid ||= bin.run !== run;
        bin.last = p;
        bin.voltages.push(p.v);
        bin.minI = Math.min(bin.minI, Math.abs(p.i));
        bin.maxI = Math.max(bin.maxI, Math.abs(p.i));
      }
      for (const bin of bins) {
        if (!bin) continue;
        const sorted = bin.voltages.sort((a, b) => a - b);
        bin.count = sorted.length;
        bin.lo = sorted[Math.floor((sorted.length - 1) * 0.1)];
        bin.hi = sorted[Math.ceil((sorted.length - 1) * 0.9)];
        const mid = Math.floor(sorted.length / 2);
        bin.v = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
        bin.t = (bin.first.t + bin.last.t) / 2;
      }
      for (let k = 0; k + windowBins <= binCount; k++) {
        const candidate = bins.slice(k, k + windowBins);
        const first = candidate[0];
        if (!first || candidate.some((bin) => !bin || bin.invalid || bin.run !== first.run)) continue;
        const last = candidate.at(-1);
        if (last.last.t - first.first.t < 0.175 * duration) continue;
        const minI = Math.min(...candidate.map(({ minI }) => minI));
        const maxI = Math.max(...candidate.map(({ maxI }) => maxI));
        if (maxI - minI > 0.05 * maxI) continue;
        const spread = Math.max(...candidate.map(({ hi }) => hi)) - Math.min(...candidate.map(({ lo }) => lo));
        if (spread > limit) continue;
        const from = first.first.t;
        const to = last.last.t;
        // Near ties favor a central window over an endpoint transient.
        const score = spread + 0.1 * limit * Math.abs((from + to) / 2 - start - duration / 2) / duration;
        if (best && score >= best.score) continue;
        best = { from, to, score, spread, startRow: first.first.row, endRow: last.last.row,
          count: candidate.reduce((n, bin) => n + bin.count, 0),
          voltage: median(candidate.map(({ v }) => v)), slope: slope(candidate, from), method: "Auto stable" };
      }
    }
    return best;
  }

  function measureDip(phase, options) {
    if (!phase.window || options.dipThreshold === null || !options.orientation) return null;
    const direction = options.orientation === "min" ? 1 : -1;
    const points = phase.steps[0].points;
    const start = points[0].t;
    const end = start + (points.at(-1).t - start) * options.dipWindow / 100;
    const early = points.filter(({ t, v }) => t <= end && v !== null);
    let index = 0;
    for (let k = 1; k < early.length; k++) {
      if ((early[k].v - early[index].v) * direction < 0) index = k;
    }
    const dip = early[index];
    if (!dip || index === 0 || !(dip.t < phase.window.from)) return null;
    const depth = (phase.window.voltage - dip.v) * direction;
    const preceded = early.slice(0, index).some((p) => p.t < dip.t && (p.v - dip.v) * direction >= options.dipThreshold);
    const followed = early.slice(index + 1).some((p) => p.t > dip.t && (p.v - dip.v) * direction >= options.dipThreshold);
    return preceded && followed && depth >= options.dipThreshold ? { point: dip, depth } : null;
  }

  function integrate(phase, maxGap, collectSamples) {
    const q = collectSamples ? [] : null;
    let total = 0;
    let covered = 0;
    let maxInterval = 0;
    let omitted = 0;
    let breaks = 0;
    let previous = null;
    for (const step of phase.steps) {
      for (const [index, point] of step.points.entries()) {
        if (previous) {
          const dt = point.t - previous.t;
          maxInterval = Math.max(maxInterval, dt);
          if (dt > maxGap || index === 0) {
            omitted += dt;
            if (dt > 0) q?.push(null);
            if (dt > maxGap) breaks++;
          } else {
            total += (Math.abs(point.i) + Math.abs(previous.i)) / 2 * dt / 3600;
            covered += dt;
          }
        }
        q?.push({ point, capacity: total });
        previous = point;
      }
    }
    return { total, q, covered, maxInterval, omitted, breaks };
  }

  function cutoffReached(phase, options) {
    const endpoint = phase.points.at(-1).v;
    if (endpoint === null || options.cutoff === null || !options.orientation || options.cutoffTolerance === null) return false;
    return options.orientation === "min"
      ? endpoint >= options.cutoff - options.cutoffTolerance
      : endpoint <= options.cutoff + options.cutoffTolerance;
  }

  function voltageDrop(phase, options) {
    if (options.collapse === null || options.maxGap === null) return null;
    for (const step of phase.steps) {
      let before = null;
      let previous = null;
      let run = [];
      for (const point of step.points) {
        if (before && (point.t - previous.t > options.maxGap ||
            Math.abs(point.i - before.i) > 0.02 * Math.abs(before.i))) {
          before = null;
          run = [];
        }
        if (point.v === null) {
          before = null;
          run = [];
        } else if (Math.abs(point.v) >= 2 * options.collapse) {
          before = point;
          run = [];
        } else if (before && Math.abs(point.v) <= options.collapse &&
            (!run.length || point.t > run.at(-1).t)) {
          run.push(point);
          if (run.length === 3) return run[0];
        } else if (Math.abs(point.v) > options.collapse) {
          run = [];
        }
        previous = point;
      }
    }
    return null;
  }

  function analyze(records, columns, options) {
    const source = readPoints(records, columns, options.zeroMa);
    const result = { ...source, phases: [], rows: [] };
    if (source.backwards) return result;
    const phases = splitPhases(source.points);
    const firstActive = phases.find((phase) => typeof phase.kind === "number");
    const firstSign = options.mode === "asymmetric"
      ? options.platingSign : options.startSign || firstActive?.kind;
    if (!firstSign) return result;
    const rows = [];
    let pending = null;
    let rest = [];
    let ambiguous = false;
    let throughput = 0;
    let throughputComplete = options.maxGap !== null && phases[0]?.points[0].t === 0;

    function add(first, second, between = [], issue = "") {
      const cycle = rows.length + 1;
      for (const phase of [first, second]) {
        if (phase) phase.cycle = cycle;
      }
      let restSeconds = 0;
      let restGap = false;
      for (const phase of between) {
        for (let k = 1; k < phase.points.length; k++) {
          const dt = phase.points[k].t - phase.points[k - 1].t;
          if (options.maxGap !== null && dt > options.maxGap) restGap = true;
          else restSeconds += dt;
        }
      }
      const restStartRow = between[0]?.points[0].row ?? null;
      const restEndRow = between.at(-1)?.points.at(-1).row ?? null;
      const restStartTime = between[0]?.points[0].t ?? null;
      const restEndTime = between.at(-1)?.points.at(-1).t ?? null;
      const matched = first && second && first.complete && second.complete && !issue && !restGap;
      const complete = Boolean(matched);
      const status = issue || (!first || !second ? "Unpaired phase" : !complete ? "Incomplete phase or sampling gap" : "Paired");
      const ce = options.mode === "asymmetric" && complete && first.capacity?.total > 0 && second.capacity?.total > 0 &&
        second.reachedCutoff ? 100 * (second.capacity.total / first.capacity.total) : null;
      const a = first?.window?.voltage;
      const b = second?.window?.voltage;
      const plateauDifference = !issue && Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) : null;
      rows.push({ cycle, first, second, restSeconds, restStartRow, restEndRow, restStartTime, restEndTime, complete, status, ce, plateauDifference,
        throughput: (second || first).throughput, throughputComplete: (second || first).throughputComplete });
    }

    for (const [index, phase] of phases.entries()) {
      const prev = phases[index - 1];
      const next = phases[index + 1];
      if (phase.kind === "rest") {
        if (pending) rest.push(phase);
        continue;
      }
      if (phase.kind === "unknown") {
        if (pending) add(pending, null, rest, "Unclear step boundary");
        pending = null;
        rest = [];
        ambiguous = false;
        throughputComplete = false;
        continue;
      }
      const p = phase.points;
      phase.reachedCutoff = options.mode === "asymmetric" && phase.kind !== firstSign && cutoffReached(phase, options);
      phase.window = options.plateauMethod === "auto" ? findPlateau(phase, options) : measureWindow(phase, options);
      phase.dip = options.mode === "asymmetric" && phase.kind === firstSign ? measureDip(phase, options) : null;
      phase.drop = options.mode === "symmetric" ? voltageDrop(phase, options) : null;
      phase.capacity = options.maxGap === null ? null : integrate(phase, options.maxGap, options.capacitySamples !== false);
      phase.current = median(p.map(({ i }) => i));
      phase.minCurrent = p.reduce((value, { i }) => Math.min(value, Math.abs(i)), Infinity);
      phase.maxCurrent = p.reduce((value, { i }) => Math.max(value, Math.abs(i)), 0);
      const before = prev?.points.at(-1);
      const after = next?.points[0];
      phase.beforeGap = before?.t == null ? null : p[0].t - before.t;
      phase.afterGap = after?.t == null ? null : after.t - p.at(-1).t;
      const startKnown = prev ? prev.kind !== "unknown" : p[0].t === 0;
      const endKnown = next ? next.kind !== "unknown" : phase.reachedCutoff;
      const gaps = phase.capacity && (phase.capacity.breaks || phase.beforeGap > options.maxGap || phase.afterGap > options.maxGap);
      phase.complete = startKnown && endKnown && p.at(-1).t > p[0].t && !gaps;
      // Do not assume that charge continued between the last and first observations of two instrument steps.
      phase.unobserved = (phase.capacity?.omitted ?? 0) + (phase.beforeGap ?? 0) + (phase.afterGap ?? 0);
      throughput += phase.capacity?.total ?? 0;
      if (!phase.complete || phase.unobserved > 0) throughputComplete = false;
      phase.throughput = options.maxGap === null ? null : throughput;
      phase.throughputComplete = throughputComplete;
      if (phase.kind === firstSign) {
        if (pending) {
          add(pending, null, rest, "Repeated direction before reversal");
          ambiguous = true;
        }
        pending = phase;
      } else {
        add(pending, phase, rest, ambiguous ? "Ambiguous phase pairing" : "");
        pending = null;
        ambiguous = false;
      }
      rest = [];
    }
    if (pending) add(pending, null, rest);
    return { ...result, phases, rows, firstSign };
  }

  function compareRest(test, reference, settings, baseline) {
    if (!test || !reference || test.ce === null || reference.ce === null || !(test.restSeconds > 0) ||
        reference.restStartRow !== null || !settings.area || !baseline.area) return null;
    if (!settings.electrolyte || !settings.substrate || settings.electrolyte !== baseline.electrolyte ||
        settings.substrate !== baseline.substrate || settings.cutoff !== baseline.cutoff ||
        settings.cutoffTolerance !== baseline.cutoffTolerance || settings.orientation !== baseline.orientation ||
        settings.zeroMa !== baseline.zeroMa || settings.coating !== baseline.coating ||
        settings.maxGap !== baseline.maxGap) return null;
    const comparable = (a, b) => Math.abs(a - b) <= 0.02 * Math.max(Math.abs(a), Math.abs(b));
    const pairs = [[test.first, reference.first], [test.second, reference.second]];
    if (!pairs.every(([a, b]) => [a.minCurrent, a.maxCurrent].every((current, index) =>
      comparable(current / settings.area, [b.minCurrent, b.maxCurrent][index] / baseline.area)))) return null;
    if (!comparable(test.first.capacity.total / settings.area, reference.first.capacity.total / baseline.area)) return null;
    return reference.ce - test.ce;
  }

  function displayResult(result, prepareInput = false) {
    const { points, phases, rows, ...status } = result;
    const t = new Float64Array(points.length);
    const v = new Float64Array(points.length);
    const i = new Float64Array(points.length);
    const kind = new Int8Array(points.length);
    const rowIndex = prepareInput ? new Uint32Array(points.length) : null;
    const labels = prepareInput ? new Uint32Array(3 * points.length) : null;
    const dictionary = [""];
    const ids = new Map([["", 0]]);
    function intern(value) {
      if (!ids.has(value)) {
        ids.set(value, dictionary.length);
        dictionary.push(value);
      }
      return ids.get(value);
    }
    let unknown = 0;
    for (let k = 0; k < points.length; k++) {
      const p = points[k];
      t[k] = p.t ?? NaN;
      v[k] = p.v ?? NaN;
      i[k] = p.i ?? NaN;
      kind[k] = p.kind === "unknown" ? 2 : p.kind === "rest" ? 0 : p.kind;
      if (kind[k] === 2) unknown++;
      if (prepareInput) {
        rowIndex[k] = p.row;
        labels[3 * k] = intern(p.step);
        labels[3 * k + 1] = intern(p.type);
        labels[3 * k + 2] = intern(p.cycle);
      }
    }
    const transfers = [t.buffer, v.buffer, i.buffer, kind.buffer];
    function phaseSummary(phase) {
      if (!phase) return null;
      const { points: samples, steps, capacity, ...summary } = phase;
      let integrated = null;
      if (capacity?.q) {
        const { q, ...metrics } = capacity;
        const x = new Float64Array(q.length);
        const y = new Float64Array(q.length);
        const time = new Float64Array(q.length);
        const row = new Uint32Array(q.length);
        for (let k = 0; k < q.length; k++) {
          x[k] = q[k]?.capacity ?? NaN;
          y[k] = q[k]?.point.v ?? NaN;
          time[k] = q[k]?.point.t ?? NaN;
          row[k] = q[k]?.point.row ?? 0;
        }
        integrated = { ...metrics, q: { x, y, time, row } };
        transfers.push(x.buffer, y.buffer, time.buffer, row.buffer);
      } else if (capacity) {
        const { q, ...metrics } = capacity;
        integrated = metrics;
      }
      const cycles = new Set();
      for (const { cycle } of samples) if (cycle) cycles.add(cycle);
      return { ...summary, start: samples[0], end: samples.at(-1), cycles: [...cycles],
        steps: steps.map(({ id, type }) => ({ id, type })), capacity: integrated };
    }
    const summary = { ...status, series: { t, v, i, kind }, unknown, plotGap: cadenceLimit(points),
      drops: phases.flatMap(({ drop }) => drop ? [drop] : []),
      rows: rows.map(({ first, second, ...row }) => ({ ...row, first: phaseSummary(first), second: phaseSummary(second) })) };
    if (prepareInput) transfers.push(rowIndex.buffer, labels.buffer);
    return { summary, transfers, input: prepareInput ? { rowIndex, labels, dictionary } : null };
  }

  function analyzePrepared(data, settings) {
    const parts = Array.isArray(data) ? data : [data];
    function* records() {
      const cells = new Array(6);
      let last = null;
      for (const { series: { t, v, i }, input: { rowIndex, labels, dictionary } } of parts) {
        const offset = last === null ? 0 : last + 1 - rowIndex[0];
        for (let k = 0; k < t.length; k++) {
          cells[0] = t[k];
          cells[1] = v[k];
          cells[2] = i[k];
          cells[3] = dictionary[labels[3 * k]];
          cells[4] = dictionary[labels[3 * k + 1]];
          cells[5] = dictionary[labels[3 * k + 2]];
          last = rowIndex[k] + offset;
          yield { row: last, cells };
        }
      }
    }
    return analyze(records(), { time: 0, voltage: 1, current: 2, step: 3, type: 4, cycle: 5,
      timeUnit: "s", voltageUnit: "mV", currentUnit: "mA" }, settings);
  }

  return { analyze, compareRest, number, seconds, cadenceLimit, displayResult, analyzePrepared };
})();
