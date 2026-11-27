import test from "node:test";
import assert from "node:assert/strict";

import {
  ALLOWED,
  HOST_COMMANDS,
  buildFrame,
  findPorts,
  pack7,
  parseMessage,
  readCalibrationFromUnit,
  unpack7,
} from "../lib/protocol.js";

import {
  DEFAULT_KEY,
  DEFAULT_PAD,
  DEFAULT_PEDAL,
  KEY_INFO,
  KEY_OFFSET,
  MARKER_OFFSET,
  PAD_OFFSET,
  PEDAL_OFFSET,
  RECORD_SIZE,
  USRTRIM_ADDR,
  USRTRIM_SECTOR_SIZE,
  evalCurve,
  extractTrimBlock,
  isStrictlyAscending,
  makeSimulatedUnitBlock,
  makeStockDefaultsBlock,
  parseTrimBlock,
  toCHeader,
  toCsv,
  toJsonReport,
  toMidi7,
} from "../lib/calibration.js";

test("protocol: pack7 and unpack7 round-trip arbitrary byte lengths", () => {
  for (const len of [0, 1, 7, 8, 15, 64, 512]) {
    const src = Uint8Array.from({ length: len }, (_, i) => (i * 73 + 19) & 0xff);
    const packed = pack7(src);
    assert.ok(packed.every((b) => b <= 0x7f), "all packed bytes must be 7-bit");
    const unpacked = unpack7(packed);
    assert.deepEqual(unpacked.subarray(0, len), src);
  }
});

test("protocol: buildFrame and parseMessage round-trip read-only commands and refuse writes", () => {
  const body = Uint8Array.of(0, 0x00, 0x10, 0x0c, 0x00, 0x00, 0x02, 0x00);
  const frame = buildFrame(HOST_COMMANDS.READ, body);
  assert.equal(frame[0], 0xf0);
  assert.equal(frame[frame.length - 1], 0xf7);
  const parsed = parseMessage(frame);
  assert.ok(parsed);
  assert.equal(parsed.command, HOST_COMMANDS.READ);
  assert.deepEqual(parsed.body, body);

  // Checksum corruption must fail
  const bad = frame.slice();
  bad[bad.length - 2] ^= 0x01;
  assert.equal(parseMessage(bad), null);

  // Erase (0x21) and Write (0x22) must never be constructible
  assert.equal(ALLOWED.has(0x21), false);
  assert.equal(ALLOWED.has(0x22), false);
  assert.throws(() => buildFrame(0x21, new Uint8Array(0)), /Refusing/);
  assert.throws(() => buildFrame(0x22, new Uint8Array(0)), /Refusing/);
});

test("protocol: findPorts prioritizes Private port over MIDIOUT ports", () => {
  const mkPort = (name) => ({ name, state: "connected" });
  const access = {
    inputs: new Map([
      ["1", mkPort("MIDIOUT2 (SMK-37 Pro)")],
      ["2", mkPort("SMK-37 Pro Private")],
      ["3", mkPort("Generic Synth")],
    ]),
    outputs: new Map([
      ["1", mkPort("MIDIOUT2 (SMK-37 Pro)")],
      ["2", mkPort("SMK-37 Pro Private")],
      ["3", mkPort("Generic Synth")],
    ]),
  };
  const filtered = findPorts(access, false);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].name, "SMK-37 Pro Private");
  assert.equal(filtered[1].name, "MIDIOUT2 (SMK-37 Pro)");

  const all = findPorts(access, true);
  assert.equal(all.length, 3);
});

test("protocol: readCalibrationFromUnit reads 8x512B chunks and falls back cleanly after 1024B", async () => {
  const full = makeStockDefaultsBlock();
  const mockUnit = {
    async read(addr, count) {
      const off = addr - USRTRIM_ADDR;
      return full.subarray(off, off + count);
    },
  };
  const res = await readCalibrationFromUnit(mockUnit);
  assert.equal(res.bytesRead, USRTRIM_SECTOR_SIZE);
  assert.equal(res.hasMarker, true);
  assert.deepEqual(res.rawBytes, full);

  // Fallback when offsets >= 0x400 are refused
  const partialUnit = {
    async read(addr, count) {
      const off = addr - USRTRIM_ADDR;
      if (off >= 1024) throw new Error("refused");
      return full.subarray(off, off + count);
    },
  };
  const partialRes = await readCalibrationFromUnit(partialUnit);
  assert.equal(partialRes.bytesRead, 1024);
  assert.equal(partialRes.hasMarker, true);
});

test("calibration: extractTrimBlock supports 1 MiB flash dump, 4 KiB sector, and 556 B slice", () => {
  const defaults = makeStockDefaultsBlock();

  // 1 MiB flash image with USRTRIM at 0xC1000 and TRIMCOPY at 0xFF000
  const flash = new Uint8Array(0x100000);
  flash.fill(0xff);
  flash.set(defaults, USRTRIM_ADDR);
  "TRIMCOPY".split("").forEach((ch, i) => {
    flash[0xff000 + i] = ch.charCodeAt(0);
  });

  const from1mb = extractTrimBlock(flash);
  assert.equal(from1mb.sourceFormat, "full-flash-1mb");
  assert.equal(from1mb.trimcopyFound, true);
  assert.deepEqual(from1mb.block, defaults);

  const from4kb = extractTrimBlock(defaults);
  assert.equal(from4kb.sourceFormat, "sector-4kb");
  assert.deepEqual(from4kb.block, defaults);

  const fromSlice = extractTrimBlock(defaults.subarray(0, RECORD_SIZE));
  assert.equal(fromSlice.sourceFormat, "record-slice");
  assert.equal(fromSlice.block.length, RECORD_SIZE);

  assert.throws(() => extractTrimBlock(new Uint8Array(100)), /Unsupported file length/);
});

test("calibration: stock block layout offsets and curve math match firmware", () => {
  const buf = makeStockDefaultsBlock();
  // Verify exact byte offsets
  assert.equal(PAD_OFFSET, 0x008);
  assert.equal(KEY_OFFSET, 0x0a8);
  assert.equal(PEDAL_OFFSET, 0x21a);
  assert.equal(MARKER_OFFSET, 0x224);

  const parsed = parseTrimBlock(buf, { sourceKind: "defaults" });
  assert.equal(parsed.markerValid, true);
  assert.equal(parsed.summary.validPadCount, 16);
  assert.equal(parsed.summary.validKeyCount, 37);
  assert.equal(parsed.summary.pedalValid, true);
  assert.equal(parsed.summary.outlierCount, 0);
  assert.deepEqual(parsed.pads[0].points, [...DEFAULT_PAD]);
  assert.deepEqual(parsed.keys[0].points, [...DEFAULT_KEY]);
  assert.deepEqual(parsed.keys[36].points, [...DEFAULT_KEY]);
  assert.deepEqual(parsed.pedal.points, [...DEFAULT_PEDAL]);

  // Verify KEY_INFO spans C3..C6 (MIDI 48..84)
  assert.equal(KEY_INFO.length, 37);
  assert.equal(KEY_INFO[0].name, "C3");
  assert.equal(KEY_INFO[0].midi, 48);
  assert.equal(KEY_INFO[36].name, "C6");
  assert.equal(KEY_INFO[36].midi, 84);

  // Verify evalCurve interpolation against DEFAULT_KEY = [5, 640, 800, 920, 980]
  assert.equal(evalCurve(DEFAULT_KEY, 0), 1);
  assert.equal(evalCurve(DEFAULT_KEY, 5), 1);
  assert.equal(evalCurve(DEFAULT_KEY, 640), 256);
  assert.equal(evalCurve(DEFAULT_KEY, 800), 512);
  assert.equal(evalCurve(DEFAULT_KEY, 920), 768);
  assert.equal(evalCurve(DEFAULT_KEY, 980), 1023);
  assert.equal(evalCurve(DEFAULT_KEY, 1023), 1023);

  // Pedal floorZero behavior
  assert.equal(evalCurve(DEFAULT_PEDAL, 20, { floorZero: true }), 0);
  assert.equal(toMidi7(0, true), 0);
  assert.equal(toMidi7(1, false), 1);
  assert.equal(toMidi7(1023, false), 127);

  // Non-monotonic validation check
  assert.equal(isStrictlyAscending([10, 50, 50, 100, 200]), false);
  assert.equal(isStrictlyAscending([10, 50, 80, 100, 1024]), false);
  assert.equal(isStrictlyAscending([10, 50, 80, 100, 1023]), true);
});

test("calibration: simulated unit detects expected outliers and produces valid exports", () => {
  const sim = makeSimulatedUnitBlock(37);
  const parsed = parseTrimBlock(sim, { sourceKind: "demo" });
  assert.equal(parsed.markerValid, true);
  assert.equal(parsed.summary.validPadCount, 16);
  assert.equal(parsed.summary.validKeyCount, 37);
  assert.ok(parsed.outliers.length >= 2, "simulated unit should flag injected outliers");
  assert.ok(parsed.pads[5].isOutlier, "Pad 6 should be flagged as outlier");
  assert.ok(parsed.keys[16].isOutlier, "Key E4 should be flagged as outlier");

  const json = JSON.parse(toJsonReport(parsed));
  assert.equal(json.pads.length, 16);
  assert.equal(json.keys.length, 37);
  assert.equal(json.pedal.points.length, 5);

  const csv = toCsv(parsed);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 1 + 16 + 37 + 1);

  const hdr = toCHeader(parsed);
  assert.ok(hdr.includes("uint16_t pad[16][5];"));
  assert.ok(hdr.includes("uint16_t key[37][5];"));
  assert.ok(hdr.includes("uint16_t pedal[5];"));
});
