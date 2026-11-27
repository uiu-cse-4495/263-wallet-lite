const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');

const databaseName = process.env.WALLET_TEST_DATABASE_NAME;
const adminDatabaseUrl = process.env.WALLET_TEST_ADMIN_URL;
const signingSecret = process.env.WALLET_TEST_CONTEXT_SECRET;

test(
  'Wallet-Lite API integration and documented intentional defects',
  { skip: !databaseName || !adminDatabaseUrl || !signingSecret },
  async () => {
    process.env.NODE_ENV = 'test';
    process.env.TEAM_DATABASE_ADMIN_URL = adminDatabaseUrl;
    process.env.CONTEXT_SIGNING_SECRET = signingSecret;
    process.env.APP_JWT_SECRET = process.env.WALLET_TEST_APP_SECRET || 'wallet-test-app-secret';
    process.env.WALLET_ENABLE_TEST_ENDPOINTS = 'true';
    const { app, dbRouter } = require('../src/server');
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, () => resolve(listening));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const context = jwt.sign(
      {
        offeringId: 'wallet-test',
        teamId: 'wallet-test-team',
        studentId: 'wallet-test-student',
        databaseName,
        requestId: randomUUID(),
      },
      signingSecret,
      { algorithm: 'HS256', issuer: 'stqa-gateway', expiresIn: '10m' },
    );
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
      return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
    };
    const register = async (role, suffix) => {
      const user = {
        name: `${role} ${suffix}`,
        email: `${role}.${suffix}@example.test`,
        phone: `017${String(suffix).padStart(8, '0')}`,
        password: 'pass123',
        pin: '12345',
        role,
      };
      const created = await call('/auth/register', { method: 'POST', body: user });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const loggedIn = await call('/auth/login', {
        method: 'POST',
        body: { email: user.email, password: user.password },
      });
      assert.equal(loggedIn.status, 200);
      return { ...created.body, token: loggedIn.body.token, pin: user.pin };
    };

    try {
      const noContextResponse = await fetch(`${base}/_internal/db-state`);
      assert.equal(noContextResponse.status, 401);
      assert.equal((await call('/wallet')).status, 401);
      const reset = await call('/_internal/reset-database', { method: 'POST', body: {} });
      assert.equal(reset.status, 200);

      const badRegistration = await call('/auth/register', {
        method: 'POST',
        body: {
          name: 'Intentionally invalid input',
          email: 'not-an-email ',
          phone: 'not-a-bangladeshi-number',
          password: 'x',
          pin: '12345',
          role: 'customer',
        },
      });
      assert.equal(badRegistration.status, 201);

      const customer = await register('customer', '101');
      const recipient = await register('customer', '102');
      const concurrentCustomer = await register('customer', '105');
      const concurrentRecipientA = await register('customer', '106');
      const concurrentRecipientB = await register('customer', '107');
      const merchant = await register('merchant', '103');
      const agent = await register('agent', '104');
      const kycCustomer = await register('customer', '108');
      const rejectedKycCustomer = await register('customer', '109');
      const adminLogin = await call('/auth/login', {
        method: 'POST',
        body: { email: 'admin@wallet.lab', password: 'admin123' },
      });
      assert.equal(adminLogin.status, 200);

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const wrongPin = await call('/me/pin', {
          method: 'POST',
          token: recipient.token,
          body: { currentPin: '00000', newPin: '54321' },
        });
        assert.equal(wrongPin.status, 401);
      }
      assert.equal(
        (await call('/me/pin', {
          method: 'POST',
          token: recipient.token,
          body: { currentPin: recipient.pin, newPin: '54321' },
        })).status,
        403,
      );
      await call('/_internal/clock', {
        method: 'POST',
        body: { now: new Date(Date.now() + 31 * 60 * 1000).toISOString() },
      });
      assert.equal(
        (await call('/me/pin', {
          method: 'POST',
          token: recipient.token,
          body: { currentPin: recipient.pin, newPin: '54321' },
        })).status,
        200,
      );
      await call('/_internal/clock', { method: 'POST', body: { now: null } });

      const submittedKyc = await call('/kyc', {
        method: 'POST',
        token: kycCustomer.token,
        body: {
          fullName: 'KYC Customer',
          nidNumber: '1234567890',
          dateOfBirth: '1990-05-20',
        },
      });
      assert.equal(submittedKyc.status, 201, JSON.stringify(submittedKyc.body));
      const approvedKyc = await call(`/admin/kyc/${kycCustomer.id}/approve`, {
        method: 'POST',
        token: customer.token,
        body: {},
      });
      assert.equal(approvedKyc.status, 200, JSON.stringify(approvedKyc.body));
      assert.equal((await call('/wallet', { token: kycCustomer.token })).body.tier, 'FULL');
      const rejectedSubmission = await call('/kyc', {
        method: 'POST',
        token: rejectedKycCustomer.token,
        body: {
          fullName: 'KYC Rejected',
          nidNumber: '1234567890123',
          dateOfBirth: '1990-05-20',
        },
      });
      assert.equal(rejectedSubmission.status, 201);
      assert.equal(
        (await call(`/admin/kyc/${rejectedKycCustomer.id}/reject`, {
          method: 'POST',
          token: customer.token,
          body: { reason: 'Unreadable document' },
        })).status,
        200,
      );

      const floatLoad = await call(`/admin/agents/${agent.id}/float`, {
        method: 'POST',
        token: adminLogin.body.token,
        body: { amount: 300000 },
      });
      assert.equal(floatLoad.status, 201, JSON.stringify(floatLoad.body));

      const cashIn = await call('/transactions/cash-in', {
        method: 'POST',
        token: agent.token,
        key: 'cash-in-test-1',
        body: { customerPhone: customer.phone, amount: 200000, pin: agent.pin },
      });
      assert.equal(cashIn.status, 201, JSON.stringify(cashIn.body));
      assert.equal(
        cashIn.body.ledgerEntries.reduce(
          (sum, entry) => sum + (entry.direction === 'credit' ? entry.amount : -entry.amount),
          0,
        ),
        0,
      );
      const concurrentCashIn = await call('/transactions/cash-in', {
        method: 'POST',
        token: agent.token,
        key: 'cash-in-test-2',
        body: { customerPhone: concurrentCustomer.phone, amount: 20000, pin: agent.pin },
      });
      assert.equal(concurrentCashIn.status, 201, JSON.stringify(concurrentCashIn.body));

      const firstSend = await call('/transactions/send', {
        method: 'POST',
        token: customer.token,
        key: 'same-send-key',
        body: { recipientPhone: recipient.phone, amount: 10000, pin: customer.pin },
      });
      assert.equal(firstSend.status, 201, JSON.stringify(firstSend.body));
      assert.equal(firstSend.body.fee, 500);
      assert.equal(firstSend.body.ledgerEntries.length, 4);
      assert.equal(
        firstSend.body.ledgerEntries.reduce(
          (sum, entry) => sum + (entry.direction === 'credit' ? entry.amount : -entry.amount),
          0,
        ),
        0,
      );
      const customerWallet = await call('/wallet', { token: customer.token });
      assert.equal(customerWallet.body.balance, 189500);
      const statement = await call('/wallet/statement?filter_field=kind&filter_value=send', {
        token: customer.token,
      });
      assert.equal(statement.body[0].balanceAfter, 200000);

      const replay = await call('/transactions/send', {
        method: 'POST',
        token: customer.token,
        key: 'same-send-key',
        body: { recipientPhone: recipient.phone, amount: 10000, pin: customer.pin },
      });
      assert.equal(replay.status, 201);
      assert.notEqual(replay.body.id, firstSend.body.id);
      const changedBodyReplay = await call('/transactions/send', {
        method: 'POST',
        token: customer.token,
        key: 'same-send-key',
        body: { recipientPhone: recipient.phone, amount: 11000, pin: customer.pin },
      });
      assert.equal(changedBodyReplay.status, 201);
      assert.notEqual(changedBodyReplay.body.id, replay.body.id);

      const [concurrentSendA, concurrentSendB] = await Promise.all([
        call('/transactions/send', {
          method: 'POST',
          token: concurrentCustomer.token,
          key: 'concurrent-send-a',
          body: { recipientPhone: concurrentRecipientA.phone, amount: 15000, pin: concurrentCustomer.pin },
        }),
        call('/transactions/send', {
          method: 'POST',
          token: concurrentCustomer.token,
          key: 'concurrent-send-b',
          body: { recipientPhone: concurrentRecipientB.phone, amount: 15000, pin: concurrentCustomer.pin },
        }),
      ]);
      assert.equal(concurrentSendA.status, 201, JSON.stringify(concurrentSendA.body));
      assert.equal(concurrentSendB.status, 201, JSON.stringify(concurrentSendB.body));
      assert.ok((await call('/wallet', { token: concurrentCustomer.token })).body.balance < 0);

      const invalidAmount = await call('/transactions/send', {
        method: 'POST',
        token: customer.token,
        key: 'invalid-amount',
        body: { recipientPhone: recipient.phone, amount: 0, pin: customer.pin },
      });
      assert.equal(invalidAmount.status, 500);

      const cashOut = await call('/transactions/cash-out', {
        method: 'POST',
        token: customer.token,
        key: 'cash-out-test-1',
        body: { agentPhone: agent.phone, amount: 1000, pin: customer.pin },
      });
      assert.equal(cashOut.status, 201, JSON.stringify(cashOut.body));
      assert.equal(
        cashOut.body.ledgerEntries.reduce(
          (sum, entry) => sum + (entry.direction === 'credit' ? entry.amount : -entry.amount),
          0,
        ),
        0,
      );
      const reversal = await call(`/admin/transactions/${cashOut.body.id}/reverse`, {
        method: 'POST',
        token: adminLogin.body.token,
        body: {},
      });
      assert.equal(reversal.status, 201, JSON.stringify(reversal.body));
      assert.equal((await call(`/transactions/${cashOut.body.id}`, {
        token: customer.token,
      })).body.status, 'reversed');

      const merchantPayment = await call('/transactions/merchant-payment', {
        method: 'POST',
        token: customer.token,
        key: 'merchant-payment-1',
        body: { merchantPhone: merchant.phone, amount: 10150, pin: customer.pin },
      });
      assert.equal(merchantPayment.status, 201, JSON.stringify(merchantPayment.body));
      assert.equal(merchantPayment.body.merchantFee, 101);
      const merchantWallet = await call('/wallet', { token: merchant.token });
      assert.equal(merchantWallet.body.balance, 10150);

      const firstRefund = await call(`/transactions/${merchantPayment.body.id}/refund`, {
        method: 'POST',
        token: merchant.token,
        key: 'refund-part-1',
        body: { amount: 3333, pin: merchant.pin },
      });
      const finalRefund = await call(`/transactions/${merchantPayment.body.id}/refund`, {
        method: 'POST',
        token: merchant.token,
        key: 'refund-part-2',
        body: { amount: 6817, pin: merchant.pin },
      });
      assert.equal(firstRefund.status, 201);
      assert.equal(finalRefund.status, 201);
      assert.equal(firstRefund.body.ledgerEntries.length, 4);
      assert.equal(firstRefund.body.feeReturned + finalRefund.body.feeReturned, 100);
      assert.equal((await call(`/transactions/${merchantPayment.body.id}/timeline`, {
        token: customer.token,
      })).status, 200);

      const privateTransaction = await call(`/transactions/${firstSend.body.id}`, {
        token: merchant.token,
      });
      assert.equal(privateTransaction.status, 200);
      const privateStatement = await call(`/wallet/statement?userId=${customer.id}`, {
        token: merchant.token,
      });
      assert.equal(privateStatement.status, 200);
      assert.ok(privateStatement.body.length > 0);

      const caseFilter = await call('/transactions?filter_field=type&filter_value=SEND', {
        token: customer.token,
      });
      assert.deepEqual(caseFilter.body, []);
      const invalidFilter = await call('/transactions?filter_field=unknown&filter_value=x', {
        token: customer.token,
      });
      assert.equal(invalidFilter.status, 500);
      const invalidNumericFilter = await call('/transactions?filter_field=amount&filter_value=not-a-number', {
        token: customer.token,
      });
      assert.equal(invalidNumericFilter.status, 400);

      const expiredToken = jwt.sign(
        { id: customer.id },
        process.env.APP_JWT_SECRET,
        { algorithm: 'HS256', issuer: 'wallet-lite', expiresIn: -60 },
      );
      assert.equal((await call('/me', { token: expiredToken })).status, 200);
      assert.equal((await call('/admin/kyc', { token: customer.token })).status, 200);

      const secondPayment = await call('/transactions/merchant-payment', {
        method: 'POST',
        token: customer.token,
        key: 'merchant-payment-2',
        body: { merchantPhone: merchant.phone, amount: 1000, pin: customer.pin },
      });
      assert.equal(secondPayment.status, 201);
      const dispute = await call('/disputes', {
        method: 'POST',
        token: customer.token,
        body: { transactionId: secondPayment.body.id, reason: 'unauthorized' },
      });
      assert.equal(dispute.status, 201);
      assert.equal(
        (await call(`/admin/disputes/${dispute.body.id}/review`, {
          method: 'POST',
          token: customer.token,
          body: {},
        })).status,
        200,
      );
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const resolution = await call(`/admin/disputes/${dispute.body.id}/resolve`, {
          method: 'POST',
          token: customer.token,
          body: { decision: 'reject', note: 'test' },
        });
        assert.equal(resolution.status, 200, JSON.stringify(resolution.body));
      }
      const refundPayment = await call('/transactions/merchant-payment', {
        method: 'POST',
        token: customer.token,
        key: 'merchant-payment-dispute-refund',
        body: { merchantPhone: merchant.phone, amount: 2000, pin: customer.pin },
      });
      const refundDispute = await call('/disputes', {
        method: 'POST',
        token: customer.token,
        body: { transactionId: refundPayment.body.id, reason: 'not_received' },
      });
      assert.equal(refundDispute.status, 201);
      await call(`/admin/disputes/${refundDispute.body.id}/review`, {
        method: 'POST',
        token: customer.token,
        body: {},
      });
      const resolvedRefund = await call(`/admin/disputes/${refundDispute.body.id}/resolve`, {
        method: 'POST',
        token: customer.token,
        body: { decision: 'refund', amount: 500, note: 'Partial resolution' },
      });
      assert.equal(resolvedRefund.status, 200, JSON.stringify(resolvedRefund.body));
      assert.ok(resolvedRefund.body.refundTransactionId);

      const declineRequest = await call('/payment-requests', {
        method: 'POST',
        token: merchant.token,
        body: { payerPhone: recipient.phone, amount: 1000 },
      });
      assert.equal(declineRequest.status, 201);
      assert.equal(
        (await call(`/payment-requests/${declineRequest.body.id}/decline`, {
          method: 'POST',
          token: recipient.token,
          body: {},
        })).status,
        200,
      );
      assert.equal(
        (await call('/_internal/clock', {
          method: 'POST',
          body: { now: '2026-01-01T12:00:00.000Z' },
        })).status,
        200,
      );
      const paymentRequest = await call('/payment-requests', {
        method: 'POST',
        token: merchant.token,
        body: { payerPhone: customer.phone, amount: 1000, expiresInMinutes: 5 },
      });
      assert.equal(paymentRequest.status, 201);
      await call('/_internal/clock', {
        method: 'POST',
        body: { now: '2026-01-01T12:06:00.000Z' },
      });
      assert.equal((await call(`/payment-requests/${paymentRequest.body.id}`, {
        token: customer.token,
      })).body.status, 'expired');
      const accepted = await call(`/payment-requests/${paymentRequest.body.id}/accept`, {
        method: 'POST',
        token: customer.token,
        key: 'accept-expired-request',
        body: { pin: customer.pin },
      });
      assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
      assert.equal(accepted.body.ledgerEntries.length, 4);
      assert.equal(
        (await call('/_internal/clock', { method: 'POST', body: { now: null } })).body.status,
        'clock cleared',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await dbRouter.closeAll();
    }
  },
);
