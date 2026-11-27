// SPDX-License-Identifier: MIT
// Strictly read-only Web MIDI SysEx transport for M-VAVE SMK-37 / JieLi AC791N.
// Only allows IDENTITY (0x11), INFO (0x12), READ (0x23), and CHECK (0x24).
// Never constructs or sends flash erase (0x21) or flash write (0x22) frames.

export const HOST_COMMANDS = Object.freeze({
  IDENTITY: 0x11,
  INFO: 0x12,
  READ: 0x23,
  CHECK: 0x24,
});

export const ALLOWED = new Set(Object.values(HOST_COMMANDS));
export const READ_CHUNK = 512;

export class UnitLost extends Error {}

export function pack7(data) {
  const out = [];
  let acc = 0;
  let bits = 0;
  for (const b of data) {
    acc |= (b & 0xff) << bits;
    bits += 8;
    while (bits >= 7) {
      out.push(acc & 0x7f);
      acc >>>= 7;
      bits -= 7;
    }
  }
  if (bits) out.push(acc & 0x7f);
  return out;
}

export function unpack7(data) {
  const out = [];
  let acc = 0;
  let bits = 0;
  for (const b of data) {
    acc |= (b & 0x7f) << bits;
    bits += 7;
    while (bits >= 8) {
      out.push(acc & 0xff);
      acc >>>= 8;
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

export function buildFrame(command, body = new Uint8Array(0)) {
  if (!ALLOWED.has(command)) {
    throw new Error(`Refusing non-read-only command 0x${Number(command).toString(16)}`);
  }
  const n = body.length;
  let sum = 0;
  for (const b of body) sum += b;
  const decoded = new Uint8Array(7 + n);
  decoded.set([0, 0x59, command, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff]);
  decoded.set(body, 6);
  decoded[6 + n] = ~sum & 0xff;
  return Uint8Array.from([0xf0, ...pack7(decoded), 0xf7]);
}

export function parseMessage(sysex) {
  if (!sysex || sysex.length < 2 || sysex[0] !== 0xf0 || sysex[sysex.length - 1] !== 0xf7) {
    return null;
  }
  const d = unpack7(sysex.subarray(1, -1));
  if (d.length < 7 || d[0] !== 0 || d[1] !== 0x59) return null;
  const n = d[3] | (d[4] << 8) | (d[5] << 16);
  if (d.length !== n + 7) return null;
  let sum = 0;
  for (let i = 6; i < 6 + n; i++) sum += d[i];
  if ((~sum & 0xff) !== d[6 + n]) return null;
  return { command: d[2], body: d.subarray(6, 6 + n) };
}

const metadata = (address, count) =>
  Uint8Array.of(
    0,
    address & 0xff,
    (address >>> 8) & 0xff,
    (address >>> 16) & 0xff,
    (address >>> 24) & 0xff,
    count & 0xff,
    (count >>> 8) & 0xff,
    (count >>> 16) & 0xff
  );

const u32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export class Link {
  constructor(input, output) {
    this.input = input;
    this.output = output;
    this.queue = [];
    this.waiter = null;
    this.partial = null;
    input.onmidimessage = (event) => this.received(event.data);
  }

  received(data) {
    if (!data || !data.length) return;
    if (data[0] === 0xf0) this.partial = [];
    else if (data[0] > 0x7f && data[0] < 0xf8) {
      this.partial = null;
      return;
    }
    if (!this.partial) return;
    for (const b of data) this.partial.push(b);
    if (data[data.length - 1] === 0xf7) {
      this.queue.push(Uint8Array.from(this.partial));
      this.partial = null;
      if (this.waiter) this.waiter();
    }
  }

  get lost() {
    return this.input.state === "disconnected" || this.output.state === "disconnected";
  }

  send(bytes) {
    try {
      this.output.send(bytes);
    } catch (cause) {
      throw new UnitLost(`The unit disconnected: ${cause.message}`);
    }
  }

  async next(ms) {
    if (!this.queue.length) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        this.waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.waiter = null;
    }
    return this.queue.shift() ?? null;
  }

  close() {
    this.input.onmidimessage = null;
    this.waiter?.();
  }
}

export class Unit {
  constructor(link) {
    this.link = link;
  }

  async #ask(command, body, ms, wanted = [command]) {
    if (!ALLOWED.has(command)) {
      throw new Error(`Refusing non-read-only command 0x${command.toString(16)}`);
    }
    const link = this.link;
    link.queue.length = 0;
    link.send(buildFrame(command, body));
    const end = Date.now() + ms;
    for (;;) {
      const left = end - Date.now();
      if (left <= 0) return null;
      const raw = await link.next(left);
      if (!raw) return null;
      const m = parseMessage(raw);
      if (m && (wanted.includes(m.command) || m.command === 0)) return m;
    }
  }

  async identity(ms = 1500) {
    for (let tries = 0; tries < 3; tries++) {
      const m = await this.#ask(HOST_COMMANDS.IDENTITY, new Uint8Array(0), ms);
      if (m?.command === HOST_COMMANDS.IDENTITY && m.body.length >= 1) {
        let text = "";
        for (const b of m.body) {
          if (!b) break;
          text += String.fromCharCode(b);
        }
        return text;
      }
    }
    return null;
  }

  async info(ms = 1000) {
    const m = await this.#ask(HOST_COMMANDS.INFO, new Uint8Array(0), ms);
    if (m?.command !== HOST_COMMANDS.INFO || m.body.length < 29) return null;
    const b = m.body;
    if (String.fromCharCode(...b.subarray(0, 5)) !== "MBOOT") return null;
    let version = "";
    for (let i = 28; i < b.length && b[i]; i++) version += String.fromCharCode(b[i]);
    return {
      protocol: b[5],
      kind: b[6] === 2 ? "stage" : "bootloader",
      key: b[8] | (b[9] << 8),
      capacity: u32(b, 10),
      jedec: u32(b, 14),
      unitId: [...b.subarray(18, 26)].map((x) => x.toString(16).padStart(2, "0")).join(""),
      version,
    };
  }

  async read(address, count = READ_CHUNK, ms = 1500) {
    const m = metadata(address, count);
    for (let tries = 0; tries < 4; tries++) {
      const reply = await this.#ask(HOST_COMMANDS.READ, m, ms);
      if (!reply) {
        if (this.link.lost) throw new UnitLost("The unit went away while reading");
        continue;
      }
      if (reply.command !== HOST_COMMANDS.READ) {
        throw new Error(`The unit refused a flash read at 0x${address.toString(16)}`);
      }
      if (reply.body.length === 8 + count && sameBytes(reply.body.subarray(0, 8), m)) {
        return reply.body.subarray(8);
      }
    }
    throw new UnitLost(`No answer to flash read at 0x${address.toString(16)}`);
  }

  async check(address, count, ms = 15000) {
    const m = metadata(address, count);
    const reply = await this.#ask(HOST_COMMANDS.CHECK, m, ms);
    if (!reply) throw new UnitLost("No answer to flash CRC-32 check");
    if (
      reply.command !== HOST_COMMANDS.CHECK ||
      reply.body.length !== 12 ||
      !sameBytes(reply.body.subarray(0, 8), m)
    ) {
      throw new Error("The unit refused the flash CRC-32 check");
    }
    return u32(reply.body, 8);
  }

  async readRange(address, totalBytes, onProgress) {
    const out = new Uint8Array(totalBytes);
    for (let offset = 0; offset < totalBytes; offset += READ_CHUNK) {
      const chunkLen = Math.min(READ_CHUNK, totalBytes - offset);
      const chunk = await this.read(address + offset, chunkLen);
      out.set(chunk, offset);
      onProgress?.(Math.min(offset + chunkLen, totalBytes), totalBytes);
    }
    return out;
  }
}

const KNOWN_NAMES = [
  "smk-37",
  "smk37",
  "fm-1",
  "fm1",
  "felucca",
  "sloop",
  "snoop",
  "melodee",
  "choralroot",
  "baud",
  "sinco",
  "ota",
];

export function findPorts(access, includeAll = false) {
  if (!access) return [];
  const outputs = [...access.outputs.values()].filter((p) => p.state !== "disconnected");
  const inputs = [...access.inputs.values()].filter((p) => p.state !== "disconnected");
  const rank = (name) => (/private/i.test(name) ? 0 : /^(midiout|midiin)/i.test(name) ? 2 : 1);
  const found = [];
  for (const output of outputs) {
    const name = output.name ?? "";
    const lower = name.toLowerCase();
    if (!includeAll && !KNOWN_NAMES.some((known) => lower.includes(known))) continue;
    const input =
      inputs.find((p) => p.name === name) ??
      inputs.find((p) => name.length >= 4 && (p.name ?? "").startsWith(name.slice(0, 4)));
    if (input) found.push({ name, input, output });
  }
  return found.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

const matchesAscii = (bytes, offset, text) => {
  if (!bytes || bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

/**
 * Reads the 4 KiB USRTRIM sector at 0xC1000 in 512-byte chunks.
 * Falls back to the first 1,024 bytes if higher sector offsets are rejected.
 * When `info` indicates m-bootloader MIDI mode or stage and `trimdat\0` is absent,
 * also probes 0xFF000 for `TRIMCOPY`.
 */
export async function readCalibrationFromUnit(unit, onProgress, info = null) {
  const USRTRIM_ADDR = 0xc1000;
  const SECTOR_BYTES = 0x1000;
  const buf = new Uint8Array(SECTOR_BYTES);
  buf.fill(0xff);
  let bytesRead = 0;

  for (let offset = 0; offset < SECTOR_BYTES; offset += READ_CHUNK) {
    try {
      const chunk = await unit.read(USRTRIM_ADDR + offset, READ_CHUNK);
      buf.set(chunk, offset);
      bytesRead = offset + READ_CHUNK;
      onProgress?.(bytesRead, SECTOR_BYTES);
    } catch (err) {
      if (err instanceof UnitLost || bytesRead < 1024) {
        throw err;
      }
      // At least 1024 bytes read (covers 0x000..0x22B); accept partial sector.
      onProgress?.(bytesRead, bytesRead);
      break;
    }
  }

  const sectorBytes = bytesRead === SECTOR_BYTES ? buf : buf.slice(0, bytesRead);
  const hasMarker = matchesAscii(sectorBytes, 0x224, "trimdat\0");

  let trimcopyFound = false;
  if (!hasMarker && info) {
    try {
      const keyMacHead = await unit.read(0xff000, READ_CHUNK);
      trimcopyFound = matchesAscii(keyMacHead, 0, "TRIMCOPY");
    } catch {
      trimcopyFound = false;
    }
  }

  return {
    rawBytes: sectorBytes,
    bytesRead,
    hasMarker,
    trimcopyFound,
  };
}
