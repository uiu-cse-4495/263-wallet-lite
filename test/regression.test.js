const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');

const databaseName = process.env.WALLET_TEST_DATABASE_NAME;
const adminDatabaseUrl = process.env.WALLET_TEST_ADMIN_URL;
const signingSecret = process.env.WALLET_TEST_CONTEXT_SECRET;

test(
  'Wallet-Lite regression suite',
  { skip: !databaseName || !adminDatabaseUrl || !signingSecret },
  async (t) => {
    process.env.NODE_ENV = 'test';
    process.env.TEAM_DATABASE_ADMIN_URL = adminDatabaseUrl;
    process.env.CONTEXT_SIGNING_SECRET = signingSecret;
    process.env.APP_JWT_SECRET = process.env.WALLET_TEST_APP_SECRET || 'wallet-test-app-secret';
    process.env.WALLET_ENABLE_TEST_ENDPOINTS = 'true';

    const { app, dbRouter } = require('../src/server');
    const server = await new Promise((resolve, reject) => {
      const listening = app.listen(0, () => resolve(listening));
      listening.once('error', reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const context = jwt.sign(
      {
        offeringId: 'wallet-test',
        teamId: 'wallet-test-team',
        studentId: 'wallet-test-regression',
        databaseName,
        requestId: randomUUID(),
      },
      signingSecret,
      { algorithm: 'HS256', issuer: 'stqa-gateway', expiresIn: '10m' },
    );
    let userSequence = 0;

    const call = async (path, options = {}) => {
      const headers = {
        'X-STQA-Context': context,
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.key ? { 'Idempotency-Key': options.key } : {}),
      };
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(`${base}${path}`, {
        method: options.method || 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const text = await response.text();
      return {
        status: response.status,
        headers: response.headers,
        body: text ? JSON.parse(text) : null,
      };
    };

    const reset = async () => {
      const result = await call('/_internal/reset-database', { method: 'POST', body: {} });
      assert.equal(result.status, 200);
    };

    const loginAdmin = async () => {
      const result = await call('/auth/login', {
        method: 'POST',
        body: { email: 'admin@wallet.lab', password: 'admin123' },
      });
      assert.equal(result.status, 200);
      return result.body.token;
    };

    const register = async (role) => {
      userSequence += 1;
      const suffix = String(userSequence).padStart(8, '0');
      const user = {
        name: `${role} ${suffix}`,
        email: `${role}.${suffix}@example.test`,
        phone: `017${suffix}`,
        password: 'pass123',
        pin: '12345',
        role,
      };
      const created = await call('/auth/register', { method: 'POST', body: user });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const login = await call('/auth/login', {
        method: 'POST',
        body: { email: user.email, password: user.password },
      });
      assert.equal(login.status, 200);
      return { ...created.body, token: login.body.token, pin: user.pin };
    };

    const loadFloat = async (adminToken, agent, amount) => {
      const result = await call(`/admin/agents/${agent.id}/float`, {
        method: 'POST',
        token: adminToken,
        body: { amount },
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return result.body;
    };

    const wallet = async (user) => {
      const result = await call('/wallet', { token: user.token });
      assert.equal(result.status, 200);
      return result.body;
    };

    const signedLedgerTotal = (entries) =>
      entries.reduce(
        (sum, entry) => sum + (entry.direction === 'credit' ? entry.amount : -entry.amount),
        0,
      );

    try {
      await t.test('merchant fee is intentionally charged to the customer', async () => {
        await reset();
        const admin = await loginAdmin();
        const agent = await register('agent');
        const customer = await register('customer');
        const merchant = await register('merchant');
        await loadFloat(admin, agent, 200000);

        const cashIn = await call('/transactions/cash-in', {
          method: 'POST',
          token: agent.token,
          key: 'fee-test-cashin',
          body: { customerPhone: customer.phone, amount: 100000, pin: agent.pin },
        });
        assert.equal(cashIn.status, 201, JSON.stringify(cashIn.body));
        const stateBeforePayment = await call('/_internal/db-state');
        const poolBefore = stateBeforePayment.body.systemAccounts.find(
          (account) => account.name === 'FEE_POOL',
        ).balance;

        const payment = await call('/transactions/merchant-payment', {
          method: 'POST',
          token: customer.token,
          key: 'merchant-fee-payment',
          body: { merchantPhone: merchant.phone, amount: 10150, pin: customer.pin },
        });
        assert.equal(payment.status, 201, JSON.stringify(payment.body));
        assert.equal(payment.body.fee, 0);
        assert.equal(payment.body.merchantFee, 101);
        assert.equal(signedLedgerTotal(payment.body.ledgerEntries), 0);
        assert.equal((await wallet(customer)).balance, 100000 - 10150 - 101);
        assert.equal((await wallet(merchant)).balance, 10150);

        const stateAfterPayment = await call('/_internal/db-state');
        const poolAfter = stateAfterPayment.body.systemAccounts.find(
          (account) => account.name === 'FEE_POOL',
        ).balance;
        assert.equal(poolAfter - poolBefore, 101);
      });

      await t.test('wallet statement uses ledger creation order for timestamp ties', async () => {
        await reset();
        const admin = await loginAdmin();
        const agent = await register('agent');
        const sender = await register('customer');
        const recipient = await register('customer');
        await loadFloat(admin, agent, 100000);
        const cashIn = await call('/transactions/cash-in', {
          method: 'POST',
          token: agent.token,
          key: 'statement-fund-sender',
          body: { customerPhone: sender.phone, amount: 20000, pin: agent.pin },
        });
        assert.equal(cashIn.status, 201);
        const send = await call('/transactions/send', {
          method: 'POST',
          token: sender.token,
          key: 'statement-order-send',
          body: { recipientPhone: recipient.phone, amount: 1000, pin: sender.pin },
        });
        assert.equal(send.status, 201);

        const statement = await call(
          `/wallet/statement?filter_field=transactionId&filter_value=${send.body.id}&sort_by=asc`,
          { token: sender.token },
        );
        assert.equal(statement.status, 200);
        assert.deepEqual(statement.body.map((entry) => entry.kind), ['send', 'fee']);
      });

      await t.test('fake clock rejects non-string values but accepts ISO timestamps', async () => {
        await reset();
        const invalid = await call('/_internal/clock', {
          method: 'POST',
          body: { now: 0 },
        });
        assert.equal(invalid.status, 400);
        const invalidDate = await call('/_internal/clock', {
          method: 'POST',
          body: { now: '2026-02-31T00:00:00Z' },
        });
        assert.equal(invalidDate.status, 400);

        const valid = await call('/_internal/clock', {
          method: 'POST',
          body: { now: '2026-01-01T00:00:00Z' },
        });
        assert.equal(valid.status, 200);
        assert.equal(valid.body.now, '2026-01-01T00:00:00.000Z');
        assert.equal(
          (await call('/_internal/clock', { method: 'POST', body: { now: null } })).status,
          200,
        );
      });

      await t.test('concurrent use of one idempotency key is intentionally duplicated', async () => {
        await reset();
        const admin = await loginAdmin();
        const agent = await register('agent');
        const sender = await register('customer');
        const recipient = await register('customer');
        await loadFloat(admin, agent, 100000);
        const cashIn = await call('/transactions/cash-in', {
          method: 'POST',
          token: agent.token,
          key: 'race-fund-sender',
          body: { customerPhone: sender.phone, amount: 20000, pin: agent.pin },
        });
        assert.equal(cashIn.status, 201);

        const send = () =>
          call('/transactions/send', {
            method: 'POST',
            token: sender.token,
            key: 'same-race-key',
            body: { recipientPhone: recipient.phone, amount: 1000, pin: sender.pin },
          });
        const [first, second] = await Promise.all([send(), send()]);
        assert.equal(first.status, 201, JSON.stringify(first.body));
        assert.equal(second.status, 201, JSON.stringify(second.body));
        assert.notEqual(first.body.id, second.body.id);
        assert.equal((await wallet(sender)).balance, 17000);
        assert.equal((await wallet(recipient)).balance, 2000);
      });

      await t.test('reversal checks a users combined credited balance', async () => {
        await reset();
        const admin = await loginAdmin();
        const agent = await register('agent');
        const customer = await register('customer');
        const secondCustomer = await register('customer');
        await loadFloat(admin, agent, 5000);

        const cashIn = await call('/transactions/cash-in', {
          method: 'POST',
          token: agent.token,
          key: 'reverse-fund-customer',
          body: { customerPhone: customer.phone, amount: 3000, pin: agent.pin },
        });
        assert.equal(cashIn.status, 201);
        const cashOut = await call('/transactions/cash-out', {
          method: 'POST',
          token: customer.token,
          key: 'reverse-cashout',
          body: { agentPhone: agent.phone, amount: 1000, pin: customer.pin },
        });
        assert.equal(cashOut.status, 201, JSON.stringify(cashOut.body));

        const spendAgentBalance = await call('/transactions/cash-in', {
          method: 'POST',
          token: agent.token,
          key: 'reverse-spend-agent',
          body: { customerPhone: secondCustomer.phone, amount: 2600, pin: agent.pin },
        });
        assert.equal(spendAgentBalance.status, 201, JSON.stringify(spendAgentBalance.body));
        assert.equal((await wallet(agent)).balance, 1128);

        const reversal = await call(`/admin/transactions/${cashOut.body.id}/reverse`, {
          method: 'POST',
          token: admin,
          body: {},
        });
        assert.equal(reversal.status, 400);
        assert.equal((await wallet(agent)).balance, 1128);
        const original = await call(`/transactions/${cashOut.body.id}`, { token: admin });
        assert.equal(original.body.status, 'completed');
        assert.equal(
          (await call('/_internal/db-state')).body.transactions.some(
            (transaction) =>
              transaction.type === 'reversal' &&
              transaction.parentTransactionId === cashOut.body.id,
          ),
          false,
        );
      });

      await t.test('review transitions are guarded while resolution defects remain planted', async () => {
        await reset();
        const admin = await loginAdmin();
        const agent = await register('agent');
        const customer = await register('customer');
        const merchant = await register('merchant');
        await loadFloat(admin, agent, 20000);
        const cashIn = await call('/transactions/cash-in', {
          method: 'POST',
          token: agent.token,
          key: 'dispute-fund-customer',
          body: { customerPhone: customer.phone, amount: 10000, pin: agent.pin },
        });
        assert.equal(cashIn.status, 201);
        const payment = await call('/transactions/merchant-payment', {
          method: 'POST',
          token: customer.token,
          key: 'dispute-payment',
          body: { merchantPhone: merchant.phone, amount: 1000, pin: customer.pin },
        });
        assert.equal(payment.status, 201);
        const dispute = await call('/disputes', {
          method: 'POST',
          token: customer.token,
          body: { transactionId: payment.body.id, reason: 'not_received' },
        });
        assert.equal(dispute.status, 201);

        const firstReview = await call(`/admin/disputes/${dispute.body.id}/review`, {
          method: 'POST',
          token: admin,
          body: {},
        });
        assert.equal(firstReview.status, 200);
        const repeatedReview = await call(`/admin/disputes/${dispute.body.id}/review`, {
          method: 'POST',
          token: admin,
          body: {},
        });
        assert.equal(repeatedReview.status, 409);

        const secondPayment = await call('/transactions/merchant-payment', {
          method: 'POST',
          token: customer.token,
          key: 'dispute-payment-unreviewed',
          body: { merchantPhone: merchant.phone, amount: 1000, pin: customer.pin },
        });
        assert.equal(secondPayment.status, 201);
        const unreviewedDispute = await call('/disputes', {
          method: 'POST',
          token: customer.token,
          body: { transactionId: secondPayment.body.id, reason: 'duplicate' },
        });
        assert.equal(unreviewedDispute.status, 201);

        const resolution = await call(`/admin/disputes/${dispute.body.id}/resolve`, {
          method: 'POST',
          token: admin,
          body: { decision: 'reject', note: 'Resolution without review' },
        });
        assert.equal(resolution.status, 200, JSON.stringify(resolution.body));
        assert.equal(resolution.body.status, 'rejected');

        const unreviewedResolution = await call(
          `/admin/disputes/${unreviewedDispute.body.id}/resolve`,
          {
            method: 'POST',
            token: admin,
            body: { decision: 'reject', note: 'Resolution without review' },
          },
        );
        assert.equal(unreviewedResolution.status, 200);
        assert.equal(unreviewedResolution.body.status, 'rejected');
      });

      await t.test('registration validation omissions remain isolated intentional defects', async () => {
        await reset();
        const baseUser = {
          name: 'Validation case',
          email: 'valid@example.test',
          phone: '01712345678',
          password: 'pass123',
          pin: '12345',
          role: 'customer',
        };
        const cases = [
          { password: 'x' },
          { email: ' not-an-email ' },
          { phone: 'not-a-bangladeshi-number' },
        ];
        for (const [index, invalidField] of cases.entries()) {
          const created = await call('/auth/register', {
            method: 'POST',
            body: {
              ...baseUser,
              email: `valid${index}@example.test`,
              phone: `017${String(index + 1).padStart(8, '0')}`,
              ...invalidField,
            },
          });
          assert.equal(created.status, 201, JSON.stringify(created.body));
        }
      });

      await t.test('zero and negative amounts intentionally produce server errors', async () => {
        await reset();
        const admin = await loginAdmin();
        const agent = await register('agent');
        const sender = await register('customer');
        const recipient = await register('customer');
        await loadFloat(admin, agent, 10000);
        const cashIn = await call('/transactions/cash-in', {
          method: 'POST',
          token: agent.token,
          key: 'bad-amount-fund',
          body: { customerPhone: sender.phone, amount: 3000, pin: agent.pin },
        });
        assert.equal(cashIn.status, 201);

        for (const [index, amount] of [0, -1000].entries()) {
          const result = await call('/transactions/send', {
            method: 'POST',
            token: sender.token,
            key: `bad-amount-${index}`,
            body: { recipientPhone: recipient.phone, amount, pin: sender.pin },
          });
          assert.equal(result.status, 500);
        }
        assert.equal((await wallet(sender)).balance, 3000);
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await dbRouter.closeAll();
    }
  },
);
