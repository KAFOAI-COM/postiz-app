import { readFileSync } from 'fs';
import { resolve } from 'path';

// Load actual controller methods without booting Nest, Prisma, Redis or workers.
// Only module imports/decorators are stubbed; method bodies are never copied.
export class TestHttpException extends Error {
  constructor(
    public response: any,
    public status: number,
  ) {
    super(
      typeof response === 'string'
        ? response
        : response.msg || 'Request failed',
    );
  }
}
export function loadController(
  relative: string,
  overrides: Record<string, any> = {},
) {
  const path = resolve(__dirname, '../..', relative);
  const noOp = () => () => undefined;
  const stub = new Proxy(
    {},
    { get: (_target, key) => (key === '__esModule' ? false : noOp) },
  );
  const preserve = new Set([
    '@gitroom/nestjs-libraries/integrations/social.abstract',
    '@gitroom/nestjs-libraries/integrations/social/tiktok.creator-info.error',
    '@gitroom/nestjs-libraries/integrations/oauth-return-flow',
  ]);
  for (const match of readFileSync(path, 'utf8').matchAll(
    /from ['"]([^'"]+)['"]/g,
  )) {
    const module = match[1];
    if (preserve.has(module)) continue;
    jest.doMock(
      module,
      () =>
        overrides[module] ||
        (module === '@nestjs/common'
          ? new Proxy(
              { HttpException: TestHttpException },
              {
                get: (target: any, key) =>
                  key in target
                    ? target[key]
                    : key === '__esModule'
                      ? false
                      : noOp,
              },
            )
          : module === '@sentry/nestjs'
            ? { metrics: { count: jest.fn() } }
            : stub),
      { virtual: true },
    );
  }
  return require(path);
}
