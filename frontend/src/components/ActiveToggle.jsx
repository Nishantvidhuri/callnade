import { useState } from 'react';
import { api } from '../services/api.js';
import { useAuthStore } from '../stores/auth.store.js';

/**
 * Creator-only "Online / Offline" toggle. This is the single control
 * for the creator's presence — ON shows them online everywhere
 * (creator cards, profile, the Online tab); OFF shows them offline.
 * An active call still overrides the dot to "busy". Backed by the
 * `alwaysOnline` flag via `PATCH /users/me/online`.
 *
 * Renders nothing for non-providers — call sites can include this
 * unconditionally and the component will self-hide.
 */
export default function ActiveToggle({ size = 'sm', className = '' }) {
  const me = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const [busy, setBusy] = useState(false);

  if (me?.role !== 'provider') return null;

  const isOnline = !!me.alwaysOnline;

  const toggle = async () => {
    if (busy) return;
    const next = !isOnline;
    setBusy(true);
    // Optimistic update — flip immediately, revert on failure.
    setUser({ ...me, alwaysOnline: next });
    try {
      const { data } = await api.patch('/users/me/online', { enabled: next });
      // Server is source of truth for the final value.
      setUser({ ...useAuthStore.getState().user, alwaysOnline: !!data?.alwaysOnline });
    } catch {
      setUser({ ...useAuthStore.getState().user, alwaysOnline: isOnline });
    } finally {
      setBusy(false);
    }
  };

  // Compact on mobile (sm) — slightly larger on desktop (md).
  const heightCls = size === 'md' ? 'h-10 sm:h-11' : 'h-10';
  const padCls = size === 'md' ? 'pl-3 pr-1' : 'pl-2.5 pr-0.5';
  const containerCls = isOnline
    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
    : 'bg-neutral-100 border-neutral-200 text-neutral-500';

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={busy}
      role="switch"
      aria-checked={isOnline}
      title={isOnline ? 'You are online — tap to go offline' : 'You are offline — tap to go online'}
      className={`inline-flex items-center gap-2 rounded-full border text-xs font-bold tracking-wide shadow-sm transition shrink-0 disabled:opacity-50 ${heightCls} ${padCls} ${containerCls} ${className}`}
    >
      <span className="hidden sm:inline">{isOnline ? 'Online' : 'Offline'}</span>

      {/* iOS-style switch knob — slides between left (off) and right
          (on). The visible position is tied to `isOnline` so the
          state change is obvious at a glance. */}
      <span
        className={`relative inline-block w-9 h-5 rounded-full transition-colors duration-200 shrink-0 ${
          isOnline ? 'bg-emerald-500' : 'bg-neutral-300'
        }`}
        aria-hidden="true"
      >
        <span
          className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform duration-200 ${
            isOnline ? 'translate-x-4' : 'translate-x-0'
          }`}
        />
      </span>
    </button>
  );
}
