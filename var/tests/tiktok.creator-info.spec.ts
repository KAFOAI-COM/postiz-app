import 'reflect-metadata';

// Keep these read-only provider tests independent of Prisma, Redis, Temporal
// workers and every unrelated social-platform SDK in the application.
jest.mock(
  '@gitroom/nestjs-libraries/integrations/social.abstract',
  () => {
    class ProviderFailure extends Error {
      details: unknown;
      constructor(
        identifier: string,
        json: string,
        body: unknown,
        message: string,
      ) {
        super(message);
        this.details = { identifier, json, body };
      }
    }
    return {
      SocialAbstract: class {},
      BadBody: class extends ProviderFailure {},
      Disconnect: class extends ProviderFailure {},
      RefreshToken: class extends ProviderFailure {},
    };
  },
  { virtual: true },
);
jest.mock('dayjs', () => jest.fn(), { virtual: true });
jest.mock('@gitroom/nestjs-libraries/services/make.secure.id', () => ({}), {
  virtual: true,
});
jest.mock(
  '@gitroom/nestjs-libraries/dtos/posts/providers-settings/tiktok.dto',
  () => ({ TikTokDto: class {} }),
  { virtual: true },
);
jest.mock('@gitroom/helpers/utils/timer', () => ({}), { virtual: true });
jest.mock('@gitroom/helpers/utils/has.extension', () => ({}), {
  virtual: true,
});
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({}),
  { virtual: true },
);

import { TiktokProvider } from '../../libraries/nestjs-libraries/src/integrations/social/tiktok.provider';
import {
  BadBody,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

const creator = {
  creator_nickname: 'Test creator',
  creator_avatar_url: 'https://example.com/avatar.jpg',
  privacy_level_options: ['SELF_ONLY', 'MUTUAL_FOLLOW_FRIENDS'],
  comment_disabled: false,
  duet_disabled: true,
  stitch_disabled: false,
  max_video_post_duration_sec: 300,
};
const originalFetch = global.fetch;
let fetchMock: jest.Mock;

function reply(data: unknown = creator, status = 200, code = 'ok') {
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ data, error: { code } }), { status }),
  );
}

afterEach(() => {
  global.fetch = originalFetch;
});
beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock;
});

describe('TikTok public creatorInfo Tool', () => {
  it('registers the method in the same Tool metadata used by integration-trigger', () => {
    const tools = Reflect.getMetadata('custom:tool', TiktokProvider.prototype);
    expect(tools).toContainEqual(
      expect.objectContaining({ methodName: 'creatorInfo', dataSchema: [] }),
    );
  });

  it('fetches current creator info using the stored-token argument and returns only the seven fields', async () => {
    reply({
      ...creator,
      creator_username: 'not-requested',
      access_token: 'must-not-leak',
      refresh_token: 'must-not-leak',
      extra: {},
    });
    const result = await new TiktokProvider().creatorInfo('stored-test-token');
    expect(result).toEqual(creator);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://open.tiktokapis.com/v2/post/publish/creator_info/query/',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          Authorization: 'Bearer stored-test-token',
        },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(JSON.stringify(result)).not.toContain('must-not-leak');
    expect(JSON.stringify(result)).not.toContain('stored-test-token');
  });

  it('does not cache creator restrictions between calls', async () => {
    reply();
    const provider = new TiktokProvider();
    await provider.creatorInfo('token');
    reply({
      ...creator,
      comment_disabled: true,
      privacy_level_options: ['SELF_ONLY'],
    });
    expect(await provider.creatorInfo('token')).toEqual({
      ...creator,
      comment_disabled: true,
      privacy_level_options: ['SELF_ONLY'],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([401, 200])(
    'throws RefreshToken on access_token_invalid (HTTP %s), allowing public trigger refresh/retry',
    async (status) => {
      reply(undefined, status, 'access_token_invalid');
      await expect(
        new TiktokProvider().creatorInfo('expired-test-token'),
      ).rejects.toBeInstanceOf(RefreshToken);
    },
  );

  it.each([
    'scope_not_authorized',
    'rate_limit_exceeded',
    'reached_active_user_cap',
  ])('fails without a refresh loop for %s', async (code) => {
    reply(undefined, 200, code);
    await expect(
      new TiktokProvider().creatorInfo('token'),
    ).rejects.toBeInstanceOf(BadBody);
  });

  it.each([
    { ...creator, comment_disabled: undefined },
    { ...creator, duet_disabled: 'false' },
    { ...creator, stitch_disabled: null },
    { ...creator, privacy_level_options: [false] },
    { ...creator, max_video_post_duration_sec: 0 },
    { ...creator, max_video_post_duration_sec: 1.5 },
    { ...creator, max_video_post_duration_sec: '300' },
    { ...creator, creator_avatar_url: 'javascript:alert(1)' },
    {
      ...creator,
      creator_avatar_url: 'https://user:password@example.com/avatar.jpg',
    },
    null,
  ])(
    'rejects malformed or unsafe creator data rather than inventing permissive defaults',
    async (data) => {
      reply(data);
      await expect(
        new TiktokProvider().creatorInfo('token'),
      ).rejects.toBeInstanceOf(BadBody);
    },
  );

  it('never widens privacy choices or invents a default when no known options are available', async () => {
    reply({ ...creator, privacy_level_options: ['UNRECOGNIZED_OPTION'] });
    expect(
      (await new TiktokProvider().creatorInfo('token')).privacy_level_options,
    ).toEqual([]);
  });

  it('does not return data from an HTTP failure, even with error.code=ok', async () => {
    reply(creator, 503);
    await expect(
      new TiktokProvider().creatorInfo('token'),
    ).rejects.toBeInstanceOf(BadBody);
  });

  it('rejects a response without an explicit success code', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: creator })),
    );
    await expect(
      new TiktokProvider().creatorInfo('token'),
    ).rejects.toBeInstanceOf(BadBody);
  });

  it.each(['network', 'json'])(
    'sanitizes %s failures without retaining headers, raw bodies or tokens',
    async (kind) => {
      const secret = 'sensitive-test-token';
      if (kind === 'network') fetchMock.mockRejectedValue(new Error(secret));
      else fetchMock.mockResolvedValue(new Response(secret));
      const error = await new TiktokProvider()
        .creatorInfo(secret)
        .catch((e) => e);
      expect(error).toBeInstanceOf(BadBody);
      expect(error.message).not.toContain(secret);
      expect(JSON.stringify(error)).not.toContain(secret);
    },
  );
});
