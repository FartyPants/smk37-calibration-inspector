// SPDX-License-Identifier: MIT
// Parser, curve interpolation, statistics, outlier detection, and firmware exporters
// for the M-VAVE SMK-37 USRTRIM (0xC1000..0xC122B) factory calibration block.

export const USRTRIM_ADDR = 0xc1000;
export const USRTRIM_SECTOR_SIZE = 0x1000;
export const RECORD_SIZE = 0x22c; // 556 bytes
export const HEADER_OFFSET = 0x000;
export const HEADER_BYTES = 8;
export const PAD_OFFSET = 0x008; // 16 * 5 * u16 LE = 160 B
export const KEY_OFFSET = 0x0a8; // 37 * 5 * u16 LE = 370 B
export const PEDAL_OFFSET = 0x21a; // 5 * u16 LE = 10 B
export const MARKER_OFFSET = 0x224; // "trimdat\0" (8 B)
export const MARKER = "trimdat\0";
export const TRIMCOPY_ADDR = 0xff000;

export const DEFAULT_PAD = Object.freeze([50, 550, 720, 850, 950]);
export const DEFAULT_KEY = Object.freeze([5, 640, 800, 920, 980]);
export const DEFAULT_PEDAL = Object.freeze([20, 850, 920, 980, 1010]);

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const BLACK_SEMITONES = new Set([1, 3, 6, 8, 10]);

export const KEY_INFO = Object.freeze(
  Array.from({ length: 37 }, (_, id) => {
    const midi = 48 + id; // C3..C6
    const semitone = midi % 12;
    const octave = Math.floor(midi / 12) - 1;
    const name = `${NOTE_NAMES[semitone]}${octave}`;
    return Object.freeze({
      id,
      midi,
      name,
      isBlack: BLACK_SEMITONES.has(semitone),
      octave,
      semitone,
    });
  })
);

export const PAD_INFO = Object.freeze(
  Array.from({ length: 16 }, (_, id) =>
    Object.freeze({
      id,
      label: `Pad ${id + 1}`,
      shortLabel: `P${id + 1}`,
      row: id < 8 ? 0 : 1,
      col: id % 8,
    })
  )
);

export function isStrictlyAscending(points) {
  if (!Array.isArray(points) || points.length !== 5) return false;
  for (let i = 0; i < 5; i++) {
    const v = points[i];
    if (!Number.isInteger(v) || v < 0 || v > 1023) return false;
    if (i > 0 && v <= points[i - 1]) return false;
  }
  return true;
}

/**
 * Exact 4-segment piecewise-linear mapping from 10-bit input x (0..1023)
 * to 10-bit output (0..1023 or 1..1023).
 * Matches key_trim / pedal_trim in scan.c and smk_curve in smk_input.h.
 */
export function evalCurve(points, x, { floorZero = false } = {}) {
  if (!isStrictlyAscending(points)) {
    // Safe fallback if the curve is non-monotonic so charts never divide by 0.
    const clamped = Math.max(0, Math.min(1023, Math.round(x)));
    return floorZero ? clamped : Math.max(1, clamped);
  }
  const ix = Math.max(0, Math.min(1023, Math.round(x)));
  if (ix <= points[0]) return floorZero ? 0 : 1;
  if (ix >= points[4]) return 1023;
  let i = 1;
  while (i < 4 && ix > points[i]) i++;
  const denom = points[i] - points[i - 1];
  const out = 256 * (i - 1) + Math.trunc(((ix - points[i - 1]) * 256) / denom);
  if (floorZero) return Math.max(0, Math.min(1023, out));
  return out > 0 ? Math.min(1023, out) : 1;
}

/**
 * Scales 10-bit curve output (0..1023) to 7-bit MIDI velocity / CC (0..127),
 * matching smk37_open scan.c:820.
 */
export function toMidi7(v10, floorZero = false) {
  if (v10 <= 0) return 0;
  const scaled = Math.floor((v10 * 127 + 511) / 1023);
  const clamped = Math.min(127, scaled);
  return floorZero ? Math.max(0, clamped) : Math.max(1, clamped);
}

/**
 * Stock / skiff-1.4 shift scaling (v10 >> 3, minimum 1 when nonzero).
 */
export function stockShiftVel7(v10) {
  if (v10 <= 0) return 0;
  const shifted = v10 >> 3;
  return shifted > 0 ? Math.min(127, shifted) : 1;
}

/**
 * Extracts the USRTRIM calibration block from:
 *  - a 1 MiB (0x100000) full flash backup -> slices 0xC1000..0xC2000
 *  - a 4 KiB (0x1000) USRTRIM sector dump -> slices 0..0x1000
 *  - a raw USRTRIM record (>= 0x22C / 556 bytes)
 */
export function extractTrimBlock(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error("Expected a Uint8Array");
  }
  if (bytes.length === 0x100000) {
    const block = bytes.slice(USRTRIM_ADDR, USRTRIM_ADDR + USRTRIM_SECTOR_SIZE);
    let trimcopyFound = true;
    const tag = "TRIMCOPY";
    for (let i = 0; i < tag.length; i++) {
      if (bytes[TRIMCOPY_ADDR + i] !== tag.charCodeAt(i)) {
        trimcopyFound = false;
        break;
      }
    }
    return {
      block,
      sourceFormat: "full-flash-1mb",
      baseFlashOffset: USRTRIM_ADDR,
      trimcopyFound,
    };
  }
  if (bytes.length === USRTRIM_SECTOR_SIZE) {
    return {
      block: bytes.slice(),
      sourceFormat: "sector-4kb",
      baseFlashOffset: USRTRIM_ADDR,
      trimcopyFound: false,
    };
  }
  if (bytes.length >= RECORD_SIZE && bytes.length <= USRTRIM_SECTOR_SIZE) {
    return {
      block: bytes.slice(),
      sourceFormat: "record-slice",
      baseFlashOffset: USRTRIM_ADDR,
      trimcopyFound: false,
    };
  }
  throw new Error(
    `Unsupported file length ${bytes.length} bytes. Expected a 1 MiB (1,048,576 B) flash backup, a 4 KiB (4,096 B) USRTRIM dump, or at least ${RECORD_SIZE} bytes.`
  );
}

function readU16Le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function writeU16Le(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function readCurve(bytes, offset) {
  return [
    readU16Le(bytes, offset),
    readU16Le(bytes, offset + 2),
    readU16Le(bytes, offset + 4),
    readU16Le(bytes, offset + 6),
    readU16Le(bytes, offset + 8),
  ];
}

function computeCurveMetrics(points, defaultPoints, floorZero = false) {
  const valid = isStrictlyAscending(points);
  const deltas = points.map((v, idx) => v - defaultPoints[idx]);
  let sq = 0;
  let maxAbsFromDefault = 0;
  for (const d of deltas) {
    sq += d * d;
    if (Math.abs(d) > maxAbsFromDefault) maxAbsFromDefault = Math.abs(d);
  }
  const rmsFromDefault = Math.sqrt(sq / 5);
  const span = points[4] - points[0];
  const segmentWidths = [
    points[1] - points[0],
    points[2] - points[1],
    points[3] - points[2],
    points[4] - points[3],
  ];
  const segmentSlopes = segmentWidths.map((w) => (w > 0 ? 256 / w : 0));

  // Normalized area under curve across 0..1023 (0..1)
  let sum = 0;
  for (let x = 0; x < 1024; x += 4) {
    sum += evalCurve(points, x, { floorZero });
  }
  const areaNorm = sum / (256 * 1023);

  return {
    valid,
    deltas,
    rmsFromDefault,
    maxAbsFromDefault,
    span,
    segmentWidths,
    segmentSlopes,
    areaNorm,
  };
}

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function computeGroupStats(items) {
  const validItems = items.filter((item) => item.valid);
  const source = validItems.length ? validItems : items;
  return Array.from({ length: 5 }, (_, anchorIdx) => {
    const vals = source.map((item) => item.points[anchorIdx]).sort((a, b) => a - b);
    const n = vals.length;
    const mean = vals.reduce((acc, v) => acc + v, 0) / Math.max(1, n);
    const variance = vals.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / Math.max(1, n);
    const q1 = quantile(vals, 0.25);
    const median = quantile(vals, 0.5);
    const q3 = quantile(vals, 0.75);
    return {
      anchor: `P${anchorIdx}`,
      min: vals[0] ?? 0,
      q1,
      median,
      mean,
      q3,
      max: vals[n - 1] ?? 0,
      iqr: q3 - q1,
      stdDev: Math.sqrt(variance),
    };
  });
}

function annotateOutliers(items, stats, defaultPoints) {
  for (const item of items) {
    const reasons = [];
    if (!item.valid) {
      reasons.push("Non-monotonic or out-of-range curve (>1023)");
    } else {
      for (let a = 0; a < 5; a++) {
        const s = stats[a];
        const v = item.points[a];
        const margin = Math.max(25, 1.5 * s.iqr);
        if (v < s.q1 - margin) {
          reasons.push(`P${a} low vs unit median (${Math.round(v - s.median)})`);
        } else if (v > s.q3 + margin) {
          reasons.push(`P${a} high vs unit median (+${Math.round(v - s.median)})`);
        }
        const diffDef = v - defaultPoints[a];
        if (Math.abs(diffDef) >= 80) {
          reasons.push(`P${a} ${diffDef > 0 ? "+" : ""}${diffDef} vs stock default`);
        }
      }
    }
    item.isOutlier = reasons.length > 0;
    item.outlierReasons = reasons;
  }
}

export function parseTrimBlock(rawBytes, meta = {}) {
  if (!(rawBytes instanceof Uint8Array) || rawBytes.length < RECORD_SIZE) {
    throw new Error(`Calibration block too short: ${rawBytes?.length ?? 0} bytes (need >= ${RECORD_SIZE})`);
  }

  const headerBytes = rawBytes.slice(HEADER_OFFSET, HEADER_OFFSET + HEADER_BYTES);
  const markerBytes = rawBytes.slice(MARKER_OFFSET, MARKER_OFFSET + MARKER.length);
  const markerValid = MARKER.split("").every((ch, idx) => markerBytes[idx] === ch.charCodeAt(0));
  const markerHex = [...markerBytes].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  const markerAscii = [...markerBytes]
    .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : b === 0 ? "\\0" : "."))
    .join("");

  const pads = PAD_INFO.map((info) => {
    const offset = PAD_OFFSET + info.id * 10;
    const points = readCurve(rawBytes, offset);
    return {
      ...info,
      kind: "pad",
      offset,
      flashAddress: USRTRIM_ADDR + offset,
      points,
      ...computeCurveMetrics(points, DEFAULT_PAD, false),
    };
  });

  const keys = KEY_INFO.map((info) => {
    const offset = KEY_OFFSET + info.id * 10;
    const points = readCurve(rawBytes, offset);
    return {
      ...info,
      kind: "key",
      label: `${info.name} (K${info.id + 1})`,
      offset,
      flashAddress: USRTRIM_ADDR + offset,
      points,
      ...computeCurveMetrics(points, DEFAULT_KEY, false),
    };
  });

  const pedalPoints = readCurve(rawBytes, PEDAL_OFFSET);
  const pedal = {
    id: 0,
    kind: "pedal",
    label: "Sustain / Expression Pedal",
    offset: PEDAL_OFFSET,
    flashAddress: USRTRIM_ADDR + PEDAL_OFFSET,
    points: pedalPoints,
    ...computeCurveMetrics(pedalPoints, DEFAULT_PEDAL, true),
  };

  const padStats = computeGroupStats(pads);
  const keyStats = computeGroupStats(keys);
  const whiteKeyStats = computeGroupStats(keys.filter((k) => !k.isBlack));
  const blackKeyStats = computeGroupStats(keys.filter((k) => k.isBlack));

  annotateOutliers(pads, padStats, DEFAULT_PAD);
  annotateOutliers(keys, keyStats, DEFAULT_KEY);

  const outliers = [
    ...pads.filter((p) => p.isOutlier),
    ...keys.filter((k) => k.isOutlier),
    ...(!pedal.valid ? [pedal] : []),
  ];

  const validPadCount = pads.filter((p) => p.valid).length;
  const validKeyCount = keys.filter((k) => k.valid).length;

  const allCurves = [...pads, ...keys, pedal];
  const maxAbsDeviation = allCurves.reduce((m, c) => Math.max(m, c.maxAbsFromDefault), 0);
  const meanRmsDeviation =
    allCurves.reduce((acc, c) => acc + c.rmsFromDefault, 0) / allCurves.length;

  return {
    meta: {
      sourceKind: meta.sourceKind ?? "unknown",
      sourceLabel: meta.sourceLabel ?? "Calibration Block",
      identity: meta.identity ?? null,
      unitInfo: meta.unitInfo ?? null,
      trimcopyFound: Boolean(meta.trimcopyFound),
      bytesLength: rawBytes.length,
    },
    rawBytes: rawBytes.slice(),
    headerBytes,
    markerValid,
    markerBytes,
    markerHex,
    markerAscii,
    pads,
    keys,
    pedal,
    padStats,
    keyStats,
    whiteKeyStats,
    blackKeyStats,
    outliers,
    summary: {
      validPadCount,
      validKeyCount,
      pedalValid: pedal.valid,
      outlierCount: outliers.length,
      maxAbsDeviation,
      meanRmsDeviation,
    },
  };
}

export function makeStockDefaultsBlock() {
  const buf = new Uint8Array(USRTRIM_SECTOR_SIZE);
  buf.fill(0xff);
  buf.fill(0x00, 0, HEADER_BYTES);
  for (let p = 0; p < 16; p++) {
    for (let a = 0; a < 5; a++) {
      writeU16Le(buf, PAD_OFFSET + p * 10 + a * 2, DEFAULT_PAD[a]);
    }
  }
  for (let k = 0; k < 37; k++) {
    for (let a = 0; a < 5; a++) {
      writeU16Le(buf, KEY_OFFSET + k * 10 + a * 2, DEFAULT_KEY[a]);
    }
  }
  for (let a = 0; a < 5; a++) {
    writeU16Le(buf, PEDAL_OFFSET + a * 2, DEFAULT_PEDAL[a]);
  }
  for (let i = 0; i < MARKER.length; i++) {
    buf[MARKER_OFFSET + i] = MARKER.charCodeAt(i);
  }
  return buf;
}

/**
 * Generates a realistic simulated SMK-37 unit USRTRIM block for exploration
 * before connecting hardware, including white-vs-black key feel differences
 * and 3 intentional outlier sensors (Pad 6, Key E4, Key A#4).
 */
export function makeSimulatedUnitBlock(seed = 37) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
  const clampCurve = (arr) => {
    const out = arr.map((v) => Math.max(1, Math.min(1022, Math.round(v))));
    for (let i = 1; i < 5; i++) {
      if (out[i] <= out[i - 1]) out[i] = Math.min(1023, out[i - 1] + 5);
    }
    return out;
  };

  const buf = makeStockDefaultsBlock();

  // Pads: subtle unit variance + Pad 6 (id=5) stiffer sensor outlier
  for (let p = 0; p < 16; p++) {
    const baseShift = (rand() - 0.5) * 28;
    const curve = DEFAULT_PAD.map((v, idx) => {
      const jitter = (rand() - 0.5) * (idx === 0 ? 14 : 26);
      return v + baseShift * (idx === 0 ? 0.5 : 1) + jitter;
    });
    if (p === 5) {
      curve[0] += 36;
      curve[1] += 88;
      curve[2] += 74;
      curve[3] += 48;
      curve[4] += 25;
    }
    const fixed = clampCurve(curve);
    for (let a = 0; a < 5; a++) writeU16Le(buf, PAD_OFFSET + p * 10 + a * 2, fixed[a]);
  }

  // Keys: subtle white vs black key offset + E4 (id=16) and A#4 (id=22) outliers
  for (let k = 0; k < 37; k++) {
    const blackBias = KEY_INFO[k].isBlack ? -18 : 6;
    const curve = DEFAULT_KEY.map((v, idx) => {
      if (idx === 0) return v + Math.round(rand() * 10);
      return v + blackBias + (rand() - 0.5) * 22;
    });
    if (k === 16) {
      // E4: sluggish contact 2 -> shifted left / softer curve
      curve[1] -= 92;
      curve[2] -= 72;
      curve[3] -= 44;
    } else if (k === 22) {
      // A#4: stiff contact -> shifted high
      curve[1] += 86;
      curve[2] += 72;
      curve[3] += 44;
    }
    const fixed = clampCurve(curve);
    for (let a = 0; a < 5; a++) writeU16Le(buf, KEY_OFFSET + k * 10 + a * 2, fixed[a]);
  }

  // Pedal: slight unit offset
  const pedalFixed = clampCurve([24, 836, 912, 974, 1008]);
  for (let a = 0; a < 5; a++) writeU16Le(buf, PEDAL_OFFSET + a * 2, pedalFixed[a]);

  return buf;
}

export function toJsonReport(parsed) {
  return JSON.stringify(
    {
      schema: "smk37-usrtrim-v1",
      flashAddress: "0x0C1000",
      marker: parsed.markerAscii,
      markerValid: parsed.markerValid,
      meta: parsed.meta,
      headerHex: [...parsed.headerBytes].map((b) => b.toString(16).padStart(2, "0")).join(" "),
      summary: parsed.summary,
      defaults: {
        pad: [...DEFAULT_PAD],
        key: [...DEFAULT_KEY],
        pedal: [...DEFAULT_PEDAL],
      },
      pads: parsed.pads.map((p) => ({
        id: p.id,
        label: p.label,
        points: p.points,
        deltas: p.deltas,
        valid: p.valid,
        isOutlier: p.isOutlier,
        outlierReasons: p.outlierReasons,
      })),
      keys: parsed.keys.map((k) => ({
        id: k.id,
        name: k.name,
        midi: k.midi,
        isBlack: k.isBlack,
        points: k.points,
        deltas: k.deltas,
        valid: k.valid,
        isOutlier: k.isOutlier,
        outlierReasons: k.outlierReasons,
      })),
      pedal: {
        points: parsed.pedal.points,
        deltas: parsed.pedal.deltas,
        valid: parsed.pedal.valid,
      },
    },
    null,
    2
  );
}

export function toCsv(parsed) {
  const rows = ["type,id,label,midi,is_black,p0,p1,p2,p3,p4,d0,d1,d2,d3,d4,valid,outlier,reasons"];
  for (const p of parsed.pads) {
    rows.push(
      [
        "pad",
        p.id,
        p.label,
        "",
        "",
        ...p.points,
        ...p.deltas,
        p.valid,
        p.isOutlier,
        `"${p.outlierReasons.join("; ")}"`,
      ].join(",")
    );
  }
  for (const k of parsed.keys) {
    rows.push(
      [
        "key",
        k.id,
        k.name,
        k.midi,
        k.isBlack,
        ...k.points,
        ...k.deltas,
        k.valid,
        k.isOutlier,
        `"${k.outlierReasons.join("; ")}"`,
      ].join(",")
    );
  }
  const pd = parsed.pedal;
  rows.push(
    ["pedal", 0, "Pedal", "", "", ...pd.points, ...pd.deltas, pd.valid, false, '""'].join(",")
  );
  return rows.join("\n") + "\n";
}

export function toCHeader(parsed) {
  const fmtRow = (arr) => `{${arr.join(", ")}}`;
  const lines = [
    "/* Generated by SMK-37 Calibration Inspector (USRTRIM @ 0x0C1000) */",
    "#ifndef SMK37_CAL_DATA_H",
    "#define SMK37_CAL_DATA_H",
    "#include <stdint.h>",
    "",
    "#define SMK37_USRTRIM_FLASH_ADDR 0x000C1000u",
    "#define SMK37_USRTRIM_MARKER_OFF 0x000C1224u",
    "",
    "struct smk37_trim_table {",
    "    uint16_t pad[16][5];",
    "    uint16_t key[37][5];",
    "    uint16_t pedal[5];",
    "};",
    "",
    "static const struct smk37_trim_table smk37_cal_data = {",
    "    .pad = {",
    ...parsed.pads.map((p, i) => `        ${fmtRow(p.points)}${i < 15 ? "," : ""} /* ${p.label} */`),
    "    },",
    "    .key = {",
    ...parsed.keys.map((k, i) => `        ${fmtRow(k.points)}${i < 36 ? "," : ""} /* ${k.name} (MIDI ${k.midi}) */`),
    "    },",
    `    .pedal = ${fmtRow(parsed.pedal.points)},`,
    "};",
    "",
    "#endif /* SMK37_CAL_DATA_H */",
    "",
  ];
  return lines.join("\n");
}
