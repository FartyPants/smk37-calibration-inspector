// SPDX-License-Identifier: MIT
import {
  DEFAULT_KEY,
  DEFAULT_PAD,
  DEFAULT_PEDAL,
  USRTRIM_ADDR,
  evalCurve,
  extractTrimBlock,
  makeSimulatedUnitBlock,
  makeStockDefaultsBlock,
  parseTrimBlock,
  toCHeader,
  toCsv,
  toJsonReport,
  toMidi7,
} from "./lib/calibration.js";
import {
  PIN_COLORS,
  renderAnchorDistributionSvg,
  renderCurveSvg,
  renderMiniCurveSvg,
} from "./lib/charts.js";
import { Link, Unit, findPorts, readCalibrationFromUnit } from "./lib/protocol.js";

const $ = (id) => document.getElementById(id);

const state = {
  parsed: null,
  activeTab: "overview",
  selectedPad: 0,
  pinnedPads: [],
  padShowDefault: true,
  padShowPeers: true,

  selectedKey: 0,
  pinnedKeys: [],
  keyShowDefault: true,
  keyPeerScope: "all",
  keyShowWbMean: false,
  keyHeatmapMode: "outlier",
  keyGridFilter: "all",

  pedalShowDefault: true,
  pedalTestAdc: 512,
  rawFullSector: false,

  midiAccess: null,
  connectedPort: null,
  busy: false,
};

function setStatus(text, kind = "info") {
  $("status-text").textContent = text;
  $("status-dot").className = `dot dot-${kind}`;
}

function setProgress(done, total) {
  const wrap = $("progress-wrap");
  if (done === null) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  $("progress-bar").max = Math.max(1, total);
  $("progress-bar").value = done;
  $("progress-label").textContent = `${Math.round((done * 100) / Math.max(1, total))}%`;
}

function showHelp(html) {
  const el = $("help-banner");
  if (!html) {
    el.hidden = true;
    el.innerHTML = "";
  } else {
    el.hidden = false;
    el.innerHTML = html;
  }
}

function loadRawCalibration(rawBytes, meta) {
  state.parsed = parseTrimBlock(rawBytes, meta);
  state.pinnedPads = [];
  state.pinnedKeys = [];
  renderAll();
}

function loadSimulatedDemo() {
  showHelp(null);
  loadRawCalibration(makeSimulatedUnitBlock(37), {
    sourceKind: "demo",
    sourceLabel: "Simulated SMK-37 Unit",
  });
  const count = state.parsed.summary.outlierCount;
  setStatus(
    `Loaded simulated SMK-37 unit calibration (with realistic variance and ${count} detected outlier${count === 1 ? "" : "s"}). Connect a live unit or open a .bin backup.`,
    "info"
  );
}

function loadStockDefaults() {
  showHelp(null);
  loadRawCalibration(makeStockDefaultsBlock(), {
    sourceKind: "defaults",
    sourceLabel: "Stock Firmware Defaults",
  });
  setStatus(
    "Loaded stock firmware fallback defaults: Pads {50,550,720,850,950}, Keys {5,640,800,920,980}, Pedal {20,850,920,980,1010}.",
    "info"
  );
}

// ---- Web MIDI Connection ----

async function refreshMidiPorts() {
  if (!state.midiAccess) return [];
  const ports = findPorts(state.midiAccess, $("chk-all-ports").checked);
  const select = $("port-select");
  select.replaceChildren(...ports.map((p, i) => new Option(p.name, String(i))));
  select.hidden = ports.length === 0;
  return ports;
}

async function readFromMidiPort(port) {
  if (state.busy) return;
  state.busy = true;
  showHelp(null);
  $("btn-connect").disabled = true;
  $("btn-reread").disabled = true;

  const link = new Link(port.input, port.output);
  const unit = new Unit(link);
  try {
    setStatus(`Querying identity on "${port.name}"…`, "info");
    const identity = await unit.identity(1500);
    if (!identity) {
      throw new Error(
        `No SysEx identity reply from "${port.name}". Make sure the SMK-37 is powered on and no DAW/other tab holds the port.`
      );
    }

    setStatus(`Connected (${identity}). Checking host-read info…`, "info");
    const info = await unit.info(1000);

    setStatus(`Reading USRTRIM (0xC1000, 4,096 bytes in 512 B chunks)…`, "info");
    setProgress(0, 4096);
    const res = await readCalibrationFromUnit(
      unit,
      (done, total) => setProgress(done, total),
      info
    );
    setProgress(null);

    state.connectedPort = port;
    loadRawCalibration(res.rawBytes, {
      sourceKind: "live",
      sourceLabel: `Live ${identity}`,
      identity,
      unitInfo: info,
      trimcopyFound: res.trimcopyFound,
    });

    if (res.hasMarker) {
      setStatus(
        `Read ${res.bytesRead} bytes from ${identity} — verified "trimdat\\0" marker at 0xC1224.`,
        "ok"
      );
    } else {
      setStatus(
        `Read ${res.bytesRead} bytes from ${identity}, but "trimdat\\0" was NOT found at 0xC1224${res.trimcopyFound ? " (TRIMCOPY found at 0xFF000)" : ""}.`,
        "warn"
      );
    }
  } catch (err) {
    setProgress(null);
    setStatus(err.message, "error");
    showHelp(
      `<strong>Could not read <code>0xC1000</code> over Web MIDI (${escapeHtml(err.message)}).</strong><br/>` +
        `Stock/custom firmwares without host flash read reject command <code>0x23</code>. ` +
        `Two ways to inspect your unit: (1) With <code>m-bootloader 2.2+</code>, hold <code>SEQ PLAY</code> at power-on and select <strong>MIDI MODE</strong>, then click <strong>Connect SMK-37</strong>; ` +
        `or (2) make a 1 MiB flash backup with <code>m-flasher</code> and click <strong>Open .bin</strong> (or drop it here).`
    );
  } finally {
    link.close();
    state.busy = false;
    $("btn-connect").disabled = false;
    $("btn-reread").disabled = !state.connectedPort;
    renderHeaderBadge();
  }
}

async function connectMidi() {
  if (!navigator.requestMIDIAccess) {
    setStatus("Web MIDI is not supported in this browser.", "error");
    showHelp(
      `<strong>Web MIDI unavailable.</strong> Open this page over HTTPS (GitHub Pages) or <code>http://localhost:8737</code> in desktop <strong>Chrome</strong> or <strong>Edge</strong>, or drop a 1 MiB <code>m-flasher</code> <code>.bin</code> backup onto this window.`
    );
    return;
  }
  try {
    if (!state.midiAccess) {
      state.midiAccess = await navigator.requestMIDIAccess({ sysex: true });
      state.midiAccess.onstatechange = () => {
        if (!state.busy) refreshMidiPorts();
      };
    }
    const ports = await refreshMidiPorts();
    if (!ports.length) {
      setStatus(
        "No matching SMK-37 / FM-1 MIDI port found. Check USB cable or enable 'All ports'.",
        "warn"
      );
      showHelp(
        `<strong>No SMK-37 MIDI port detected.</strong> Ensure the keyboard is switched on and plugged in via USB. If it uses a generic USB-MIDI name, check <strong>All ports</strong> and choose it from the dropdown.`
      );
      return;
    }
    const idx = Number($("port-select").value) || 0;
    await readFromMidiPort(ports[idx] ?? ports[0]);
  } catch (err) {
    setStatus(`MIDI permission denied or failed: ${err.message}`, "error");
  }
}

// ---- File import / export ----

async function handleFile(file) {
  if (!file) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const extracted = extractTrimBlock(bytes);
    showHelp(null);
    loadRawCalibration(extracted.block, {
      sourceKind: "file",
      sourceLabel: file.name,
      trimcopyFound: extracted.trimcopyFound,
    });
    const p = state.parsed;
    setStatus(
      `Loaded "${file.name}" (${extracted.sourceFormat}) — trimdat marker ${p.markerValid ? "VALID" : "MISSING"}.`,
      p.markerValid ? "ok" : "warn"
    );
  } catch (err) {
    setStatus(`Could not load "${file.name}": ${err.message}`, "error");
  }
}

function downloadBlob(filename, content, mime) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---- Rendering ----

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function deltaClass(d, warnThresh = 80) {
  if (Math.abs(d) >= warnThresh) return "delta-warn";
  if (d > 0) return "delta-pos";
  if (d < 0) return "delta-neg";
  return "muted";
}

function fmtDelta(d) {
  return d > 0 ? `+${d}` : String(d);
}

function renderHeaderBadge() {
  const badge = $("source-badge");
  const m = state.parsed?.meta;
  if (!m) return;
  badge.textContent = m.sourceLabel;
  badge.className =
    m.sourceKind === "live"
      ? "badge badge-live"
      : m.sourceKind === "file"
      ? "badge badge-file"
      : "badge badge-demo";
}

function renderKpis() {
  const p = state.parsed;
  const s = p.summary;
  const kpis = [
    {
      label: "trimdat Marker (0xC1224)",
      value: p.markerValid ? "VALID" : "MISSING",
      sub: `ASCII: ${p.markerAscii}`,
      color: p.markerValid ? "var(--green)" : "var(--rose)",
      tab: "raw",
    },
    {
      label: "Valid Curves",
      value: `${s.validPadCount}/16 Pads · ${s.validKeyCount}/37 Keys`,
      sub: `Pedal: ${s.pedalValid ? "valid" : "invalid"}`,
      color:
        s.validPadCount === 16 && s.validKeyCount === 37 && s.pedalValid
          ? "var(--text)"
          : "var(--rose)",
      tab: "overview",
    },
    {
      label: "Detected Outliers",
      value: String(s.outlierCount),
      sub: s.outlierCount ? "Click to review anomalies" : "All sensors within unit spread",
      color: s.outlierCount ? "var(--rose)" : "var(--green)",
      tab: "overview",
    },
    {
      label: "Deviation vs Stock Defaults",
      value: `±${s.maxAbsDeviation} max`,
      sub: `Mean RMS: ${s.meanRmsDeviation.toFixed(1)} counts`,
      color: "var(--accent)",
      tab: "overview",
    },
    {
      label: "Unit / Source",
      value: p.meta.identity ?? p.meta.sourceKind.toUpperCase(),
      sub: p.meta.unitInfo
        ? `Key 0x${p.meta.unitInfo.key.toString(16)} · ID ${p.meta.unitInfo.unitId}`
        : p.meta.trimcopyFound
        ? "TRIMCOPY present at 0xFF000"
        : `${p.meta.bytesLength} bytes parsed`,
      color: "var(--text)",
      tab: "raw",
    },
  ];

  const strip = $("kpi-strip");
  strip.replaceChildren(
    ...kpis.map((k) => {
      const div = document.createElement("div");
      div.className = "kpi clickable";
      div.innerHTML = `
        <div class="kpi-label">${escapeHtml(k.label)}</div>
        <div class="kpi-value" style="color:${k.color}">${escapeHtml(k.value)}</div>
        <div class="kpi-sub">${escapeHtml(k.sub)}</div>
      `;
      div.onclick = () => switchTab(k.tab);
      return div;
    })
  );
}

function renderAnchorTable(container, item, defaultPoints, stats = null) {
  const rows = item.points.map((val, idx) => {
    const def = defaultPoints[idx];
    const dDef = val - def;
    const med = stats ? Math.round(stats[idx].median) : null;
    const dMed = med !== null ? val - med : null;
    const width = idx < 4 ? item.segmentWidths[idx] : null;
    const slope = idx < 4 ? item.segmentSlopes[idx] : null;
    return `
      <tr>
        <td class="mono">P${idx}</td>
        <td class="mono"><strong>${val}</strong></td>
        <td class="mono muted">${def}</td>
        <td class="mono ${deltaClass(dDef)}">${fmtDelta(dDef)}</td>
        ${stats ? `<td class="mono ${deltaClass(dMed, 40)}">${fmtDelta(dMed)}</td>` : ""}
        <td class="mono muted">${width !== null ? `${width} (${slope.toFixed(2)}/x)` : "—"}</td>
      </tr>
    `;
  });

  container.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Anchor</th>
          <th>Unit</th>
          <th>Default</th>
          <th>Δ Def</th>
          ${stats ? "<th>Δ Med</th>" : ""}
          <th>Seg Width (Slope)</th>
        </tr>
      </thead>
      <tbody>${rows.join("")}</tbody>
    </table>
  `;
}

function renderOverview() {
  const p = state.parsed;
  renderCurveSvg($("ov-pads-chart"), {
    primary: null,
    defaultPoints: DEFAULT_PAD,
    peers: p.pads,
    showDefault: true,
    showPeers: true,
    showEnvelope: true,
    height: 250,
    xLabel: "Pad ADC Peak (0..1023)",
    yLabel: "Velocity",
  });
  renderCurveSvg($("ov-keys-chart"), {
    primary: null,
    defaultPoints: DEFAULT_KEY,
    peers: p.keys,
    showDefault: true,
    showPeers: true,
    showEnvelope: true,
    isKey: true,
    height: 250,
    xLabel: "Key Strike x = 1023 - T",
    yLabel: "Velocity",
  });
  renderCurveSvg($("ov-pedal-chart"), {
    primary: p.pedal,
    defaultPoints: DEFAULT_PEDAL,
    peers: [],
    showDefault: true,
    showPeers: false,
    showEnvelope: false,
    showAnchorLabels: false,
    floorZero: true,
    pedalMode: true,
    accent: "#f59e0b",
    height: 250,
    xLabel: "Inverted ADC (1023 - raw)",
    yLabel: "Pedal Output",
  });

  // Outliers table
  const outWrap = $("outliers-table-wrap");
  $("outlier-subtitle").textContent = `${p.outliers.length} flagged`;
  if (!p.outliers.length) {
    outWrap.innerHTML = `<p class="muted">No outlier pads, keys, or non-monotonic curves detected.</p>`;
  } else {
    const rows = p.outliers
      .map(
        (item) => `
      <tr>
        <td><strong>${escapeHtml(item.label)}</strong></td>
        <td class="mono">[${item.points.join(", ")}]</td>
        <td class="mono delta-warn">${item.maxAbsFromDefault}</td>
        <td class="wrap-cell">${escapeHtml(item.outlierReasons.join("; "))}</td>
        <td><button class="btn btn-xs jump-outlier" data-kind="${item.kind}" data-id="${item.id}" type="button">Inspect</button></td>
      </tr>
    `
      )
      .join("");
    outWrap.innerHTML = `
      <table>
        <thead><tr><th>Sensor</th><th>Curve (P0..P4)</th><th>Max Δ</th><th>Reason</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    `;
    outWrap.querySelectorAll(".jump-outlier").forEach((btn) => {
      btn.onclick = () => {
        const kind = btn.dataset.kind;
        const id = Number(btn.dataset.id);
        if (kind === "pad") {
          state.selectedPad = id;
          switchTab("pads");
        } else if (kind === "key") {
          state.selectedKey = id;
          switchTab("keys");
        } else {
          switchTab("pedal");
        }
      };
    });
  }

  // Spread table
  const spreadRows = [
    ...p.padStats.map((s, i) => ({ group: "Pads (16)", def: DEFAULT_PAD[i], ...s })),
    ...p.keyStats.map((s, i) => ({ group: "Keys (37)", def: DEFAULT_KEY[i], ...s })),
  ];
  $("spread-table-wrap").innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Group</th><th>Anchor</th><th>Min</th><th>Median</th><th>Max</th><th>IQR</th><th>σ</th><th>Default</th>
        </tr>
      </thead>
      <tbody>
        ${spreadRows
          .map(
            (r) => `
          <tr>
            <td>${r.group}</td>
            <td class="mono">${r.anchor}</td>
            <td class="mono">${r.min}</td>
            <td class="mono"><strong>${Math.round(r.median)}</strong></td>
            <td class="mono">${r.max}</td>
            <td class="mono">${Math.round(r.iqr)}</td>
            <td class="mono">${r.stdDev.toFixed(1)}</td>
            <td class="mono muted">${r.def}</td>
          </tr>
        `
          )
          .join("")}
      </tbody>
    </table>
  `;
}

function renderPads() {
  const p = state.parsed;
  const matrix = $("pad-matrix");
  matrix.replaceChildren(
    ...p.pads.map((pad) => {
      const tile = document.createElement("div");
      const isSelected = pad.id === state.selectedPad;
      const pinIdx = state.pinnedPads.indexOf(pad.id);
      tile.className = [
        "pad-tile",
        isSelected ? "selected" : "",
        pinIdx >= 0 ? "pinned" : "",
        pad.isOutlier ? "outlier" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const top = document.createElement("div");
      top.className = "tile-top";
      top.innerHTML = `<span>${pad.label}</span><span class="mono ${pad.isOutlier ? "delta-warn" : "muted"}">${pad.isOutlier ? "OUTLIER" : `Δ${pad.maxAbsFromDefault}`}</span>`;

      const spark = renderMiniCurveSvg(pad.points, DEFAULT_PAD, {
        isOutlier: pad.isOutlier,
        accent: pinIdx >= 0 ? PIN_COLORS[pinIdx % PIN_COLORS.length] : "#22d3ee",
      });

      const meta = document.createElement("div");
      meta.className = "tile-meta";
      meta.innerHTML = `<span>gate ${pad.points[0]}</span><span>top ${pad.points[4]}</span>`;

      tile.append(top, spark, meta);
      tile.onclick = (ev) => {
        if (ev.shiftKey) {
          if (pinIdx >= 0) state.pinnedPads.splice(pinIdx, 1);
          else if (pad.id !== state.selectedPad) state.pinnedPads.push(pad.id);
        } else {
          state.selectedPad = pad.id;
        }
        renderPads();
      };
      return tile;
    })
  );

  const selected = p.pads[state.selectedPad];
  const pinnedItems = state.pinnedPads
    .filter((id) => id !== selected.id)
    .map((id) => p.pads[id]);

  $("pad-detail-title").textContent = `${selected.label}${selected.isOutlier ? " (Outlier)" : ""}`;
  $("pad-detail-sub").textContent = selected.outlierReasons.length
    ? selected.outlierReasons.join(" · ")
    : `Idle gate P0=${selected.points[0]} · Span ${selected.span} counts · Area ${(selected.areaNorm * 100).toFixed(1)}%`;
  $("pad-offset-badge").textContent = `0x${selected.flashAddress.toString(16).toUpperCase()} (+0x${selected.offset.toString(16)})`;

  renderCurveSvg($("pad-detail-chart"), {
    primary: selected,
    defaultPoints: DEFAULT_PAD,
    peers: p.pads,
    pinned: pinnedItems,
    showDefault: state.padShowDefault,
    showPeers: state.padShowPeers,
    showEnvelope: state.padShowPeers,
    xLabel: "Pad Strike ADC Peak (0..1023)",
    yLabel: "Velocity (10-bit / MIDI)",
    onHover: (info) => {
      const box = $("pad-hover-readout");
      if (!info) {
        box.textContent = "Hover over the curve to inspect exact ADC peak → velocity values.";
        return;
      }
      const d = info.priY - info.defY;
      box.textContent = `ADC Peak x=${info.x}  |  ${selected.label}: ${info.priY} (MIDI ${info.priMidi})  |  Stock Default: ${info.defY} (MIDI ${info.defMidi})  |  Δ=${fmtDelta(d)}`;
    },
  });

  const pinLegend = $("pad-pin-legend");
  pinLegend.replaceChildren(
    ...pinnedItems.map((item, idx) => {
      const chip = document.createElement("span");
      chip.className = "pin-chip";
      chip.innerHTML = `<span class="pin-swatch" style="background:${PIN_COLORS[idx % PIN_COLORS.length]}"></span>${item.label}`;
      return chip;
    })
  );

  renderAnchorTable($("pad-anchor-table"), selected, DEFAULT_PAD, p.padStats);
  renderAnchorDistributionSvg($("pad-dist-chart"), p.pads, p.padStats, DEFAULT_PAD, {
    selectedId: selected.id,
    onSelect: (id) => {
      state.selectedPad = id;
      renderPads();
    },
  });
}

function keyHeatColor(key, parsed) {
  const mode = state.keyHeatmapMode;
  if (mode === "outlier") {
    if (key.isOutlier) return "#fb7185";
    return key.isBlack ? "#0f172a" : "#e2e8f0";
  }
  let ratio = 0;
  if (mode === "dev-default") {
    ratio = Math.min(1, key.maxAbsFromDefault / 90);
  } else if (mode === "dev-median") {
    const maxM = Math.max(
      ...key.points.map((v, i) => Math.abs(v - parsed.keyStats[i].median))
    );
    ratio = Math.min(1, maxM / 70);
  } else if (mode === "p0") {
    ratio = Math.min(1, key.points[0] / 30);
  } else if (mode === "p4") {
    ratio = Math.min(1, Math.max(0, (key.points[4] - 920) / 100));
  }
  const hue = Math.round(190 - ratio * 180); // cyan -> amber -> rose
  return `hsl(${hue} 78% ${key.isBlack ? 34 : 74}%)`;
}

function renderPiano() {
  const p = state.parsed;
  const wrap = $("piano-wrap");
  const bed = document.createElement("div");
  bed.className = "piano-bed";

  const whiteCount = 22;
  const whitePct = 100 / whiteCount;
  let whiteIdx = 0;

  for (const key of p.keys) {
    const btn = document.createElement("div");
    const pinIdx = state.pinnedKeys.indexOf(key.id);
    btn.className = [
      "piano-key",
      key.isBlack ? "black" : "white",
      key.id === state.selectedKey ? "selected" : "",
      pinIdx >= 0 ? "pinned" : "",
      key.isOutlier ? "outlier" : "",
    ]
      .filter(Boolean)
      .join(" ");

    if (!key.isBlack) {
      btn.style.left = `${whiteIdx * whitePct}%`;
      btn.style.width = `${whitePct}%`;
      whiteIdx++;
    } else {
      btn.style.left = `${(whiteIdx - 0.34) * whitePct}%`;
      btn.style.width = `${whitePct * 0.68}%`;
    }

    btn.style.background = keyHeatColor(key, p);
    btn.title = `${key.name} (K${key.id + 1}, MIDI ${key.midi}): [${key.points.join(", ")}]`;
    btn.innerHTML = `<span>${key.isBlack ? key.name.replace(/\d/, "") : key.name}</span>`;

    btn.onclick = (ev) => {
      if (ev.shiftKey) {
        if (pinIdx >= 0) state.pinnedKeys.splice(pinIdx, 1);
        else if (key.id !== state.selectedKey) state.pinnedKeys.push(key.id);
      } else {
        state.selectedKey = key.id;
      }
      renderKeys();
    };
    bed.append(btn);
  }

  wrap.replaceChildren(bed);
}

function renderKeys() {
  const p = state.parsed;
  renderPiano();

  const selected = p.keys[state.selectedKey];
  const pinnedItems = state.pinnedKeys
    .filter((id) => id !== selected.id)
    .map((id) => p.keys[id]);

  if (state.keyShowWbMean) {
    pinnedItems.push(
      {
        id: "w-mean",
        label: "White Keys Median",
        points: p.whiteKeyStats.map((s) => Math.round(s.median)),
      },
      {
        id: "b-mean",
        label: "Black Keys Median",
        points: p.blackKeyStats.map((s) => Math.round(s.median)),
      }
    );
  }

  const peerScope = state.keyPeerScope;
  const peers =
    peerScope === "none"
      ? []
      : peerScope === "white"
      ? p.keys.filter((k) => !k.isBlack)
      : peerScope === "black"
      ? p.keys.filter((k) => k.isBlack)
      : p.keys;

  $("key-detail-title").textContent = `${selected.label} · MIDI ${selected.midi}${selected.isOutlier ? " (Outlier)" : ""}`;
  $("key-detail-sub").textContent = selected.outlierReasons.length
    ? selected.outlierReasons.join(" · ")
    : `${selected.isBlack ? "Black key" : "White key"} · Span ${selected.span} · Area ${(selected.areaNorm * 100).toFixed(1)}%`;
  $("key-offset-badge").textContent = `0x${selected.flashAddress.toString(16).toUpperCase()} (+0x${selected.offset.toString(16)})`;

  renderCurveSvg($("key-detail-chart"), {
    primary: selected,
    defaultPoints: DEFAULT_KEY,
    peers,
    pinned: pinnedItems,
    showDefault: state.keyShowDefault,
    showPeers: peerScope !== "none",
    showEnvelope: peerScope !== "none",
    isKey: true,
    xLabel: "Key Strike x = 1023 - T (top: x, bottom: contact delay T in ms)",
    yLabel: "Velocity (10-bit / MIDI)",
    onHover: (info) => {
      const box = $("key-hover-readout");
      if (!info) {
        box.textContent = "Hover over the curve to inspect input x, contact time Δt (ms), and MIDI velocity.";
        return;
      }
      const ms = ((1023 - info.x) * 0.1).toFixed(1);
      const d = info.priY - info.defY;
      box.textContent = `x=${info.x} (Δt=${ms} ms)  |  ${selected.name}: ${info.priY} (MIDI ${info.priMidi})  |  Default: ${info.defY} (MIDI ${info.defMidi})  |  Δ=${fmtDelta(d)}`;
    },
  });

  const pinLegend = $("key-pin-legend");
  pinLegend.replaceChildren(
    ...pinnedItems.map((item, idx) => {
      const chip = document.createElement("span");
      chip.className = "pin-chip";
      chip.innerHTML = `<span class="pin-swatch" style="background:${PIN_COLORS[idx % PIN_COLORS.length]}"></span>${escapeHtml(item.label)}`;
      return chip;
    })
  );

  renderAnchorTable($("key-anchor-table"), selected, DEFAULT_KEY, p.keyStats);
  renderAnchorDistributionSvg($("key-dist-chart"), p.keys, p.keyStats, DEFAULT_KEY, {
    selectedId: selected.id,
    onSelect: (id) => {
      state.selectedKey = id;
      renderKeys();
    },
  });

  // Mini grid of all 37 keys
  const filteredKeys = p.keys.filter((k) => {
    if (state.keyGridFilter === "white") return !k.isBlack;
    if (state.keyGridFilter === "black") return k.isBlack;
    if (state.keyGridFilter === "outlier") return k.isOutlier;
    return true;
  });

  const grid = $("keys-mini-grid");
  if (!filteredKeys.length) {
    grid.innerHTML = `<p class="muted">No keys match this filter.</p>`;
  } else {
    grid.replaceChildren(
      ...filteredKeys.map((k) => {
        const tile = document.createElement("div");
        const pinIdx = state.pinnedKeys.indexOf(k.id);
        tile.className = [
          "pad-tile",
          k.id === state.selectedKey ? "selected" : "",
          pinIdx >= 0 ? "pinned" : "",
          k.isOutlier ? "outlier" : "",
        ]
          .filter(Boolean)
          .join(" ");
        const top = document.createElement("div");
        top.className = "tile-top";
        top.innerHTML = `<span>${k.name} <span class="muted">K${k.id + 1}</span></span><span class="mono ${k.isOutlier ? "delta-warn" : "muted"}">Δ${k.maxAbsFromDefault}</span>`;
        const spark = renderMiniCurveSvg(k.points, DEFAULT_KEY, {
          isOutlier: k.isOutlier,
          accent: k.isBlack ? "#a78bfa" : "#38bdf8",
        });
        const meta = document.createElement("div");
        meta.className = "tile-meta";
        meta.innerHTML = `<span>P1:${k.points[1]}</span><span>P4:${k.points[4]}</span>`;
        tile.append(top, spark, meta);
        tile.onclick = (ev) => {
          if (ev.shiftKey) {
            if (pinIdx >= 0) state.pinnedKeys.splice(pinIdx, 1);
            else if (k.id !== state.selectedKey) state.pinnedKeys.push(k.id);
          } else {
            state.selectedKey = k.id;
          }
          renderKeys();
        };
        return tile;
      })
    );
  }
}

function renderPedal() {
  const pedal = state.parsed.pedal;
  const invX = 1023 - state.pedalTestAdc;
  const out10 = evalCurve(pedal.points, invX, { floorZero: true });
  const cc64 = toMidi7(out10, true);

  $("pedal-adc-val").textContent = String(state.pedalTestAdc);
  $("pedal-inv-val").textContent = String(invX);
  $("pedal-probe-result").innerHTML = `
    <span>Curve Output: <strong>${out10}</strong> / 1023</span>
    <span>MIDI CC64: <strong>${cc64}</strong> / 127</span>
    <span>Sustain: <strong style="color:${cc64 >= 64 ? "var(--green)" : "var(--muted)"}">${cc64 >= 64 ? "ON (≥64)" : "OFF (<64)"}</strong></span>
  `;

  renderCurveSvg($("pedal-detail-chart"), {
    primary: pedal,
    defaultPoints: DEFAULT_PEDAL,
    peers: [],
    showDefault: state.pedalShowDefault,
    showPeers: false,
    showEnvelope: false,
    floorZero: true,
    pedalMode: true,
    accent: "#f59e0b",
    testInputX: invX,
    xLabel: "Inverted ADC Input (1023 - raw_adc)",
    yLabel: "Pedal Output (10-bit / CC64)",
    onHover: (info) => {
      const box = $("pedal-hover-readout");
      if (!info) {
        box.textContent = "Hover over the curve or drag the ADC test slider to evaluate pedal output and CC64 state.";
        return;
      }
      const d = info.priY - info.defY;
      box.textContent = `x=${info.x} (raw ADC=${1023 - info.x})  |  Unit: ${info.priY} (CC64=${info.priMidi})  |  Default: ${info.defY} (CC64=${info.defMidi})  |  Δ=${fmtDelta(d)}`;
    },
  });

  renderAnchorTable($("pedal-anchor-table"), pedal, DEFAULT_PEDAL, null);
}

function renderRawInspector() {
  const p = state.parsed;
  const badge = $("raw-marker-badge");
  badge.textContent = p.markerValid ? `trimdat\\0 OK` : `MARKER MISSING`;
  badge.className = p.markerValid ? "badge badge-live" : "badge badge-warn";

  const tailBlank = p.rawBytes.subarray(0x22c).every((b) => b === 0xff);
  const headerHex = [...p.headerBytes].map((b) => b.toString(16).padStart(2, "0")).join(" ");

  $("raw-struct-table").innerHTML = `
    <table>
      <thead><tr><th>Flash Range</th><th>Rel. Offset</th><th>Size</th><th>Field</th><th>Status / Preview</th></tr></thead>
      <tbody>
        <tr>
          <td class="mono">0xC1000–0xC1007</td><td class="mono">+0x000</td><td class="mono">8 B</td>
          <td>Header / reserved</td><td class="mono">${headerHex}</td>
        </tr>
        <tr class="hex-row-pad">
          <td class="mono">0xC1008–0xC10A7</td><td class="mono">+0x008</td><td class="mono">160 B</td>
          <td><code>uint16_t pad[16][5]</code></td><td class="mono">${p.summary.validPadCount}/16 valid</td>
        </tr>
        <tr class="hex-row-key">
          <td class="mono">0xC10A8–0xC1219</td><td class="mono">+0x0A8</td><td class="mono">370 B</td>
          <td><code>uint16_t key[37][5]</code></td><td class="mono">${p.summary.validKeyCount}/37 valid</td>
        </tr>
        <tr class="hex-row-pedal">
          <td class="mono">0xC121A–0xC1223</td><td class="mono">+0x21A</td><td class="mono">10 B</td>
          <td><code>uint16_t pedal[5]</code></td><td class="mono">[${p.pedal.points.join(", ")}]</td>
        </tr>
        <tr class="hex-row-marker">
          <td class="mono">0xC1224–0xC122B</td><td class="mono">+0x224</td><td class="mono">8 B</td>
          <td>Validity marker</td><td class="mono">${escapeHtml(p.markerAscii)} (${p.markerHex})</td>
        </tr>
        <tr>
          <td class="mono">0xC122C–0xC1FFF</td><td class="mono">+0x22C</td><td class="mono">${p.rawBytes.length - 0x22c} B</td>
          <td>Trailing sector bytes</td><td class="mono">${tailBlank ? "All 0xFF (erased)" : "Non-0xFF bytes present"}</td>
        </tr>
      </tbody>
    </table>
  `;

  const limit = state.rawFullSector ? p.rawBytes.length : Math.min(p.rawBytes.length, 0x240);
  const lines = [];
  for (let off = 0; off < limit; off += 16) {
    const slice = p.rawBytes.subarray(off, Math.min(limit, off + 16));
    const hexPart = [...slice].map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(47, " ");
    const ascPart = [...slice]
      .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : "."))
      .join("");
    const addr = (USRTRIM_ADDR + off).toString(16).toUpperCase().padStart(6, "0");
    let cls = "";
    if (off >= 0x220 && off < 0x230) cls = "hex-row-marker";
    else if (off >= 0x210 && off < 0x220) cls = "hex-row-pedal";
    else if (off >= 0x0a8) cls = "hex-row-key";
    else if (off >= 0x008) cls = "hex-row-pad";
    lines.push(`<span class="${cls}">0x${addr} (+0x${off.toString(16).padStart(3, "0")}):  ${hexPart}  |${escapeHtml(ascPart)}|</span>`);
  }
  $("raw-hex-dump").innerHTML = lines.join("\n");
}

function renderActiveTab() {
  if (!state.parsed) return;
  if (state.activeTab === "overview") renderOverview();
  else if (state.activeTab === "pads") renderPads();
  else if (state.activeTab === "keys") renderKeys();
  else if (state.activeTab === "pedal") renderPedal();
  else if (state.activeTab === "raw") renderRawInspector();
}

function renderAll() {
  renderHeaderBadge();
  renderKpis();
  renderActiveTab();
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll(".tab").forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    const active = panel.id === `panel-${tabName}`;
    panel.classList.toggle("active", active);
    panel.hidden = !active;
  });
  renderActiveTab();
}

// ---- Event wiring ----

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

$("btn-connect").addEventListener("click", connectMidi);
$("btn-reread").addEventListener("click", () => {
  if (state.connectedPort) readFromMidiPort(state.connectedPort);
});
$("chk-all-ports").addEventListener("change", refreshMidiPorts);
$("port-select").addEventListener("change", async () => {
  const ports = await refreshMidiPorts();
  const idx = Number($("port-select").value) || 0;
  if (ports[idx]) await readFromMidiPort(ports[idx]);
});

$("btn-open-file").addEventListener("click", () => {
  $("file-input").value = "";
  $("file-input").click();
});
$("file-input").addEventListener("change", (ev) => handleFile(ev.target.files?.[0]));
$("btn-load-sim").addEventListener("click", loadSimulatedDemo);
$("btn-load-defaults").addEventListener("click", loadStockDefaults);

$("btn-export-bin").addEventListener("click", () =>
  downloadBlob("smk37-usrtrim-0xC1000.bin", state.parsed.rawBytes, "application/octet-stream")
);
$("btn-export-json").addEventListener("click", () =>
  downloadBlob("smk37-calibration.json", toJsonReport(state.parsed), "application/json")
);
$("btn-export-csv").addEventListener("click", () =>
  downloadBlob("smk37-calibration.csv", toCsv(state.parsed), "text/csv")
);
$("btn-export-h").addEventListener("click", () =>
  downloadBlob("smk37_cal_data.h", toCHeader(state.parsed), "text/plain")
);

$("pad-show-default").addEventListener("change", (e) => {
  state.padShowDefault = e.target.checked;
  renderPads();
});
$("pad-show-peers").addEventListener("change", (e) => {
  state.padShowPeers = e.target.checked;
  renderPads();
});
$("pad-clear-pins").addEventListener("click", () => {
  state.pinnedPads = [];
  renderPads();
});

$("key-heatmap-mode").addEventListener("change", (e) => {
  state.keyHeatmapMode = e.target.value;
  renderKeys();
});
$("key-show-default").addEventListener("change", (e) => {
  state.keyShowDefault = e.target.checked;
  renderKeys();
});
$("key-peer-scope").addEventListener("change", (e) => {
  state.keyPeerScope = e.target.value;
  renderKeys();
});
$("key-show-wb-mean").addEventListener("change", (e) => {
  state.keyShowWbMean = e.target.checked;
  renderKeys();
});
$("key-clear-pins").addEventListener("click", () => {
  state.pinnedKeys = [];
  renderKeys();
});
document.querySelectorAll("#key-grid-filters .pill").forEach((pill) => {
  pill.addEventListener("click", () => {
    state.keyGridFilter = pill.dataset.filter;
    document.querySelectorAll("#key-grid-filters .pill").forEach((p) => p.classList.toggle("active", p === pill));
    renderKeys();
  });
});

$("pedal-show-default").addEventListener("change", (e) => {
  state.pedalShowDefault = e.target.checked;
  renderPedal();
});
$("pedal-adc-slider").addEventListener("input", (e) => {
  state.pedalTestAdc = Number(e.target.value);
  renderPedal();
});
$("raw-full-sector").addEventListener("change", (e) => {
  state.rawFullSector = e.target.checked;
  renderRawInspector();
});

// Drag & drop .bin anywhere
let dragDepth = 0;
window.addEventListener("dragenter", (ev) => {
  ev.preventDefault();
  dragDepth++;
  $("drop-overlay").hidden = false;
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $("drop-overlay").hidden = true;
});
window.addEventListener("dragover", (ev) => ev.preventDefault());
window.addEventListener("drop", (ev) => {
  ev.preventDefault();
  dragDepth = 0;
  $("drop-overlay").hidden = true;
  handleFile(ev.dataTransfer?.files?.[0]);
});

// Boot with simulated unit data so every view is populated immediately
loadSimulatedDemo();
