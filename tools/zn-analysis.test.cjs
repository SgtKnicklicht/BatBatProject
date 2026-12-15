const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const load = (name) => readFileSync(join(__dirname, "..", name), "utf8");
const { ZnAnalysis: zn, ZnSource: source } = runInNewContext(
  load("zn-analysis.js") + load("zn-source.js") + "\n({ ZnAnalysis, ZnSource });",
);
const columns = { time: 0, voltage: 1, current: 2, step: 3, type: 4, cycle: 5, timeUnit: "s", voltageUnit: "mV", currentUnit: "mA" };
const settings = {
  mode: "symmetric", startSign: null, platingSign: -1, orientation: "min", cutoff: 100, cutoffTolerance: 0,
  dipThreshold: 2, dipWindow: 35, zeroMa: 0, maxGap: 1.01, plateauFrom: 30, plateauTo: 70,
  collapse: null, coating: false, area: 1, electrolyte: "reference electrolyte", substrate: "bare Cu",
};
const analyze = (points, changes) => zn.analyze(points.map((cells, i) => ({ cells, row: i + 2 })), columns, { ...settings, ...changes });
const step = (start, current, voltages, id, type = current === 0 ? "Rest" : "CC",
  cycle = "old#42") => voltages.map((v, i) => [start + i, v, current, id, type, cycle]);
const flat = (v, n = 11) => Array(n).fill(v);
const plating = step(0, -3.6, [-12, -60, -12, ...flat(-10, 8)], "P");
const strip = (t = 10, end = 100) => step(t, 3.24, [...flat(12, 10), end], "S");
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} vs ${expected}`);

const automatic = { maxGap: null, plateauMethod: "auto", plateauFrom: 10, plateauTo: 90, plateauDrift: 5 };

test("plateau difference uses both signed voltages from the same unambiguous group", () => {
  for (const mode of ["symmetric", "asymmetric"]) {
    const pair = analyze([...plating, ...strip()], { mode }).rows[0];
    assert.equal(pair.plateauDifference, 22);
    const equal = analyze([...step(0, -1, flat(0), "P"), ...step(10, 1, flat(0), "S")], { mode }).rows[0];
    assert.equal(equal.plateauDifference, 0);
    const unpaired = analyze(plating, { mode }).rows[0];
    assert.equal(unpaired.plateauDifference, null);
    const missing = analyze([...plating, ...step(10, 1, flat(null), "S")], { mode }).rows[0];
    assert.equal(missing.plateauDifference, null);
    const repeated = analyze([...plating, ...step(10, 0, flat(0, 3), "R"),
      ...step(12, -1, flat(-10), "P2"), ...strip(22)], { mode }).rows.at(-1);
    assert.equal(repeated.status, "Ambiguous phase pairing");
    assert.equal(repeated.plateauDifference, null);
  }
});

test("stable segment search excludes a nucleation transient and late polarization", () => {
  const voltages = Array.from({ length: 201 }, (_, t) => t < 80 ? -100 + t : t < 155 ? -20 : -20 - (t - 155));
  const record = step(0, -0.77, voltages, "P");
  const [phase] = analyze(record, automatic).phases;
  assert.equal(phase.window.voltage, -20);
  assert.equal(phase.window.spread, 0);
  assert.equal(phase.window.slope, 0);
  assert.ok(phase.window.from >= 80 && phase.window.to <= 155);
  assert.ok(phase.window.to - phase.window.from >= 35);
});

test("stable segment search withholds values on ramps, changing current, or insufficient continuous coverage", () => {
  const ramp = flat(0, 201).map((_, i) => i * 0.6);
  assert.equal(analyze(step(0, -1, ramp, "P"), automatic).phases[0].window, null);
  const steady = step(0, -1, flat(-20, 201), "P");
  const changing = steady.map(([t, v, , ...meta]) => [t, v, -1 - t / 50, ...meta]);
  assert.equal(analyze(changing, automatic).phases[0].window, null);
  const missing = steady.filter(([t]) => t % 30 < 23);
  assert.equal(zn.cadenceLimit(missing.map(([t]) => ({ t }))), 5);
  assert.equal(analyze(missing, automatic).phases[0].window, null);
  const invalid = steady.map(([t, v, ...meta]) => [t, t % 25 ? v : null, ...meta]);
  assert.equal(analyze(invalid, automatic).phases[0].window, null);
  const extraStep = steady.map(([t, v, i, , ...meta]) => [t, v, i, Math.floor(t / 30), ...meta]);
  assert.equal(analyze(extraStep, automatic).phases[0].window, null);
  assert.equal(analyze(step(0, -1, ramp, "P"), { plateauMethod: "fixed" }).phases[0].window.method, "Fixed time window");
});

test("symmetric phases pair by observed direction, retain device IDs and never invent CE", () => {
  const positive = step(0, 3.6, flat(20), "1", "CC Chg", "4");
  const pause = step(10, 0, flat(0, 3), "2");
  const negative = step(12, -3.6, flat(-24), "3", "CC DChg", "5");
  const unfinished = step(22, 3.6, flat(21), "4");
  const result = analyze([...positive, ...pause, ...negative, ...unfinished]);
  assert.equal(result.rows.length, 2);
  const [paired, leftover] = result.rows;
  assert.equal(paired.complete, true);
  assert.equal(paired.first.window.voltage, 20);
  assert.equal(paired.second.window.voltage, -24);
  assert.equal(paired.first.points[0].cycle, "4");
  assert.equal(paired.second.points[0].cycle, "5");
  assert.equal(paired.restSeconds, 2);
  assert.equal(paired.ce, null);
  close(paired.throughput, 0.02);
  assert.equal(leftover.status, "Unpaired phase");
  assert.equal(leftover.second, null);
});

test("isolated starting reversed phase does not get paired to the next plating phase", () => {
  const head = step(0, 1, flat(30), "previous");
  const middle = plating.map(([t, ...values]) => [t + 10, ...values]);
  const result = analyze([...head, ...middle, ...strip(20)], { mode: "asymmetric" });
  assert.equal(result.rows[0].first, null);
  assert.equal(result.rows[0].ce, null);
  close(result.rows[1].ce, 90);
});

test("CE, plateau, and candidate dip match analytical data without altering source cells", () => {
  const fixture = [...plating, ...strip()];
  const preserved = JSON.stringify(fixture);
  const result = analyze(fixture, { mode: "asymmetric" });
  assert.equal(JSON.stringify(fixture), preserved);
  const [row] = result.rows;
  assert.equal(row.complete, true);
  assert.equal(row.second.reachedCutoff, true);
  assert.equal(row.first.dip.point.row, 3);
  assert.equal(row.first.dip.depth, 50);
  assert.equal(row.first.window.voltage, -10);
  assert.equal(row.first.window.slope, 0);
  assert.equal(row.first.window.count, 5);
  assert.equal(row.first.window.startRow, 5);
  close(row.first.capacity.total, 0.01);
  close(row.second.capacity.total, 0.009);
  close(row.ce, 90);
});

test("worker display buffers keep every measurement, integrated charge, and phase endpoint", () => {
  const record = [...plating, ...strip()];
  record[8] = [...record[8]];
  record[8][1] = null;
  record[9] = [...record[9]];
  record[9][1] = 0;
  const result = analyze(record, { mode: "asymmetric" });
  const { summary, transfers } = zn.displayResult(result);
  const fresh = structuredClone(summary, { transfer: Array.from(transfers) });
  assert.equal(fresh.series.t.length, record.length);
  assert.deepEqual(Array.from(fresh.series.v), record.map((cells) => cells[1] ?? NaN));
  assert.deepEqual(Array.from(fresh.series.i), record.map((cells) => cells[2]));
  const [row] = fresh.rows;
  assert.equal(row.first.start.row, 2);
  assert.equal(row.second.end.row, 23);
  assert.equal(row.first.dip.point.row, 3);
  assert.ok(Number.isNaN(row.first.capacity.q.y[8]));
  assert.equal(row.first.capacity.q.y[9], 0);
  close(row.ce, 90);
});

test("reanalysis from compact buffers gives the same phases and capacity as reading records again", () => {
  const record = [...plating, ...step(10, 0, flat(0, 3), "R"), ...strip(12)];
  const result = analyze(record, { mode: "asymmetric" });
  const { summary, input } = zn.displayResult(result, true);
  const changes = { mode: "asymmetric", zeroMa: 0.02, plateauFrom: 20, plateauTo: 65 };
  const fresh = zn.analyzePrepared({ series: summary.series, input }, { ...settings, ...changes });
  assert.deepEqual(fresh.rows, analyze(record, changes).rows);
  assert.deepEqual(fresh.points, result.points);
});

test("Neware continuation requires matching record columns and successive datapoints on the same timeline", () => {
  const headers = ["DataPoint", "Total Time", "Voltage(V)", "Current(mA)", "Step Type"];
  const get = (first, t, edit) => source.summary([source.table("record", [
    { row: 1, cells: headers },
    ...Array.from({ length: 10 }, (_, k) => ({ row: k + 2, cells: [first + k, `00:00:${String(t + k).padStart(2, "0")}`, -0.02, -1, "CC"] })),
  ])]).map((part) => ({ ...part, ...edit }))[0];
  const a = get(1, 0);
  const b = get(11, 10);
  assert.equal(source.partName("270119-1-3-362_1.xlsx").key, source.partName("270119-1-3-362.xlsx").key);
  assert.equal(source.partName("270119-1-3-362_1.xlsx").index, 1);
  assert.equal(source.continuous(a, b), true);
  assert.equal(source.continuous(a, get(12, 10)), false);
  assert.equal(source.continuous(a, get(10, 10)), false);
  assert.equal(source.continuous(a, get(11, 0)), false);
  assert.equal(source.continuous(a, get(11, 10, { headers: [...headers].reverse() })), false);
  assert.equal(source.continuous(a, get(11, 10, { name: "steps" })), false);
});

test("a split in mid-phase does not create an extra cycle or lose integrated charge", () => {
  const cells = [...plating, ...strip()];
  const options = { ...settings, mode: "asymmetric" };
  const parts = [cells.slice(0, 6), cells.slice(6)].map((rows) => {
    const { summary, input } = zn.displayResult(analyze(rows, options), true);
    return { series: summary.series, input };
  });
  assert.deepEqual(zn.analyzePrepared(parts, options), analyze(cells, options));
  const { summary } = zn.displayResult(zn.analyzePrepared(parts, { ...options, capacitySamples: false }));
  assert.equal(summary.rows[0].first.capacity.q, undefined);
  close(summary.rows[0].ce, 90);
});

test("reverse voltage wiring gives same dip depth and CE and leaves measured signs intact", () => {
  const fixture = [...plating, ...strip()].map(([t, v, i, ...meta]) => [t, -v, -i, ...meta]);
  const [row] = analyze(fixture, { mode: "asymmetric", platingSign: 1, cutoff: -100, orientation: "max" }).rows;
  assert.equal(row.first.window.voltage, 10);
  assert.equal(row.first.dip.point.v, 60);
  assert.equal(row.first.dip.depth, 50);
  close(row.ce, 90);
});

test("unmet cutoff, absent cutoff, unknown plating sign, or missing integration rule withhold CE", () => {
  const fixture = [...plating, ...strip(10, 99)];
  assert.equal(analyze(fixture, { mode: "asymmetric" }).rows[0].ce, null);
  const completed = [...plating, ...strip()];
  for (const change of [{ cutoff: null }, { orientation: "" }, { maxGap: null }]) {
    assert.equal(analyze(completed, { mode: "asymmetric", ...change }).rows[0].ce, null);
  }
  const unset = analyze(completed, { mode: "asymmetric", platingSign: null });
  assert.equal(unset.rows.length, 0);
  assert.equal(unset.points.length, completed.length);
});

test("irregular sampling uses actual interval length and observed CE is not clipped at 100%", () => {
  const ramp = plating.filter((cells) => cells[0] !== 5).map(([time, voltage, , ...meta]) =>
    [time, voltage, -1.8 - 0.36 * time, ...meta]);
  const stronger = strip().map(([time, voltage, , ...meta]) => [time, voltage, 3.96, ...meta]);
  const [row] = analyze([...ramp, ...stronger], { mode: "asymmetric", maxGap: 2 }).rows;
  close(row.first.capacity.total, 0.01);
  close(row.second.capacity.total, 0.011);
  close(row.ce, 110);
});

test("unknown samples and repeated plating after rest are not bridged", () => {
  const invalid = [[10, 0, "", "bad", ""]];
  const result = analyze([...plating, ...invalid, ...strip()], { mode: "asymmetric" });
  assert.equal(result.rows[0].status, "Unclear step boundary");
  assert.ok(result.rows.every((row) => row.ce === null));
  const conflict = [[10, 0, 1, "bad", "Rest"]];
  assert.equal(analyze([...plating, ...conflict, ...strip()], { mode: "asymmetric" }).points[11].kind, "unknown");
  const rest = step(10, 0, flat(0, 3), "rest");
  const rep = step(12, -3.6, flat(-10), "repeat");
  const repeated = analyze([...plating, ...rest, ...rep, ...strip(22)], { mode: "asymmetric" });
  assert.equal(repeated.rows[0].status, "Repeated direction before reversal");
  assert.ok(repeated.rows.every((row) => row.ce === null));
});

test("sampling gaps are not interpolated and time resets stop all grouping", () => {
  const missing = plating.filter((cells) => cells[0] !== 5);
  const [row] = analyze([...missing, ...strip()], { mode: "asymmetric" }).rows;
  assert.equal(row.ce, null);
  assert.equal(row.complete, false);
  assert.equal(row.first.capacity.omitted, 2);
  assert.equal(row.first.capacity.q.filter((value) => value === null).length, 1);
  close(row.first.capacity.total, 0.008);
  const reset = analyze([...plating, ...strip(0)], { mode: "asymmetric" });
  assert.equal(reset.backwards.row, 13);
  assert.equal(reset.rows.length, 0);
});

test("plateau cannot straddle a mapped step boundary and isolated start minima are not dips", () => {
  const split = plating.map(([t, v, i, ...meta]) => t >= 5 ? [t, v, i, "other step", ...meta.slice(1)] : [t, v, i, ...meta]);
  const result = analyze([...split, ...strip()], { mode: "asymmetric" });
  assert.equal(result.rows[0].first.window, null);
  const firstIsMinimum = plating.map(([t, v, ...other]) => [t, t === 0 ? -70 : v, ...other]);
  assert.equal(analyze([...firstIsMinimum, ...strip()], { mode: "asymmetric" }).rows[0].first.dip, null);
});

test("voltage drop flags need sustained low voltage under similar current", () => {
  const drop = step(0, 3.6, [...flat(20, 5), ...flat(2, 6)], "1");
  const finish = step(10, -3.6, flat(-20), "2");
  const detected = analyze([...drop, ...finish], { collapse: 4 }).rows[0].first.drop;
  assert.equal(detected.row, 7);
  const changed = drop.map(([t, v, i, ...meta]) => [t, v, t >= 5 ? 2 : i, ...meta]);
  assert.equal(analyze([...changed, ...finish], { collapse: 4 }).rows[0].first.drop, null);
});

test("rest comparison uses an explicit comparable no-rest reference", () => {
  const cfg = { ...settings, mode: "asymmetric" };
  const reference = analyze([...plating, ...strip()], cfg).rows[0];
  const pause = step(10, 0, flat(0, 4), "rest");
  const changed = strip(13).filter((cells) => cells[0] !== 23);
  changed.at(-1)[1] = 100;
  const paused = analyze([...plating, ...pause, ...changed], cfg).rows[0];
  assert.equal(paused.restSeconds, 3);
  close(zn.compareRest(paused, reference, cfg, cfg), 9);
  assert.equal(zn.compareRest(paused, reference, cfg, { ...cfg, area: 2 }), null);
  assert.equal(zn.compareRest(paused, reference, cfg, { ...cfg, cutoff: 90 }), null);
  assert.equal(zn.compareRest(paused, paused, cfg, cfg), null);
  const restGap = [[10, 0, 0, "R", "Rest"], [13, 0, 0, "R", "Rest"]];
  assert.equal(analyze([...plating, ...restGap, ...strip(13)], cfg).rows[0].ce, null);
});

test("raw CSV parser preserves multiline cells, decimal commas, empty rows and source line numbers", () => {
  const csv = '\ufeffTotal Time (s);Voltage [mV];Current(mA);Step Number;Step Type;Cycle Index\r\n"1,5";-10;-,5;001;"first\r\nstep";7\r\n\r\n2,5;-12;-0,5;001;CC;7\r\n';
  const table = source.table("Data", source.fromText(csv, false));
  const mapping = source.mapping(table);
  assert.deepEqual({ ...mapping }, {
    time: 0, voltage: 1, current: 2, step: 3, type: 4, cycle: 5, timeUnit: "s", voltageUnit: "mV", currentUnit: "mA",
  });
  assert.deepEqual(Array.from(table.records, ({ row }) => row), [2, 4, 5]);
  assert.equal(table.records[0].cells[0], "1,5");
  assert.equal(table.records[0].cells[2], "-,5");
  assert.equal(table.records[0].cells[3], "001");
  assert.equal(table.records[0].cells[4], "first\r\nstep");
  assert.throws(() => source.fromText('Time,Voltage\n"1', false), /Unclosed quotation/);
});

test("unknown source units are not guessed; Neware durations use elapsed time", () => {
  const table = source.table("record", source.fromText("Time,Total Time,Voltage,Current\n00:00:00,1.00:00:00.500,0.12,2", false));
  const mapping = source.mapping(table);
  assert.equal(mapping.time, 1);
  assert.equal(mapping.timeUnit, "duration");
  assert.equal(mapping.voltageUnit, "");
  assert.equal(mapping.currentUnit, "");
  assert.equal(zn.seconds(table.records[0].cells[1], mapping.timeUnit), 86400.5);
  assert.equal(zn.seconds(0.5, "d"), 43200);
  assert.equal(zn.seconds("00:60:00", "duration"), null);
  assert.equal(zn.number("1,2.3"), null);
});

test("Squidstat working electrode and slash-unit exports map without assuming units", () => {
  const map = (header) => source.mapping(source.table("Data", source.fromText(header + "\n0,0,1", false)));
  const squidstat = map("Elapsed Time (s),Working Electrode (V),Current (A)");
  assert.equal(squidstat.voltage, 1);
  assert.equal(squidstat.voltageUnit, "V");
  assert.equal(squidstat.currentUnit, "A");
  const slash = map("time/s,Ewe/mV,<I>/mA");
  assert.equal(slash.timeUnit, "s");
  assert.equal(slash.voltageUnit, "mV");
  assert.equal(slash.currentUnit, "mA");
});
