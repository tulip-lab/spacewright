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

export async function prepareSpaceMove(desktop, { spaceUuid, targetDisplayUuid, windowId }, options, connect = localAddition) {
  if (!desktop) return null;
  const send = await connect(options);
  if (!send) return null;
  const reply = await send(Buffer.from([1, 0, 1])); // SA_OPCODE_HANDSHAKE
  if (reply.length !== 12 || reply.toString('latin1', 0, 7) !== '2.1.34\0' || reply[11] !== 10) return null;

  const matches = desktop.spaces?.filter(space => space.uuid === spaceUuid?.toUpperCase()) || [];
  const [target] = matches;
  if (!spaceUuid || !targetDisplayUuid || desktop.status !== 'ready' || matches.length !== 1 || target.type !== 0
    || target.displayUuid !== targetDisplayUuid?.toUpperCase() || !(reply.readUInt32LE(7) & 1)
    || !Number.isSafeInteger(target.managedId) || target.managedId <= 0
    || desktop.spaces.filter(space => space.managedId === target.managedId).length !== 1
    || !Number.isInteger(windowId) || windowId <= 0 || windowId > 0xffffffff) {
    throw new Error('cannot confirm window or native target Space for yabai move; replan required');
  }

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
