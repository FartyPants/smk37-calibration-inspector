// SPDX-License-Identifier: MIT
// Interactive SVG curve graphs, mini sparklines, and anchor distribution plots.

import { evalCurve, toMidi7 } from "./calibration.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export const PIN_COLORS = ["#f59e0b", "#ec4899", "#8b5cf6", "#14b8a6", "#38bdf8", "#a3e635"];

function el(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

function polylinePath(points, { floorZero = false, step = 4, mapX, mapY }) {
  const pts = [];
  const xs = new Set();
  for (let x = 0; x <= 1023; x += step) xs.add(x);
  xs.add(1023);
  for (const p of points) {
    const px = Math.max(0, Math.min(1023, Math.round(p)));
    xs.add(px);
  }
  const sorted = [...xs].sort((a, b) => a - b);
  for (const x of sorted) {
    const y = evalCurve(points, x, { floorZero });
    pts.push(`${mapX(x).toFixed(1)},${mapY(y).toFixed(1)}`);
  }
  return `M${pts.join(" L")}`;
}

/**
 * Renders an interactive 5-point calibration curve SVG into `container`.
 */
export function renderCurveSvg(container, options) {
  const {
    primary,
    defaultPoints,
    peers = [],
    pinned = [],
    showDefault = true,
    showPeers = true,
    showEnvelope = true,
    showAnchorLabels = true,
    floorZero = false,
    isKey = false,
    pedalMode = false,
    accent = "#22d3ee",
    height = 340,
    xLabel = "Input (0..1023)",
    yLabel = "Output (10-bit / MIDI)",
    onHover = null,
    testInputX = null,
  } = options;

  const W = 760;
  const H = height;
  const PAD = { left: 54, right: 52, top: 22, bottom: isKey ? 52 : 38 };
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;

  const mapX = (x) => PAD.left + (x / 1023) * plotW;
  const mapY = (y) => PAD.top + plotH - (y / 1023) * plotH;

  const svg = el("svg", {
    viewBox: `0 0 ${W} ${H}`,
    class: "curve-svg",
    role: "img",
    "aria-label": primary?.label ?? "Calibration curve",
  });

  // Grid & axes
  const grid = el("g", { class: "chart-grid" });
  const xTicks = [0, 256, 512, 768, 1023];
  for (const x of xTicks) {
    const gx = mapX(x);
    grid.append(
      el("line", { x1: gx, y1: PAD.top, x2: gx, y2: PAD.top + plotH, class: "grid-line" }),
      el("text", { x: gx, y: PAD.top + plotH + 15, "text-anchor": "middle", class: "axis-tick" }, String(x))
    );
    if (isKey) {
      const frames = 1023 - x;
      const ms = (frames * 0.1).toFixed(1);
      grid.append(
        el(
          "text",
          { x: gx, y: PAD.top + plotH + 29, "text-anchor": "middle", class: "axis-subtick" },
          `${ms} ms`
        )
      );
    }
  }

  const yTicks = [0, 256, 512, 768, 1023];
  for (const y of yTicks) {
    const gy = mapY(y);
    grid.append(
      el("line", {
        x1: PAD.left,
        y1: gy,
        x2: PAD.left + plotW,
        y2: gy,
        class: y === 512 && pedalMode ? "grid-line threshold" : "grid-line",
      }),
      el("text", { x: PAD.left - 8, y: gy + 4, "text-anchor": "end", class: "axis-tick" }, String(y)),
      el(
        "text",
        { x: PAD.left + plotW + 8, y: gy + 4, "text-anchor": "start", class: "axis-tick-midi" },
        `M${toMidi7(y, floorZero)}`
      )
    );
  }

  grid.append(
    el("rect", {
      x: PAD.left,
      y: PAD.top,
      width: plotW,
      height: plotH,
      fill: "none",
      class: "plot-border",
    }),
    el(
      "text",
      { x: PAD.left + plotW / 2, y: H - 5, "text-anchor": "middle", class: "axis-label" },
      xLabel
    ),
    el(
      "text",
      {
        x: 14,
        y: PAD.top + plotH / 2,
        "text-anchor": "middle",
        transform: `rotate(-90 14 ${PAD.top + plotH / 2})`,
        class: "axis-label",
      },
      yLabel
    )
  );
  svg.append(grid);

  // Shaded min-max peer envelope
  if (showEnvelope && peers.length > 1) {
    const validPeers = peers.filter((p) => p.valid !== false);
    if (validPeers.length > 1) {
      const upper = [];
      const lower = [];
      for (let x = 0; x <= 1023; x += 8) {
        let mn = 1023;
        let mx = 0;
        for (const p of validPeers) {
          const y = evalCurve(p.points, x, { floorZero });
          if (y < mn) mn = y;
          if (y > mx) mx = y;
        }
        upper.push(`${mapX(x).toFixed(1)},${mapY(mx).toFixed(1)}`);
        lower.unshift(`${mapX(x).toFixed(1)},${mapY(mn).toFixed(1)}`);
      }
      svg.append(
        el("path", {
          d: `M${upper.join(" L")} L${lower.join(" L")} Z`,
          class: "peer-envelope",
        })
      );
    }
  }

  // Ghost peer curves
  if (showPeers && peers.length) {
    const gPeers = el("g", { class: "peer-curves" });
    for (const peer of peers) {
      const d = polylinePath(peer.points, { floorZero, step: 16, mapX, mapY });
      gPeers.append(
        el("path", {
          d,
          class: peer.isOutlier ? "peer-curve outlier" : "peer-curve",
        })
      );
    }
    svg.append(gPeers);
  }

  // Default stock curve
  if (showDefault && defaultPoints) {
    const dDef = polylinePath(defaultPoints, { floorZero, step: 4, mapX, mapY });
    svg.append(el("path", { d: dDef, class: "default-curve" }));
    defaultPoints.forEach((px, idx) => {
      const py = evalCurve(defaultPoints, px, { floorZero });
      const cx = mapX(px);
      const cy = mapY(py);
      const size = 4.5;
      svg.append(
        el("polygon", {
          points: `${cx},${cy - size} ${cx + size},${cy} ${cx},${cy + size} ${cx - size},${cy}`,
          class: "default-anchor",
          "data-anchor": `Default P${idx}: ${px}`,
        })
      );
    });
  }

  // Pinned comparison curves
  pinned.forEach((item, idx) => {
    const color = PIN_COLORS[idx % PIN_COLORS.length];
    const dPin = polylinePath(item.points, { floorZero, step: 4, mapX, mapY });
    svg.append(
      el("path", {
        d: dPin,
        fill: "none",
        stroke: color,
        "stroke-width": 2,
        "stroke-opacity": 0.9,
      })
    );
    item.points.forEach((px) => {
      const py = evalCurve(item.points, px, { floorZero });
      svg.append(
        el("circle", {
          cx: mapX(px),
          cy: mapY(py),
          r: 3.3,
          fill: color,
          stroke: "#0b1120",
          "stroke-width": 1,
        })
      );
    });
  });

  // Primary curve
  if (primary) {
    const primaryColor = primary.isOutlier ? "#fb7185" : accent;
    const dPri = polylinePath(primary.points, { floorZero, step: 2, mapX, mapY });
    svg.append(
      el("path", {
        d: dPri,
        fill: "none",
        stroke: primaryColor,
        "stroke-width": 3.2,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        class: "primary-curve",
      })
    );

    let prevLabelX = -Infinity;
    primary.points.forEach((px, idx) => {
      const py = evalCurve(primary.points, px, { floorZero });
      const cx = mapX(px);
      const cy = mapY(py);
      svg.append(
        el("circle", {
          cx,
          cy,
          r: 5.2,
          fill: primaryColor,
          stroke: "#090f1d",
          "stroke-width": 1.8,
        })
      );
      if (showAnchorLabels) {
        const crowded = cx - prevLabelX < 46;
        const placeBelow = idx === 4 || (crowded && idx % 2 === 1);
        const labelY = placeBelow ? Math.min(PAD.top + plotH - 4, cy + 16) : Math.max(PAD.top + 11, cy - 10);
        const labelX =
          idx === 0
            ? Math.max(PAD.left + 20, cx)
            : idx === 4
            ? Math.min(PAD.left + plotW - 22, cx)
            : cx;
        prevLabelX = labelX;
        svg.append(
          el(
            "text",
            {
              x: labelX,
              y: labelY,
              "text-anchor": "middle",
              class: "anchor-tag",
            },
            `P${idx}:${px}`
          )
        );
      }
    });
  }

  // Test pedal/ADC probe marker
  if (testInputX !== null && primary) {
    const tx = Math.max(0, Math.min(1023, testInputX));
    const ty = evalCurve(primary.points, tx, { floorZero });
    const gx = mapX(tx);
    const gy = mapY(ty);
    svg.append(
      el("line", { x1: gx, y1: PAD.top, x2: gx, y2: PAD.top + plotH, class: "probe-line" }),
      el("circle", { cx: gx, cy: gy, r: 7, class: "probe-dot" })
    );
  }

  // Interactive hover crosshair
  const hoverGroup = el("g", { class: "hover-layer", visibility: "hidden" });
  const vLine = el("line", { x1: 0, y1: PAD.top, x2: 0, y2: PAD.top + plotH, class: "crosshair-line" });
  const hLine = el("line", { x1: PAD.left, y1: 0, x2: PAD.left + plotW, y2: 0, class: "crosshair-line" });
  const priDot = el("circle", { cx: 0, cy: 0, r: 5, fill: "#ffffff", stroke: "#0f172a", "stroke-width": 2 });
  const defDot = el("circle", { cx: 0, cy: 0, r: 4, fill: "#94a3b8", stroke: "#0f172a", "stroke-width": 1.5 });
  hoverGroup.append(vLine, hLine, defDot, priDot);
  svg.append(hoverGroup);

  const hitRect = el("rect", {
    x: PAD.left,
    y: PAD.top,
    width: plotW,
    height: plotH,
    fill: "transparent",
    style: "cursor: crosshair",
  });
  svg.append(hitRect);

  const updateHover = (clientX) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((clientX - rect.left) / rect.width) * W;
    const norm = Math.max(0, Math.min(1, (svgX - PAD.left) / plotW));
    const x = Math.round(norm * 1023);
    const gx = mapX(x);
    hoverGroup.setAttribute("visibility", "visible");
    vLine.setAttribute("x1", gx);
    vLine.setAttribute("x2", gx);

    let priY = null;
    if (primary) {
      priY = evalCurve(primary.points, x, { floorZero });
      const gy = mapY(priY);
      hLine.setAttribute("y1", gy);
      hLine.setAttribute("y2", gy);
      priDot.setAttribute("cx", gx);
      priDot.setAttribute("cy", gy);
      priDot.setAttribute("visibility", "visible");
    } else {
      priDot.setAttribute("visibility", "hidden");
    }

    let defY = null;
    if (defaultPoints && showDefault) {
      defY = evalCurve(defaultPoints, x, { floorZero });
      defDot.setAttribute("cx", gx);
      defDot.setAttribute("cy", mapY(defY));
      defDot.setAttribute("visibility", "visible");
    } else {
      defDot.setAttribute("visibility", "hidden");
    }

    onHover?.({
      x,
      priY,
      priMidi: priY !== null ? toMidi7(priY, floorZero) : null,
      defY,
      defMidi: defY !== null ? toMidi7(defY, floorZero) : null,
    });
  };

  hitRect.addEventListener("pointermove", (ev) => updateHover(ev.clientX));
  hitRect.addEventListener("pointerleave", () => {
    hoverGroup.setAttribute("visibility", "hidden");
    onHover?.(null);
  });

  container.replaceChildren(svg);
}

/**
 * Compact sparkline SVG for pad tiles and key cards.
 */
export function renderMiniCurveSvg(
  points,
  defaultPoints,
  { isOutlier = false, floorZero = false, accent = "#22d3ee" } = {}
) {
  const W = 120;
  const H = 62;
  const PAD = 5;
  const mapX = (x) => PAD + (x / 1023) * (W - PAD * 2);
  const mapY = (y) => PAD + (H - PAD * 2) - (y / 1023) * (H - PAD * 2);

  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, class: "mini-svg" });
  svg.append(
    el("line", { x1: PAD, y1: H - PAD, x2: W - PAD, y2: PAD, class: "mini-diag" })
  );
  if (defaultPoints) {
    svg.append(
      el("path", {
        d: polylinePath(defaultPoints, { floorZero, step: 32, mapX, mapY }),
        class: "mini-default",
      })
    );
  }
  const color = isOutlier ? "#fb7185" : accent;
  svg.append(
    el("path", {
      d: polylinePath(points, { floorZero, step: 16, mapX, mapY }),
      fill: "none",
      stroke: color,
      "stroke-width": 2.1,
      "stroke-linecap": "round",
    })
  );
  for (const px of points) {
    const py = evalCurve(points, px, { floorZero });
    svg.append(
      el("circle", {
        cx: mapX(px),
        cy: mapY(py),
        r: 2,
        fill: color,
      })
    );
  }
  return svg;
}

/**
 * Renders a 5-row P0..P4 distribution strip plot across all items in a group.
 */
export function renderAnchorDistributionSvg(
  container,
  items,
  stats,
  defaultPoints,
  { selectedId = null, onSelect = null } = {}
) {
  const W = 760;
  const H = 220;
  const PAD = { left: 46, right: 24, top: 18, bottom: 28 };
  const plotW = W - PAD.left - PAD.right;
  const rowH = (H - PAD.top - PAD.bottom) / 5;
  const mapX = (v) => PAD.left + (v / 1023) * plotW;

  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, class: "dist-svg" });

  for (const x of [0, 256, 512, 768, 1023]) {
    const gx = mapX(x);
    svg.append(
      el("line", { x1: gx, y1: PAD.top, x2: gx, y2: H - PAD.bottom, class: "grid-line" }),
      el("text", { x: gx, y: H - 8, "text-anchor": "middle", class: "axis-tick" }, String(x))
    );
  }

  for (let a = 0; a < 5; a++) {
    const cy = PAD.top + rowH * (a + 0.5);
    const s = stats[a];
    svg.append(
      el("text", { x: PAD.left - 8, y: cy + 4, "text-anchor": "end", class: "axis-tick" }, `P${a}`),
      el("line", {
        x1: mapX(s.min),
        y1: cy,
        x2: mapX(s.max),
        y2: cy,
        class: "dist-whisker",
      }),
      el("rect", {
        x: mapX(s.q1),
        y: cy - 8,
        width: Math.max(2, mapX(s.q3) - mapX(s.q1)),
        height: 16,
        rx: 3,
        class: "dist-iqr",
      }),
      el("line", {
        x1: mapX(s.median),
        y1: cy - 10,
        x2: mapX(s.median),
        y2: cy + 10,
        class: "dist-median",
      })
    );

    if (defaultPoints) {
      const dx = mapX(defaultPoints[a]);
      svg.append(
        el("polygon", {
          points: `${dx},${cy - 6} ${dx + 5},${cy} ${dx},${cy + 6} ${dx - 5},${cy}`,
          class: "default-anchor",
        })
      );
    }

    items.forEach((item, idx) => {
      const jitter = ((idx % 5) - 2) * 2.2;
      const isSelected = item.id === selectedId;
      const dot = el("circle", {
        cx: mapX(item.points[a]),
        cy: cy + jitter,
        r: isSelected ? 5.2 : item.isOutlier ? 4.1 : 3.2,
        class: isSelected ? "dist-dot selected" : item.isOutlier ? "dist-dot outlier" : "dist-dot",
      });
      const title = el("title", {}, `${item.label} P${a} = ${item.points[a]} (def ${defaultPoints?.[a] ?? "-"})`);
      dot.append(title);
      if (onSelect) {
        dot.style.cursor = "pointer";
        dot.addEventListener("click", () => onSelect(item.id));
      }
      svg.append(dot);
    });
  }

  container.replaceChildren(svg);
}
