import { loadSource } from './controller-mocks';

// Regression guards for behaviour LastTable relies on in upstream v2.26.2, which
// this fork must keep: a draft never starts the publishing workflow, and one
// request can save posts for several channels, one after the other (not atomic,
// so an error part-way leaves the earlier channels saved).

const fakeDayjs: any = Object.assign(
  (date?: string) => ({
    toDate: () => new Date(date ?? '2026-01-01T00:00:00Z'),
    format: () => '2026-01-01T00:00:00',
  }),
  { extend: () => undefined },
);

class FakeTypedSearchAttributes {
  constructor(public attributes: unknown) {}
}

// One uuid stand-in for both files: every call returns a new id
let uuidCount = 0;
const uuid = { v4: () => `uuid-${++uuidCount}` };

const { PostsService } = loadSource(
  'libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts',
  {
    '@temporalio/common': { TypedSearchAttributes: FakeTypedSearchAttributes },
    uuid,
    dayjs: fakeDayjs,
  },
);
const { PostsRepository } = loadSource(
  'libraries/nestjs-libraries/src/database/prisma/posts/posts.repository.ts',
  { uuid, dayjs: fakeDayjs },
);

// createPost starts workflows without awaiting them
const settle = () => new Promise((resolve) => setImmediate(resolve));

function makeService() {
  const workflow = {
    list: jest.fn(() => (async function* () {})()),
    start: jest.fn(async () => undefined),
  };
  const service = Object.create(PostsService.prototype);
  service._temporalService = {
    client: {
      getRawClient: () => ({ workflow }),
      getWorkflowHandle: jest.fn(),
    },
  };
  service._postRepository = {
    countPostsOfOtherOrganizations: jest.fn(async () => 0),
    getAnchoredCommentsForPost: jest.fn(async () => []),
    createOrUpdatePost: jest.fn(),
  };
  service._integrationManager = { getSocialIntegration: () => ({}) };
  service._shortLinkService = { convertTextToShortLinks: jest.fn() };
  service._automationService = {
    canAttach: jest.fn(async () => true),
    subscribeIntegration: jest.fn(async () => undefined),
  };
  return { service, workflow };
}

// One existing library media item, reused by every channel without an upload
const MEDIA = { id: 'media-1', path: 'https://media.example/uploads/m1.jpg' };

const channelPost = (type: string, integration: string, image: any[] = []) => ({
  integration: { id: integration },
  settings: { __type: type },
  value: [{ content: `Hello from ${integration}`, image }],
});

const saved = (state: string) => (_type: string, _org: string, _date: string, post: any) =>
  Promise.resolve({
    previousPost: undefined,
    posts: [{ id: `post-${post.integration.id}`, state }],
  });

describe('DRAFT guard (PostsService.startWorkflow)', () => {
  it('clears running workflows but never starts publishing for a DRAFT', async () => {
    const { service, workflow } = makeService();
    await service.startWorkflow('facebook', 'post-1', 'org-1', 'DRAFT');
    expect(workflow.list).toHaveBeenCalledTimes(1);
    expect(workflow.start).not.toHaveBeenCalled();
  });

  // Existing upstream behaviour, documented rather than changed: the guard
  // stops publication from starting, it does not make a DRAFT side-effect free
  it('still ends a running workflow of the post before the DRAFT return (existing caveat)', async () => {
    const { service, workflow } = makeService();
    const terminate = jest.fn(async () => undefined);
    workflow.list.mockImplementation(() =>
      (async function* () {
        yield { workflowId: 'post_post-1' };
      })(),
    );
    service._temporalService.client.getWorkflowHandle.mockResolvedValue({
      describe: async () => ({ status: { name: 'RUNNING' } }),
      terminate,
    });
    await service.startWorkflow('facebook', 'post-1', 'org-1', 'DRAFT');
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(workflow.start).not.toHaveBeenCalled();
  });

  it('starts the publishing workflow for a queued post (control)', async () => {
    const { service, workflow } = makeService();
    await service.startWorkflow('facebook', 'post-1', 'org-1', 'QUEUE');
    expect(workflow.start).toHaveBeenCalledTimes(1);
    expect(workflow.start).toHaveBeenCalledWith(
      'postWorkflowV112',
      expect.objectContaining({ workflowId: 'post_post-1' }),
    );
  });
});

describe('draft type is stored as DRAFT (PostsRepository.createOrUpdatePost)', () => {
  function makeRepository() {
    const upsert = jest.fn(async ({ create }: any) => ({ id: 'post-1', ...create }));
    const repository = Object.create(PostsRepository.prototype);
    repository._post = {
      model: { post: { findFirst: jest.fn(), upsert, update: jest.fn(), updateMany: jest.fn() } },
    };
    repository._tagsPosts = { model: { tagsPosts: { deleteMany: jest.fn() } } };
    repository._tags = { model: { tags: { findMany: jest.fn(async () => []) } } };
    return { repository, upsert };
  }

  it.each([
    ['draft', 'DRAFT'],
    ['schedule', 'QUEUE'],
    ['now', 'QUEUE'],
  ])('maps %s to %s', async (type, state) => {
    const { repository, upsert } = makeRepository();
    const { posts } = await repository.createOrUpdatePost(
      type,
      'org-1',
      '2026-01-01T10:00:00',
      channelPost('facebook', 'int-fb'),
      [],
      'API',
    );
    expect(upsert.mock.calls[0][0].create.state).toBe(state);
    expect(upsert.mock.calls[0][0].update.state).toBe(state);
    expect(posts[0].state).toBe(state);
  });

  it('gives each channel its own group inside the shared batch', async () => {
    const { repository, upsert } = makeRepository();
    for (const integration of ['int-fb', 'int-ig']) {
      await repository.createOrUpdatePost(
        'draft',
        'org-1',
        '2026-01-01T10:00:00',
        channelPost('facebook', integration, [MEDIA]),
        [],
        'API',
        undefined,
        false,
        'batch-1',
      );
    }
    const created = upsert.mock.calls.map((call: any[]) => call[0].create);
    expect(created.map((row: any) => row.batchId)).toEqual(['batch-1', 'batch-1']);
    expect(created[0].group).not.toEqual(created[1].group);
    expect(created.map((row: any) => row.image)).toEqual([
      JSON.stringify([MEDIA]),
      JSON.stringify([MEDIA]),
    ]);
  });
});

describe('multi-channel posts (PostsService.createPost)', () => {
  it('saves a draft for each channel in order and starts no publishing', async () => {
    const { service, workflow } = makeService();
    service._postRepository.createOrUpdatePost.mockImplementation(saved('DRAFT'));

    const result = await service.createPost(
      'org-1',
      {
        type: 'draft',
        date: '2026-01-01T10:00:00',
        shortLink: false,
        tags: [],
        posts: [
          channelPost('facebook', 'int-fb', [MEDIA]),
          channelPost('instagram', 'int-ig', [MEDIA]),
        ],
      },
      'API',
    );
    await settle();

    const calls = service._postRepository.createOrUpdatePost.mock.calls;
    expect(calls.map((call: any[]) => [call[0], call[3].integration.id])).toEqual([
      ['draft', 'int-fb'],
      ['draft', 'int-ig'],
    ]);
    // one batch for the request, the same media reference for every channel
    expect(calls[0][8]).toMatch(/^uuid-\d+$/);
    expect(calls[1][8]).toBe(calls[0][8]);
    expect(calls.map((call: any[]) => call[3].value[0].image)).toEqual([[MEDIA], [MEDIA]]);
    expect(result).toEqual([
      { postId: 'post-int-fb', integration: 'int-fb' },
      { postId: 'post-int-ig', integration: 'int-ig' },
    ]);
    expect(workflow.list).toHaveBeenCalledTimes(2);
    expect(workflow.start).not.toHaveBeenCalled();
    expect(service._automationService.subscribeIntegration).not.toHaveBeenCalled();
  });

  it('is not atomic: an error on the second channel leaves the first saved', async () => {
    const { service, workflow } = makeService();
    service._postRepository.createOrUpdatePost
      .mockImplementationOnce(saved('DRAFT'))
      .mockRejectedValueOnce(new Error('second channel failed'));

    await expect(
      service.createPost(
        'org-1',
        {
          type: 'draft',
          date: '2026-01-01T10:00:00',
          shortLink: false,
          tags: [],
          posts: [channelPost('facebook', 'int-fb'), channelPost('x', 'int-x')],
        },
        'API',
      ),
    ).rejects.toThrow('second channel failed');
    await settle();

    expect(service._postRepository.createOrUpdatePost).toHaveBeenCalledTimes(2);
    expect(workflow.start).not.toHaveBeenCalled();
  });

  it('still subscribes a requested automation on a draft (existing caveat)', async () => {
    const { service, workflow } = makeService();
    service._postRepository.createOrUpdatePost.mockImplementation(saved('DRAFT'));

    await service.createPost(
      'org-1',
      {
        type: 'draft',
        date: '2026-01-01T10:00:00',
        shortLink: false,
        tags: [],
        posts: [{ ...channelPost('facebook', 'int-fb'), automationId: 'auto-1' }],
      },
      'API',
    );
    await settle();

    expect(service._automationService.subscribeIntegration).toHaveBeenCalledWith(
      'org-1',
      'int-fb',
    );
    expect(workflow.start).not.toHaveBeenCalled();
  });

  it('starts one publishing workflow per channel for a scheduled post (control)', async () => {
    const { service, workflow } = makeService();
    service._postRepository.createOrUpdatePost.mockImplementation(saved('QUEUE'));

    await service.createPost(
      'org-1',
      {
        type: 'schedule',
        date: '2026-01-01T10:00:00',
        shortLink: false,
        tags: [],
        posts: [channelPost('facebook', 'int-fb'), channelPost('instagram', 'int-ig')],
      },
      'API',
    );
    await settle();

    expect(workflow.start.mock.calls.map((call: any[]) => call[1].workflowId)).toEqual([
      'post_post-int-fb',
      'post_post-int-ig',
    ]);
  });
});
