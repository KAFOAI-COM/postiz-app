import { loadSource } from './controller-mocks';

class RefreshLater extends Error {}
const limits = {
  MISSING_POSTS_DAYS: 3,
  LATE_POST_HOURS: 47,
  LATE_POST_ERROR: 'We tried for two days and could not publish it',
};
const info = { attempt: 3, workflowExecution: { workflowId: '' } };
const { PostActivity } = loadSource(
  'apps/orchestrator/src/activities/post.activity.ts',
  {
    '@gitroom/nestjs-libraries/integrations/refresh.integration.service': {
      RefreshLater,
    },
    '@gitroom/nestjs-libraries/database/prisma/posts/posts.repository': limits,
    '@temporalio/activity': { Context: { current: () => ({ info }) } },
    '@temporalio/common': { TypedSearchAttributes: class {} },
    '@prisma/client': { State: { QUEUE: 'QUEUE' } },
    lodash: jest.requireActual('lodash'),
  },
);
const hourlySearch = jest.fn();
const patched = jest.fn();
let hours = 0;
const { missingPostWorkflow } = loadSource(
  'apps/orchestrator/src/workflows/missing.post.workflow.ts',
  {
    '@temporalio/workflow': {
      proxyActivities: () => ({
        searchForMissingThreeHoursPosts: hourlySearch,
      }),
      patched,
      workflowInfo: () => ({ historyLength: 0 }),
      sleep: async () => {
        if (!hours--) throw new Error('end of the test');
      },
    },
  },
);
const store = new Map<string, string>();
let redis: Promise<void> | undefined;
const { PostsService } = loadSource(
  'libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts',
  {
    '@gitroom/nestjs-libraries/redis/redis.service': {
      ioRedis: {
        get: async (key: string) => {
          await redis;
          return store.get(key);
        },
        set: async (...[key, value, , , mode]: string[]) => {
          if (mode === 'NX' && store.has(key)) return null;
          store.set(key, value);
          return 'OK';
        },
      },
    },
  },
);

const hour = 60 * 60 * 1000;
const integration = {
  id: 'channel',
  organizationId: 'org',
  name: 'Kafo',
  providerIdentifier: 'youtube',
};
const late = (hours: number, more = {}) => ({
  id: 'post',
  organizationId: 'org',
  integration,
  publishDate: new Date(Date.now() - hours * hour),
  createdAt: new Date(Date.now() - (hours + 24) * hour),
  publishedAt: null,
  intervalInDays: null,
  ...more,
});

let posts: any[];
let run: () => Promise<any>;
let current: any;
const start = jest.fn();
const notify = jest.fn();
const changeState = jest.fn();
const terminate = jest.fn();
const search = jest.fn();
const refresh = jest.fn();
const getPostState = jest.fn();
const getHandle = jest.fn();

const service = Object.create(PostsService.prototype);
service._postRepository = {
  searchForMissingThreeHoursPosts: search,
  getPostState,
  getPostById: async () => current,
  changeState,
};
const temporal = {
  client: {
    getRawClient: () => ({
      workflow: {
        signalWithStart: start,
        getHandle,
      },
    }),
  },
};
const activity = new PostActivity(
  service,
  { inAppNotification: notify },
  { getSocialIntegration: () => ({}) },
  { decryptTokens: async (p: any) => p },
  { refresh, setBetweenSteps: jest.fn() },
  null,
  temporal,
);
const open = (hours: number, runId: string) => ({
  status: { name: 'RUNNING' },
  startTime: new Date(Date.now() - hours * hour),
  runId,
});
const notRunning = async () => {
  throw Object.assign(new Error(), { name: 'WorkflowNotFoundError' });
};
const sweep = () => activity.searchForMissingThreeHoursPosts();
const reason = 'YouTube could not renew the access to this channel right now';

beforeEach(() => {
  jest.clearAllMocks();
  search.mockImplementation(async () => posts);
  getPostState.mockImplementation(async (id: string) => ({
    state: 'QUEUE',
    publishDate: posts.find((p) => p.id === id).publishDate,
  }));
  getHandle.mockImplementation(() => ({ describe: () => run(), terminate }));
  start.mockResolvedValue(undefined);
  changeState.mockResolvedValue(undefined);
  terminate.mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  store.clear();
  redis = undefined;
  run = notRunning;
  current = undefined;
  notify.mockResolvedValue(undefined);
  info.attempt = 3;
  info.workflowExecution.workflowId = 'post_post';
  refresh.mockRejectedValue(new RefreshLater(reason));
});
afterEach(() => jest.restoreAllMocks());

describe('a post that waits for its platform', () => {
  it('is started again every hour, without a notice at first', async () => {
    posts = [late(1), late(2.9, { id: 'second' })];
    await sweep();
    expect(start).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();
  });

  it('is reported after three hours, once per channel, with the reason', async () => {
    await expect(
      activity.refreshTokenWithCause(integration, ''),
    ).rejects.toBeInstanceOf(RefreshLater);
    posts = [late(4), late(5, { id: 'second' })];
    await sweep();
    await sweep();
    expect(start).toHaveBeenCalledTimes(4);
    expect(changeState).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][2]).toContain(reason);
  });

  it('is not reported when it is only late', async () => {
    posts = [late(4)];
    await sweep();
    expect(start).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not keep the others waiting when a notice fails', async () => {
    notify.mockRejectedValue(new Error('mail'));
    store.set('waiting:channel', reason);
    posts = [late(4), late(48, { id: 'old' }), late(1, { id: 'next' })];
    await sweep();
    expect(start).toHaveBeenCalledTimes(2);
    expect(changeState).toHaveBeenCalledTimes(1);
  });

  it('fails with the reason before the sweep stops looking at it', async () => {
    store.set('waiting:channel', reason);
    posts = [late(47.5)];
    await sweep();
    expect(start).not.toHaveBeenCalled();
    expect(changeState).toHaveBeenCalledWith(
      'post',
      'ERROR',
      expect.stringContaining(reason),
      posts[0],
      posts[0].publishDate,
    );
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][5]).toBe('fail');
  });

  it.each([
    ['is still open', async () => ({ status: { name: 'RUNNING' } })],
    [
      'cannot be read',
      async () => {
        throw new Error('unavailable');
      },
    ],
  ])('is left alone while its run %s', async (_, describe) => {
    run = describe;
    posts = [late(59)];
    await sweep();
    expect(start).not.toHaveBeenCalled();
    expect(changeState).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('is given up when its run never ends, and cannot go out afterwards', async () => {
    run = async () => open(61, 'stuck');
    posts = [late(61)];
    await sweep();
    expect(getHandle).toHaveBeenLastCalledWith('post_post', 'stuck');
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(changeState).toHaveBeenCalledWith(
      'post',
      'ERROR',
      expect.stringContaining('may already be published'),
      posts[0],
      posts[0].publishDate,
    );
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each([1, 48, 61])(
    'is left alone when it was moved during the search (%s hours late)',
    async (hoursLate) => {
      posts = [late(hoursLate)];
      getPostState.mockResolvedValue({
        state: 'QUEUE',
        publishDate: new Date(Date.now() + hour),
      });
      run = async () => open(61, 'old');
      await sweep();
      expect(start).not.toHaveBeenCalled();
      expect(terminate).not.toHaveBeenCalled();
      expect(changeState).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it('is read again after its run, so a new run is never ended', async () => {
    posts = [late(61)];
    run = async () => {
      getPostState.mockResolvedValue({
        state: 'QUEUE',
        publishDate: new Date(Date.now() + hour),
      });
      return open(61, 'old');
    };
    await sweep();
    expect(terminate).not.toHaveBeenCalled();
    expect(changeState).not.toHaveBeenCalled();
  });

  it('says that it may be published when only its run was ended before', async () => {
    store.set('waiting:channel', reason);
    run = async () => ({ status: { name: 'TERMINATED' } });
    posts = [late(61)];
    await sweep();
    expect(terminate).not.toHaveBeenCalled();
    expect(changeState.mock.calls[0][2]).toContain('may already be published');
  });

  it('is not given up while its run cannot be ended', async () => {
    run = async () => open(61, 'stuck');
    terminate.mockRejectedValue(new Error('unavailable'));
    posts = [late(61)];
    await sweep();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(changeState).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('is left alone when it was queued again for the same date', async () => {
    run = async () => open(0.1, 'new');
    posts = [late(61)];
    await sweep();
    expect(terminate).not.toHaveBeenCalled();
    expect(changeState).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('is reported once for each channel when many are given up', async () => {
    const other = { ...integration, id: 'other', name: 'Other' };
    posts = [
      ...Array.from({ length: 20 }, (_, i) => late(48, { id: `p${i}` })),
      late(48, { id: 'one', integration: other }),
    ];
    await sweep();
    expect(changeState).toHaveBeenCalledTimes(21);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0][1]).toContain('20 posts to youtube for Kafo');
    expect(notify.mock.calls[1][1]).toContain('your post to youtube for Other');
  });

  it('never counts the first date of a repeating post as late', async () => {
    posts = [late(60, { intervalInDays: 7, publishedAt: new Date() })];
    await sweep();
    expect(start).toHaveBeenCalledTimes(1);
    expect(changeState).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('the first date of a repeating post', () => {
  const first = (hours: number, more = {}) => [
    late(hours, { intervalInDays: 7, ...more }),
  ];

  // the sweep started it after the date, so it waits for the next one
  beforeEach(() => {
    run = async () => ({ status: { name: 'RUNNING' }, startTime: new Date() });
  });

  it('is not reported while a run from before it still publishes', async () => {
    posts = first(4);
    run = async () => ({
      status: { name: 'RUNNING' },
      startTime: posts[0].createdAt,
    });
    await sweep();
    expect(notify).not.toHaveBeenCalled();
  });

  it('is reported when the post went out before and was moved', async () => {
    posts = first(4, { publishedAt: new Date(Date.now() - 48 * hour) });
    await sweep();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('is reported once when it was missed, with the next one', async () => {
    store.set('waiting:channel', reason);
    posts = first(4);
    await sweep();
    await sweep();
    expect(start).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][2]).toContain(reason);
    expect(notify.mock.calls[0][2]).toContain(
      new Date(posts[0].publishDate.getTime() + 7 * 24 * hour).toUTCString(),
    );
  });

  it.each([
    ['it can still go out', 1.9, {}],
    ['it went out and the post was edited', 4, { publishedAt: new Date() }],
    ['it had passed when the post was made', 4, { createdAt: new Date() }],
  ])('is not reported when %s', async (_, hours, more) => {
    posts = first(hours, more);
    await sweep();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('the hourly search', () => {
  const broken = async () => {
    throw new Error('broken');
  };

  it.each([
    ['the posts cannot be read', () => search.mockImplementation(broken)],
    ['a post cannot be started', () => start.mockImplementation(broken)],
    ['a post cannot be marked', () => changeState.mockImplementation(broken)],
  ])('is tried again, and never fails for good, when %s', async (_, fail) => {
    fail();
    posts = [late(1), late(48, { id: 'old' })];
    info.attempt = 1;
    await expect(sweep()).rejects.toThrow('broken');
    info.attempt = 3;
    await sweep();
  });

  it('goes on with the other posts after an error', async () => {
    changeState.mockImplementationOnce(broken);
    start.mockImplementationOnce(broken);
    posts = [
      late(48, { id: 'a' }),
      late(1, { id: 'b' }),
      late(48, { id: 'c' }),
      late(1, { id: 'd' }),
    ];
    await sweep();
    expect(changeState).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('starts every post, and ends soon, while Redis is down', async () => {
    jest.useFakeTimers();
    try {
      redis = new Promise(() => undefined);
      const other = { ...integration, id: 'other' };
      posts = [
        late(48, { id: 'old' }),
        late(4),
        late(5, { id: 'second', integration: other }),
        late(1, { id: 'third' }),
      ];
      const done = jest.fn();
      sweep().then(done);
      await jest.advanceTimersByTimeAsync(0);
      expect(start).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(60 * 1000);
      expect(done).toHaveBeenCalled();
      expect(changeState).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives up a post once after Redis was down for several searches', async () => {
    jest.useFakeTimers();
    try {
      let back: () => void;
      redis = new Promise((resolve) => (back = resolve));
      posts = [late(48)];
      for (let i = 0; i < 3; i++) {
        sweep();
        await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
      }
      back();
      await jest.advanceTimersByTimeAsync(0);
      expect(changeState).not.toHaveBeenCalled();
      await sweep();
      expect(changeState).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ends before its activity times out when a call never answers', async () => {
    jest.useFakeTimers();
    try {
      search.mockReturnValue(new Promise(() => undefined));
      const done = jest.fn();
      sweep().then(done);
      await jest.advanceTimersByTimeAsync(7 * 60 * 1000);
      expect(done).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2 * 60 * 1000);
      expect(done).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the hourly workflow', () => {
  beforeEach(() => {
    hours = 2;
    hourlySearch.mockRejectedValue(new Error('broken'));
  });

  it('goes on after a search that failed for good', async () => {
    patched.mockReturnValue(true);
    await expect(missingPostWorkflow()).rejects.toThrow('end of the test');
    expect(hourlySearch).toHaveBeenCalledTimes(3);
  });

  it('still ends in a run that failed before this change', async () => {
    patched.mockReturnValue(false);
    await expect(missingPostWorkflow()).rejects.toThrow('broken');
    expect(hourlySearch).toHaveBeenCalledTimes(1);
  });
});

describe('a repeating post that stops', () => {
  const repeating = { id: 'post', organizationId: 'org', intervalInDays: 7, integration };
  const stopped = expect.stringContaining('will not be posted again');
  const told = () =>
    expect(notify.mock.calls.map((p) => p[2])).toEqual([stopped]);

  it.each([
    ['no clear answer or a refusal', { cause: { type: 'bad_body' } }],
    ['a login that ended', { cause: { type: 'refresh_token' } }],
    ['a run that timed out', { cause: { timeoutType: 'START_TO_CLOSE' } }],
    ['no attempts left', 'Could not publish after several attempts'],
  ])('is reported after %s', async (_, err) => {
    await activity.changeState('post', 'ERROR', err, [repeating]);
    told();
  });

  it.each([
    ['an error that is tried again', { cause: { type: 'Error' } }, 'ERROR'],
    ['a second start', 'Already posted', 'ERROR'],
    ['a success', undefined, 'PUBLISHED'],
  ])('is not reported after %s', async (_, err, state) => {
    await activity.changeState('post', state, err, [repeating]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('is not reported for a post that does not repeat', async () => {
    await activity.changeState('post', 'ERROR', 'Channel disabled', [
      { ...repeating, intervalInDays: null },
    ]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps the error when the notice fails', async () => {
    notify.mockRejectedValue(new Error('mail'));
    await activity.changeState('post', 'ERROR', 'Channel disabled', [repeating]);
    expect(changeState).toHaveBeenCalledTimes(1);
  });

  describe('because its platform cannot renew the access', () => {
    const renew = () =>
      expect(
        activity.refreshTokenWithCause(integration, ''),
      ).rejects.toBeInstanceOf(RefreshLater);
    beforeEach(() => {
      info.workflowExecution.workflowId = 'post_post_k3J9sPq2Xa';
      current = { ...repeating, state: 'PUBLISHED' };
    });

    it('is reported at the last attempt only, and once', async () => {
      info.attempt = 1;
      await renew();
      expect(notify).not.toHaveBeenCalled();
      info.attempt = 3;
      await renew();
      await activity.changeState(
        'post',
        'ERROR',
        { cause: { type: 'RefreshLater' } },
        [repeating],
      );
      told();
    });

    it('is reported when it was edited long after its first date', async () => {
      current = { ...current, ...late(24 * 30), ...repeating, state: 'QUEUE' };
      await renew();
      told();
    });

    it.each([
      [
        'its first run, which the sweep starts again',
        { state: 'QUEUE', publishDate: new Date() },
      ],
      ['a post that does not repeat', { intervalInDays: null }],
    ])('is not reported for %s', async (_, more) => {
      current = { ...current, ...more };
      await renew();
      expect(notify).not.toHaveBeenCalled();
    });
  });
});

describe('the stored posts', () => {
  const findMany = jest.fn();
  const update = jest.fn();
  // the sources above already loaded their own stand-in for dayjs
  jest.resetModules();
  const { PostsRepository } = loadSource(
    'libraries/nestjs-libraries/src/database/prisma/posts/posts.repository.ts',
    {
      dayjs: Object.assign(() => undefined, {
        extend: () => undefined,
        utc: (date?: Date) => {
          let time = date ? new Date(date).getTime() : Date.now();
          const day = {
            subtract: (count: number, unit: 'day' | 'hour') => {
              time -= count * (unit === 'day' ? 24 : 1) * hour;
              return day;
            },
            toDate: () => new Date(time),
          };
          return day;
        },
      }),
    },
  );
  const repository = Object.create(PostsRepository.prototype);
  repository._post = { model: { post: { findMany, update } } };

  it('show why a post was given up', () => {
    const error = `${limits.LATE_POST_ERROR}: ${reason}`;
    expect(repository.curatedError(error, integration)).toBe(error);
    expect(repository.curatedError('No Post', integration)).toBe(null);
  });

  it('are only given up while they wait for the same date', async () => {
    const publishDate = new Date();
    await repository.changeState('post', 'ERROR', 'late', null, publishDate);
    await repository.changeState('post', 'ERROR', 'late');
    expect(update.mock.calls.map(([{ where }]) => where)).toEqual([
      { id: 'post', state: 'QUEUE', publishDate },
      { id: 'post' },
    ]);
  });

  it('are found on a stopped channel only to be given up', () => {
    repository.searchForMissingThreeHoursPosts();
    const { OR, publishDate } = findMany.mock.calls[0][0].where;
    expect(OR[0].integration).toMatchObject({ disabled: false });
    expect(OR[1]).toMatchObject({
      integration: { deletedAt: null },
      intervalInDays: null,
    });
    const hoursAgo = (date: Date) =>
      Math.round((Date.now() - date.getTime()) / hour);
    expect(hoursAgo(OR[1].publishDate.lt)).toBe(47);
    expect(hoursAgo(publishDate.gte)).toBe(72);
  });
});
