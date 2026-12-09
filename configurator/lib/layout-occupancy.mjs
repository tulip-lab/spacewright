import { windowOccupiesSpace } from './finalization-policy.mjs';
import { frameOverlap } from './layout-policy.mjs';
import { isObservationOverlay, isTransientTooltip } from './window-policy.mjs';

const tolerance = 2;

export function verifiedWindowFrame(window) {
  const frame = window?.frame;
  return window?.frameVerified !== false && frame
    && ['x', 'y', 'w', 'h'].every(key => Number.isFinite(frame[key]))
    && frame.w > 0 && frame.h > 0 ? frame : null;
}

export function layoutOccupants(snapshot, space, display, ghostApps) {
  return snapshot.windows.flatMap(window => {
    if (window.minimized || window.hidden || isTransientTooltip(window) || isObservationOverlay(window)) return [];
    const frame = verifiedWindowFrame(window);
    const resident = space && window.space === space.index && windowOccupiesSpace(window, ghostApps);
    // Sticky windows do not belong to an individual Space, but a visible
    // sticky surface can still cover a region on this display.
    const sticky = window.sticky && window.visible && display
      && (frame ? frameOverlap(frame, display.frame) : !window.display || window.display === display.index);
    return resident || sticky ? [{ windowId: window.id, app: window.app, frame }] : [];
  });
}

export function spaceRelocationConflicts(snapshot, space, ghostApps, plannedMoves) {
  const conflicts = space.occupancyUnknown ? [{ reason: 'occupancy unconfirmed' }] : [];
  for (const window of snapshot.windows) {
    if (window.space === space.index && !plannedMoves.has(window.id)
      && windowOccupiesSpace(window, ghostApps) && !isTransientTooltip(window) && !isObservationOverlay(window)) {
      conflicts.push({ windowId: window.id, app: window.app, reason: 'would move with the Space' });
    }
  }
  return conflicts;
}

function intersection(a, b) {
  if (!a || !frameOverlap(a, b)) return null;
  return {
    left: Math.max(a.x, b.x), top: Math.max(a.y, b.y),
    right: Math.min(a.x + a.w, b.x + b.w), bottom: Math.min(a.y + a.h, b.y + b.h)
  };
}

export function framesWithinTolerance(a, b) {
  return a && b && ['x', 'y', 'w', 'h'].every(key => Math.abs(a[key] - b[key]) <= tolerance);
}

export function occupancyConflicts(space, obstacles, before, proposed) {
  if (!proposed.length) return [];
  const conflicts = space?.occupancyUnknown ? [{ reason: 'occupancy unconfirmed' }] : [];
  for (const { windowId, app, frame } of obstacles) {
    let reason;
    if (!frame || proposed.some(next => !next)) reason = 'geometry unverified';
    else {
      const previous = intersection(before, frame);
      for (const next of proposed) {
        const added = intersection(next, frame);
        if (!added) continue;
        if (!previous) reason = 'new overlap';
        else if (added.left < previous.left - tolerance || added.top < previous.top - tolerance
          || added.right > previous.right + tolerance || added.bottom > previous.bottom + tolerance) reason = 'increased overlap';
        if (reason) break;
      }
    }
    if (reason) conflicts.push({ windowId, app, reason });
  }
  return conflicts;
}

export function describeOccupancyConflicts(label, uuid, conflicts) {
  const space = uuid ? `${label} (${uuid})` : label;
  const reasons = conflicts.map(({ windowId, app, reason }) =>
    windowId ? `${app || 'window'} (${windowId}, ${reason})` : reason);
  return `Space ${space}: ${[...new Set(reasons)].join(', ')}`;
}
