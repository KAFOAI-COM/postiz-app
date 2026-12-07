module.exports = {
  rootDir: '../..',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/var/tests/*.spec.ts'],
  moduleNameMapper: {
    '^@gitroom/nestjs-libraries/integrations/oauth-return-flow$':
      '<rootDir>/libraries/nestjs-libraries/src/integrations/oauth-return-flow.ts',
    '^@gitroom/nestjs-libraries/integrations/social.abstract$':
      '<rootDir>/libraries/nestjs-libraries/src/integrations/social.abstract.ts',
    '^@gitroom/nestjs-libraries/integrations/dashboard.function.decorator$':
      '<rootDir>/libraries/nestjs-libraries/src/integrations/dashboard.function.decorator.ts',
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
