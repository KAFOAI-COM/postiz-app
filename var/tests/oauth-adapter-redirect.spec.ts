import 'reflect-metadata';
jest.mock('sharp', () => jest.fn(), { virtual: true });
jest.mock('@gitroom/helpers/utils/timer', () => ({}), { virtual: true });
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
import { loadController } from './controller-mocks';
const base = 'libraries/nestjs-libraries/src/integrations/social/';
const { TiktokProvider } = loadController(base + 'tiktok.provider.ts');
const { FacebookProvider } = loadController(base + 'facebook.provider.ts');
const { InstagramProvider } = loadController(base + 'instagram.provider.ts');
const linkedin = loadController(base + 'linkedin.provider.ts');
const { LinkedinPageProvider } = loadController(
  base + 'linkedin.page.provider.ts',
  {
    '@gitroom/nestjs-libraries/integrations/social/linkedin.provider': linkedin,
  },
);
const providers = [
  ['tiktok', TiktokProvider],
  ['facebook', FacebookProvider],
  ['instagram', InstagramProvider],
  ['linkedin', linkedin.LinkedinProvider],
  ['linkedin-page', LinkedinPageProvider],
] as const;
const originalFetch = global.fetch;
const variables = [
  'FRONTEND_URL',
  'TIKTOK_CLIENT_ID',
  'TIKTOK_CLIENT_SECRET',
  'FACEBOOK_APP_ID',
  'FACEBOOK_APP_SECRET',
  'LINKEDIN_CLIENT_ID',
  'LINKEDIN_CLIENT_SECRET',
];
const originalEnv = Object.fromEntries(
  variables.map((key) => [key, process.env[key]]),
);
beforeEach(() => {
  for (const key of variables) process.env[key] = 'test-only';
  process.env.FRONTEND_URL = 'https://postiz.example';
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('stop-after-first-request'));
});
afterEach(() => {
  global.fetch = originalFetch;
  for (const key of variables) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});
it.each(providers)(
  '%s uses the exact server-generated callback URI in token exchange',
  async (id, Provider) => {
    const redirectUri =
      'https://postiz.example/api/integrations/social-return/' + id;
    await expect(
      new Provider().authenticate({
        code: 'code',
        codeVerifier: 'verifier',
        refresh: 'channel',
        redirectUri,
      }),
    ).rejects.toThrow('stop-after-first-request');
    const [url, options] = (global.fetch as jest.Mock).mock.calls[0];
    const uri =
      id === 'facebook' || id === 'instagram'
        ? new URL(url).searchParams.get('redirect_uri')
        : new URLSearchParams(options.body).get('redirect_uri');
    expect(uri).toBe(redirectUri);
  },
);
it.each(providers)(
  '%s keeps its original dashboard callback when no override is provided',
  async (id, Provider) => {
    await expect(
      new Provider().authenticate({ code: 'code', codeVerifier: 'verifier' }),
    ).rejects.toThrow('stop-after-first-request');
    const [url, options] = (global.fetch as jest.Mock).mock.calls[0];
    const uri =
      id === 'facebook' || id === 'instagram'
        ? new URL(url).searchParams.get('redirect_uri')
        : new URLSearchParams(options.body).get('redirect_uri');
    expect(uri).toBe('https://postiz.example/integrations/social/' + id);
  },
);
