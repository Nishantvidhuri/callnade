import { redis } from '../../config/redis.js';
import { User } from '../../models/user.model.js';

/**
 * Presence model — fully toggle-driven.
 *
 * Online status no longer depends on whether the user has a live
 * socket. It is controlled entirely by the per-account `alwaysOnline`
 * flag, flipped from the admin user list. Socket connect/disconnect
 * used to drive it but proved unreliable — reconnect blips, multi-tab
 * races, and server restarts all produced false offline/online
 * flicker. A manual toggle is deterministic: ON → online, OFF →
 * offline, no guessing.
 *
 *   busy:{userId}  — set while the user is in a connected call. Stores
 *                    the callId, 6h TTL as a fail-safe. Cleared by
 *                    endCall() in call.handlers.js (including the
 *                    disconnect-driven teardown for abandoned calls).
 *
 * Status priority: busy > online (toggle) > offline.
 */

const BUSY_TTL = 6 * 60 * 60; // 6 hours, longer than any reasonable call

const busyKey = (id) => `busy:${id}`;

export async function setBusy(userId, callId) {
  await redis.set(busyKey(userId), String(callId), 'EX', BUSY_TTL);
}

export async function clearBusy(userId) {
  await redis.del(busyKey(userId));
}

export async function getStatus(userId) {
  // An active call always wins — a creator in a call reads "busy"
  // even with the toggle on.
  const busy = await redis.get(busyKey(userId));
  if (busy) return 'busy';
  const u = await User.findById(userId).select('alwaysOnline').lean();
  return u?.alwaysOnline ? 'online' : 'offline';
}

/**
 * Bulk variant for listing endpoints. One Mongo query for the toggle
 * state + one Redis mget for the busy keys. Returns a
 * Map<string-userId, 'online' | 'busy' | 'offline'>.
 */
export async function getStatusMap(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const [busyVals, onlineRows] = await Promise.all([
    redis.mget(...ids.map((id) => busyKey(id))),
    User.find({ _id: { $in: ids }, alwaysOnline: true }).select('_id').lean(),
  ]);
  const onlineSet = new Set(onlineRows.map((u) => String(u._id)));
  ids.forEach((id, i) => {
    const sid = String(id);
    out.set(sid, busyVals[i] ? 'busy' : onlineSet.has(sid) ? 'online' : 'offline');
  });
  return out;
}

/**
 * Returns the set of userIds whose `alwaysOnline` toggle is on — the
 * full population of "online" accounts. Used by listOnline.
 */
export async function getAlwaysOnlineIds() {
  const rows = await User.find({ alwaysOnline: true }).select('_id').lean();
  return rows.map((r) => String(r._id));
}

/**
 * Re-read a user's current status and broadcast it to every connected
 * socket so presence dots flip live — used when the admin toggles a
 * user's online flag, and on call accept / end.
 */
export async function broadcastStatus(io, userId) {
  if (!io) return;
  const status = await getStatus(userId);
  io.emit('presence:update', { userId: String(userId), status });
}
