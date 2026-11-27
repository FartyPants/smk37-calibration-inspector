# SMK-37 Calibration Inspector

Browser-based Web MIDI and flash-backup inspector for the **M-VAVE SMK-37 Pro / Elite** factory calibration block (`USRTRIM` at `0xC1000–0xC122B`).

**Live Web App (GitHub Pages):**  
**[https://fartypants.github.io/smk37-calibration-inspector/](https://fartypants.github.io/smk37-calibration-inspector/)**

Because this app is 100% static HTML, CSS, and JavaScript with zero server-side code, GitHub Pages hosts it over **HTTPS** and your browser talks directly to your SMK-37 over **Web MIDI**—nothing leaves your computer.

---

## Features

- **16 Pads (`0xC1008–0xC10A7`):** Physical 2×8 pad grid with mini sparklines, interactive 5-point curve chart vs. stock defaults, 16-pad peer envelope, Shift+Click multi-pad overlay pinning, hover readout (ADC peak → 10-bit & MIDI velocity), and clickable `P0–P4` distribution plot.
- **37 Keys (`0xC10A8–0xC1219`):** Interactive 37-key bed (`C3–C6`) with heatmap coloring (Outliers, Max Δ vs. Default, Max Δ vs. Median, `P0` threshold, `P4` fast-strike), 5-point velocity curves with contact-delay `Δt (ms)` axis, White vs. Black key median overlay, Shift+Click pinning, and a filterable 37-key mini-curve grid.
- **Pedal (`0xC121A–0xC1223`):** 5-point curve vs. stock default `{20, 850, 920, 980, 1010}`, MIDI `CC64` sustain threshold guide (`512`), and a live raw ADC test slider (`0..1023` → `1023 - adc`).
- **Overview & Outlier Detection:** Side-by-side summary overlays, automatic flagging of non-monotonic curves and statistical IQR / default-deviation outliers, and `P0–P4` spread table.
- **Raw `0xC1000` Inspector & Exports:** Struct map, color-coded hex/ASCII dump, plus exports for the **4 KiB `USRTRIM` `.bin`**, **JSON**, **CSV**, and a C header (**`smk37_cal_data.h`**) for custom SMK-37 firmware development.

---

## Option 1: Use Online via GitHub Pages (Recommended)

1. Open **[https://fartypants.github.io/smk37-calibration-inspector/](https://fartypants.github.io/smk37-calibration-inspector/)** in desktop **Chrome** or **Edge** (Web MIDI with SysEx is not supported in Firefox or Safari).
2. Either:
   - Click **Connect SMK-37** to read `0xC1000` directly over USB MIDI, **or**
   - Click **Open .bin** (or drag and drop a 1 MiB `m-flasher` backup `.bin` or 4 KiB `USRTRIM` dump anywhere on the page).

---

## Option 2: Run Locally on Your Computer

### Prerequisites
- **Chrome** or **Edge** (for Web MIDI SysEx; drag-and-drop `.bin` inspection works in any modern browser)
- **Python 3** (pre-installed on macOS/Linux; available from [python.org](https://www.python.org/downloads/) on Windows)

> **Why use `server.py` instead of opening `index.html` directly?**  
> Opening `file://.../index.html` blocks ES module imports (`<script type="module">`) and Web MIDI SysEx permissions in Chromium. `server.py` serves the app on `http://localhost:8737` (a secure context for Web MIDI) and explicitly sets `application/javascript` MIME types so ES modules load reliably on Windows.

### Windows
1. Clone this repository or click **Code → Download ZIP** and extract it:
   ```powershell
   git clone https://github.com/FartyPants/smk37-calibration-inspector.git
   cd smk37-calibration-inspector
   ```
2. Double-click **`start.bat`** — it opens `http://localhost:8737` in your default browser and starts `server.py`.  
   *(Or run `python server.py 8737` in PowerShell and open `http://localhost:8737` in Chrome/Edge.)*

### macOS / Linux
```bash
git clone https://github.com/FartyPants/smk37-calibration-inspector.git
cd smk37-calibration-inspector
python3 server.py 8737
```
Then open `http://localhost:8737` in **Chrome** or **Edge**.

---

## Connecting to Your SMK-37

- **Read-only guarantee:** `lib/protocol.js` only allows `IDENTITY` (`0x11`), `INFO` (`0x12`), `READ` (`0x23`), and `CHECK` (`0x24`). It never constructs or sends erase (`0x21`) or write (`0x22`) commands.
- **Direct Web MIDI connection:** Connect the SMK-37 via USB, close any DAW or MIDI monitor holding the port, and click **Connect SMK-37**. If your device uses a generic USB-MIDI port name, check **All ports** and pick it from the dropdown.
- **If your firmware rejects raw flash read (`0x23`):**
  1. If you have **`m-bootloader` (2.2+)** installed: hold **`SEQ PLAY`** while powering on the SMK-37, select **MIDI MODE**, and click **Connect SMK-37**.
  2. Or take a full **1 MiB backup** using **`m-flasher`** and load that `.bin` file with **Open .bin** (or drag and drop it onto the page).

---

## Backing Up Calibration Data

- Once connected to a unit (and after verifying the **`trimdat\0` marker is VALID** at `0xC1224`), clicking **Save .bin** downloads the exact **4,096-byte `USRTRIM` sector** (`0xC1000`–`0xC1FFF`).
- **Important:** `Save .bin` only backs up the 4 KiB calibration sector—not the bootloader, `BTIF` Bluetooth pairings (`0xC0000`), stock synth resources (`0xF4000`), or `key_mac` (`0xFF000`). Always take a **full 1 MiB backup** with **`m-flasher`** before flashing custom firmware.

---

## `USRTRIM` (`0xC1000`) Binary Layout

| Flash Range | Rel. Offset | Size | Type (LE) | Contents | Stock Default |
| :--- | :--- | ---: | :--- | :--- | :--- |
| `0xC1000`–`0xC1007` | `+0x000` | 8 B | reserved | Leading header bytes | — |
| `0xC1008`–`0xC10A7` | `+0x008` | 160 B | `uint16_t pad[16][5]` | 16 pads × 5-point curve | `{50, 550, 720, 850, 950}` |
| `0xC10A8`–`0xC1219` | `+0x0A8` | 370 B | `uint16_t key[37][5]` | 37 keys (`C3–C6`) × 5-point curve | `{5, 640, 800, 920, 980}` |
| `0xC121A`–`0xC1223` | `+0x21A` | 10 B | `uint16_t pedal[5]` | Pedal 5-point curve | `{20, 850, 920, 980, 1010}` |
| `0xC1224`–`0xC122B` | `+0x224` | 8 B | `char[8]` | Validity marker (`"trimdat\0"`) | `"trimdat\0"` |
| `0xC122C`–`0xC1FFF` | `+0x22C` | 3,540 B | unused | Erased flash (`0xFF`) | `0xFF` |

---

## Running Unit Tests

Requires Node.js 20+:

```bash
node --test test/calibration.test.mjs
```
