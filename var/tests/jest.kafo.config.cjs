// Focused fork tests (KAFOAI-COM/postiz-app): connect-link return-address
// allowlist plus DRAFT / multi-channel regressions. Run with
// `pnpm run test:kafo`. Sources are loaded with their imports stubbed
// (var/tests/controller-mocks.ts), so no database, Redis or Temporal is used.
module.exports = {
  rootDir: '../..',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/var/tests/*.spec.ts'],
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
