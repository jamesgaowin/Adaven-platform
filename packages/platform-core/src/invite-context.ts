/**
 * Persist space-invite context across OAuth full-page redirects.
 * Without this, /login?inviteId=… is lost when Google returns to /auth/confirm.
 */

export type PendingInviteContext = {
  inviteId: string;
  email?: string;
  savedAt: number;
};

const STORAGE_KEY = 'adaven_pending_space_invite';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type MemoryStore = { value: string | null };
const memory: MemoryStore = { value: null };

function canUseSessionStorage(): boolean {
  try {
    return typeof sessionStorage !== 'undefined';
  } catch {
    return false;
  }
}

export function savePendingInviteContext(input: {
  inviteId: string;
  email?: string | null;
}): void {
  const inviteId = String(input.inviteId || '').trim();
  if (!inviteId) return;
  const email = String(input.email || '')
    .trim()
    .toLowerCase();
  const payload: PendingInviteContext = {
    inviteId,
    email: email || undefined,
    savedAt: Date.now(),
  };
  const raw = JSON.stringify(payload);
  memory.value = raw;
  if (canUseSessionStorage()) {
    try {
      sessionStorage.setItem(STORAGE_KEY, raw);
    } catch {
      // private mode / quota — memory fallback only
    }
  }
}

export function readPendingInviteContext(): PendingInviteContext | null {
  let raw = memory.value;
  if (!raw && canUseSessionStorage()) {
    try {
      raw = sessionStorage.getItem(STORAGE_KEY);
    } catch {
      raw = null;
    }
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PendingInviteContext;
    if (!parsed?.inviteId || typeof parsed.inviteId !== 'string') return null;
    if (parsed.savedAt && Date.now() - parsed.savedAt > MAX_AGE_MS) {
      clearPendingInviteContext();
      return null;
    }
    return {
      inviteId: parsed.inviteId.trim(),
      email: parsed.email ? String(parsed.email).toLowerCase().trim() : undefined,
      savedAt: parsed.savedAt || Date.now(),
    };
  } catch {
    return null;
  }
}

export function clearPendingInviteContext(): void {
  memory.value = null;
  if (canUseSessionStorage()) {
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

/**
 * After password / OAuth / magic-link success: prefer pending space invites.
 */
export async function resolveRouteAfterAuth(): Promise<string> {
  const { getPendingInvitationsForUser } = await import('./invitations');
  const { getCurrentSpace } = await import('./auth');
  const { getPlatformClient } = await import('./client');

  const ctx = readPendingInviteContext();
  try {
    const {
      data: { user },
    } = await getPlatformClient().auth.getUser();
    const authEmail = (user?.email || '').toLowerCase().trim();
    if (ctx?.email && authEmail && ctx.email !== authEmail) {
      // Wrong Google account vs invitation — keep context for a later correct login.
      const space = await getCurrentSpace(true);
      return space ? '/' : '/setup-space';
    }
  } catch {
    // continue
  }

  const invitations = await getPendingInvitationsForUser();
  if (invitations.length > 0 || ctx?.inviteId) {
    return '/handle-invitations';
  }

  const space = await getCurrentSpace(true);
  return space ? '/' : '/setup-space';
}
