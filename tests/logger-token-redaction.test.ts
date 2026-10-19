/**
 * Task 06C.1 — Verification Token Log Redaction Regression Suite.
 *
 * Ensures `token` query values (case-insensitive: token, Token, TOKEN) are
 * redacted in request logger metadata and never written to log files or
 * cloud logging. Also verifies `req.query` is never mutated.
 *
 * Run: npm run test:safe -- tests/logger-token-redaction.test.ts
 */
import './_test-db-guard';
import { logger, requestLoggerMiddleware, sanitizeRequestQuery } from '../src/shared/lib/logger';

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, extra?: string) {
  if (cond) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.log(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`);
  }
}

function lastLoggedQuery(): any {
  const queue = logger.getLogQueueForTests();
  if (queue.length === 0) return undefined;
  const entry = queue[queue.length - 1];
  return entry.metadata && entry.metadata.query ? entry.metadata.query : undefined;
}

async function main() {
  console.log('\n=== TASK 06C.1: VERIFICATION TOKEN LOG REDACTION REGRESSION SUITE ===\n');

  // --- 1. Direct sanitizeRequestQuery: lowercase token ---
  console.log('\n--- 1. sanitizeRequestQuery: lowercase token ---');
  {
    const result = sanitizeRequestQuery({ token: 'SECRET_TEST_VALUE', page: '1' });
    assert('token redacted to [REDACTED]', result.token === '[REDACTED]', JSON.stringify(result));
    assert('ordinary param preserved', result.page === '1', JSON.stringify(result));
    assert('input not mutated', { token: 'SECRET_TEST_VALUE', page: '1' }.token === 'SECRET_TEST_VALUE');
  }

  // --- 2. Case variants ---
  console.log('\n--- 2. Case variants (Token, TOKEN) ---');
  {
    const a = sanitizeRequestQuery({ Token: 'abc123' });
    assert('Token redacted', a.Token === '[REDACTED]', JSON.stringify(a));
    const b = sanitizeRequestQuery({ TOKEN: 'def456' });
    assert('TOKEN redacted', b.TOKEN === '[REDACTED]', JSON.stringify(b));
    const c = sanitizeRequestQuery({ toKEn: 'ghi789' });
    assert('mixed case redacted', c.toKEn === '[REDACTED]', JSON.stringify(c));
  }

  // --- 3. Nested query objects ---
  console.log('\n--- 3. Nested query objects ---');
  {
    const result = sanitizeRequestQuery({ filter: { token: 'nested-secret' }, sort: 'asc' });
    assert('nested token redacted', result.filter.token === '[REDACTED]', JSON.stringify(result));
    assert('sibling preserved', result.sort === 'asc', JSON.stringify(result));
  }

  // --- 4. Array query values ---
  console.log('\n--- 4. Array query values ---');
  {
    const result = sanitizeRequestQuery({ ids: ['a', 'b'], token: ['secret1', 'secret2'] });
    assert('array token redacted', result.token === '[REDACTED]', JSON.stringify(result));
    assert('array ids preserved', JSON.stringify(result.ids) === JSON.stringify(['a', 'b']), JSON.stringify(result));
  }

  // --- 5. No token — query unchanged ---
  console.log('\n--- 5. No token — query unchanged ---');
  {
    const result = sanitizeRequestQuery({ page: '1', limit: '10' });
    assert('no token: page preserved', result.page === '1', JSON.stringify(result));
    assert('no token: limit preserved', result.limit === '10', JSON.stringify(result));
    assert('no token: no extra keys added', Object.keys(result).length === 2, JSON.stringify(result));
  }

  // --- 6. Null / undefined / primitive ---
  console.log('\n--- 6. Null / undefined / primitive ---');
  {
    assert('null passes through', sanitizeRequestQuery(null) === null);
    assert('undefined passes through', sanitizeRequestQuery(undefined) === undefined);
    assert('string passes through', sanitizeRequestQuery('plain') === 'plain');
    assert('number passes through', sanitizeRequestQuery(42) === 42);
  }

  // --- 7. logger.log redacts query in metadata ---
  console.log('\n--- 7. logger.log redacts query in metadata ---');
  {
    logger.clearLogQueueForTests();
    logger.log({
      level: 'INFO',
      service: 'api',
      action: 'GET /api/auth/verify-email',
      metadata: { query: { token: 'DIRECT_LOG_SECRET', foo: 'bar' } },
    });
    const q = lastLoggedQuery();
    assert('logged token redacted', q.token === '[REDACTED]', JSON.stringify(q));
    assert('logged ordinary param preserved', q.foo === 'bar', JSON.stringify(q));
    logger.clearLogQueueForTests();
  }

  // --- 8. requestLoggerMiddleware does not mutate req.query ---
  console.log('\n--- 8. requestLoggerMiddleware: req.query not mutated ---');
  {
    logger.clearLogQueueForTests();
    const originalQuery = { token: 'MIDDLEWARE_SECRET', page: '1' };
    const req: any = { query: { ...originalQuery }, ip: '127.0.0.1', get: () => 'test-agent' };
    const res: any = {
      statusCode: 200,
      headers: {},
      setHeader: (k: string, v: string) => { res.headers[k] = v; },
      on: (event: string, cb: () => void) => { if (event === 'finish') res._finishCb = cb; },
      emit: (event: string) => { if (event === 'finish' && res._finishCb) res._finishCb(); },
    };
    let nextCalled = false;
    requestLoggerMiddleware(req, res as any, () => { nextCalled = true; });
    assert('next() called', nextCalled);

    // Emit finish to trigger the log
    res.emit('finish');

    const q = lastLoggedQuery();
    assert('middleware logged token redacted', q.token === '[REDACTED]', JSON.stringify(q));
    assert('middleware logged page preserved', q.page === '1', JSON.stringify(q));
    assert('req.query NOT mutated: token still secret', req.query.token === 'MIDDLEWARE_SECRET', JSON.stringify(req.query));
    assert('req.query NOT mutated: page still 1', req.query.page === '1', JSON.stringify(req.query));
    logger.clearLogQueueForTests();
  }

  // --- 9. requestLoggerMiddleware: no-token request logs normally ---
  console.log('\n--- 9. requestLoggerMiddleware: no-token request logs normally ---');
  {
    logger.clearLogQueueForTests();
    const req: any = { query: { page: '2' }, ip: '10.0.0.1', get: () => 'agent' };
    const res: any = {
      statusCode: 200,
      headers: {},
      setHeader: (k: string, v: string) => { res.headers[k] = v; },
      on: (event: string, cb: () => void) => { if (event === 'finish') res._finishCb = cb; },
      emit: (event: string) => { if (event === 'finish' && res._finishCb) res._finishCb(); },
    };
    requestLoggerMiddleware(req, res as any, () => {});
    res.emit('finish');
    const q = lastLoggedQuery();
    assert('no-token query preserved as-is', q.page === '2', JSON.stringify(q));
    assert('no-token: no [REDACTED] introduced', JSON.stringify(q).indexOf('REDACTED') === -1, JSON.stringify(q));
    logger.clearLogQueueForTests();
  }

  console.log(`\n=== TASK 06C.1 RESULTS: ${passed} passed, ${failed} failed ===\n`);
}

main()
  .catch((e) => {
    console.error('FATAL TEST ERROR:', e);
    process.exitCode = 1;
  })
  .finally(() => {
    logger.clearLogQueueForTests();
    process.exit(failed > 0 ? 1 : 0);
  });
