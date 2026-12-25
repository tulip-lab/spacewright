import { lstat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { release, userInfo } from 'node:os';

// macOS 27.3 rejects yabai's bridged per-window move even on a zero exit
// (asmvik/yabai#2853). Only use an already running, compatible scripting
// addition. The wire format is from yabai src/osax/common.h and src/sa.m.
export const needsSpaceMoveCompatibility = process.platform === 'darwin' && /^27\.3\./.test(release());

async function exchange(path, request, { deadline, signal }) {
  signal?.throwIfAborted();
  const remaining = Math.min(500, deadline - Date.now());
  const timeout = () => Object.assign(new Error('yabai scripting addition timed out'), { code: 'SPACEWRIGHT_TIMEOUT' });
  if (!(remaining > 0)) throw timeout();
  const socket = createConnection({ path, signal });
  const timer = setTimeout(() => socket.destroy(timeout()), remaining);
  try {
    socket.once('connect', () => socket.write(request));
    let response = Buffer.alloc(0);
    for await (const chunk of socket) {
      if (response.length + chunk.length > 64) throw new Error('invalid yabai scripting addition response');
      response = Buffer.concat([response, chunk]);
    }
    return response;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

async function localAddition(options) {
  const { username, uid } = userInfo();
  const path = `/tmp/yabai-sa_${username}.socket`;
  const info = await lstat(path).catch(() => null);
  if (!info?.isSocket() || info.uid !== uid || (info.mode & 0o077)) return null;
  return request => exchange(path, request, options);
}

async function handshake(options, connect) {
  const send = await connect(options);
  if (!send) return null;
  const reply = await send(Buffer.from([1, 0, 1])); // SA_OPCODE_HANDSHAKE
  if (reply.length !== 12 || reply.toString('latin1', 0, 7) !== '2.1.34\0' || reply[11] !== 10) return null;
  if (!(reply.readUInt32LE(7) & 1)) throw new Error('yabai scripting addition has no Space management capability');
  return send;
}

function unavailable() {
  return new Error('compatible yabai scripting addition unavailable for native Space move');
}

function resolveTarget(desktop, { spaceUuid, targetDisplayUuid, windowId, expectedManagedId }) {
  const spaces = Array.isArray(desktop?.spaces) ? desktop.spaces : [];
  const matches = spaces.filter(space => space.uuid === spaceUuid?.toUpperCase());
  const [target] = matches;
  if (!spaceUuid || !targetDisplayUuid || desktop?.status !== 'ready' || matches.length !== 1 || target.type !== 0
    || target.displayUuid !== targetDisplayUuid.toUpperCase()
    || !Number.isSafeInteger(target.managedId) || target.managedId <= 0
    || (expectedManagedId !== undefined && target.managedId !== expectedManagedId)
    || spaces.filter(space => space.managedId === target.managedId).length !== 1
    || !Number.isInteger(windowId) || windowId <= 0 || windowId > 0xffffffff) {
    throw new Error('cannot confirm window or native target Space for yabai move; check managed ID, UUID and display');
  }
  return target;
}

// A new Space has no UUID until creation. Check backend capability and
// the current roster now, then resolve the new target at dispatch time.
export function plannedSpaceMoves(plan) {
  const moves = [];
  for (const workspace of plan.workspaces) {
    const { workspaceId, targetSpace } = workspace;
    const creating = plan.actions.some(a => a.type === 'ensure_space' && a.workspaceId === workspaceId);
    const relocating = plan.actions.some(a => a.type === 'move_space' && a.workspaceId === workspaceId);
    for (const window of plan.selectedWindows.filter(w => w.workspaceId === workspaceId)) {
      if (!creating && !plan.actions.some(a => a.type === 'move_window' && a.workspaceId === workspaceId && a.windowId === window.id)) continue;
      moves.push({ workspaceId, windowId: window.id, spaceUuid: targetSpace?.uuid,
        targetDisplayUuid: workspace.targetDisplay?.uuid, creating, relocating });
    }
  }
  return moves;
}

export async function checkSpaceMoves(snapshot, moves, readRoster, options, connect = localAddition) {
  if (!moves.length) return [];
  try {
    const desktop = await readRoster();
    if (desktop?.status !== 'ready' || !Array.isArray(desktop.spaces) || !desktop.spaces.length
      || JSON.stringify(desktop.displayLayout) !== JSON.stringify(snapshot.desktop?.displayLayout)) {
      throw new Error('native Space roster unavailable or display layout changed');
    }
    // Read-only handshake. The returned sender is never used by preview.
    if (!await handshake(options, connect)) throw unavailable();
    const problems = [];
    for (const move of moves) {
      try {
        const destination = snapshot.displays.find(d => d.uuid === move.targetDisplayUuid);
        if (!move.targetDisplayUuid || !destination || destination.ignored) throw new Error('missing or ignored target display');
        if (move.creating) {
          const anchor = snapshot.spaces.find(s => s.display === destination.index && !s.nativeFullscreen);
          if (!anchor?.uuid || !Number.isSafeInteger(anchor.managedId)) throw new Error('native managed IDs unavailable before Space creation');
          resolveTarget(desktop, { ...move, spaceUuid: anchor.uuid, expectedManagedId: anchor.managedId });
          continue;
        }
        const targets = snapshot.spaces.filter(s => s.uuid === move.spaceUuid);
        const [space] = targets;
        if (targets.length !== 1 || !Number.isSafeInteger(space.managedId)) throw new Error('missing or ambiguous yabai Space ID');
        // A planned move_space may still be pending. Match its current screen.
        const display = snapshot.displays.find(d => d.index === space.display);
        if (!move.relocating && display?.uuid !== destination.uuid) throw new Error('target Space changed display');
        resolveTarget(desktop, { ...move, expectedManagedId: space.managedId, targetDisplayUuid: display?.uuid });
      } catch (error) {
        problems.push({ code: 'native_space_target_invalid', severity: 'blocker', workspaceId: move.workspaceId,
          windowId: move.windowId, message: error.message });
      }
    }
    return problems;
  } catch (error) {
    options.signal?.throwIfAborted();
    return [...new Set(moves.map(m => m.workspaceId))].map(workspaceId => ({
      code: 'native_space_move_unavailable', severity: 'blocker', workspaceId, message: error.message
    }));
  }
}

export async function prepareSpaceMove(desktop, intent, options, connect = localAddition) {
  if (!desktop && !options.requireNative) return null;
  const send = await handshake(options, connect);
  if (!send && options.requireNative) throw unavailable();
  if (!send) return null;
  const target = resolveTarget(desktop, intent);
  const { windowId } = intent;
  const request = Buffer.alloc(15);
  request.writeUInt16LE(13);
  request[2] = 0x13; // SA_OPCODE_WINDOW_TO_SPACE
  request.writeBigUInt64LE(BigInt(target.managedId), 3);
  request.writeUInt32LE(windowId, 11);
  return {
    backend: 'yabai_sa', managedId: target.managedId,
    async run() {
      // EOF acknowledges dispatch only. The caller must rediscover and verify.
      await send(request);
      return { code: 0 };
    }
  };
}
