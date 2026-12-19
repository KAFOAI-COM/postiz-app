import 'reflect-metadata';

// Keep these provider tests independent of Google, Temporal workers and every
// unrelated social-platform SDK in the application.
const mockGoogle = {
  channels: jest.fn(),
  tokenInfo: jest.fn(),
  generateAuthUrl: jest.fn(() => 'https://example.com/sign-in'),
  renew: jest.fn(),
  userinfo: jest.fn(),
};
let mockLogin = '';
jest.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: class {
        setCredentials(tokens: { access_token: string }) {
          mockLogin = tokens.access_token;
        }
        getToken = async () => ({
          tokens: {
            access_token: 'token-a',
            refresh_token: 'refresh-a',
            expiry_date: Date.now() + 3600_000,
          },
        });
        getTokenInfo = (token: string) => mockGoogle.tokenInfo(token);
        generateAuthUrl = mockGoogle.generateAuthUrl;
        refreshAccessToken = () => mockGoogle.renew();
      },
    },
    youtube: () => ({ channels: { list: mockGoogle.channels } }),
    oauth2: () => ({
      userinfo: { get: () => mockGoogle.userinfo() },
    }),
  },
}));
jest.mock('sharp', () => jest.fn(), { virtual: true });
jest.mock('dayjs', () => Object.assign(jest.fn(), { extend: jest.fn() }), {
  virtual: true,
});
jest.mock(
  '@gitroom/nestjs-libraries/temporal/temporal.heartbeat',
  () => ({ setHeartbeatDetails: jest.fn() }),
  { virtual: true },
);
jest.mock(
  '@gitroom/nestjs-libraries/services/make.secure.id',
  () => ({ makeSecureId: () => 'state' }),
  { virtual: true },
);
jest.mock(
  '@gitroom/nestjs-libraries/dtos/posts/providers-settings/youtube.settings.dto',
  () => ({ YoutubeSettingsDto: class {} }),
  { virtual: true },
);
jest.mock(
  '@gitroom/helpers/utils/timer',
  () => ({ timer: async () => undefined }),
  { virtual: true },
);
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({}),
  { virtual: true },
);

import { YoutubeProvider } from '../../libraries/nestjs-libraries/src/integrations/social/youtube.provider';
import { NotEnoughScopes } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { loadController } from './controller-mocks';

const libraries = 'libraries/nestjs-libraries/src/';
const { RefreshIntegrationService, RefreshLater } = loadController(
  `${libraries}integrations/refresh.integration.service.ts`,
);
const { PostActivity } = loadController(
  'apps/orchestrator/src/activities/post.activity.ts',
  {
    '@gitroom/nestjs-libraries/integrations/refresh.integration.service': {
      RefreshIntegrationService,
      RefreshLater,
    },
  },
);
const { IntegrationService } = loadController(
  `${libraries}database/prisma/integrations/integration.service.ts`,
);
const { IntegrationRepository } = loadController(
  `${libraries}database/prisma/integrations/integration.repository.ts`,
);
const otherChannel =
  'You are signed in as another channel, please connect again';

const channel = (id: string) => ({
  id,
  snippet: {
    title: `Channel ${id}`,
    customUrl: `@${id}`,
    thumbnails: { default: { url: `https://example.com/${id}.png` } },
  },
});
const auth = 'https://www.googleapis.com/auth/';
const partner = `${auth}youtubepartner`;
const needed = [
  'userinfo.profile',
  'userinfo.email',
  'youtube',
  'youtube.force-ssl',
  'youtube.readonly',
  'youtube.upload',
  'yt-analytics.readonly',
].map((scope) => auth + scope);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockGoogle.userinfo.mockResolvedValue({ data: { id: 'user', name: 'User' } });
  mockGoogle.renew.mockResolvedValue({
    credentials: { access_token: 'token-a', expiry_date: Date.now() + 3600_000 },
  });
  // Like Google: a token sees its own channel with `mine`, and any public
  // channel by id.
  mockGoogle.channels.mockImplementation(
    async (query: { mine?: boolean; id?: string[] }) => ({
      data: {
        items: query.mine
          ? [channel(mockLogin.replace('token-', 'channel-'))]
          : (query.id || []).map(channel),
      },
    }),
  );
});
afterEach(() => jest.restoreAllMocks());

describe('YouTube channel owner', () => {
  it('saves the picked channel with the token of the login that owns it', async () => {
    expect(
      await new YoutubeProvider().fetchPageInformation('token-a', {
        id: 'channel-a',
      }),
    ).toEqual({
      id: 'channel-a',
      name: 'Channel channel-a',
      access_token: 'token-a',
      picture: 'https://example.com/channel-a.png',
      username: '@channel-a',
    });
  });

  it('refuses a channel that belongs to another login', async () => {
    await expect(
      new YoutubeProvider().fetchPageInformation('token-b', {
        id: 'channel-a',
      }),
    ).rejects.toThrow(otherChannel);
  });

  it('reconnects the same channel and refuses another one', async () => {
    const provider = new YoutubeProvider();
    expect(
      await provider.reConnect('user', 'channel-a', 'token-a'),
    ).toMatchObject({ id: 'channel-a', accessToken: 'token-a' });
    await expect(
      provider.reConnect('user', 'channel-a', 'token-b'),
    ).rejects.toThrow(otherChannel);
  });
});

describe('YouTube scopes', () => {
  const signIn = (scopes: string[]) => {
    mockGoogle.tokenInfo.mockResolvedValue({ scopes });
    return new YoutubeProvider().authenticate({ code: 'c', codeVerifier: 'v' });
  };

  it('does not ask Google for the partner scope', async () => {
    await new YoutubeProvider().generateAuthUrl();
    expect(mockGoogle.generateAuthUrl).toHaveBeenCalledWith(
      expect.objectContaining({ scope: needed }),
    );
  });

  it('connects without the partner scope, and with it as before', async () => {
    expect(await signIn(needed)).toMatchObject({ accessToken: 'token-a' });
    expect(await signIn([...needed, partner])).toMatchObject({
      accessToken: 'token-a',
    });
  });

  it('still refuses a login without permission to upload', async () => {
    await expect(
      signIn(needed.filter((scope) => scope !== `${auth}youtube.upload`)),
    ).rejects.toBeInstanceOf(NotEnoughScopes);
  });
});

// What Google answers, the way its client throws it
const googleError = (status: number, data: any) =>
  Object.assign(new Error(`Google ${status}`), { response: { status, data } });
const quota = googleError(403, {
  error: { code: 403, errors: [{ reason: 'quotaExceeded' }] },
});
const accountClosed = googleError(403, {
  error: { code: 403, errors: [{ reason: 'authenticatedUserAccountClosed' }] },
});
const temporary: [string, Error][] = [
  ['the quota of the project is used up', quota],
  ['too many requests', googleError(429, { error: { code: 429 } })],
  ['a Google 500', googleError(500, 'Internal error')],
  ['a Google 503', googleError(503, '<html>unavailable</html>')],
  ['a timeout', Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })],
];
const stored = {
  id: 'integration-a',
  organizationId: 'org',
  name: 'Channel A',
  picture: '',
  providerIdentifier: 'youtube',
  internalId: 'channel-a',
  rootInternalId: 'user',
  token: 'old-token',
  refreshToken: 'refresh-a',
  tokenExpiration: new Date(0),
};

describe('YouTube token renewal', () => {
  const setup = (provider: any = new YoutubeProvider()) => {
    const channels = {
      getIntegrationById: jest.fn(async () => stored),
      refreshNeeded: jest.fn(async () => true),
      setBetweenRefreshSteps: jest.fn(),
      informAboutRefreshError: jest.fn(),
      createOrUpdateIntegration: jest.fn(),
      decryptTokens: jest.fn(async (integration: any) => integration),
    };
    const manager = { getSocialIntegration: () => provider };
    const refresh = new RefreshIntegrationService(manager, channels, null);
    const activity = new PostActivity(null, null, manager, channels, refresh);
    const untouched = () => {
      expect(channels.refreshNeeded).not.toHaveBeenCalled();
      expect(channels.setBetweenRefreshSteps).not.toHaveBeenCalled();
      expect(channels.informAboutRefreshError).not.toHaveBeenCalled();
      expect(channels.createOrUpdateIntegration).not.toHaveBeenCalled();
    };
    return { channels, refresh, activity, untouched };
  };

  describe.each(temporary)('%s', (_name, error) => {
    it.each(['channels', 'renew', 'userinfo'] as const)(
      'leaves the channel alone when it happens in %s, and renews it later',
      async (step) => {
        const { channels, activity, untouched } = setup();
        mockGoogle[step].mockRejectedValueOnce(error);
        await expect(
          activity.refreshTokenWithCause(stored, 'expired'),
        ).rejects.toBeInstanceOf(RefreshLater);
        untouched();

        mockGoogle[step].mockRejectedValueOnce(error);
        await expect(activity.refreshToken(stored)).rejects.toBeInstanceOf(
          RefreshLater,
        );
        untouched();

        expect(
          await activity.refreshTokenWithCause(stored, 'expired'),
        ).toMatchObject({ accessToken: 'token-a', id: 'channel-a' });
        expect(channels.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
      },
    );
  });

  it('answers the API and the dashboard with a 503, not a disconnect', async () => {
    const { refresh, untouched } = setup();
    mockGoogle.channels.mockRejectedValueOnce(quota);
    await expect(refresh.refresh(stored)).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('YouTube could not renew'),
    });
    untouched();
  });

  it("does not blame the channels for the app's own credentials", async () => {
    const { activity, untouched } = setup();
    mockGoogle.renew.mockRejectedValueOnce(
      googleError(401, { error: 'invalid_client' }),
    );
    await expect(
      activity.refreshTokenWithCause(stored, 'expired'),
    ).rejects.toBeInstanceOf(RefreshLater);
    untouched();
  });

  it.each([
    ['renew', googleError(400, { error: 'invalid_grant' })],
    ['userinfo', googleError(401, { error: { status: 'UNAUTHENTICATED' } })],
    ['userinfo', accountClosed],
  ] as const)('stops the channel of a revoked login (%s)', async (step, error) => {
    const { channels, activity } = setup();
    mockGoogle[step].mockRejectedValueOnce(error);
    expect(await activity.refreshTokenWithCause(stored, 'expired')).toBe(false);
    expect(channels.refreshNeeded).toHaveBeenCalledTimes(1);
    expect(channels.informAboutRefreshError).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another channel', { data: { items: [channel('channel-b')] } }],
    ['no channel', { data: {} }],
  ])('stops a channel whose login now has %s', async (_name, answer) => {
    const { channels, activity } = setup();
    mockGoogle.channels.mockResolvedValueOnce(answer);
    expect(await activity.refreshTokenWithCause(stored, 'expired')).toBe(false);
    expect(channels.setBetweenRefreshSteps).toHaveBeenCalledWith(stored.id);
    expect(channels.createOrUpdateIntegration).not.toHaveBeenCalled();
  });

  it('keeps flagging the channels of the other providers as before', async () => {
    const { channels, activity } = setup({
      name: 'Other',
      refreshToken: async () => {
        throw quota;
      },
    });
    expect(await activity.refreshTokenWithCause(stored, 'expired')).toBe(false);
    expect(channels.refreshNeeded).toHaveBeenCalledTimes(1);
  });
});

describe('Picking a YouTube channel', () => {
  const firstLogin = new Date('2026-01-01T10:00:00.000Z');
  const secondLogin = new Date('2026-01-01T10:00:01.000Z');
  const login = {
    ...stored,
    id: 'login',
    internalId: 'user',
    token: 'token-a',
    refreshToken: 'refresh-a',
    tokenExpiration: firstLogin,
    inBetweenSteps: true,
  };
  // like Prisma: every field of `where` has to match the row
  const matches = (row: any, where: any) =>
    Object.entries(where).every(([key, value]) =>
      value instanceof Date
        ? value.getTime() === row[key]?.getTime()
        : row[key] === value,
    );

  const setup = (others: any[] = []) => {
    const rows: any[] = [{ ...login }, ...others];
    const find = async ({ where }: any) => {
      const row = rows.find((p) => matches(p, where));
      return row ? { ...row } : null;
    };
    const integration = {
      findFirst: jest.fn(find),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const found = rows.filter((p) => matches(p, where));
        found.forEach((p) => Object.assign(p, data));
        return { count: found.length };
      }),
    };
    const repository = Object.create(IntegrationRepository.prototype);
    Object.assign(repository, {
      _integration: { model: { integration } },
      _posts: { model: { post: { updateMany: jest.fn() } } },
      _encryptionService: {
        encryptFields: async (fields: any) => fields,
        decryptFields: async (fields: any) => fields,
      },
      checkForDeletedOnceAndUpdate: jest.fn(),
      getIntegrationByInternalId: jest.fn(async () => null),
    });
    const service = Object.create(IntegrationService.prototype);
    Object.assign(service, {
      _integrationRepository: repository,
      _integrationManager: { getSocialIntegration: () => new YoutubeProvider() },
    });
    // the second window signs in as channel B: it takes over the same row
    const signInAgain = () =>
      Object.assign(rows[0], {
        token: 'token-b',
        refreshToken: 'refresh-b',
        tokenExpiration: secondLogin,
      });
    // the fake channel has no picture to upload
    mockGoogle.channels.mockImplementation(async () => ({
      data: {
        items: [{ id: mockLogin.replace('token-', 'channel-'), snippet: {} }],
      },
    }));
    const pick = () =>
      service.saveProviderPage('org', 'login', { id: 'channel-a' });
    return { rows, integration, signInAgain, pick };
  };

  it('saves the channel with the tokens of its own login', async () => {
    const { rows, pick } = setup();
    expect(await pick()).toEqual({ success: true });
    expect(rows[0]).toMatchObject({
      internalId: 'channel-a',
      token: 'token-a',
      refreshToken: 'refresh-a',
      inBetweenSteps: false,
    });
  });

  it('says so when the login belongs to another channel', async () => {
    const { rows, signInAgain, pick } = setup();
    signInAgain();
    await expect(pick()).rejects.toMatchObject({
      status: 400,
      message: otherChannel,
    });
    expect(rows[0].inBetweenSteps).toBe(true);
  });

  it.each(['new', 'connected before'])(
    'never mixes two logins when the second window signs in during the save (channel %s)',
    async (kind) => {
      const existing = { ...stored, refreshToken: 'refresh-old' };
      // while Google answers, and just after the row was read for the save
      for (const moment of ['lookup', 'save']) {
        const { rows, integration, signInAgain, pick } = setup(
          kind === 'new' ? [] : [{ ...existing }],
        );
        if (moment === 'lookup') {
          mockGoogle.channels.mockImplementationOnce(async () => {
            signInAgain();
            return { data: { items: [{ id: 'channel-a', snippet: {} }] } };
          });
        } else {
          const update = integration.updateMany.getMockImplementation()!;
          integration.updateMany.mockImplementationOnce(async (args: any) => {
            signInAgain();
            return update(args);
          });
        }
        await expect(pick()).rejects.toMatchObject({
          status: 400,
          message:
            'This sign-in was replaced by a newer one, please connect again',
        });
        // the second window can still finish, and channel A is as it was
        expect(rows[0]).toMatchObject({
          internalId: 'user',
          token: 'token-b',
          refreshToken: 'refresh-b',
          inBetweenSteps: true,
        });
        if (kind !== 'new') {
          expect(rows[1]).toEqual(existing);
        }
      }
    },
  );
});
