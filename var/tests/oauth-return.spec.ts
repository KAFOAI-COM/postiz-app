import * as OAuthReturnFlow from '../../libraries/nestjs-libraries/src/integrations/oauth-return-flow';
import { NotEnoughScopes } from '../../libraries/nestjs-libraries/src/integrations/social.abstract';
import 'reflect-metadata';
jest.mock('sharp', () => jest.fn(), { virtual: true });
jest.mock('@gitroom/helpers/utils/timer', () => ({ timer: jest.fn() }), {
  virtual: true,
});
jest.mock(
  '@gitroom/nestjs-libraries/temporal/temporal.heartbeat',
  () => ({ setHeartbeatDetails: jest.fn() }),
  { virtual: true },
);
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({}),
  { virtual: true },
);
import {
  validateOAuthReturnUrl,
  createOAuthReturnFlow,
  consumeOAuthReturnFlow,
} from '../../libraries/nestjs-libraries/src/integrations/oauth-return-flow';
import { loadController } from './controller-mocks';

const values = new Map<string, string>();
const expires = new Map<string, number>();
const store = {
  set: jest.fn(
    async (key: string, value: string, mode: string, ttl: number) => {
      values.set(key, value);
      expires.set(key, Date.now() + ttl * 1000);
      return 'OK';
    },
  ),
  get: jest.fn(async (key: string) =>
    (expires.get(key) || 0) > Date.now() ? values.get(key) || null : null,
  ),
  getdel: jest.fn(async (key: string) => {
    const value =
      (expires.get(key) || 0) > Date.now() ? values.get(key) || null : null;
    values.delete(key);
    expires.delete(key);
    return value;
  }),
  del: jest.fn(async (key: string) => {
    values.delete(key);
    expires.delete(key);
    return 1;
  }),
};
let provider: any;
const manager = {
  getAllowedSocialsIntegrations: () => [
    'tiktok',
    'facebook',
    'instagram',
    'linkedin',
    'linkedin-page',
    'threads',
  ],
  getMigrationTarget: () => undefined,
  getSocialIntegration: () => provider,
};
const overrides = {
  '@gitroom/nestjs-libraries/integrations/oauth-return-flow': OAuthReturnFlow,
  '@gitroom/nestjs-libraries/integrations/integration.missing.scopes': {
    NotEnoughScopesFilter: class {},
  },
  '@gitroom/nestjs-libraries/redis/redis.service': { ioRedis: store },
  '@gitroom/nestjs-libraries/integrations/integration.manager': {
    socialIntegrationList: [],
    IntegrationManager: class {},
  },
};
const { PublicIntegrationsController } = loadController(
  'apps/backend/src/public-api/routes/v1/public.integrations.controller.ts',
  overrides,
);
const { NoAuthIntegrationsController } = loadController(
  'apps/backend/src/api/routes/no.auth.integrations.controller.ts',
  overrides,
);
const beforeOrigins = process.env.POSTIZ_OAUTH_RETURN_ORIGINS;
const beforeFrontend = process.env.FRONTEND_URL;
beforeEach(() => {
  values.clear();
  expires.clear();
  jest.clearAllMocks();
  process.env.POSTIZ_OAUTH_RETURN_ORIGINS =
    'https://business.example,https://second.example';
  process.env.FRONTEND_URL = 'https://postiz.example';
  provider = {
    identifier: 'tiktok',
    isBetweenSteps: false,
    generateAuthUrl: jest.fn().mockResolvedValue({
      codeVerifier: 'pkce-verifier',
      state: 'legacy-state',
      url: 'https://provider.example/oauth?state=legacy-state&redirect_uri=https%3A%2F%2Fpostiz.example%2Fintegrations%2Fsocial%2Ftiktok',
    }),
    authenticate: jest.fn().mockResolvedValue({
      id: 'creator',
      name: 'Creator',
      picture: '',
      username: 'creator',
      accessToken: 'SECRET-ACCESS',
      refreshToken: 'SECRET-REFRESH',
      expiresIn: 3600,
    }),
    pages: jest.fn().mockResolvedValue([]),
    companies: jest.fn().mockResolvedValue([]),
  };
});
afterEach(() => {
  if (beforeOrigins === undefined)
    delete process.env.POSTIZ_OAUTH_RETURN_ORIGINS;
  else process.env.POSTIZ_OAUTH_RETURN_ORIGINS = beforeOrigins;
  if (beforeFrontend === undefined) delete process.env.FRONTEND_URL;
  else process.env.FRONTEND_URL = beforeFrontend;
  jest.restoreAllMocks();
});
function fixture() {
  const integration = {
    id: 'channel-test',
    internalId: 'creator',
    inBetweenSteps: provider.isBetweenSteps,
    providerIdentifier: provider.identifier,
    token: 'SECRET-ACCESS',
  };
  const integrations = {
    getIntegrationById: jest.fn(async (org: string) =>
      org === 'org-one' ? integration : null,
    ),
    migrateIntegrationOnConnect: jest.fn().mockResolvedValue(undefined),
    migrateIntegration: jest.fn().mockResolvedValue(undefined),
    createOrUpdateIntegration: jest.fn().mockResolvedValue({
      ...integration,
      token: 'SECRET-ACCESS',
      refreshToken: 'SECRET-REFRESH',
    }),
    saveProviderPage: jest.fn().mockResolvedValue({ success: true }),
  };
  const refresh = {
    startRefreshWorkflow: jest.fn().mockResolvedValue(undefined),
  };
  const organizations = {
    getOrgById: jest.fn(async (id: string) => ({ id, isTrailing: false })),
  };
  const api = new PublicIntegrationsController(
    integrations,
    null,
    null,
    null,
    manager,
    refresh,
  );
  const callback = new NoAuthIntegrationsController(
    manager,
    integrations,
    refresh,
    organizations,
  );
  return { api, callback, integrations, refresh };
}
function response() {
  const out: any = { headers: {} };
  out.setHeader = jest.fn((key, value) => {
    out.headers[key] = value;
  });
  out.status = jest.fn((code) => {
    out.code = code;
    return out;
  });
  out.json = jest.fn((value) => {
    out.body = value;
    return out;
  });
  out.redirect = jest.fn((code, location) => {
    out.code = code;
    out.location = location;
    return out;
  });
  return out;
}
async function start(
  f: ReturnType<typeof fixture>,
  returnUrl = 'https://business.example/channels/finish/opaque-local-nonce',
) {
  const auth = await f.api.getIntegrationUrl(
    provider.identifier,
    undefined,
    { id: 'org-one' },
    returnUrl,
  );
  return { auth, state: new URL(auth.url).searchParams.get('state')! };
}

it.each([
  'https://business.example.evil/callback',
  'https://business.example@evil.example/callback',
  'https://user:password@business.example/callback',
  'http://business.example/callback',
  '//business.example/callback',
  'javascript:alert(1)',
  'https://business.example/callback?token=secret',
  'https://business.example/callback#secret',
  'https://business.example:444/callback',
  '',
])(
  'rejects disallowed or secret-bearing return targets: %s',
  async (target) => {
    const f = fixture();
    await expect(start(f, target)).rejects.toMatchObject({
      status: 400,
      response: { code: 'invalid_return_url' },
    });
    expect(store.set).not.toHaveBeenCalled();
    expect(provider.generateAuthUrl).not.toHaveBeenCalled();
  },
);
it('disables optional return flows when the allowlist is empty', () => {
  process.env.POSTIZ_OAUTH_RETURN_ORIGINS = '';
  expect(() =>
    validateOAuthReturnUrl('https://business.example/callback'),
  ).toThrow();
});
it('creates a high-entropy org/provider/PKCE-bound state with a 10-minute TTL and no dashboard state keys', async () => {
  const f = fixture();
  const { auth, state } = await start(f);
  expect(state).toMatch(/^[a-f0-9]{64}$/);
  expect(auth.mode).toBe('server_return');
  expect(new URL(auth.url).searchParams.get('redirect_uri')).toBe(
    'https://postiz.example/api/integrations/social-return/tiktok',
  );
  expect([...values.keys()]).toEqual(['oauth-return:' + state]);
  expect(JSON.parse(values.get('oauth-return:' + state)!)).toMatchObject({
    organizationId: 'org-one',
    provider: 'tiktok',
    codeVerifier: 'pkce-verifier',
  });
  expect(store.set.mock.calls[0].slice(2)).toEqual(['EX', 600]);
});
it('exchanges on the server and redirects with only status/integration_id, no tokens or dashboard JS', async () => {
  const f = fixture();
  const { state } = await start(f);
  const res = response();
  await f.callback.returnSocialMedia(
    'tiktok',
    state,
    'oauth-code',
    undefined,
    res,
  );
  expect(provider.authenticate).toHaveBeenCalledWith(
    {
      code: 'oauth-code',
      codeVerifier: 'pkce-verifier',
      refresh: undefined,
      redirectUri:
        'https://postiz.example/api/integrations/social-return/tiktok',
    },
    undefined,
  );
  expect(f.integrations.createOrUpdateIntegration.mock.calls[0][2]).toBe(
    'org-one',
  );
  expect(res.code).toBe(303);
  const target = new URL(res.location);
  expect(target.origin).toBe('https://business.example');
  expect([...target.searchParams.keys()]).toEqual(['status', 'integration_id']);
  expect(target.searchParams.get('status')).toBe('connected');
  expect(target.searchParams.get('integration_id')).toBe('channel-test');
  expect(JSON.stringify(res.location)).not.toMatch(
    /SECRET|oauth-code|pkce-verifier/,
  );
  expect(res.headers).toEqual({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
});
it('atomically accepts only one of concurrent callbacks', async () => {
  const f = fixture();
  const { state } = await start(f);
  const a = response(),
    b = response();
  await Promise.all([
    f.callback.returnSocialMedia('tiktok', state, 'code', undefined, a),
    f.callback.returnSocialMedia('tiktok', state, 'code', undefined, b),
  ]);
  expect([a.code, b.code].sort()).toEqual([303, 400]);
  expect(provider.authenticate).toHaveBeenCalledTimes(1);
});
it('does not redirect a replay to an untrusted target', async () => {
  const f = fixture();
  const { state } = await start(f);
  await f.callback.returnSocialMedia(
    'tiktok',
    state,
    'code',
    undefined,
    response(),
  );
  const res = response();
  await f.callback.returnSocialMedia('tiktok', state, 'code', undefined, res);
  expect(res.body).toEqual({ status: 'invalid_state' });
  expect(res.redirect).not.toHaveBeenCalled();
});
it.each(['missing', 'wrong-provider', 'expired', 'revoked-origin'])(
  'rejects %s state without exchange or redirect',
  async (kind) => {
    const f = fixture();
    const { state } = await start(f);
    if (kind === 'expired') expires.set('oauth-return:' + state, 0);
    if (kind === 'revoked-origin') process.env.POSTIZ_OAUTH_RETURN_ORIGINS = '';
    const res = response();
    await f.callback.returnSocialMedia(
      kind === 'wrong-provider' ? 'facebook' : 'tiktok',
      kind === 'missing' ? 'unknown' : state,
      'code',
      undefined,
      res,
    );
    expect(res.code).toBe(400);
    expect(res.body).toEqual({ status: 'invalid_state' });
    expect(provider.authenticate).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  },
);
it('maps provider denial to a fixed status and consumes state', async () => {
  const f = fixture();
  const { state } = await start(f);
  const res = response();
  await f.callback.returnSocialMedia(
    'tiktok',
    state,
    undefined,
    'RAW-PRIVATE-ERROR',
    res,
  );
  expect(new URL(res.location).search).toBe('?status=denied');
  expect(provider.authenticate).not.toHaveBeenCalled();
  expect(values.has('oauth-return:' + state)).toBe(false);
  expect(res.location).not.toContain('RAW');
});
it('maps exchange failures to a status only and does not log the provider error', async () => {
  const f = fixture();
  const { state } = await start(f);
  const res = response();
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  provider.authenticate.mockRejectedValue(new Error('SECRET-ACCESS'));
  await f.callback.returnSocialMedia('tiktok', state, 'code', undefined, res);
  expect(new URL(res.location).search).toBe('?status=connection_failed');
  expect(log).not.toHaveBeenCalled();
});
it('keeps the legacy public connect flow unchanged when return_url is omitted', async () => {
  const f = fixture();
  const auth = await f.api.getIntegrationUrl('tiktok', undefined, {
    id: 'org-one',
  });
  expect(auth.url).toContain('state=legacy-state');
  expect(values.get('organization:legacy-state')).toBe('org-one');
  expect(values.get('login:legacy-state')).toBe('pkce-verifier');
  await f.callback.connectSocialMedia('tiktok', {
    state: 'legacy-state',
    code: 'code',
    timezone: '0',
  });
  expect(provider.authenticate.mock.calls[0][0]).not.toHaveProperty(
    'redirectUri',
  );
});
it('rejects a refresh integration outside the authenticated organization before starting OAuth', async () => {
  const f = fixture();
  await expect(
    f.api.getIntegrationUrl(
      'tiktok',
      'foreign-channel',
      { id: 'other-org' },
      'https://business.example/callback',
    ),
  ).rejects.toMatchObject({ status: 404 });
  expect(provider.generateAuthUrl).not.toHaveBeenCalled();
});
it('reports Page-selection required without fetching or returning raw Page tokens in callback', async () => {
  provider.identifier = 'facebook';
  provider.isBetweenSteps = true;
  const f = fixture();
  const { state } = await start(f);
  const res = response();
  await f.callback.returnSocialMedia('facebook', state, 'code', undefined, res);
  expect(new URL(res.location).searchParams.get('status')).toBe(
    'selection_required',
  );
  expect(provider.pages).not.toHaveBeenCalled();
  expect(res.location).not.toContain('SECRET');
});
it('returns only sanitized Page labels and enforces a fresh server-listed selection', async () => {
  provider.identifier = 'facebook';
  provider.isBetweenSteps = true;
  provider.pages.mockResolvedValue([
    { id: 'allowed', name: 'Allowed', access_token: 'SECRET-PAGE' },
    { id: 'no-role', name: 'No role' },
  ]);
  const f = fixture();
  expect(
    await f.api.socialReturnOptions({ id: 'org-one' }, 'channel-test'),
  ).toEqual({ options: [{ id: 'allowed', name: 'Allowed' }] });
  await expect(
    f.api.socialReturnSelect({ id: 'org-one' }, 'channel-test', {
      selection_id: 'foreign',
      page: 'allowed',
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect(f.integrations.saveProviderPage).not.toHaveBeenCalled();
  expect(
    await f.api.socialReturnSelect({ id: 'org-one' }, 'channel-test', {
      selection_id: 'allowed',
      access_token: 'ATTACKER',
    }),
  ).toEqual({ status: 'connected', integration_id: 'channel-test' });
  expect(f.integrations.saveProviderPage).toHaveBeenCalledWith(
    'org-one',
    'channel-test',
    { page: 'allowed' },
  );
});
it('uses the server-listed Instagram Page/account pair, not supplied ids', async () => {
  provider.identifier = 'instagram';
  provider.isBetweenSteps = true;
  provider.pages.mockResolvedValue([
    { id: 'ig-id', pageId: 'fb-page', name: 'IG', access_token: 'SECRET' },
  ]);
  const f = fixture();
  await f.api.socialReturnSelect({ id: 'org-one' }, 'channel-test', {
    selection_id: 'ig-id',
    pageId: 'attacker-page',
  });
  expect(f.integrations.saveProviderPage).toHaveBeenCalledWith(
    'org-one',
    'channel-test',
    { id: 'ig-id', pageId: 'fb-page' },
  );
});
it('keeps option/selection calls organization-scoped', async () => {
  provider.identifier = 'linkedin-page';
  provider.isBetweenSteps = true;
  const f = fixture();
  await expect(
    f.api.socialReturnOptions({ id: 'other-org' }, 'channel-test'),
  ).rejects.toMatchObject({ status: 404 });
  expect(provider.companies).not.toHaveBeenCalled();
});

it('rejects optional server return for providers without adapter support', async () => {
  provider.identifier = 'threads';
  const f = fixture();
  await expect(start(f)).rejects.toMatchObject({
    status: 400,
    response: { code: 'unsupported_return_provider' },
  });
  expect(provider.generateAuthUrl).not.toHaveBeenCalled();
});
it('returns a fixed local failure if the state store is unavailable', async () => {
  const f = fixture();
  const { state } = await start(f);
  const res = response();
  store.getdel.mockRejectedValueOnce(new Error('SECRET-REDIS-ERROR'));
  await f.callback.returnSocialMedia('tiktok', state, 'code', undefined, res);
  expect(res.code).toBe(503);
  expect(res.body).toEqual({ status: 'connection_failed' });
  expect(res.redirect).not.toHaveBeenCalled();
  expect(provider.authenticate).not.toHaveBeenCalled();
});
it('returns only connection_failed for a missing code and consumes the flow', async () => {
  const f = fixture();
  const { state } = await start(f);
  const res = response();
  await f.callback.returnSocialMedia('tiktok', state, '', undefined, res);
  expect(new URL(res.location).search).toBe('?status=connection_failed');
  expect(provider.authenticate).not.toHaveBeenCalled();
  expect(values.size).toBe(0);
});

it('maps an owned Postiz refresh id to the stored platform id instead of mixing identifier types', async () => {
  const f = fixture();
  const auth = await f.api.getIntegrationUrl(
    'tiktok',
    'channel-test',
    { id: 'org-one' },
    'https://business.example/callback',
  );
  const state = new URL(auth.url).searchParams.get('state');
  expect(JSON.parse(values.get('oauth-return:' + state)!)).toMatchObject({
    refresh: 'creator',
  });
  await f.callback.returnSocialMedia(
    'tiktok',
    state,
    'code',
    undefined,
    response(),
  );
  expect(provider.authenticate.mock.calls[0][0]).toMatchObject({
    refresh: 'creator',
  });
  expect(f.integrations.createOrUpdateIntegration.mock.calls[0][13]).toBe(
    'creator',
  );
});

it.each(['organizationId', 'codeVerifier', 'redirectUri'])(
  'rejects malformed or tampered stored %s without an exchange',
  async (field) => {
    const f = fixture();
    const { state } = await start(f);
    const key = 'oauth-return:' + state;
    const context = JSON.parse(values.get(key)!);
    context[field] =
      field === 'redirectUri' ? 'https://other.example/callback' : {};
    values.set(key, JSON.stringify(context));
    const res = response();
    await f.callback.returnSocialMedia('tiktok', state, 'code', undefined, res);
    expect(res.body).toEqual({ status: 'invalid_state' });
    expect(provider.authenticate).not.toHaveBeenCalled();
  },
);

it('does not let the dashboard POST consume or downgrade a server-return state', async () => {
  const f = fixture();
  const { state } = await start(f);
  await expect(
    f.callback.connectSocialMedia('tiktok', {
      state,
      code: 'code',
      timezone: '0',
      context: { organizationId: 'other-org' },
    }),
  ).rejects.toMatchObject({ status: 400 });
  expect(provider.authenticate).not.toHaveBeenCalled();
  expect(values.has('oauth-return:' + state)).toBe(true);
  const res = response();
  await f.callback.returnSocialMedia('tiktok', state, 'code', undefined, res);
  expect(new URL(res.location).searchParams.get('status')).toBe('connected');
});

it('allows provider login for an explicit server connect while leaving legacy prompt behavior unchanged', async () => {
  const generated = await provider.generateAuthUrl();
  generated.url += '&prompt=none';
  provider.generateAuthUrl.mockResolvedValue(generated);
  const f = fixture();
  const { auth } = await start(f);
  expect(auth.mode).toBe('server_return');
  expect(new URL(auth.url).searchParams.has('prompt')).toBe(false);
  const legacy = await f.api.getIntegrationUrl('tiktok', undefined, {
    id: 'org-one',
  });
  expect(legacy.mode).toBeUndefined();
  expect(new URL(legacy.url).searchParams.get('prompt')).toBe('none');
});

it('returns a fixed missing_scopes status without the provider message', async () => {
  const f = fixture();
  const { state } = await start(f);
  const res = response();
  provider.authenticate.mockRejectedValue(
    new NotEnoughScopes('SECRET-provider-details'),
  );
  await f.callback.returnSocialMedia('tiktok', state, 'code', undefined, res);
  expect(new URL(res.location).search).toBe('?status=missing_scopes');
  expect(res.location).not.toContain('SECRET');
  expect(f.integrations.createOrUpdateIntegration).not.toHaveBeenCalled();
});
it('fails before issuing a consent URL if atomic state support is unavailable', async () => {
  const f = fixture();
  const original = store.getdel;
  try {
    store.getdel = undefined as any;
    await expect(start(f)).rejects.toMatchObject({ status: 500 });
    expect(store.set).not.toHaveBeenCalled();
  } finally {
    store.getdel = original;
  }
});
