import 'reflect-metadata';
jest.mock('sharp', () => jest.fn(), { virtual: true });
jest.mock('@gitroom/helpers/utils/timer', () => ({ timer: jest.fn() }), {
  virtual: true,
});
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
import {
  RefreshToken,
  ToolRefusedError,
} from '../../libraries/nestjs-libraries/src/integrations/social.abstract';
import { TikTokCreatorInfoError } from '../../libraries/nestjs-libraries/src/integrations/social/tiktok.creator-info.error';
import { loadController } from './controller-mocks';
const providers: any[] = [];
const { PublicIntegrationsController } = loadController(
  'apps/backend/src/public-api/routes/v1/public.integrations.controller.ts',
  {
    '@gitroom/nestjs-libraries/integrations/integration.manager': {
      socialIntegrationList: providers,
    },
  },
);
function fixture() {
  const integration = {
    id: 'channel',
    providerIdentifier: 'tiktok',
    token: 'old-token',
    internalId: 'creator',
  };
  const provider = { identifier: 'tiktok', creatorInfo: jest.fn() };
  providers.splice(0, providers.length, provider);
  const integrations = {
    getIntegrationById: jest.fn().mockResolvedValue(integration),
    disconnectChannel: jest.fn(),
  };
  const refresh = {
    refresh: jest.fn().mockResolvedValue({ accessToken: 'new-token' }),
  };
  const manager = {
    getAllTools: () => ({ tiktok: [{ methodName: 'creatorInfo' }] }),
  };
  const controller = new PublicIntegrationsController(
    integrations,
    null,
    null,
    null,
    manager,
    refresh,
  );
  const run = () =>
    controller.triggerIntegrationTool({ id: 'org' }, 'channel', {
      methodName: 'creatorInfo',
      data: {},
    });
  return { provider, integrations, refresh, run };
}
const expired = () => new RefreshToken('tiktok', '{}', '{}', 'Expired');
it('uses the real public controller to refresh once and retry with the new stored token', async () => {
  const f = fixture();
  f.provider.creatorInfo
    .mockRejectedValueOnce(expired())
    .mockResolvedValueOnce({ creator_nickname: 'creator' });
  expect(await f.run()).toEqual({ output: { creator_nickname: 'creator' } });
  expect(f.refresh.refresh).toHaveBeenCalledTimes(1);
  expect(f.provider.creatorInfo.mock.calls.map((c: any[]) => c[0])).toEqual([
    'old-token',
    'new-token',
  ]);
  expect(f.integrations.getIntegrationById).toHaveBeenCalledWith(
    'org',
    'channel',
  );
});
it('stops after the refreshed token is rejected instead of looping', async () => {
  const f = fixture();
  f.provider.creatorInfo.mockRejectedValue(expired());
  await expect(f.run()).rejects.toMatchObject({
    status: 401,
    response: { code: 'reconnect_required' },
  });
  expect(f.refresh.refresh).toHaveBeenCalledTimes(1);
  expect(f.provider.creatorInfo).toHaveBeenCalledTimes(2);
});
it('disconnects when token refresh fails', async () => {
  const f = fixture();
  f.provider.creatorInfo.mockRejectedValue(expired());
  f.refresh.refresh.mockResolvedValue(false);
  await expect(f.run()).rejects.toMatchObject({ status: 401 });
  expect(f.integrations.disconnectChannel).toHaveBeenCalledWith(
    'org',
    expect.anything(),
  );
});
it('projects fixed posting-ban reasons as 403 without refreshing', async () => {
  const f = fixture();
  f.provider.creatorInfo.mockRejectedValue(
    new TikTokCreatorInfoError('spam_risk_user_banned_from_posting'),
  );
  await expect(f.run()).rejects.toMatchObject({
    status: 403,
    response: {
      code: 'spam_risk_user_banned_from_posting',
      msg: 'TikTok does not allow this account to post',
    },
  });
  expect(f.refresh.refresh).not.toHaveBeenCalled();
});
it('projects any provider-neutral tool refusal as 403 without refreshing', async () => {
  const f = fixture();
  f.provider.creatorInfo.mockRejectedValue(
    new ToolRefusedError('The provider refused this request', 'refused'),
  );
  await expect(f.run()).rejects.toMatchObject({
    status: 403,
    response: { code: 'refused', msg: 'The provider refused this request' },
  });
  expect(f.refresh.refresh).not.toHaveBeenCalled();
});
it('rejects an org-scoped missing channel without calling any provider', async () => {
  const f = fixture();
  f.integrations.getIntegrationById.mockResolvedValue(null);
  await expect(f.run()).rejects.toMatchObject({ status: 404 });
  expect(f.provider.creatorInfo).not.toHaveBeenCalled();
});
