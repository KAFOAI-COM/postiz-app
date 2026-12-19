import { loadSource } from './controller-mocks';

const store = { set: jest.fn(), get: jest.fn(), del: jest.fn() };

// The manager creates every provider when it loads: empty classes are enough
const providers = new Proxy(
  {},
  { get: (_target, key) => (key === '__esModule' ? false : class {}) },
);
const { IntegrationManager } = loadSource(
  'libraries/nestjs-libraries/src/integrations/integration.manager.ts',
  new Proxy(
    {},
    {
      get: (_target, module: string) =>
        module.includes('/integrations/social/') ? providers : undefined,
    },
  ),
);
const overrides = {
  '@gitroom/nestjs-libraries/redis/redis.service': { ioRedis: store },
};
const { IntegrationsController } = loadSource(
  'apps/backend/src/api/routes/integrations.controller.ts',
  overrides,
);
const { PublicIntegrationsController } = loadSource(
  'apps/backend/src/public-api/routes/v1/public.integrations.controller.ts',
  overrides,
);
const { IntegrationService } = loadSource(
  'libraries/nestjs-libraries/src/database/prisma/integrations/integration.service.ts',
  overrides,
);

// The real check, and a provider that answers with the address under test
let provider: any;
const manager = Object.create(IntegrationManager.prototype);
manager.getAllowedSocialsIntegrations = () => ['instagram-standalone'];
manager.getMigrationTarget = () => undefined;
manager.getSocialIntegration = () => provider;

const dashboard = Object.create(IntegrationsController.prototype);
dashboard._integrationManager = manager;
const publicApi = Object.create(PublicIntegrationsController.prototype);
publicApi._integrationManager = manager;
const service = Object.create(IntegrationService.prototype);
service._integrationManager = manager;
service.loadConnectLink = async () => ({
  org: 'org',
  integration: 'instagram-standalone',
});

const org = { id: 'org' } as any;
const connectFromDashboard = () =>
  dashboard.getIntegrationUrl(
    'instagram-standalone',
    '',
    '',
    '',
    '',
    org,
    {},
    {},
  );
const answerWith = (url: string) => {
  provider = {
    identifier: 'instagram-standalone',
    name: 'Instagram\n(Standalone)',
    generateAuthUrl: jest.fn(async () => ({
      url,
      codeVerifier: 'verifier',
      state: 'state',
    })),
  };
};
const message = 'Instagram (Standalone) is not set up on this server';

beforeEach(() => jest.clearAllMocks());

describe('a channel type without app keys', () => {
  describe.each([
    'https://www.instagram.com/oauth/authorize?enable_fb_login=0&client_id=undefined&redirect_uri=x',
    'https://www.facebook.com/dialog/oauth?client_id=undefined&state=state',
    'https://www.tiktok.com/v2/auth/authorize/?client_key=undefined&scope=x',
    'https://accounts.google.com/o/oauth2/v2/auth?scope=x&client_id=&state=state',
    'https://platform.example/authorize?state=state&client_id=undefined',
  ])('%s', (url) => {
    beforeEach(() => answerWith(url));
    afterEach(() => expect(store.set).not.toHaveBeenCalled());

    it('is refused in the dashboard, without an address to go to', async () => {
      await expect(connectFromDashboard()).resolves.toEqual({
        err: true,
        msg: message,
      });
    });

    it('is refused by the public API', async () => {
      await expect(
        publicApi.getIntegrationUrl('instagram-standalone', '', org),
      ).rejects.toMatchObject({ status: 400, message });
    });

    it('is refused on a connect link', async () => {
      await expect(
        service.startConnectLink('token', 'browser'),
      ).rejects.toMatchObject({ status: 400, message });
    });
  });
});

describe('a channel type whose address does not show its keys', () => {
  it('is refused without keys, before its address is asked for', async () => {
    answerWith('undefined||state');
    provider.hasAppKeys = () => false;
    await expect(connectFromDashboard()).resolves.toEqual({
      err: true,
      msg: message,
    });
    expect(provider.generateAuthUrl).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('gets its address with keys', async () => {
    answerWith('key||state');
    provider.hasAppKeys = () => true;
    await expect(connectFromDashboard()).resolves.toEqual({
      url: 'key||state',
    });
  });
});

describe('a channel type that can be connected', () => {
  it.each([
    'https://www.instagram.com/oauth/authorize?client_id=123&redirect_uri=x',
    'https://www.tiktok.com/v2/auth/authorize/?client_key=aw1&scope=x',
    'https://platform.example/authorize?client_id=undefined-app&state=state',
    // channels that ask for a password, a wallet or the extension
    'state',
    '',
  ])('gets its address unchanged: "%s"', async (url) => {
    answerWith(url);
    await expect(connectFromDashboard()).resolves.toEqual({ url });
  });

  it('keeps the general error for anything else that fails', async () => {
    answerWith('');
    provider.generateAuthUrl.mockRejectedValue(new Error('secret detail'));
    await expect(connectFromDashboard()).resolves.toEqual({ err: true });
    await expect(
      publicApi.getIntegrationUrl('instagram-standalone', '', org),
    ).rejects.toMatchObject({
      status: 500,
      message: 'Failed to generate auth URL',
    });
  });
});
