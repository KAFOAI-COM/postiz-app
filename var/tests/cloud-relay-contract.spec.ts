import { z } from 'zod';
import { loadSource } from './controller-mocks';

// Postiz Cloud relays the MCP connection of a self-hosted Postiz and checks
// every answer against its own outputSchema (mcp.relay.service.ts). An answer
// that misses a field it requires comes back to the person as "Your Postiz
// instance answered <tool> in a format this connection does not know, update
// the instance to the latest Postiz version". These are the output shapes
// upstream v2.30.0 (gitroomhq/postiz-app 9b382b32, 18 Dec 2026) requires;
// integrationPicture became required on 11 Dec (0197185d), reconnectSuggested
// on 14 Dec (ff98d98e) and note on 16 Dec (a46b9780).
const cloudIntegrationList = z.object({
  output: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      picture: z.string(),
      platform: z.string(),
      reconnectSuggested: z.boolean(),
    }),
  ),
});

const cloudPostsList = z.object({
  output: z.object({
    posts: z.array(
      z.object({
        id: z.string(),
        publishDate: z.string(),
        state: z.string(),
        error: z.string().nullable(),
        note: z.string().nullable(),
        content: z.string(),
        settings: z.any(),
        group: z.string(),
        integrationId: z.string(),
        platform: z.string(),
        integrationName: z.string(),
        integrationPicture: z.string().nullable(),
      }),
    ),
  }),
});

// The real tool sources, with zod and dayjs kept and createTool returning the
// definition so its execute and outputSchema can be called directly.
const loadTool = (relative: string) =>
  loadSource(
    relative,
    {
      '@mastra/core/tools': { createTool: (definition: any) => definition },
      '@gitroom/nestjs-libraries/chat/auth.context': {
        checkAuth: () => undefined,
      },
    },
    new Set(['zod', 'dayjs', 'dayjs/plugin/utc']),
  );

const context = {
  requestContext: { get: () => JSON.stringify({ id: 'org' }) },
};

describe('Postiz Cloud relay output contract', () => {
  it('integrationList answers with reconnectSuggested on every channel', async () => {
    const { IntegrationListTool } = loadTool(
      'libraries/nestjs-libraries/src/chat/tools/integration.list.tool.ts',
    );
    const integrations = {
      getIntegrationsList: jest.fn().mockResolvedValue([
        {
          id: 'facebook-channel',
          name: 'Page',
          customName: null,
          picture: 'https://postiz.example.com/uploads/page.png',
          providerIdentifier: 'facebook',
          disabled: false,
          profile: 'page',
          type: 'social',
          customer: null,
        },
        {
          id: 'x-channel',
          name: 'Account',
          customName: 'Renamed',
          picture: null,
          providerIdentifier: 'x',
          disabled: true,
          profile: 'account',
          type: 'social',
          customer: { id: 'customer', name: 'Customer' },
        },
      ]),
      reconnectSuggested: jest.fn((p: any) => p.id === 'facebook-channel'),
    };
    const tool = new IntegrationListTool(integrations).run();

    const result = await tool.execute({}, context);

    expect(integrations.getIntegrationsList).toHaveBeenCalledWith('org');
    expect(cloudIntegrationList.safeParse(result).success).toBe(true);
    expect(tool.outputSchema.safeParse(result).success).toBe(true);
    expect(result.output.map((p: any) => p.reconnectSuggested)).toEqual([
      true,
      false,
    ]);
  });

  it('postsListTool answers with integrationPicture and note, null when there is none', async () => {
    const { PostsListTool } = loadTool(
      'libraries/nestjs-libraries/src/chat/tools/posts.list.tool.ts',
    );
    const post = {
      publishDate: new Date('2027-01-05T10:00:00Z'),
      state: 'DRAFT',
      error: null,
      content: 'content',
      settings: '{"__type":"facebook"}',
      group: 'group',
    };
    const posts = {
      getPosts: jest.fn().mockResolvedValue([
        {
          ...post,
          id: 'with-picture',
          integration: {
            id: 'facebook-channel',
            providerIdentifier: 'facebook',
            name: 'Page',
            picture: 'https://postiz.example.com/uploads/page.png',
          },
        },
        {
          ...post,
          id: 'without-picture',
          note: 'The comments were not posted',
          integration: {
            id: 'x-channel',
            providerIdentifier: 'x',
            name: 'Account',
            picture: null,
          },
        },
      ]),
    };
    const tool = new PostsListTool(posts).run();

    const result = await tool.execute(
      { startDate: '2027-01-01T00:00:00', endDate: '2027-02-01T00:00:00' },
      context,
    );

    expect(cloudPostsList.safeParse(result).success).toBe(true);
    expect(tool.outputSchema.safeParse(result).success).toBe(true);
    expect(
      result.output.posts.map((p: any) => p.integrationPicture),
    ).toEqual(['https://postiz.example.com/uploads/page.png', null]);
    expect(result.output.posts.map((p: any) => p.note)).toEqual([
      null,
      'The comments were not posted',
    ]);
  });

  it('an empty posts list still matches', async () => {
    const { PostsListTool } = loadTool(
      'libraries/nestjs-libraries/src/chat/tools/posts.list.tool.ts',
    );
    const tool = new PostsListTool({
      getPosts: jest.fn().mockResolvedValue([]),
    }).run();

    const result = await tool.execute(
      { startDate: '2027-01-01T00:00:00', endDate: '2027-02-01T00:00:00' },
      context,
    );

    expect(result).toEqual({ output: { posts: [] } });
    expect(cloudPostsList.safeParse(result).success).toBe(true);
  });

  it('the answers without the new fields are what the relay refuses', () => {
    expect(
      cloudIntegrationList.safeParse({
        output: [{ id: 'a', name: 'b', picture: 'c', platform: 'x' }],
      }).success,
    ).toBe(false);
    expect(
      cloudPostsList.safeParse({
        output: {
          posts: [
            {
              id: 'a',
              publishDate: '2027-01-05T10:00:00',
              state: 'DRAFT',
              error: null,
              content: '',
              settings: {},
              group: 'g',
              integrationId: 'i',
              platform: 'x',
              integrationName: 'n',
              integrationPicture: null,
            },
          ],
        },
      }).success,
    ).toBe(false);
  });
});
