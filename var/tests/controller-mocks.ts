import { readFileSync } from 'fs';
import { resolve } from 'path';

// Loads the actual controller/service source without booting Nest, Prisma,
// Redis, Temporal or workers. Only module imports and decorators are stubbed;
// method bodies are never copied. Carried over from kafo/v2.25.3 var/tests.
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
  getStatus() {
    return this.status;
  }
}

export const TestHttpStatus = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  INTERNAL_SERVER_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
};

export class TestNotFoundException extends TestHttpException {
  constructor(message = 'Not Found') {
    super(message, 404);
  }
}

export function loadSource(
  relative: string,
  overrides: Record<string, any> = {},
  preserve: ReadonlySet<string> = new Set(),
) {
  const path = resolve(__dirname, '../..', relative);
  const noOp = () => () => undefined;
  const stub = new Proxy(
    {},
    { get: (_target, key) => (key === '__esModule' ? false : noOp) },
  );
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
              {
                HttpException: TestHttpException,
                HttpStatus: TestHttpStatus,
                NotFoundException: TestNotFoundException,
              },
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

// Controller tests that assert `instanceof` on provider errors keep the real
// error classes; every other import stays stubbed.
export function loadController(
  relative: string,
  overrides: Record<string, any> = {},
) {
  return loadSource(
    relative,
    overrides,
    new Set([
      '@gitroom/nestjs-libraries/integrations/social.abstract',
      '@gitroom/nestjs-libraries/integrations/social/tiktok.creator-info.error',
    ]),
  );
}
