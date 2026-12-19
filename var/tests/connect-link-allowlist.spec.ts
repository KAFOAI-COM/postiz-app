import * as crypto from 'crypto';
import * as ReturnOrigins from '../../libraries/nestjs-libraries/src/integrations/oauth-return-origins';
import { loadSource, TestHttpException } from './controller-mocks';

const { validateOAuthReturnUrl } = ReturnOrigins;

// In-memory Redis: every write is recorded so refusals can prove nothing was stored
const values = new Map<string, string>();
const store = {
  set: jest.fn(async (key: string, value: string) => {
    values.set(key, value);
    return 'OK';
  }),
  get: jest.fn(async (key: string) => values.get(key) ?? null),
  del: jest.fn(async (key: string) => {
    values.delete(key);
    return 1;
  }),
};

let provider: any;
const linkable = ['facebook', 'instagram', 'linkedin-page', 'x'];
const manager = {
  getAllowedSocialsIntegrations: () => [...linkable, 'tiktok'],
  isHiddenProvider: () => false,
  getLinkableSocialsIntegrations: () => linkable,
  getSocialIntegration: () => provider,
};

// A chainable stand-in for zod, the tool's schemas are not under test
const chain: any = new Proxy(function () {}, {
  get: (_target, key) => (key === '__esModule' ? false : chain),
  apply: () => chain,
});
const checkAuth = jest.fn();

const overrides = {
  crypto,
  '@gitroom/nestjs-libraries/redis/redis.service': { ioRedis: store },
  '@gitroom/nestjs-libraries/integrations/oauth-return-origins': ReturnOrigins,
  '@mastra/core/tools': { createTool: (definition: any) => definition },
  zod: { z: chain },
  '@gitroom/nestjs-libraries/chat/auth.context': { checkAuth },
};

const { IntegrationService } = loadSource(
  'libraries/nestjs-libraries/src/database/prisma/integrations/integration.service.ts',
  overrides,
);
const { PublicIntegrationsController } = loadSource(
  'apps/backend/src/public-api/routes/v1/public.integrations.controller.ts',
  overrides,
);
const { IntegrationConnectTool } = loadSource(
  'libraries/nestjs-libraries/src/chat/tools/integration.connect.tool.ts',
  overrides,
);

// The real methods, without Nest's constructor injection
const service = Object.create(IntegrationService.prototype);
service._integrationManager = manager;
const controller = Object.create(PublicIntegrationsController.prototype);
controller._integrationService = service;
const tool = Object.create(IntegrationConnectTool.prototype);
tool._integrationService = service;
tool._integrationManager = manager;

const ORIGINS = 'https://business.example,https://second.example';
const before = {
  origins: process.env.POSTIZ_OAUTH_RETURN_ORIGINS,
  frontend: process.env.FRONTEND_URL,
};

beforeEach(() => {
  values.clear();
  jest.clearAllMocks();
  process.env.POSTIZ_OAUTH_RETURN_ORIGINS = ORIGINS;
  process.env.FRONTEND_URL = 'https://postiz.example';
  provider = {
    identifier: 'facebook',
    name: 'Facebook',
    generateAuthUrl: jest.fn().mockResolvedValue({
      codeVerifier: 'pkce-verifier',
      state: 'state-1',
      url: 'https://provider.example/oauth?state=state-1',
    }),
  };
});

afterAll(() => {
  for (const [key, value] of [
    ['POSTIZ_OAUTH_RETURN_ORIGINS', before.origins],
    ['FRONTEND_URL', before.frontend],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const REFUSED: Array<[string, unknown]> = [
  ['another host', 'https://evil.example/finish/n1'],
  ['an allowed host as a prefix', 'https://business.example.evil.example/finish'],
  ['a lookalike host', 'https://evilbusiness.example/finish'],
  ['a subdomain of an allowed host', 'https://sub.business.example/finish'],
  ['another port', 'https://business.example:8443/finish'],
  ['http', 'http://business.example/finish'],
  ['credentials', 'https://user:pass@business.example/finish'],
  ['a username', 'https://user@business.example/finish'],
  ['a query string', 'https://business.example/finish?next=https://evil.example'],
  ['a fragment', 'https://business.example/finish#evil'],
  ['whitespace', 'https://business.example/fin ish'],
  ['a control character', 'https://business.example/finish\n'],
  ['a relative URL', '/finish'],
  ['a protocol-relative URL', '//business.example/finish'],
  ['a javascript: URL', 'javascript:alert(1)'],
  ['a data: URL', 'data:text/html,hi'],
  ['more than 2048 characters', `https://business.example/${'a'.repeat(2048)}`],
  ['a number', 42],
  ['an object', { href: 'https://business.example/finish' }],
];

describe('validateOAuthReturnUrl (exact prior origin policy)', () => {
  it.each([
    ['https://business.example/channels/finish/n1', 'https://business.example/channels/finish/n1'],
    ['https://second.example/', 'https://second.example/'],
    ['https://second.example', 'https://second.example/'],
    ['https://BUSINESS.example/finish', 'https://business.example/finish'],
    ['https://business.example:443/finish', 'https://business.example/finish'],
  ])('accepts %s on an allowed origin', (input, normalized) => {
    expect(validateOAuthReturnUrl(input)).toBe(normalized);
  });

  // Unparseable input throws the URL parser's TypeError, the rest invalid_return_url
  it.each(REFUSED)('refuses %s', (_label, input) => {
    expect(() => validateOAuthReturnUrl(input)).toThrow();
  });

  it('refuses every address when the allowlist is empty or unset', () => {
    process.env.POSTIZ_OAUTH_RETURN_ORIGINS = '';
    expect(() => validateOAuthReturnUrl('https://business.example/finish')).toThrow();
    delete process.env.POSTIZ_OAUTH_RETURN_ORIGINS;
    expect(() => validateOAuthReturnUrl('https://business.example/finish')).toThrow();
  });

  it('accepts trimmed entries and an origin written with a trailing slash', () => {
    process.env.POSTIZ_OAUTH_RETURN_ORIGINS =
      ' https://second.example , https://business.example/ ';
    expect(validateOAuthReturnUrl('https://business.example/finish')).toBe(
      'https://business.example/finish',
    );
    expect(validateOAuthReturnUrl('https://second.example/finish')).toBe(
      'https://second.example/finish',
    );
  });

  it.each([
    ['an http entry', 'http://business.example'],
    ['an entry with a path', 'https://business.example/finish'],
    ['an entry without a scheme', 'business.example'],
    ['a wildcard entry', 'https://*.example'],
    ['an entry with another port', 'https://business.example:8443'],
  ])('ignores %s in the allowlist', (_label, entry) => {
    process.env.POSTIZ_OAUTH_RETURN_ORIGINS = entry;
    expect(() => validateOAuthReturnUrl('https://business.example/finish')).toThrow(
      'invalid_return_url',
    );
  });
});

describe('IntegrationService.createConnectLink', () => {
  it('stores an allowed redirect, normalized, with its host for the page', async () => {
    const result = await service.createConnectLink(
      'org-1',
      'facebook',
      'https://BUSINESS.example/channels/finish/n1',
    );

    expect(result.url).toMatch(
      /^https:\/\/postiz\.example\/integrations\/connect\/[a-f0-9]{64}$/,
    );
    const token = result.url.split('/').pop();
    expect(JSON.parse(values.get(`connectLink:${token}`)!)).toEqual({
      org: 'org-1',
      integration: 'facebook',
      redirectUrl: 'https://business.example/channels/finish/n1',
      allowMultiple: false,
      redirectTo: 'business.example',
    });
  });

  it.each(REFUSED.filter(([, input]) => typeof input === 'string'))(
    'refuses %s with a 400 and stores nothing',
    async (_label, input) => {
      await expect(
        service.createConnectLink('org-1', 'facebook', input),
      ).rejects.toMatchObject({
        message: 'Return URL is not allowed',
        status: 400,
      });
      expect(store.set).not.toHaveBeenCalled();
      expect(values.size).toBe(0);
    },
  );

  it('refuses a redirect when the allowlist is empty, but links without one still work', async () => {
    process.env.POSTIZ_OAUTH_RETURN_ORIGINS = '';
    await expect(
      service.createConnectLink('org-1', 'facebook', 'https://business.example/finish'),
    ).rejects.toBeInstanceOf(TestHttpException);
    expect(store.set).not.toHaveBeenCalled();

    const { url } = await service.createConnectLink('org-1', 'facebook');
    const stored = JSON.parse(values.get(`connectLink:${url.split('/').pop()}`)!);
    expect(stored).toEqual({ org: 'org-1', integration: 'facebook', allowMultiple: false });
  });

  it('keeps allowMultiple (multi-channel sign-in) for allowed redirects', async () => {
    const { url } = await service.createConnectLink(
      'org-1',
      'facebook',
      'https://second.example/finish/n2',
      true,
    );
    const stored = JSON.parse(values.get(`connectLink:${url.split('/').pop()}`)!);
    expect(stored.allowMultiple).toBe(true);
    expect(stored.redirectUrl).toBe('https://second.example/finish/n2');
  });

  it('still refuses a provider that is not allowed before looking at the redirect', async () => {
    await expect(
      service.createConnectLink('org-1', 'mastodon', 'https://evil.example/x'),
    ).rejects.toMatchObject({ message: 'Integration not allowed', status: 400 });
    await expect(
      service.createConnectLink('org-1', 'tiktok', 'https://business.example/x'),
    ).rejects.toMatchObject({
      message: 'This integration cannot be connected with a link',
    });
    expect(store.set).not.toHaveBeenCalled();
  });
});

describe('IntegrationService.startConnectLink', () => {
  const seed = (token: string, link: Record<string, unknown>) =>
    values.set(`connectLink:${token}`, JSON.stringify(link));

  it('arms the allowed redirect and keeps one page per sign-in by default', async () => {
    const { url } = await service.createConnectLink(
      'org-1',
      'facebook',
      'https://business.example/finish/n1',
    );
    const token = url.split('/').pop();

    await expect(service.startConnectLink(token, 'browser-1')).resolves.toEqual({
      url: 'https://provider.example/oauth?state=state-1',
    });
    expect(values.get('organization:state-1')).toBe('org-1');
    expect(values.get('login:state-1')).toBe('pkce-verifier');
    expect(values.get('provider:state-1')).toBe('facebook');
    // the browser that pressed continue, so it isn't asked to confirm again
    expect(values.get('browser:state-1')).toBe('browser-1');
    expect(values.get('redirect:state-1')).toBe('https://business.example/finish/n1');
    expect(values.get('singlePage:state-1')).toBe('1');
  });

  it('lets one sign-in add several pages when the link allows it', async () => {
    seed('multi', {
      org: 'org-1',
      integration: 'facebook',
      redirectUrl: 'https://business.example/finish/n1',
      allowMultiple: true,
      redirectTo: 'business.example',
    });
    await service.startConnectLink('multi', 'browser-1');
    expect(values.has('singlePage:state-1')).toBe(false);
    expect(values.get('redirect:state-1')).toBe('https://business.example/finish/n1');
  });

  it('refuses a link whose origin was removed from the allowlist since it was made', async () => {
    const { url } = await service.createConnectLink(
      'org-1',
      'facebook',
      'https://business.example/finish/n1',
    );
    const token = url.split('/').pop();
    process.env.POSTIZ_OAUTH_RETURN_ORIGINS = 'https://second.example';
    store.set.mockClear();

    await expect(service.startConnectLink(token, 'browser-1')).rejects.toMatchObject({
      message: 'Return URL is not allowed',
      status: 400,
    });
    expect(provider.generateAuthUrl).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('refuses a link stored before this check with a non-allowed redirect', async () => {
    seed('legacy', {
      org: 'org-1',
      integration: 'facebook',
      redirectUrl: 'https://evil.example/collect',
      allowMultiple: false,
      redirectTo: 'evil.example',
    });
    await expect(service.startConnectLink('legacy', 'browser-1')).rejects.toMatchObject({
      status: 400,
    });
    expect(provider.generateAuthUrl).not.toHaveBeenCalled();
    expect(values.has('redirect:state-1')).toBe(false);
  });

  it('starts a link without a redirect as before', async () => {
    seed('plain', { org: 'org-1', integration: 'facebook', allowMultiple: false });
    await service.startConnectLink('plain', 'browser-1');
    expect(values.has('redirect:state-1')).toBe(false);
    expect(values.get('organization:state-1')).toBe('org-1');
  });
});

describe('POST /public/v1/integrations/connect', () => {
  it('answers a refused redirect with 400 and the route { msg } shape', async () => {
    await expect(
      controller.createConnectLink(
        { id: 'org-1' },
        { integration: 'facebook', redirectUrl: 'https://evil.example/finish' },
      ),
    ).rejects.toMatchObject({
      response: { msg: 'Return URL is not allowed' },
      status: 400,
    });
    expect(store.set).not.toHaveBeenCalled();
  });

  it('returns the connect page URL for an allowed redirect with allowMultiple', async () => {
    const result = await controller.createConnectLink(
      { id: 'org-1' },
      {
        integration: 'instagram',
        redirectUrl: 'https://second.example/finish/n3',
        allowMultiple: true,
      },
    );
    const stored = JSON.parse(values.get(`connectLink:${result.url.split('/').pop()}`)!);
    expect(stored).toMatchObject({
      org: 'org-1',
      integration: 'instagram',
      redirectUrl: 'https://second.example/finish/n3',
      allowMultiple: true,
    });
  });
});

describe('MCP integrationConnectTool', () => {
  const context = {
    requestContext: { get: () => JSON.stringify({ id: 'org-1' }) },
  };

  it('reports a refused redirect as output.errors and stores nothing', async () => {
    const definition = tool.run();
    await expect(
      definition.execute(
        { platform: 'facebook', redirectUrl: 'https://evil.example/finish' },
        context,
      ),
    ).resolves.toEqual({ output: { errors: 'Return URL is not allowed' } });
    expect(checkAuth).toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('creates the link for an allowed redirect', async () => {
    const definition = tool.run();
    const result = await definition.execute(
      { platform: 'facebook', redirectUrl: 'https://business.example/finish/n4' },
      context,
    );
    expect(result.output.url).toMatch(/\/integrations\/connect\/[a-f0-9]{64}$/);
  });
});
