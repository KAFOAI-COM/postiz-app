import { randomBytes } from 'crypto';

export const OAUTH_RETURN_PROVIDERS = [
  'tiktok',
  'facebook',
  'instagram',
  'linkedin',
  'linkedin-page',
] as const;
export interface OAuthReturnContext {
  organizationId: string;
  provider: string;
  returnUrl: string;
  redirectUri: string;
  codeVerifier: string;
  refresh?: string;
}
interface StateStore {
  set(
    key: string,
    value: string,
    mode: 'EX',
    seconds: number,
  ): Promise<unknown>;
  getdel(key: string): Promise<string | null>;
}
export function validateOAuthReturnUrl(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    /[\u0000-\u0020]/.test(value)
  )
    throw new Error('invalid_return_url');
  const target = new URL(value);
  if (
    target.protocol !== 'https:' ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  )
    throw new Error('invalid_return_url');
  const allowed = (process.env.POSTIZ_OAUTH_RETURN_ORIGINS || '')
    .split(',')
    .some((entry) => {
      try {
        const origin = entry.trim();
        const parsed = new URL(origin);
        return (
          parsed.protocol === 'https:' &&
          (origin === parsed.origin || origin === `${parsed.origin}/`) &&
          parsed.origin === target.origin
        );
      } catch {
        return false;
      }
    });
  if (!allowed) throw new Error('invalid_return_url');
  return target.href;
}
export async function createOAuthReturnFlow(
  store: StateStore,
  context: Omit<OAuthReturnContext, 'redirectUri'>,
  authUrl: string,
) {
  if (typeof store.getdel !== 'function')
    throw new Error('Atomic Redis state is required');
  if (!(OAUTH_RETURN_PROVIDERS as readonly string[]).includes(context.provider))
    throw new Error('unsupported_return_provider');
  const returnUrl = validateOAuthReturnUrl(context.returnUrl);
  const frontend = new URL(process.env.FRONTEND_URL || '');
  if (frontend.protocol !== 'https:' || frontend.username || frontend.password)
    throw new Error('invalid_callback_origin');
  const redirectUri = new URL(
    `/api/integrations/social-return/${context.provider}`,
    frontend.origin,
  ).href;
  const state = randomBytes(32).toString('hex');
  const url = new URL(authUrl);
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('invalid_auth_url');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  // This is an explicit user-initiated connect; allow provider login/consent.
  if (url.searchParams.get('prompt') === 'none')
    url.searchParams.delete('prompt');
  await store.set(
    `oauth-return:${state}`,
    JSON.stringify({ ...context, returnUrl, redirectUri }),
    'EX',
    600,
  );
  return { url: url.href, mode: 'server_return' as const };
}
export async function consumeOAuthReturnFlow(
  store: StateStore,
  provider: string,
  state: unknown,
): Promise<OAuthReturnContext | null> {
  if (typeof state !== 'string' || !/^[a-f0-9]{64}$/.test(state)) return null;
  // Atomic redemption prevents concurrent callbacks from exchanging one code twice.
  const raw = await store.getdel(`oauth-return:${state}`);
  if (!raw) return null;
  try {
    const context: OAuthReturnContext = JSON.parse(raw);
    if (
      context.provider !== provider ||
      !(OAUTH_RETURN_PROVIDERS as readonly string[]).includes(provider) ||
      typeof context.organizationId !== 'string' ||
      !context.organizationId ||
      typeof context.codeVerifier !== 'string' ||
      !context.codeVerifier ||
      typeof context.redirectUri !== 'string' ||
      (context.refresh !== undefined && typeof context.refresh !== 'string')
    )
      return null;
    const frontend = new URL(process.env.FRONTEND_URL || '');
    const expected = new URL(
      `/api/integrations/social-return/${provider}`,
      frontend.origin,
    );
    if (frontend.protocol !== 'https:' || context.redirectUri !== expected.href)
      return null;
    context.returnUrl = validateOAuthReturnUrl(context.returnUrl);
    return context;
  } catch {
    return null;
  }
}
export type OAuthReturnStatus =
  | 'connected'
  | 'selection_required'
  | 'denied'
  | 'connection_failed'
  | 'missing_scopes';
export function oauthReturnRedirect(
  context: OAuthReturnContext,
  status: OAuthReturnStatus,
  integrationId?: string,
): string {
  const target = new URL(validateOAuthReturnUrl(context.returnUrl));
  target.search = '';
  target.hash = '';
  target.searchParams.set('status', status);
  if (
    (status === 'connected' || status === 'selection_required') &&
    integrationId
  )
    target.searchParams.set('integration_id', integrationId);
  return target.href;
}

export class OAuthMissingScopesError extends Error {
  constructor() {
    super('Required provider permissions were not granted');
  }
}
