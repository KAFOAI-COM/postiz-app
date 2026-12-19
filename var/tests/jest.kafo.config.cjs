// Focused fork tests (KAFOAI-COM/postiz-app): connect-link return-address
// allowlist, DRAFT / multi-channel regressions, the YouTube channel owner check and
// token renewal,
// the TikTok creatorInfo
// public tool and the MCP output shapes Postiz Cloud's relay requires. Run with
// `pnpm run test:kafo`. Sources are loaded with their imports stubbed
// (var/tests/controller-mocks.ts), so no database, Redis or Temporal is used.
module.exports = {
  rootDir: '../..',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/var/tests/*.spec.ts'],
  // Real sources for the small libraries the TikTok provider tests load.
  moduleNameMapper: {
    '^@gitroom/nestjs-libraries/integrations/social.abstract$':
      '<rootDir>/libraries/nestjs-libraries/src/integrations/social.abstract.ts',
    '^@gitroom/nestjs-libraries/integrations/dashboard.function.decorator$':
      '<rootDir>/libraries/nestjs-libraries/src/integrations/dashboard.function.decorator.ts',
    '^@gitroom/nestjs-libraries/integrations/social/facebook.provider$':
      '<rootDir>/libraries/nestjs-libraries/src/integrations/social/facebook.provider.ts',
    '^@gitroom/nestjs-libraries/integrations/social/tiktok.creator-info.error$':
      '<rootDir>/libraries/nestjs-libraries/src/integrations/social/tiktok.creator-info.error.ts',
    '^@gitroom/helpers/utils/has.extension$':
      '<rootDir>/libraries/helpers/src/utils/has.extension.ts',
    '^@gitroom/nestjs-libraries/integrations/tool.decorator$':
      '<rootDir>/libraries/nestjs-libraries/src/integrations/tool.decorator.ts',
    '^@gitroom/nestjs-libraries/chat/rules.description.decorator$':
      '<rootDir>/libraries/nestjs-libraries/src/chat/rules.description.decorator.ts',
  },
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: {
          isolatedModules: true,
          emitDecoratorMetadata: false,
          module: 'commonjs',
          target: 'es2022',
          experimentalDecorators: true,
          esModuleInterop: true,
          importHelpers: false,
        },
      },
    ],
  },
};
