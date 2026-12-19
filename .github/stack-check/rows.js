const { PrismaClient } = require('/app/node_modules/@prisma/client'); const p = new PrismaClient();
(async () => {
  if (process.env.EXPIRE) await p.integration.updateMany({ where: { providerIdentifier: 'youtube', deletedAt: null }, data: { tokenExpiration: new Date(Date.now() - 60000) } });
  const channels = await p.integration.findMany({ where: { providerIdentifier: 'youtube' }, orderBy: { createdAt: 'asc' }, select: { id: true, internalId: true, name: true, token: true, refreshToken: true, inBetweenSteps: true, refreshNeeded: true, disabled: true, deletedAt: true, tokenExpiration: true } });
  const posts = await p.post.findMany({ select: { id: true, state: true, error: true, releaseURL: true, integrationId: true } });
  process.stdout.write('ROWS' + JSON.stringify({ channels, posts, users: await p.user.count(), orgs: await p.organization.count() }), () => process.exit(0));
})();
