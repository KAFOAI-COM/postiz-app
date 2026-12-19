import 'reflect-metadata';

// Keep these provider tests independent of Google, Temporal workers and every
// unrelated social-platform SDK in the application.
const mockGoogle = {
  channels: jest.fn(),
  tokenInfo: jest.fn(),
  generateAuthUrl: jest.fn(() => 'https://example.com/sign-in'),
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
      },
    },
    youtube: () => ({ channels: { list: mockGoogle.channels } }),
    oauth2: () => ({
      userinfo: { get: async () => ({ data: { id: 'user', name: 'User' } }) },
    }),
  },
}));
jest.mock('sharp', () => jest.fn(), { virtual: true });
jest.mock('dayjs', () => jest.fn(), { virtual: true });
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
jest.mock('@gitroom/helpers/utils/timer', () => ({}), { virtual: true });
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({}),
  { virtual: true },
);

import { YoutubeProvider } from '../../libraries/nestjs-libraries/src/integrations/social/youtube.provider';
import { NotEnoughScopes } from '@gitroom/nestjs-libraries/integrations/social.abstract';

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
    ).rejects.toThrow('Channel not found');
  });

  it('reconnects the same channel and refuses another one', async () => {
    const provider = new YoutubeProvider();
    expect(
      await provider.reConnect('user', 'channel-a', 'token-a'),
    ).toMatchObject({ id: 'channel-a', accessToken: 'token-a' });
    await expect(
      provider.reConnect('user', 'channel-a', 'token-b'),
    ).rejects.toThrow('Channel not found');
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
