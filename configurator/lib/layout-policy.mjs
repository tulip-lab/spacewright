import { gridFrame } from './grid-geometry.mjs';

// Pure adapter geometry: planning and verification use the same per-object grid.
// App launch/reopen/native fullscreen recovery remains in explicit Fish adapters;
// it requires rediscovery and a new plan before identities can be selected.
export function roleGrid(workspace, role, selected, index, roleSelections = {}) {
  const region = workspace.layout.find(item => item.role === role);
  const expansion = region?.expandWhenAbsent;
  const configured = expansion?.roles.every(other => !roleSelections[other]?.length)
    ? expansion.grid : region?.grid;
  const count = selected.length;
  if (workspace.runner === 'gtd_support' && role === 'dia') {
    if (workspace.mode === 'wide') {
      if (count === 1 && configured) return configured;
      const left = Math.ceil(count / 2); const right = count - left;
      return index < left ? `${left}:2:0:${index}:1:1` : `${right}:2:1:${index - left}:1:1`;
    }
    if (workspace.mode === 'solo') {
      if (count === 1) return '1:1:0:0:1:1';
      if (count === 2) return `2:1:0:${index}:1:1`;
      if (count === 3) return ['2:2:0:0:1:1', '2:2:1:0:1:1', '2:1:0:1:1:1'][index];
    }
    if (workspace.mode === 'tall' && count <= 4) {
      const parts = (configured || '2:1:0:1:1:1').split(':').map(Number);
      const rows = parts[0], split = parts[3] || rows / 2, bottom = parts[5];
      const top = `${rows}:1:0:0:1:${split}`, low = `${rows}:1:0:${split}:1:${bottom}`;
      if (count === 1) return low;
      if (count === 2) return [top, low][index];
      const topColumns = [`${rows}:2:0:0:1:${split}`, `${rows}:2:1:0:1:${split}`];
      if (count === 3) return [...topColumns, low][index];
      return [...topColumns, `${rows}:2:0:${split}:1:${bottom}`, `${rows}:2:1:${split}:1:${bottom}`][index];
    }
    return `${Math.ceil(count / 2)}:2:${index % 2}:${Math.floor(index / 2)}:1:1`;
  }
  if (workspace.runner === 'office_document') {
    const primaryCount = roleSelections.primary?.length || (role === 'primary' ? count : 0);
    const helper = Boolean(roleSelections.helper?.length);
    const top = workspace.layout.find((r) => r.role === 'helper')?.grid || '2:1:0:0:1:1';
    const bottom = workspace.layout.find((r) => r.role === 'primary')?.grid || '2:1:0:1:1:1';
    const column = (grid, col) => { const p = grid.split(':'); return `${p[0]}:2:${col}:${p[3]}:1:${p[5]}`; };
    // A wide document canvas can reserve a custom helper column. Partition
    // the remaining columns between documents without changing the helper.
    if (workspace.mode === 'wide' && helper && primaryCount) {
      const [rows, cols, x, y, width, height] = bottom.split(':').map(Number);
      if (rows === 1 && y === 0 && height === 1 && x > 0 && width > 0 && x + width === cols
        && top === `1:${cols}:0:0:${x}:1`) {
        if (role === 'helper') return top;
        if (role === 'primary' && count === 1) return bottom;
        if (role === 'primary' && count <= 3) {
          const right = count === 3 && index > 0;
          const scale = width % 2 ? 2 : 1;
          const half = width * scale / 2;
          const start = x * scale + (index ? half : 0);
          return `${right ? 2 : 1}:${cols * scale}:${start}:${right ? index - 1 : 0}:${half}:1`;
        }
        if (role === 'primary') return `${count}:${cols}:${x}:${index}:${width}:1`;
      }
    }
    if (role === 'helper') return workspace.mode === 'tall' ? (primaryCount <= 1 ? top : column(top, 0)) : workspace.mode === 'solo' ? '1:3:2:0:1:1' : '1:3:0:0:1:1';
    if (role === 'primary') {
      if (workspace.mode === 'tall') {
        if (helper) return count === 1 ? bottom : count === 2 ? [column(top, 1), bottom][index] : count === 3 ? [column(top, 1), column(bottom, 0), column(bottom, 1)][index] : `${count}:1:0:${index}:1:1`;
        return count === 1 ? '1:1:0:0:1:1' : count === 2 ? [top, bottom][index] : count <= 4 ? [column(top, 0), column(top, 1), column(bottom, 0), column(bottom, 1)][index] : `${count}:1:0:${index}:1:1`;
      }
      if (!helper) return `1:${count}:${index}:0:1:1`;
      const offset = workspace.mode === 'wide' ? 1 : 0;
      if (count === 1) return `1:3:${offset}:0:2:1`;
      if (count === 2) return `1:3:${offset + index}:0:1:1`;
      if (count === 3) return index === 0 ? `1:3:${offset}:0:1:1` : `2:3:${offset + 1}:${index - 1}:1:1`;
      return `${count}:3:${offset}:${index}:2:1`;
    }
  }
  if (workspace.runner === 'primary_helper' && role === 'primary' && !roleSelections.helper?.length) {
    return workspace.primaryAloneLayout?.find((item) => item.role === role)?.grid || configured;
  }
  return configured;
}

export function fittedFrame(frame, fit) {
  if (!frame || !fit?.aspectRatio) return frame;
  const w = Math.min(frame.w, frame.h * fit.aspectRatio);
  const h = w / fit.aspectRatio;
  return { x: Math.round(frame.x + (frame.w - w) / 2), y: Math.round(frame.y + (frame.h - h) / 2),
    w: Math.floor(w), h: Math.floor(h) };
}

export function frameFits(frame, fit) {
  return Boolean(frame && frame.w >= (fit.minWidth ?? 0) && frame.h >= (fit.minHeight ?? 0));
}

export function frameOverlap(a, b) {
  const width = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return width > 2 && height > 2 ? { width, height } : null;
}

export function overlapAllowed(layout, first, second) {
  return layout.some(region => (region.role === first && region.overlapWith?.includes(second))
    || (region.role === second && region.overlapWith?.includes(first)));
}

// Recompute in logical grid units against the destination Space, including
// edge-dependent gaps. Growth is bounded by a consumer-declared panel.
export function growGrid(display, grid, fit) {
  if (!fit?.growWithin || !grid || frameFits(gridFrame(display, grid), fit)) return grid;
  const [rows, cols, x, y, w, h] = grid.split(':').map(Number);
  const [nr, nc, left, top, width, height] = fit.growWithin.split(':').map(Number);
  const limit = gridFrame(display, fit.growWithin);
  if (!frameFits(limit, fit)) return grid;
  const scale = 10000;
  const axis = (start, length, total, base, span, units, minimum, available) => {
    const low = Math.ceil(scale * base / units), high = Math.floor(scale * (base + span) / units);
    const desired = Math.min(high - low, Math.max(Math.ceil(scale * length / total),
      Math.ceil((high - low) * ((minimum || 0) + 2 * (display.gridGeometry?.gap || 0)) / available)));
    // Keep edge anchors and distribute remaining space proportionally.
    const spare = span / units - length / total;
    const ratio = spare <= 0 ? 0 : (start / total - base / units) / spare;
    return [low + Math.round(Math.max(0, Math.min(1, ratio)) * (high - low - desired)), desired];
  };
  const [gx, gw] = axis(x, w, cols, left, width, nc, fit.minWidth, limit.w);
  const [gy, gh] = axis(y, h, rows, top, height, nr, fit.minHeight, limit.h);
  const grown = [scale, scale, gx, gy, gw, gh].join(':');
  return frameFits(gridFrame(display, grown), fit) ? grown : fit.growWithin;
}

// Before falling back to overlapping grids, borrow unused width from a
// neighbour in the same two-column fit group. Never change the outer edges.
export function balanceColumns(layout, selections, display) {
  const groups = new Map();
  for (const region of layout) {
    const group = region.fit?.group;
    if (!group || !selections[region.role]?.length) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(region);
  }
  const changes = new Map();
  for (const pair of groups.values()) {
    if (pair.length !== 2 || pair.some(r => r.fit.aspectRatio)) continue;
    const [a, b] = pair.map(r => ({ r, p: r.grid.split(':').map(Number) })).sort((a,b) => a.p[2] - b.p[2]);
    const [rows, cols, x, y, w, h] = a.p;
    if (x || b.p[0] !== rows || b.p[1] !== cols || b.p[2] !== w || b.p[3] !== y || b.p[4] + w !== cols || b.p[5] !== h) continue;
    if (pair.every(r => frameFits(gridFrame(display, r.grid), r.fit))) continue;
    const left = gridFrame(display, a.r.grid), right = gridFrame(display, b.r.grid);
    if (!left || !right) continue;
    const units = 10000;
    const low = Math.ceil(units * (a.r.fit.minWidth || 1) * w / (left.w * cols));
    const high = units - Math.ceil(units * (b.r.fit.minWidth || 1) * (cols - w) / (right.w * cols));
    if (low > high || low < 1 || high >= units) continue;
    const edge = Math.max(low, Math.min(high, Math.round(units * w / cols)));
    const grids = [[rows, units, 0, y, edge, h], [rows, units, edge, y, units - edge, h]].map(g => g.join(':'));
    if ([a,b].every(({r},i) => frameFits(gridFrame(display, grids[i]), r.fit))) {
      changes.set(a.r, grids[0]);
      changes.set(b.r, grids[1]);
    }
  }
  return layout.map(r => changes.has(r) ? { ...r, grid: changes.get(r) } : r);
}

export function fitGroups(layout, roles, display) {
  const groups = new Map();
  for (const region of layout) {
    if (!region.fit?.group || !roles[region.role]?.length) continue;
    const regions = groups.get(region.fit.group) || [];
    regions.push(region);
    groups.set(region.fit.group, regions);
  }
  const fixed = layout.filter(region => !region.fit?.group && roles[region.role]?.length === 1
    && !region.fit?.fallbackGrid && !region.expandWhenAbsent && !region.move_abs && !region.resize_abs)
    .map(region => ({
      role: region.role,
      frame: fittedFrame(gridFrame(display, region.grid), region.fit)
    })).filter(region => region.frame);
  const result = new Map();
  for (const regions of groups.values()) {
    const evaluate = alternate => {
      const frames = regions.map(region => fittedFrame(gridFrame(display, alternate ? region.fit.fallbackGrid : region.grid), region.fit));
      const fits = frames.every((frame, index) => frameFits(frame, regions[index].fit))
        && frames.every((frame, index) => frames.slice(0, index).every((other, otherIndex) => !frameOverlap(frame, other)
          || overlapAllowed(layout, regions[index].role, regions[otherIndex].role)));
      if (!fits) return Infinity;
      return frames.reduce((area, frame, index) => area + fixed.reduce((sum, other) => {
        const overlap = frameOverlap(frame, other.frame);
        return overlap && !overlapAllowed(layout, regions[index].role, other.role)
          ? sum + overlap.width * overlap.height : sum;
      }, 0), 0);
    };
    const normal = evaluate(false);
    const fallback = normal === 0 ? Infinity : evaluate(true);
    const choice = fallback < normal ? 'fallback' : Number.isFinite(normal) ? 'normal' : 'unavailable';
    for (const region of regions) result.set(region.role, choice);
  }
  return result;
}

// Divide the configured region, not the entire display. Prefer non-overlapping
// cells, then stagger windows within the same bounds if their minimums bind.
export function tileGrid(display, grid, fit = {}, count, index) {
  const frame = gridFrame(display, grid);
  if (count < 2 || !frame || !frameFits(frame, fit)) return grid;
  const [rows, cols, x, y, w, h] = grid.split(':').map(Number);
  const across = frame.w / (fit.minWidth || 1) >= frame.h / (fit.minHeight || 1);
  const split = (horizontal, parts, step, span) => horizontal
    ? `${rows}:${cols * parts}:${x * parts + w * step}:${y}:${w * span}:${h}`
    : `${rows * parts}:${cols}:${x}:${y * parts + h * step}:${w}:${h * span}`;
  for (const axis of [across, !across]) {
    // Inner tiles may have a gap on both sides. Every cell must fit.
    if ([0, Math.floor(count / 2), count - 1].every(i =>
      frameFits(gridFrame(display, split(axis, count, i, 1)), fit))) return split(axis, count, index, 1);
  }
  // Offset both axes so a middle window still owns a visible corner when
  // its neighbours are raised. Limit the grid precision after subdivision.
  const stride = (length, minimum) => {
    const spare = length - (minimum || 1) - 2 * (display.gridGeometry?.gap || 0);
    return Math.max(0, Math.floor(1000 * Math.min(40, spare / (count - 1)) / length));
  };
  const dx = stride(frame.w, fit.minWidth), dy = stride(frame.h, fit.minHeight);
  if (!dx && !dy) return grid;
  const values = [rows * 1000, cols * 1000, x * 1000 + index * w * dx, y * 1000 + index * h * dy,
    w * (1000 - (count - 1) * dx), h * (1000 - (count - 1) * dy)];
  const gcd = (a, b) => b ? gcd(b, a % b) : a;
  for (const axis of [[0, 3, 5], [1, 2, 4]]) {
    const divisor = axis.map(i => values[i]).reduce(gcd);
    for (const i of axis) values[i] /= divisor;
  }
  return values.join(':');
}

// Area not covered by the union of the other rectangles. This is a lower
// bound on visibility in any stacking order, not a claim about current focus.
export function uncoveredArea(frame, others) {
  const { x, y, w, h } = frame;
  const boxes = others.map(b => [Math.max(x, b.x), Math.min(x + w, b.x + b.w),
    Math.max(y, b.y), Math.min(y + h, b.y + b.h)]).filter(([l,r,t,b]) => l < r && t < b);
  const edges = [...new Set([x, x + w, ...boxes.flatMap(([l,r]) => [l,r])])].sort((a,b) => a - b);
  boxes.sort((a,b) => a[2] - b[2]);
  let area = 0;
  for (let i = 1; i < edges.length; i++) {
    const left = edges[i - 1], right = edges[i];
    let cursor = y, exposed = 0;
    for (const [l,r,t,b] of boxes) {
      if (r <= left || l >= right) continue;
      exposed += Math.max(0, t - cursor);
      cursor = Math.max(cursor, b);
    }
    area += (right - left) * (exposed + Math.max(0, y + h - cursor));
  }
  return area;
}
