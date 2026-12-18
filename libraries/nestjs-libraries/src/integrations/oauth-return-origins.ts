// Return-address allowlist for connect links (POST /public/v1/integrations/connect
// and the MCP integration.connect tool). The rule is carried over unchanged from
// the fork's earlier OAuth return flow (kafo/v2.25.3 @ 66e18f76,
// oauth-return-flow.ts validateOAuthReturnUrl):
// - POSTIZ_OAUTH_RETURN_ORIGINS is a comma-separated list of exact https origins,
//   set only in the deployment environment. Empty refuses every return address.
// - The return address must be absolute https, at most 2048 characters, with no
//   whitespace/control characters, credentials, query string or fragment, and
//   its origin (scheme, host and port) must equal one of the listed origins.
//   Suffix matches, lookalike hosts and other ports are refused.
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
