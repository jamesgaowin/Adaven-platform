import { resolveRouteAfterAuth } from '@adaven/platform-core';

/** Prefer pending space invitations over blank “create team” after any auth success. */
export async function routeAfterAuth(replace: (href: string) => void): Promise<void> {
  replace(await resolveRouteAfterAuth());
}
