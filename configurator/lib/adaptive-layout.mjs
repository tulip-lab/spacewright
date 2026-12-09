import { framesWithinTolerance } from './layout-occupancy.mjs';

export function adaptiveRoles(layout) {
  return [...new Set((layout.candidates || []).flatMap(candidate =>
    candidate.lanes.flatMap(lane => lane.slots.flatMap(slot => slot.roles))))];
}

export function validateAdaptiveRoles(layout, windows, path, errors) {
  const byRole = new Map(windows.map(window => [window.role, window]));
  const ids = new Set();
  for (const candidate of layout.candidates || []) {
    if (ids.has(candidate.id)) errors.push(`${path}: duplicate candidate “${candidate.id}”`);
    ids.add(candidate.id);
    const roles = candidate.lanes.flatMap(lane => lane.slots.flatMap(slot => slot.roles));
    if (new Set(roles).size !== roles.length) errors.push(`${path}: candidate “${candidate.id}” places a role twice`);
    for (const role of roles) {
      if (!byRole.has(role)) errors.push(`${path}: unknown role “${role}”`);
      if (byRole.get(role)?.cardinality === 'many') errors.push(`${path}: “${role}” must select a single window`);
    }
    for (const { role, required } of windows) {
      if (required && !roles.includes(role)) errors.push(`${path}: candidate “${candidate.id}” omits required role “${role}”`);
    }
  }
  for (const role of Object.keys(layout.minimums || {})) {
    if (!adaptiveRoles(layout).includes(role)) errors.push(`${path}: minimum for unplaced role “${role}”`);
  }
}

function apportion(items, length, gap) {
  const available = length - (items.length - 1) * gap;
  if (items.reduce((sum, item) => sum + item.minimum, 0) > available) return null;
  let remaining = available;
  let pending = items.map((item, index) => ({ ...item, index }));
  const sizes = [];
  while (pending.length) {
    const total = pending.reduce((sum, item) => sum + item.weight, 0);
    const constrained = pending.filter(item => remaining * item.weight < item.minimum * total);
    if (!constrained.length) {
      // Round cumulative boundaries so the final edge never drifts.
      let weight = 0, edge = 0;
      for (const item of pending) {
        weight += item.weight;
        const next = Math.round(remaining * weight / total);
        sizes[item.index] = next - edge;
        edge = next;
      }
      break;
    }
    for (const item of constrained) {
      sizes[item.index] = item.minimum;
      remaining -= item.minimum;
    }
    pending = pending.filter(item => !constrained.includes(item));
  }
  return sizes;
}

export function adaptiveArea(display) {
  const geometry = display.gridGeometry;
  const frame = geometry?.frame || display.frame;
  const { left = 0, right = 0, top = 0, bottom = 0 } = geometry?.padding || {};
  const x = Math.ceil(frame.x + left), y = Math.ceil(frame.y + top);
  return { x, y, w: Math.floor(frame.x + frame.w - right) - x,
    h: Math.floor(frame.y + frame.h - bottom) - y, gap: Math.max(0, Math.ceil(geometry?.gap || 0)) };
}

export const ADAPTIVE_MINIMUM_EXIT = 78;

export function adaptiveResizeAnchor(current, planned, display) {
  // Moving inward before expanding avoids an OS clamp at the old right or
  // bottom edge. Contractions can still run before an outward move.
  const bounds = display.frame;
  const x = current.x + planned.w > bounds.x + bounds.w + 2 && planned.x < current.x ? planned.x : current.x;
  const y = current.y + planned.h > bounds.y + bounds.h + 2 && planned.y < current.y ? planned.y : current.y;
  return x !== current.x || y !== current.y ? { move_abs: `${Math.round(x)}:${Math.round(y)}` } : null;
}

export function adaptivePlacementFrames(current, planned, display) {
  if (framesWithinTolerance(current, planned)) return [];
  if (!current) return [planned];
  const anchor = adaptiveResizeAnchor(current, planned, display);
  const frames = [];
  let position = { x: current.x, y: current.y };
  if (anchor) {
    const [x, y] = anchor.move_abs.split(':').map(Number);
    position = { x, y };
    frames.push({ ...current, ...position });
  }
  if (Math.abs(current.w - planned.w) > 2 || Math.abs(current.h - planned.h) > 2) {
    frames.push({ ...planned, ...position });
  }
  frames.push(planned);
  return frames;
}

export function observedResizeMinimum(before, actual, requested) {
  // A changed dimension must confirm that the resize took effect. An
  // unchanged frame could mean that the command was ignored entirely.
  if (!['w', 'h'].some(axis => Math.abs(before[axis] - actual[axis]) > 2)) return null;
  const minimum = {};
  for (const [axis, key] of [['w', 'minWidth'], ['h', 'minHeight']]) {
    if (actual[axis] > requested[axis] + 2 && requested[axis] < before[axis]
      && actual[axis] <= before[axis]) minimum[key] = Math.ceil(actual[axis]);
    else if (Math.abs(actual[axis] - requested[axis]) > 2) return null;
  }
  return Object.keys(minimum).length ? minimum : null;
}

export function clippedResizeAxes(actual, requested, bounds) {
  return [['width', 'x', 'w'], ['height', 'y', 'h']].filter(([, origin, length]) =>
    requested[length] > actual[length] + 2
    && Math.abs(actual[origin] + actual[length] - bounds[origin] - bounds[length]) <= 2).map(([axis]) => axis);
}

export function solveAdaptiveLayout(layout, display, selected, required, { observed = {}, holdRoles = [], checkOccupancy } = {}) {
  const area = adaptiveArea(display);
  const minima = (role, axis) => {
    const key = axis === 'w' ? 'minWidth' : 'minHeight';
    return Math.ceil(Math.max(1, layout.minimums?.[role]?.[key] || 0, observed[role]?.[key] || 0));
  };
  const rejected = [];
  for (const candidate of layout.candidates) {
    const columns = candidate.direction === 'columns';
    const major = columns ? 'w' : 'h', minor = columns ? 'h' : 'w';
    const lanes = candidate.lanes.map(lane => ({
      ...lane, slots: lane.slots.map(slot => ({ ...slot, roles: slot.roles.filter(role => selected[role]?.length && !holdRoles.includes(role)) }))
        .filter(slot => slot.roles.length)
    })).filter(lane => lane.slots.length);
    const roles = lanes.flatMap(lane => lane.slots.flatMap(slot => slot.roles));
    if (!roles.length || required.some(role => selected[role]?.length && !roles.includes(role))) continue;
    const dimensions = lanes.map(lane => ({
      weight: lane.weight, minimum: Math.max(...lane.slots.flatMap(slot => slot.roles.map(role => minima(role, major)))),
      slots: lane.slots.map(slot => ({ ...slot, minimum: Math.max(...slot.roles.map(role => minima(role, minor))) }))
    }));
    const sum = items => items.reduce((total, item) => total + item.minimum, 0) + (items.length - 1) * area.gap;
    const needed = { [major]: sum(dimensions), [minor]: Math.max(...dimensions.map(lane => sum(lane.slots))) };
    if (needed.w > area.w || needed.h > area.h) {
      rejected.push({ id: candidate.id, needed });
      continue;
    }
    const sizes = apportion(dimensions, area[major], area.gap);
    const regions = [];
    let offset = columns ? area.x : area.y;
    for (const [index, lane] of dimensions.entries()) {
      const sub = apportion(lane.slots, area[minor], area.gap);
      let cross = columns ? area.y : area.x;
      for (const [slotIndex, slot] of lane.slots.entries()) {
        const frame = columns ? { x: offset, y: cross, w: sizes[index], h: sub[slotIndex] }
          : { x: cross, y: offset, w: sub[slotIndex], h: sizes[index] };
        for (const role of slot.roles) regions.push({ role, frame, overlapWith: slot.roles.filter(other => other !== role) });
        cross += sub[slotIndex] + area.gap;
      }
      offset += sizes[index] + area.gap;
    }
    const retained = Object.keys(selected).filter(role => !roles.includes(role));
    const { conflicts = [], ...occupancy } = checkOccupancy?.(regions) || {};
    if (conflicts.length) {
      rejected.push({ id: candidate.id, conflicts, ...occupancy });
      continue;
    }
    return { candidate: candidate.id, area, rejected, regions, retained, ...occupancy };
  }
  return { candidate: null, area, rejected, regions: [], retained: Object.keys(selected) };
}
