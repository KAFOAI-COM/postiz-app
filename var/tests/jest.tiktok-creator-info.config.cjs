module.exports = {
  rootDir: '../..',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/var/tests/tiktok.creator-info.spec.ts'],
  moduleNameMapper: {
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
        isolatedModules: true,
        tsconfig: {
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
