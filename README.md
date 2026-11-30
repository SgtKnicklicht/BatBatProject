# BatBatProject

BatBat is a static GitHub Pages toolkit for battery-lab workflows: a battery calculator, plotter, data converter, and channel reservation system.

## Current modules

- **Channels**: browser-local 8 x 5 Neware reservation board with row-column labels, per-channel action menus, shift/control multi-select, fast reserve, and CSV export.
- **Team**: editable local reservation members with quick-reserve colors and ordering.
- **BatBat Plot**: import Neware `.xlsx`, `.csv`, and `.tsv` files, choose method presets such as CV, CD, capacity-time, rate scan, dQ/dV, EIS, and GITT, plot data in light or dark mode, and export selected plot tables.
- **Anode Free** and **Symmetrical**: separate workspaces for Cu or coated-collector||Zn plating/stripping and Zn||Zn electrolyte tests, with visible measurement windows and auditable raw/metrics CSVs.
- **Converter**: inspect detected workbook sheets and export normalized CSV tables for Origin.
- **Report**: generate a compact sample or batch report with BatBat plots, source summaries, and print-to-PDF output.
- **Calculator**: focused electrode calculator for recipe AM fraction, coating mass, areal loading, 1C current, C-rate table, and cycler copy lines.

## Data handling

Files are parsed in the browser. The app does not upload battery data to a server.

The Neware importer repairs worksheet ranges before parsing. This matters because some exported workbooks contain useful sheet data while their Excel dimension metadata incorrectly reports only `A1`.

Squidstat CSV exports with semicolon delimiters and comma decimals are parsed in the browser as well. When multiple Squidstat charge/discharge step files from the same experiment are dropped together, BatBat creates a combined cycling table for V vs t, V vs capacity, capacity vs t, and dQ/dV plots while keeping EIS, summaries, and notes separate. Optional experiment settings `.txt` files can be dropped in so reports can include instrument metadata.

## Anode Free and Symmetrical methods

Import a single run's **record-level** table, not a cycle or step summary. The selected columns must describe total elapsed time, signed measured current, and measured voltage. Header units are suggested only when explicit, or when the time samples are recognizable duration strings. A numeric Excel day fraction requires choosing **Excel days**. The first nonblank row is the header. Time resets are rejected; observations are never sorted, bridged across missing samples, smoothed, or rewritten. Raw CSVs contain source row numbers and imported cells, not recalculated metrics.

- **Grouping:** measured current sets the sign and the operator sets the zero-current tolerance. Mapped rest/active labels that disagree with current are flagged as unknown. Adjacent steps in the same direction remain in one phase, with step boundaries kept. A pair is formed from two opposing phases in the configured order. Unknown steps or repeated same-direction phases separated by rest prevent ambiguous pairing. Analysis group numbers are not device cycles; original cycle and step IDs remain in the export.
- **Plateaus and dips:** the plateau is the sample median in the selected elapsed-time window (default 30-70%), constrained to one mapped step with at least three distinct valid timestamps. The reported slope is an ordinary least-squares fit over those same samples. A collector-cell dip is a local extremum resolved above the configured prominence relative to the plateau and observed points on each side in the first step. It is a candidate from the measured cell voltage, not a separation of nucleation, counter-electrode polarization, or ohmic loss. The symmetric plateau separation is a difference between two measured full-cell plateaus, not a single-electrode overpotential.
- **Capacity:** trapezoidal integration of absolute measured current, only between adjacent samples in the same step, and only up to the configured maximum sampling gap. Omitted intervals are reported as gaps. These are **observed** capacities; missing charge at boundaries is not extrapolated. Check the result against the instrument's charge counter before reporting exact CE from a sparsely sampled run. Areal values use explicit geometric area, or the area derived from a circular disc diameter. Throughput adds both current directions.
- **CE:** not calculated for symmetric cycling. For a collector cell, CE is `100 * observed stripping capacity / observed plating capacity`, requiring a complete pair and a stripping endpoint meeting the operator's cutoff and tolerance in the mapped polarity. That check does not establish the instrument's actual stop reason. There is no cap at 100%. For a possibly redox-active coating the CE is labeled apparent; the measured charge alone cannot separate coating reactions from Zn transfer.
- **Rest and review:** observed rest spans the recorded rest samples, not the unobserved intervals at switches. The optional rest comparison uses explicitly selected groups, matching electrolyte and collector IDs, cutoff and processing settings, and measured areal plating capacity and current-density bounds within 2%. Treat it as a comparison only under otherwise identical conditions. The optional voltage-drop marker looks for three consecutive distinct low-voltage sample times after a higher-voltage sample at similar current; it is not a diagnosis of a short circuit.

Run the numerical and parser tests with `node --test tools/zn-analysis.test.cjs`. With Playwright and its Chromium browser installed, `node tools/zn-browser.cjs` also exercises synthetic XLSX/CSV import, rendered traces, responsive layout, and export.

## GitHub Pages

This repo is intentionally build-free for the first version. Serve the repository root with GitHub Pages:

1. Open repository settings.
2. Go to **Pages**.
3. Select **Deploy from a branch**.
4. Choose `main` and `/root`.

## Local preview

Open `index.html` directly in a browser, or run any static web server in the repository root.

## Next milestones

- Import the current channel-reservation workbook.
- Add team-wide persistence through a small backend or GitHub-backed data file.
- Add project-specific plot presets for capacity retention, voltage profiles, rate scans, and dQ/dV workflows.
