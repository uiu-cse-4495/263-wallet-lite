const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');

test('backend refuses to start without an application JWT secret', () => {
  const result = spawnSync(process.execPath, ['-e', "require('./src/server')"], {
    cwd: `${__dirname}/..`,
    env: {
      ...process.env,
      APP_JWT_SECRET: '',
      CONTEXT_SIGNING_SECRET: 'test-context-secret',
      TEAM_DATABASE_ADMIN_URL: 'postgres://wallet_test:wallet_test@127.0.0.1:1/postgres',
    },
    encoding: 'utf8',
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /APP_JWT_SECRET is required/);
});

test('production mode blocks test-only internal routes even when explicitly enabled', async () => {
  process.env.NODE_ENV = 'production';
  process.env.APP_JWT_SECRET = 'deployment-safety-test-app-secret';
  process.env.CONTEXT_SIGNING_SECRET = 'deployment-safety-test-context-secret';
  process.env.TEAM_DATABASE_ADMIN_URL =
    'postgres://wallet_test:wallet_test@127.0.0.1:1/postgres';
  process.env.WALLET_ENABLE_TEST_ENDPOINTS = 'true';

  const { app, dbRouter } = require('../src/server');
  const server = await new Promise((resolve, reject) => {
    const listening = app.listen(0, () => resolve(listening));
    listening.once('error', reject);
  });
  const context = jwt.sign(
    {
      offeringId: 'wallet-test',
      teamId: 'wallet-test-team',
      studentId: 'wallet-test-student',
      databaseName: 'wallet_test_team',
      requestId: randomUUID(),
    },
    process.env.CONTEXT_SIGNING_SECRET,
    { algorithm: 'HS256', issuer: 'stqa-gateway', expiresIn: '10m' },
  );
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const health = await fetch(`${base}/_internal/health`);
    assert.equal(health.status, 200);

    for (const [path, method] of [
      ['/_internal/db-state', 'GET'],
      ['/_internal/reset-database', 'POST'],
      ['/_internal/clock', 'POST'],
    ]) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          'X-STQA-Context': context,
          'Content-Type': 'application/json',
        },
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(response.status, 404, path);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await dbRouter.closeAll();
  }
});
