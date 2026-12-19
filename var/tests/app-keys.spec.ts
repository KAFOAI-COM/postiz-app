jest.mock('sharp', () => jest.fn(), { virtual: true });
jest.mock(
  '@gitroom/nestjs-libraries/temporal/temporal.heartbeat',
  () => ({ setHeartbeatDetails: jest.fn() }),
  { virtual: true },
);
jest.mock('@gitroom/helpers/utils/timer', () => ({}), { virtual: true });
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({}),
  { virtual: true },
);

import { loadController } from './controller-mocks';

// The channel types whose sign-in address doesn't show a missing key
describe.each([
  [
    'x',
    'XProvider',
    [
      { X_API_KEY: 'a', X_API_SECRET: 'b' },
      { X_OAUTH_VERSION: '2', X_CLIENT_ID: 'a' },
    ],
  ],
  [
    'farcaster',
    'FarcasterProvider',
    [
      {
        NEYNAR_CLIENT_ID: 'a',
        NEYNAR_SECRET_KEY: 'b',
        NEYNAR_APP_FID: '1',
        NEYNAR_APP_MNEMONIC: 'c',
      },
    ],
  ],
  ['telegram', 'TelegramProvider', [{ TELEGRAM_TOKEN: 'a' }]],
] as [string, string, Record<string, string>[]][])('%s', (file, name, keys) => {
  const Provider = loadController(
    `libraries/nestjs-libraries/src/integrations/social/${file}.provider.ts`,
    {
      'node-telegram-bot-api': class {},
      '@neynar/nodejs-sdk': { NeynarAPIClient: class {} },
    },
  )[name];
  const hasAppKeys = () => Provider.prototype.hasAppKeys();
  const before = process.env;
  beforeEach(() => {
    process.env = { NODE_ENV: before.NODE_ENV };
  });
  afterAll(() => {
    process.env = before;
  });

  it('has no keys', () => expect(hasAppKeys()).toBe(false));
  it.each(keys)('has %j', (env) => {
    Object.assign(process.env, env);
    expect(hasAppKeys()).toBe(true);
    for (const key of Object.keys(env).filter((p) => p !== 'X_OAUTH_VERSION')) {
      process.env = { NODE_ENV: before.NODE_ENV, ...env };
      delete process.env[key];
      expect(hasAppKeys()).toBe(false);
    }
  });
});
