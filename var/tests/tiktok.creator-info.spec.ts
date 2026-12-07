import { TikTokCreatorInfoError } from '../../libraries/nestjs-libraries/src/integrations/social/tiktok.creator-info.error';
import 'reflect-metadata';

// Keep these read-only provider tests independent of Prisma, Redis, Temporal
// workers and every unrelated social-platform SDK in the application.
jest.mock('sharp', () => jest.fn(), { virtual: true });
jest.mock(
  '@gitroom/nestjs-libraries/temporal/temporal.heartbeat',
  () => ({ setHeartbeatDetails: jest.fn() }),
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
  jest.restoreAllMocks();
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
    const timeout = jest.spyOn(AbortSignal, 'timeout');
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
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          Authorization: 'Bearer stored-test-token',
        },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(timeout).toHaveBeenCalledWith(15_000);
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

  it.each(['scope_not_authorized', 'rate_limit_exceeded'])(
    'fails without a refresh loop for %s',
    async (code) => {
      reply(undefined, 200, code);
      await expect(
        new TiktokProvider().creatorInfo('token'),
      ).rejects.toBeInstanceOf(BadBody);
    },
  );

  it.each([
    'spam_risk_too_many_posts',
    'spam_risk_user_banned_from_posting',
    'reached_active_user_cap',
  ])(
    'returns a fixed posting restriction for %s without an upstream message',
    async (code) => {
      reply(undefined, 200, code);
      const error = await new TiktokProvider()
        .creatorInfo('token')
        .catch((e) => e);
      expect(error).toBeInstanceOf(TikTokCreatorInfoError);
      expect(error.code).toBe(code);
      expect(error.message).toMatch(/does not allow/);
      expect(error.message).not.toMatch(/try again/);
    },
  );

  it('keeps restrictions available when the avatar is empty', async () => {
    reply({ ...creator, creator_avatar_url: '' });
    expect(await new TiktokProvider().creatorInfo('token')).toEqual({
      ...creator,
      creator_avatar_url: '',
    });
  });

  it('does not request token refresh for HTTP 401 scope_not_authorized', async () => {
    reply(undefined, 401, 'scope_not_authorized');
    await expect(
      new TiktokProvider().creatorInfo('stored-token'),
    ).rejects.toBeInstanceOf(BadBody);
  });

  it('does not retain an upstream error message, log id or extra token fields', async () => {
    const secret = 'upstream-sensitive-marker';
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { access_token: secret },
          error: {
            code: 'rate_limit_exceeded',
            message: secret,
            log_id: secret,
          },
        }),
        { status: 429 },
      ),
    );
    const error = await new TiktokProvider()
      .creatorInfo('stored-token')
      .catch((e) => e);
    expect(error).toBeInstanceOf(BadBody);
    expect(error.message).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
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

// Exercise the real postPending request shape and pending-status contract; only
// network, media-size and byte-upload boundaries are replaced.
describe('TikTok verified-prefix transfer selection', () => {
  const previousPrefix = process.env.TIKTOK_PULL_FROM_URL_PREFIX;
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    (TiktokProvider as any).invalidPullPrefixWarned = false;
    process.env.TIKTOK_PULL_FROM_URL_PREFIX = 'https://media.example/uploads/';
  });
  afterEach(() => {
    if (previousPrefix === undefined)
      delete process.env.TIKTOK_PULL_FROM_URL_PREFIX;
    else process.env.TIKTOK_PULL_FROM_URL_PREFIX = previousPrefix;
  });

  function posting(path: string, method = 'DIRECT_POST') {
    const provider = new TiktokProvider();
    const mediaSize = jest.fn().mockResolvedValue(17);
    const uploadBytes = jest.fn().mockResolvedValue(undefined);
    const init = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            publish_id: 'publish-test',
            upload_url: 'https://upload.example/video',
          },
        }),
      ),
    );
    Object.assign(provider, {
      mediaSize,
      uploadTikTokVideoBytes: uploadBytes,
      fetch: init,
      assetBoolean: (value: unknown) => value === true || value === 'true',
    });
    const post = {
      id: 'post-test',
      message: 'Caption',
      media: [{ path }],
      settings: {
        content_posting_method: method,
        privacy_level: 'SELF_ONLY',
        duet: false,
        stitch: false,
        comment: true,
        autoAddMusic: 'no',
        brand_content_toggle: false,
        brand_organic_toggle: false,
      },
    };
    return { provider, mediaSize, uploadBytes, init, post };
  }

  it.each(['DIRECT_POST', 'UPLOAD'])(
    'pulls a verified hosted video without HEAD/download/byte upload for %s',
    async (method) => {
      const path =
        'https://media.example/uploads/2026/12/07/video.mp4?version=1';
      const { provider, mediaSize, uploadBytes, init, post } = posting(
        path,
        method,
      );
      const result = await provider.postPending(
        'channel',
        'stored-token',
        [post] as any,
        {} as any,
      );
      const request = init.mock.calls[0];
      expect(request[0]).toBe(
        'https://open.tiktokapis.com/v2/post/publish' +
          (method === 'UPLOAD' ? '/inbox/video/init/' : '/video/init/'),
      );
      expect(JSON.parse(request[1].body).source_info).toEqual({
        source: 'PULL_FROM_URL',
        video_url: path,
      });
      expect(mediaSize).not.toHaveBeenCalled();
      expect(uploadBytes).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result[0]).toEqual(
        expect.objectContaining({
          status: 'pending',
          pendingData: { publishId: 'publish-test' },
        }),
      );
    },
  );

  it.each([
    [undefined, 'https://media.example/uploads/video.mp4'],
    ['', 'https://media.example/uploads/video.mp4'],
    ['not-a-url', 'https://media.example/uploads/video.mp4'],
    ['http://media.example/uploads/', 'http://media.example/uploads/video.mp4'],
    [
      'https://media.example/uploads/',
      'https://other.example/uploads/video.mp4',
    ],
    [
      'https://media.example/uploads/',
      'https://media.example.evil/uploads/video.mp4',
    ],
    ['https://media.example', 'https://media.example@evil.example/video.mp4'],
    [
      'https://media.example/uploads',
      'https://media.example/uploads-other/video.mp4',
    ],
    [
      'https://media.example/uploads/',
      'https://media.example/uploads/../private/video.mp4',
    ],
    [
      'https://media.example/uploads/',
      'https://media.example/uploads/%2e%2e/private/video.mp4',
    ],
    [
      'https://media.example/uploads/',
      'https://media.example:444/uploads/video.mp4',
    ],
    [
      'https://media.example/uploads/?x=1',
      'https://media.example/uploads/video.mp4',
    ],
    [
      'https://media.example/uploads/#x',
      'https://media.example/uploads/video.mp4',
    ],
    [
      'https://media.example/uploads/../',
      'https://media.example/uploads/../private/video.mp4',
    ],
    ['https://media.example/uploads/', '/uploads/video.mp4'],
  ])(
    'keeps FILE_UPLOAD for unset, invalid, local, or outside-prefix media (%s, %s)',
    async (prefix, path) => {
      if (prefix === undefined) delete process.env.TIKTOK_PULL_FROM_URL_PREFIX;
      else process.env.TIKTOK_PULL_FROM_URL_PREFIX = prefix;
      const { provider, mediaSize, uploadBytes, init, post } = posting(path);
      await provider.postPending(
        'channel',
        'stored-token',
        [post] as any,
        {} as any,
      );
      expect(mediaSize).toHaveBeenCalledWith(path, 'tiktok-error-upload');
      expect(JSON.parse(init.mock.calls[0][1].body).source_info).toEqual({
        source: 'FILE_UPLOAD',
        video_size: 17,
        chunk_size: 17,
        total_chunk_count: 1,
      });
      expect(uploadBytes).toHaveBeenCalledWith(
        'https://upload.example/video',
        path,
        17,
        'video/mp4',
      );
    },
  );

  it.each([
    'https://media.example/uploads',
    'https://media.example/',
    'https://media.example',
  ])(
    'supports a directory or whole-host verified prefix (%s)',
    async (prefix) => {
      process.env.TIKTOK_PULL_FROM_URL_PREFIX = prefix;
      const { provider, mediaSize, init, post } = posting(
        'https://media.example/uploads/video.mp4',
      );
      await provider.postPending(
        'channel',
        'stored-token',
        [post] as any,
        {} as any,
      );
      expect(JSON.parse(init.mock.calls[0][1].body).source_info.source).toBe(
        'PULL_FROM_URL',
      );
      expect(mediaSize).not.toHaveBeenCalled();
    },
  );

  it('does not retry a rejected URL pull as FILE_UPLOAD', async () => {
    const { provider, mediaSize, uploadBytes, init, post } = posting(
      'https://media.example/uploads/video.mp4',
    );
    init.mockRejectedValue(new Error('TikTok rejected pull'));
    await expect(
      provider.postPending('channel', 'token', [post] as any, {} as any),
    ).rejects.toThrow('TikTok rejected pull');
    expect(init).toHaveBeenCalledTimes(1);
    expect(mediaSize).not.toHaveBeenCalled();
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it('warns once for invalid configuration without logging its value', async () => {
    const secret =
      'http://user:private-marker@media.example/uploads/?private-marker';
    process.env.TIKTOK_PULL_FROM_URL_PREFIX = secret;
    for (let i = 0; i < 2; i++) {
      const { provider, post } = posting(
        'https://media.example/uploads/video.mp4',
      );
      await provider.postPending('channel', 'token', [post] as any, {} as any);
    }
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify((console.warn as jest.Mock).mock.calls),
    ).not.toContain('private-marker');
    expect(
      JSON.stringify((console.warn as jest.Mock).mock.calls),
    ).not.toContain(secret);
  });

  it('gives actionable ownership-verification guidance without echoing a URL', () => {
    const result = new TiktokProvider().handleErrors(
      '{"error":{"code":"url_ownership_unverified"}}',
    );
    expect(result?.value).toContain('verify it in the developer console');
    expect(result?.value).toContain('publicly accessible');
    expect(result?.value).not.toContain('upload the picture/video to Postiz');
  });

  it('preserves photo PULL_FROM_URL behavior without a configured prefix', async () => {
    delete process.env.TIKTOK_PULL_FROM_URL_PREFIX;
    const path = 'https://media.example/uploads/photo.jpg';
    const { provider, mediaSize, uploadBytes, init, post } = posting(path);
    await provider.postPending(
      'channel',
      'stored-token',
      [post] as any,
      {} as any,
    );
    expect(JSON.parse(init.mock.calls[0][1].body).source_info).toEqual({
      source: 'PULL_FROM_URL',
      photo_cover_index: 0,
      photo_images: [path],
    });
    expect(mediaSize).not.toHaveBeenCalled();
    expect(uploadBytes).not.toHaveBeenCalled();
  });
});
