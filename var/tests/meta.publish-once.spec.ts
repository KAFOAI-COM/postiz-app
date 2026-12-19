import 'reflect-metadata';

jest.mock('sharp', () => jest.fn(), { virtual: true });
jest.mock('dayjs', () => jest.fn(), { virtual: true });
jest.mock(
  '@gitroom/nestjs-libraries/temporal/temporal.heartbeat',
  () => ({ setHeartbeatDetails: jest.fn() }),
  { virtual: true },
);
jest.mock('@gitroom/nestjs-libraries/services/make.secure.id', () => ({}), {
  virtual: true,
});
jest.mock(
  '@gitroom/nestjs-libraries/dtos/posts/providers-settings/facebook.dto',
  () => ({ FacebookDto: class {}, FACEBOOK_PRESET_MAX_CHARS: 130 }),
  { virtual: true },
);
jest.mock(
  '@gitroom/nestjs-libraries/dtos/posts/providers-settings/instagram.dto',
  () => ({ InstagramDto: class {} }),
  { virtual: true },
);
jest.mock(
  '@gitroom/nestjs-libraries/integrations/automation.decorator',
  () => ({ AutomationAction: () => () => undefined, requestedScopes: jest.fn() }),
  { virtual: true },
);
jest.mock('@gitroom/helpers/utils/automations.enabled', () => ({}), {
  virtual: true,
});
jest.mock(
  '@gitroom/helpers/utils/timer',
  () => ({ timer: async () => undefined }),
  { virtual: true },
);
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({ getSsrfSafeDispatcher: () => undefined }),
  { virtual: true },
);

import { FacebookProvider } from '../../libraries/nestjs-libraries/src/integrations/social/facebook.provider';
import { InstagramProvider } from '../../libraries/nestjs-libraries/src/integrations/social/instagram.provider';

const answer = (status: number, body: any) => () =>
  new Response(JSON.stringify(body), { status });
const lost = (code: string) => () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
};
const cutOff = () =>
  new Response(
    new ReadableStream({
      start: (body) => body.error(new TypeError('terminated')),
    }),
    { status: 200 },
  );
const serverError = answer(500, { error: { code: 2, message: 'Try later' } });
const tooMany = answer(429, { error: { code: 4, message: 'Slow down' } });

// What the platform answers per address, the last answer is repeated
let routes: [RegExp, (() => Response)[]][] = [];
const calls: { url: string; body: any }[] = [];
const sent = (address: RegExp) => calls.filter((p) => address.test(p.url));

const realFetch = global.fetch;
beforeEach(() => {
  calls.length = 0;
  routes = [];
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  global.fetch = (async (url: string, options: any) => {
    calls.push({ url, body: options?.body && JSON.parse(options.body) });
    const route = routes.find(([address]) => address.test(url));
    if (!route) {
      throw new Error(`Unexpected call to ${url}`);
    }
    return (route[1].length > 1 ? route[1].shift()! : route[1][0])();
  }) as any;
});
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

const unconfirmed = {
  type: 'bad_body',
  nonRetryable: true,
  message: expect.stringContaining('did not confirm this post'),
};
const integration = { internalId: 'page', profile: 'kafo' } as any;

// Every way a publish can end without telling whether the post is live
const unclear: [string, () => Response][] = [
  ['a 500', serverError],
  ['a 503', answer(503, {})],
  ['a 429', tooMany],
  ['a lost connection', lost('ECONNRESET')],
  ['an answer that never came', lost('UND_ERR_HEADERS_TIMEOUT')],
  ['a 200 whose body never arrived', cutOff],
  ['a 200 with half a body', () => new Response('{"id":"12', { status: 200 })],
];

describe('Facebook publishes once', () => {
  const provider = new FacebookProvider();
  const post = (settings = {}, media: any[] = []) =>
    provider.post(
      'page',
      'token',
      [{ id: 'post', message: 'Hello', settings, media }] as any,
      integration,
    );

  it.each(unclear)('does not repeat a feed post after %s', async (_, reply) => {
    routes = [[/\/feed\?/, [reply]]];
    await expect(post()).rejects.toMatchObject(unconfirmed);
    expect(sent(/\/feed\?/)).toHaveLength(1);
  });

  it('does not repeat a feed post after a 500 it would otherwise retry', async () => {
    routes = [
      [
        /\/feed\?/,
        [answer(500, { error: { message: 'Sorry, something went wrong' } })],
      ],
    ];
    await expect(post()).rejects.toMatchObject(unconfirmed);
    expect(sent(/\/feed\?/)).toHaveLength(1);
  });

  it.each(unclear)('does not repeat a video after %s', async (_, reply) => {
    routes = [[/\/videos\?/, [reply]]];
    await expect(
      post({}, [{ type: 'video', path: 'https://media.example/a.mp4' }]),
    ).rejects.toMatchObject(unconfirmed);
    expect(sent(/\/videos\?/)).toHaveLength(1);
  });

  it.each([
    ['video', /\/video_stories\?upload_phase=finish/],
    ['photo', /\/photo_stories\?/],
  ])('does not repeat a %s story after a 500', async (kind, address) => {
    routes = [[address, [serverError]]];
    await expect(
      provider.finalizePost(
        'token',
        {
          postType: 'story',
          items: [{ kind: kind as any, mediaId: 'media' }],
          publishedCount: 0,
          lastPostId: '',
          attempting: 0,
          confirmed: true,
        },
        integration,
      ),
    ).rejects.toMatchObject(unconfirmed);
    expect(sent(address)).toHaveLength(1);
  });

  it.each(unclear)('does not repeat a comment after %s', async (_, reply) => {
    routes = [[/\/comments\?/, [reply]]];
    await expect(
      provider.comment(
        'page',
        'live-post',
        undefined,
        'token',
        [{ id: 'comment', message: 'Hi', settings: {} }] as any,
        integration,
      ),
    ).rejects.toMatchObject(unconfirmed);
    expect(sent(/\/comments\?/)).toHaveLength(1);
  });

  it('does not publish again without the background after a 500', async () => {
    routes = [
      [
        /\/feed\?/,
        [
          answer(500, {
            error: { code: 1, message: 'An unknown error occurred' },
          }),
          answer(200, { id: 'second', permalink_url: 'link' }),
        ],
      ],
    ];
    await expect(
      post({ text_format_preset_id: '123' }),
    ).rejects.toMatchObject({
      ...unconfirmed,
      message: expect.stringMatching(/did not confirm this post.*background/),
    });
    expect(sent(/\/feed\?/)).toHaveLength(1);
  });

  it('still drops a background Facebook refuses by name', async () => {
    routes = [
      [
        /\/feed\?/,
        [
          answer(400, {
            error: { code: 100, message: 'Invalid text_format_preset_id' },
          }),
          answer(200, { id: 'live', permalink_url: 'link' }),
        ],
      ],
    ];
    await expect(post({ text_format_preset_id: '123' })).resolves.toEqual([
      { id: 'post', postId: 'live', releaseURL: 'link', status: 'success' },
    ]);
    expect(sent(/\/feed\?/).map((p) => p.body.text_format_preset_id)).toEqual([
      '123',
      undefined,
    ]);
  });

  it('still repeats a photo upload, which publishes nothing', async () => {
    routes = [
      [/\/photos\?/, [serverError, answer(200, { id: 'photo' })]],
      [/\/feed\?/, [answer(200, { id: 'live', permalink_url: 'link' })]],
    ];
    await expect(
      post({}, [{ type: 'image', path: 'https://media.example/a.png' }]),
    ).resolves.toMatchObject([{ postId: 'live' }]);
    expect(sent(/\/photos\?/)).toHaveLength(2);
    expect(sent(/\/feed\?/)).toHaveLength(1);
  });

  it('leaves a connection that was never made to the workflow', async () => {
    routes = [[/\/feed\?/, [lost('ECONNREFUSED')]]];
    await expect(post()).rejects.toThrow('fetch failed');
    expect(sent(/\/feed\?/)).toHaveLength(1);
  });
});

describe('Instagram publishes once', () => {
  const provider = new InstagramProvider();
  const status = (status_code: string) => answer(200, { status_code });
  const finalize = (postType: 'single' | 'stories' | 'carousel') =>
    provider.finalizePost(
      'token',
      {
        type: 'graph.facebook.com',
        postType,
        containers: ['container'],
        ...(postType === 'carousel' ? { carouselId: 'container' } : {}),
      },
      integration,
    );
  const publish = /\/media_publish\?/;
  const container = /\/container\?/;

  // a comment sent to the container's id would fail and mark a live post failed
  const noId = { postId: '', note: expect.stringContaining('first comment') };

  describe.each(['single', 'carousel'] as const)('%s', (postType) => {
    const media = (caption: string, minutesAgo = 1) =>
      answer(200, {
        data: [
          {
            id: 'media',
            caption,
            timestamp: new Date(Date.now() - minutesAgo * 60000).toISOString(),
          },
        ],
      });
    const pendingData = {
      type: 'graph.facebook.com',
      postType,
      containers: ['container'],
      message: 'Hello',
      ...(postType === 'carousel' ? { carouselId: 'container' } : {}),
    };
    const recent = /\/page\/media\?/;

    it.each(['finalizePost', 'checkPostStatus'] as const)(
      'finds the media of a published post in %s',
      async (step) => {
        routes = [
          [publish, [serverError]],
          [container, [status('PUBLISHED')]],
          [recent, [media('Hello')]],
          [/\/media\?fields=permalink/, [answer(200, { permalink: 'link' })]],
        ];
        await expect(
          provider[step]('token', pendingData, integration),
        ).resolves.toEqual({
          status: 'completed',
          postId: 'media',
          releaseURL: 'link',
        });
      },
    );

    it.each([
      ['another caption', media('Other')],
      ['an old post with the caption', media('Hello', 60)],
      ['no answer', serverError],
    ])('gives no id with %s', async (_, reply) => {
      routes = [
        [container, [status('PUBLISHED')]],
        [recent, [reply]],
      ];
      await expect(
        provider.checkPostStatus('token', pendingData, integration),
      ).resolves.toEqual({
        status: 'completed',
        releaseURL: 'https://www.instagram.com/kafo',
        ...noId,
      });
    });
  });

  it('does not look for a story by its caption, stories have none', async () => {
    routes = [[/\/page\/media\?/, [answer(200, { id: 'container' })]]];
    const [{ pendingData }] = await provider.postPending(
      'page',
      'token',
      [
        {
          id: 'post',
          message: 'Hello',
          settings: { post_type: 'story' },
          media: [{ type: 'image', path: 'https://media.example/a.png' }],
        },
      ] as any,
      integration,
    );
    expect(pendingData).toMatchObject({ postType: 'single', message: '' });
  });

  describe.each(['single', 'carousel', 'stories'] as const)('%s', (type) => {
    // a story is also looked up before it is published
    const before = type === 'stories' ? [status('FINISHED')] : [];

    it.each(unclear)(
      'reports a post Instagram published despite %s',
      async (_, reply) => {
        routes = [
          [publish, [reply]],
          [container, [...before, status('PUBLISHED')]],
        ];
        await expect(finalize(type)).resolves.toEqual({
          status: 'completed',
          releaseURL: 'https://www.instagram.com/kafo',
          ...noId,
        });
        expect(sent(publish)).toHaveLength(1);
      },
    );

    it.each(unclear)(
      'stops when Instagram does not show the post after %s',
      async (_, reply) => {
        routes = [
          [publish, [reply]],
          [container, [status('FINISHED')]],
        ];
        await expect(finalize(type)).rejects.toMatchObject(unconfirmed);
        expect(sent(publish)).toHaveLength(1);
      },
    );
  });

  it('stops when the status cannot be read either', async () => {
    routes = [
      [publish, [serverError]],
      [container, [serverError]],
    ];
    await expect(finalize('single')).rejects.toMatchObject(unconfirmed);
    expect(sent(publish)).toHaveLength(1);
  });

  it('still repeats when Instagram says the media is not ready', async () => {
    routes = [
      [
        publish,
        [
          answer(400, { error: { error_subcode: 2207027 } }),
          answer(200, { id: 'live' }),
        ],
      ],
      [/\/live\?fields=permalink/, [answer(200, { permalink: 'link' })]],
    ];
    await expect(finalize('single')).resolves.toEqual({
      status: 'completed',
      postId: 'live',
      releaseURL: 'link',
    });
    expect(sent(publish)).toHaveLength(2);
  });

  it('keeps a comment that is live when its link cannot be read', async () => {
    routes = [
      [/\/comments\?/, [answer(200, { id: 'live-comment' })]],
      [/\/live-post\?fields=permalink/, [lost('ECONNRESET')]],
    ];
    await expect(
      provider.comment(
        'page',
        'live-post',
        undefined,
        'token',
        [{ id: 'comment', message: 'Hi', settings: {} }] as any,
        integration,
      ),
    ).resolves.toEqual([
      {
        id: 'comment',
        postId: 'live-comment',
        releaseURL: 'https://www.instagram.com/kafo',
        status: 'success',
      },
    ]);
    expect(sent(/\/comments\?/)).toHaveLength(1);
  });

  it.each(unclear)('does not repeat a comment after %s', async (_, reply) => {
    routes = [[/\/comments\?/, [reply]]];
    await expect(
      provider.comment(
        'page',
        'live-post',
        undefined,
        'token',
        [{ id: 'comment', message: 'Hi', settings: {} }] as any,
        integration,
      ),
    ).rejects.toMatchObject(unconfirmed);
    expect(sent(/\/comments\?/)).toHaveLength(1);
  });
});
