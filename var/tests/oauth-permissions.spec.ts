import { loadController } from './controller-mocks';
const sections = { CHANNEL: 'channel' };
const actions = { Create: 'create' };
const permissionModule = {
  AuthorizationActions: actions,
  Sections: sections,
  SubscriptionException: class extends Error {},
};
class Builder {
  allowed: string[] = [];
  can = (action: string, section: string) => {
    this.allowed.push(action + ':' + section);
  };
  build = () => ({
    can: (action: string, section: string) =>
      this.allowed.includes(action + ':' + section),
  });
}
const { PermissionsService } = loadController(
  'apps/backend/src/services/auth/permissions/permissions.service.ts',
  {
    '@casl/ability': { Ability: class {}, AbilityBuilder: Builder },
    '@gitroom/backend/services/auth/permissions/permission.exception.class':
      permissionModule,
  },
);
const { PoliciesGuard } = loadController(
  'apps/backend/src/services/auth/permissions/permissions.guard.ts',
  {
    './permission.exception.class': permissionModule,
  },
);
const stripeBefore = process.env.STRIPE_PUBLISHABLE_KEY;
beforeEach(() => {
  process.env.STRIPE_PUBLISHABLE_KEY = 'test-only';
});
afterEach(() => {
  if (stripeBefore === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
  else process.env.STRIPE_PUBLISHABLE_KEY = stripeBefore;
});
it.each([
  [
    'GET',
    '/public/v1/social/tiktok',
    { refresh: 'channel', return_url: 'https://app.example/callback' },
    true,
  ],
  [
    'GET',
    '/api/public/v1/social/tiktok',
    { refresh: 'channel', return_url: 'https://app.example/callback' },
    true,
  ],
  ['GET', '/public/v1/social/tiktok', { refresh: 'creator' }, false],
  [
    'GET',
    '/integrations/social/tiktok',
    { refresh: 'creator', return_url: 'https://app.example/callback' },
    false,
  ],
  [
    'POST',
    '/public/v1/social/tiktok',
    { refresh: 'channel', return_url: 'https://app.example/callback' },
    false,
  ],
])(
  'selects database-id refresh only for the opt-in public GET (%s %s)',
  async (method, path, query, expected) => {
    const authorization = {
      check: jest.fn().mockResolvedValue({ can: () => true }),
    };
    const reflector = { get: () => [['create', 'channel']] };
    const guard = new PoliciesGuard(reflector, authorization);
    const request = {
      method,
      path,
      query,
      org: { id: 'org', createdAt: new Date(0), users: [{ role: 'ADMIN' }] },
    };
    await expect(
      guard.canActivate({
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => ({}),
      }),
    ).resolves.toBe(true);
    expect(authorization.check.mock.calls[0].slice(4)).toEqual([
      query.refresh,
      expected,
    ]);
  },
);
it.each([true, false])(
  'allows an owned reconnect at quota using the correct id type (byId=%s)',
  async (byId) => {
    const integrations = {
      getIntegrationById: jest.fn().mockResolvedValue({ id: 'channel' }),
      getIntegrationByInternalId: jest
        .fn()
        .mockResolvedValue({ id: 'channel' }),
      getIntegrationsList: jest.fn().mockResolvedValue([{}]),
    };
    const service = new PermissionsService(null, null, integrations, null);
    service.getPackageOptions = jest
      .fn()
      .mockResolvedValue({
        subscription: { totalChannels: 1 },
        options: { channel: 1 },
      });
    const ability = await service.check(
      'org',
      new Date(0),
      'ADMIN',
      [['create', 'channel']],
      byId ? 'channel' : 'creator',
      byId,
    );
    expect(ability.can('create', 'channel')).toBe(true);
    expect(
      byId
        ? integrations.getIntegrationById
        : integrations.getIntegrationByInternalId,
    ).toHaveBeenCalledWith('org', byId ? 'channel' : 'creator');
    expect(
      byId
        ? integrations.getIntegrationByInternalId
        : integrations.getIntegrationById,
    ).not.toHaveBeenCalled();
  },
);
it('does not exempt a foreign database id from the channel limit', async () => {
  const integrations = {
    getIntegrationById: jest.fn().mockResolvedValue(null),
    getIntegrationByInternalId: jest.fn(),
    getIntegrationsList: jest.fn().mockResolvedValue([{}]),
  };
  const service = new PermissionsService(null, null, integrations, null);
  service.getPackageOptions = jest
    .fn()
    .mockResolvedValue({
      subscription: { totalChannels: 1 },
      options: { channel: 1 },
    });
  const ability = await service.check(
    'org',
    new Date(0),
    'ADMIN',
    [['create', 'channel']],
    'foreign-channel',
    true,
  );
  expect(ability.can('create', 'channel')).toBe(false);
  expect(integrations.getIntegrationById).toHaveBeenCalledWith(
    'org',
    'foreign-channel',
  );
});
