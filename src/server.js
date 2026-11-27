const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { verifyStqaContext, createTeamDatabaseRouter } = require('@stqa/backend-sdk');
const { seed } = require('../db/init-template');
const core = require('./core');

const PORT = Number(process.env.PORT || 4000);
const APP_JWT_SECRET = process.env.APP_JWT_SECRET;
const CONTEXT_SIGNING_SECRET = process.env.CONTEXT_SIGNING_SECRET;
const TEAM_DATABASE_ADMIN_URL = process.env.TEAM_DATABASE_ADMIN_URL;
const TEST_ENDPOINTS_ENABLED =
  process.env.NODE_ENV !== 'production' && process.env.WALLET_ENABLE_TEST_ENDPOINTS === 'true';
const dbRouter = CONTEXT_SIGNING_SECRET && TEAM_DATABASE_ADMIN_URL
  ? createTeamDatabaseRouter(TEAM_DATABASE_ADMIN_URL)
  : null;

if (!APP_JWT_SECRET) {
  throw new Error('APP_JWT_SECRET is required.');
}

if (!dbRouter) {
  console.error('CONTEXT_SIGNING_SECRET and TEAM_DATABASE_ADMIN_URL are required.');
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '1mb' }));

const asyncRoute = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

const envNumber = (name, fallback) => Number(process.env[name] || fallback);
const fees = {
  sendPercent: envNumber('SEND_FEE_PERCENT', 1),
  sendMin: envNumber('SEND_FEE_MIN', 500),
  sendMax: envNumber('SEND_FEE_MAX', 2500),
  cashInCommissionPercent: envNumber('CASH_IN_COMMISSION_PERCENT', 0.5),
  cashOutPercent: envNumber('CASH_OUT_FEE_PERCENT', 1.5),
  cashOutMin: envNumber('CASH_OUT_FEE_MIN', 1000),
  cashOutMax: envNumber('CASH_OUT_FEE_MAX', 5000),
  cashOutAgentShare: envNumber('CASH_OUT_AGENT_SHARE_PERCENT', 70),
  merchantPercent: envNumber('MERCHANT_FEE_PERCENT', 1),
  merchantMax: envNumber('MERCHANT_FEE_MAX', 10000),
};

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function amountOrThrow(value, minimum = 1000) {
  if (!Number.isSafeInteger(value)) throw core.appError(400, 'amount must be a positive integer (poisha)');
  if (value <= 0) {
    // INTENDED BUG: zero and negative amounts become 500 responses.
    throw new Error('Invalid amount');
  }
  if (value < minimum) throw core.appError(400, `amount must be at least ${minimum}`);
}

function pinFormat(pin) {
  return typeof pin === 'string' && /^\d{5}$/.test(pin);
}

function requireAdmin(req, res, next) {
  // INTENDED BUG: the admin-role condition is omitted.
  return next();
}

async function loadAppUser(req, res, next) {
  const header = req.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return core.sendError(res, 401, 'Missing token');
  try {
    // INTENDED BUG: an expired application JWT is still accepted.
    const claims = jwt.verify(token, APP_JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: 'wallet-lite',
      ignoreExpiration: true,
    });
    const user = await core.getUser(req.teamDb, claims.id);
    if (!user) return core.sendError(res, 401, 'Invalid token');
    req.appUser = user;
    return next();
  } catch {
    return core.sendError(res, 401, 'Invalid token');
  }
}

async function currentTime(req) {
  return core.getNow(req.teamDb);
}

async function assertActive(user) {
  if (user.status === 'suspended') throw core.appError(403, 'Your account is suspended');
}

async function findPhone(db, phone) {
  const result = await db.query('SELECT * FROM users WHERE phone = $1', [phone]);
  return result.rows[0] || null;
}

async function checkCounterparty(target, role, notFound, wrongRole) {
  if (!target) throw core.appError(404, notFound);
  if (target.role !== role) throw core.appError(400, wrongRole);
  if (target.status === 'suspended') throw core.appError(400, 'Recipient account is suspended');
}

async function processMovement(req, options) {
  const actor = req.appUser;
  if (actor.role !== options.role) throw core.appError(403, options.roleMessage);
  const idempotency = core.validateIdempotency(req);
  const body = req.body || {};
  const missing = options.required.filter((field) => body[field] === undefined || body[field] === '');
  if (missing.length) throw core.appError(400, options.missingMessage);
  amountOrThrow(body.amount);
  if (body.reference !== undefined && String(body.reference).length > 100) {
    throw core.appError(400, 'reference must be at most 100 characters');
  }
  if (!pinFormat(body.pin)) throw core.appError(400, 'PIN must be exactly 5 digits');
  const occurredAt = await currentTime(req);
  const senderBalanceSnapshot = options.skipSenderLock
    ? await core.getWallet(req.teamDb, actor.id)
    : null;
  if (options.skipSenderLock) {
    // INTENDED BUG: widen the check/use race window for simultaneous sends.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  return core.withTransaction(req.teamDb, async (client) => {
    const actorInTx = await core.getUser(client, actor.id);
    await assertActive(actorInTx);
    const target = await findPhone(client, body[options.phoneField]);
    await checkCounterparty(target, options.targetRole, options.notFound, options.wrongRole);
    if (target.id === actor.id && options.type === 'send') {
      throw core.appError(400, 'Cannot send money to yourself');
    }

    if (options.skipSenderLock) {
      if (target.id) {
        await client.query('SELECT user_id FROM wallets WHERE user_id = $1 FOR UPDATE', [target.id]);
      }
    } else {
      await core.lockWallets(client, [actor.id, target.id]);
    }
    await core.verifyPin(client, actorInTx, body.pin, occurredAt);

    const amount = body.amount;
    const transactionFee = options.fee(amount);
    const commission = options.commission ? options.commission(amount, transactionFee) : 0;
    const outgoing = amount + (options.customerFee ? transactionFee : 0);
    if (options.outgoing) await core.enforceOutgoingLimits(client, actorInTx, amount, occurredAt);
    if (options.balanceCap) await core.enforceBalanceCap(client, target.id, options.balanceCap(amount, commission));

    // INTENDED BUG: sends check the balance snapshot read before any sender-wallet lock.
    const walletBalance = options.skipSenderLock
      ? senderBalanceSnapshot
      : await core.getWallet(client, actor.id);
    if (walletBalance < outgoing) throw core.appError(400, 'Insufficient balance');
    const entries = options.entries({
      actorId: actor.id,
      targetId: target.id,
      amount,
      fee: transactionFee,
      commission,
      outgoing,
    });
    const transaction = await core.createMoneyTransaction(
      client,
      {
        type: options.type,
        fromUserId: options.fromUserId ? options.fromUserId(actor.id, target.id) : actor.id,
        toUserId: options.toUserId ? options.toUserId(actor.id, target.id) : target.id,
        amount,
        fee: options.merchantFee ? 0 : transactionFee,
        agentCommission: commission,
        merchantFee: options.merchantFee ? transactionFee : 0,
        reference: body.reference || null,
      },
      entries,
      actor,
      occurredAt,
    );
    transaction.ledgerEntries = await fetchLedger(client, transaction.id);
    await core.recordIdempotency(
      client,
      actor.id,
      idempotency.key,
      idempotency.requestHash,
      transaction,
      occurredAt,
    );
    return transaction;
  });
}

async function fetchLedger(db, transactionId) {
  const result = await db.query(
    'SELECT * FROM ledger_entries WHERE transaction_id = $1 ORDER BY created_at ASC, entry_order ASC',
    [transactionId],
  );
  return result.rows.map(core.mapLedgerEntry);
}

function movementOptions(type) {
  const base = {
    type,
    fee: () => 0,
    commission: () => 0,
    entries: () => [],
    outgoing: false,
    customerFee: false,
    balanceCap: () => 0,
  };
  if (type === 'send') {
    return {
      ...base,
      role: 'customer',
      roleMessage: 'Only customer accounts can send money',
      required: ['recipientPhone', 'amount', 'pin'],
      missingMessage: 'recipientPhone, amount and pin are required',
      phoneField: 'recipientPhone',
      targetRole: 'customer',
      notFound: 'Recipient not found',
      wrongRole: 'Recipient must be a customer account',
      fee: (amount) => core.fee(amount, fees.sendPercent, fees.sendMin, fees.sendMax),
      customerFee: true,
      outgoing: true,
      balanceCap: (amount) => amount,
      skipSenderLock: true,
      entries: ({ actorId, targetId, amount, fee }) => [
        { userId: actorId, delta: -amount, kind: 'send' },
        { userId: actorId, delta: -fee, kind: 'fee' },
        { userId: targetId, delta: amount, kind: 'send' },
        { systemAccount: 'FEE_POOL', delta: fee, kind: 'fee' },
      ],
    };
  }
  if (type === 'cash_in') {
    return {
      ...base,
      role: 'agent',
      roleMessage: 'Only agent accounts can perform cash-in',
      required: ['customerPhone', 'amount', 'pin'],
      missingMessage: 'customerPhone, amount and pin are required',
      phoneField: 'customerPhone',
      targetRole: 'customer',
      notFound: 'Customer not found',
      wrongRole: 'Cash-in target must be a customer account',
      fee: () => 0,
      commission: (amount) => core.fee(amount, fees.cashInCommissionPercent),
      balanceCap: (amount) => amount,
      entries: ({ actorId, targetId, amount, commission }) => [
        { userId: actorId, delta: -amount, kind: 'cash_in' },
        { userId: targetId, delta: amount, kind: 'cash_in' },
        { systemAccount: 'FEE_POOL', delta: -commission, kind: 'commission' },
        { userId: actorId, delta: commission, kind: 'commission' },
      ],
    };
  }
  if (type === 'cash_out') {
    return {
      ...base,
      role: 'customer',
      roleMessage: 'Only customer accounts can cash out',
      required: ['agentPhone', 'amount', 'pin'],
      missingMessage: 'agentPhone, amount and pin are required',
      phoneField: 'agentPhone',
      targetRole: 'agent',
      notFound: 'Agent not found',
      wrongRole: 'Cash-out target must be an agent account',
      fee: (amount) => core.fee(amount, fees.cashOutPercent, fees.cashOutMin, fees.cashOutMax),
      commission: (_amount, transactionFee) =>
        Math.floor((transactionFee * fees.cashOutAgentShare) / 100),
      customerFee: true,
      outgoing: true,
      entries: ({ actorId, targetId, amount, fee, commission }) => [
        { userId: actorId, delta: -amount, kind: 'cash_out' },
        { userId: actorId, delta: -fee, kind: 'fee' },
        { userId: targetId, delta: amount, kind: 'cash_out' },
        { userId: targetId, delta: commission, kind: 'commission' },
        { systemAccount: 'FEE_POOL', delta: fee - commission, kind: 'fee' },
      ],
    };
  }
  return {
    ...base,
    type: 'merchant_payment',
    role: 'customer',
    roleMessage: 'Only customer accounts can pay merchants',
    required: ['merchantPhone', 'amount', 'pin'],
    missingMessage: 'merchantPhone, amount and pin are required',
    phoneField: 'merchantPhone',
    targetRole: 'merchant',
    notFound: 'Merchant not found',
    wrongRole: 'Payment target must be a merchant account',
    fee: (amount) => core.fee(amount, fees.merchantPercent, 0, fees.merchantMax),
    merchantFee: true,
    customerFee: true,
    outgoing: true,
    // INTENDED BUG: the customer pays the merchant fee; it should be deducted from the merchant's amount.
    entries: ({ actorId, targetId, amount, fee }) => [
      { userId: actorId, delta: -amount, kind: 'merchant_payment' },
      { userId: actorId, delta: -fee, kind: 'merchant_fee' },
      { userId: targetId, delta: amount, kind: 'merchant_payment' },
      { systemAccount: 'FEE_POOL', delta: fee, kind: 'merchant_fee' },
    ],
  };
}

app.get('/_internal/health', (_req, res) => {
  res.json({ status: 'healthy', version: 'wallet-lite-v1' });
});

app.use('/_internal', (req, res, next) => {
  if (TEST_ENDPOINTS_ENABLED) return next();
  return core.sendError(res, 404, 'Not found');
});

app.use((req, res, next) => {
  try {
    req.stqaContext = verifyStqaContext(req.get('X-STQA-Context'), CONTEXT_SIGNING_SECRET);
    req.teamDb = dbRouter.getPool(req.stqaContext.databaseName);
    return next();
  } catch (error) {
    return core.sendError(res, 401, error.message);
  }
});

app.post('/_internal/reset-database', asyncRoute(async (req, res) => {
  await core.withTransaction(req.teamDb, async (client) => {
    await client.query(
      `TRUNCATE TABLE
         idempotency_records, kyc_submissions, disputes, payment_requests, transaction_timeline,
         ledger_entries, transactions, wallets, users, system_accounts, wallet_settings
       RESTART IDENTITY CASCADE`,
    );
    await seed(client);
  });
  res.json({ status: 'reset' });
}));

app.get('/_internal/db-state', asyncRoute(async (req, res) => {
  const [users, wallets, systemAccounts, transactions, ledgerEntries, paymentRequests, disputes, kyc] =
    await Promise.all([
      req.teamDb.query('SELECT id, name, email, phone, role, status, kyc_status, tier, created_at FROM users ORDER BY created_at, id'),
      req.teamDb.query('SELECT user_id, balance FROM wallets ORDER BY user_id'),
      req.teamDb.query('SELECT name, balance FROM system_accounts ORDER BY name'),
      req.teamDb.query('SELECT * FROM transactions ORDER BY created_at, id'),
      req.teamDb.query('SELECT * FROM ledger_entries ORDER BY created_at, entry_order'),
      req.teamDb.query('SELECT * FROM payment_requests ORDER BY created_at, id'),
      req.teamDb.query('SELECT * FROM disputes ORDER BY created_at, id'),
      req.teamDb.query('SELECT * FROM kyc_submissions ORDER BY created_at, id'),
    ]);
  const now = await currentTime(req);
  res.json({
    users: users.rows.map(core.mapUser),
    wallets: wallets.rows.map((row) => ({ userId: row.user_id, balance: Number(row.balance) })),
    systemAccounts: systemAccounts.rows.map((row) => ({ name: row.name, balance: Number(row.balance) })),
    transactions: transactions.rows.map(core.mapTransaction),
    ledgerEntries: ledgerEntries.rows.map(core.mapLedgerEntry),
    paymentRequests: paymentRequests.rows.map((row) => core.mapPaymentRequest(row, now)),
    disputes: disputes.rows.map(core.mapDispute),
    kycSubmissions: kyc.rows.map(core.mapKyc),
  });
}));

app.post('/_internal/clock', asyncRoute(async (req, res) => {
  const value = req.body?.now;
  if (value === null || value === undefined) {
    await req.teamDb.query("DELETE FROM wallet_settings WHERE key = 'fake_now'");
    return res.json({ status: 'clock cleared' });
  }
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  ) {
    return core.sendError(res, 400, 'now must be a valid ISO timestamp or null');
  }
  const date = new Date(value);
  const datePart = value.slice(0, 10);
  const calendarDate = new Date(`${datePart}T00:00:00.000Z`);
  if (
    !Number.isFinite(date.getTime()) ||
    !Number.isFinite(calendarDate.getTime()) ||
    calendarDate.toISOString().slice(0, 10) !== datePart
  ) {
    return core.sendError(res, 400, 'now must be a valid ISO timestamp or null');
  }
  await req.teamDb.query(
    `INSERT INTO wallet_settings (key, value) VALUES ('fake_now', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [date.toISOString()],
  );
  return res.json({ status: 'clock set', now: date.toISOString() });
}));

app.post('/auth/register', asyncRoute(async (req, res) => {
  const { name, email, phone, password, pin, role } = req.body || {};
  if (!name || !email || !phone || !password || !pin || !role) {
    return core.sendError(res, 400, 'name, email, phone, password, pin and role are required');
  }
  if (!['customer', 'agent', 'merchant'].includes(role)) {
    return core.sendError(res, 400, 'role must be one of customer, agent, merchant');
  }
  // INTENDED BUGS: password complexity/length, email format/trimming, and BD phone validation are omitted.
  if (!pinFormat(pin)) return core.sendError(res, 400, 'PIN must be exactly 5 digits');
  const [passwordHash, pinHash] = await Promise.all([
    bcrypt.hash(String(password), 10),
    bcrypt.hash(pin, 10),
  ]);
  try {
    const user = await core.withTransaction(req.teamDb, async (client) => {
      const result = await client.query(
        `INSERT INTO users (name, email, phone, password_hash, pin_hash, role)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [name, email, phone, passwordHash, pinHash, role],
      );
      await client.query('INSERT INTO wallets (user_id, balance) VALUES ($1, 0)', [result.rows[0].id]);
      return result.rows[0];
    });
    return res.status(201).json(core.mapUser(user));
  } catch (error) {
    if (error.code === '23505') {
      return core.sendError(res, 409, error.constraint?.includes('phone') ? 'Phone already in use' : 'Email already in use');
    }
    throw error;
  }
}));

app.post('/auth/login', asyncRoute(async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return core.sendError(res, 400, 'email and password are required');
  const result = await req.teamDb.query('SELECT * FROM users WHERE email = $1', [email]);
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(String(password), user.password_hash))) {
    return core.sendError(res, 401, 'Invalid credentials');
  }
  const token = jwt.sign(
    { id: user.id, role: user.role },
    APP_JWT_SECRET,
    { algorithm: 'HS256', issuer: 'wallet-lite', expiresIn: '24h' },
  );
  return res.json({ token });
}));

app.use(loadAppUser);

app.get('/me', (req, res) => res.json(core.mapUser(req.appUser)));

app.post('/me/pin', asyncRoute(async (req, res) => {
  const { currentPin, newPin } = req.body || {};
  if (req.appUser.role === 'admin') return core.sendError(res, 403, 'Admin accounts do not have a PIN');
  if (!currentPin || !newPin) return core.sendError(res, 400, 'currentPin and newPin are required');
  if (!pinFormat(newPin)) return core.sendError(res, 400, 'PIN must be exactly 5 digits');
  if (newPin === currentPin) return core.sendError(res, 400, 'New PIN must be different from the current PIN');
  const now = await currentTime(req);
  await core.withTransaction(req.teamDb, async (client) => {
    const user = await core.getUser(client, req.appUser.id);
    await core.verifyPin(client, user, currentPin, now);
    await client.query('UPDATE users SET pin_hash = $2 WHERE id = $1', [
      user.id,
      await bcrypt.hash(newPin, 10),
    ]);
  });
  return res.json({ status: 'pin changed' });
}));

app.get('/wallet', asyncRoute(async (req, res) => {
  if (req.appUser.role === 'admin') return core.sendError(res, 403, 'Admin accounts do not have a wallet');
  const now = await currentTime(req);
  const usage = await core.getUsage(req.teamDb, req.appUser.id, now);
  const selected = core.limits[req.appUser.tier] || core.limits.BASIC;
  return res.json({
    userId: req.appUser.id,
    balance: Number(req.appUser.balance),
    tier: req.appUser.tier,
    kycStatus: req.appUser.kyc_status,
    limits: { ...selected, maxBalance: ['agent', 'merchant'].includes(req.appUser.role) ? null : selected.maxBalance },
    usage,
  });
}));

app.get('/wallet/statement', asyncRoute(async (req, res) => {
  if (req.appUser.role === 'admin') return core.sendError(res, 403, 'Admin accounts do not have a wallet');
  // INTENDED BUG: userId lets a caller read another account's statement.
  const userId = req.query.userId || req.appUser.id;
  const result = await req.teamDb.query(
    `SELECT e.*, t.type AS transaction_type
       FROM ledger_entries e JOIN transactions t ON t.id = e.transaction_id
      WHERE e.user_id = $1
      ORDER BY e.created_at DESC, e.entry_order DESC`,
    [userId],
  );
  const entries = result.rows.map((row) => ({
    ...core.mapLedgerEntry(row),
    transactionType: row.transaction_type,
    _entryOrder: Number(row.entry_order),
  }));
  const output = core.sortAndFilter(entries, req,
    ['id', 'transactionId', 'kind', 'direction', 'amount', 'balanceAfter', 'createdAt'],
    'createdAt',
    'desc',
    '_entryOrder',
  );
  return res.json(output.map(({ _entryOrder, ...entry }) => entry));
}));

for (const pathType of ['send', 'cash-in', 'cash-out', 'merchant-payment']) {
  const transactionType = pathType.replaceAll('-', '_');
  app.post(`/transactions/${pathType}`, asyncRoute(async (req, res) => {
    const transaction = await processMovement(req, movementOptions(transactionType));
    return res.status(201).json(transaction);
  }));
}

app.get('/transactions', asyncRoute(async (req, res) => {
  const result = await req.teamDb.query('SELECT * FROM transactions ORDER BY created_at DESC, id DESC');
  let rows = result.rows;
  if (req.appUser.role !== 'admin') {
    rows = rows.filter((row) => row.from_user_id === req.appUser.id || row.to_user_id === req.appUser.id);
  }
  const output = core.sortAndFilter(
    rows.map(core.mapTransaction),
    req,
    ['id', 'type', 'status', 'fromUserId', 'toUserId', 'amount', 'fee', 'parentTransactionId', 'createdAt'],
  );
  return res.json(output);
}));

app.get('/transactions/:id/timeline', asyncRoute(async (req, res) => {
  const transaction = await core.fetchTransaction(req.teamDb, req.params.id);
  if (!transaction) return core.sendError(res, 404, 'Transaction not found');
  // INTENDED BUG: transaction ownership is not verified.
  const result = await req.teamDb.query('SELECT * FROM transaction_timeline WHERE transaction_id = $1', [
    req.params.id,
  ]);
  const output = core.sortAndFilter(
    result.rows.map(core.mapTimeline),
    req,
    ['id', 'transactionId', 'event', 'actorId', 'actorRole', 'occurredAt'],
    'occurredAt',
    'asc',
  );
  return res.json(output);
}));

app.get('/transactions/:id', asyncRoute(async (req, res) => {
  const transaction = await core.fetchTransaction(req.teamDb, req.params.id, {
    includeLedger: true,
    includeTimeline: true,
  });
  if (!transaction) return core.sendError(res, 404, 'Transaction not found');
  // INTENDED BUG: transaction ownership is not verified. Non-admins still see only their own ledger lines.
  if (req.appUser.role !== 'admin') {
    transaction.ledgerEntries = transaction.ledgerEntries.filter((entry) => entry.userId === req.appUser.id);
  }
  return res.json(transaction);
}));

async function refundMerchantPayment(client, original, merchant, amount, actor, occurredAt) {
  const feeReturned = core.refundFeeReturned(
    Number(original.merchant_fee),
    amount,
    Number(original.amount),
  );
  const merchantBalance = await core.getWallet(client, merchant.id);
  if (merchantBalance < amount - feeReturned) throw core.appError(400, 'Insufficient balance');
  await assertActive(merchant);
  const refund = await core.createMoneyTransaction(
    client,
    {
      type: 'refund',
      fromUserId: merchant.id,
      toUserId: original.from_user_id,
      amount,
      feeReturned,
      parentTransactionId: original.id,
    },
    [
      { userId: merchant.id, delta: -amount, kind: 'refund' },
      { userId: merchant.id, delta: feeReturned, kind: 'fee_return' },
      { userId: original.from_user_id, delta: amount, kind: 'refund' },
      { systemAccount: 'FEE_POOL', delta: -feeReturned, kind: 'fee_return' },
    ],
    actor,
    occurredAt,
  );
  const refundedAmount = Number(original.refunded_amount) + amount;
  await client.query('UPDATE transactions SET refunded_amount = $2 WHERE id = $1', [
    original.id,
    refundedAmount,
  ]);
  await core.addTimeline(client, original.id, 'refunded', actor, occurredAt);
  refund.ledgerEntries = await fetchLedger(client, refund.id);
  return refund;
}

app.post('/transactions/:id/refund', asyncRoute(async (req, res) => {
  if (req.appUser.role !== 'merchant') return core.sendError(res, 403, 'Only merchant accounts can issue refunds');
  const idempotency = core.validateIdempotency(req);
  const { amount, pin } = req.body || {};
  if (amount === undefined || !pin) return core.sendError(res, 400, 'amount and pin are required');
  amountOrThrow(amount, 100);
  if (!pinFormat(pin)) return core.sendError(res, 400, 'PIN must be exactly 5 digits');
  const occurredAt = await currentTime(req);
  const refund = await core.withTransaction(req.teamDb, async (client) => {
    const originalResult = await client.query('SELECT * FROM transactions WHERE id = $1 FOR UPDATE', [
      req.params.id,
    ]);
    const original = originalResult.rows[0];
    if (!original) throw core.appError(404, 'Transaction not found');
    if (original.to_user_id !== req.appUser.id) {
      throw core.appError(403, 'Only the merchant who received this payment can refund it');
    }
    if (original.type !== 'merchant_payment') {
      throw core.appError(400, 'Only merchant payments can be refunded');
    }
    if (original.status === 'reversed') throw core.appError(409, 'Transaction has been reversed');
    if (
      occurredAt.getTime() - new Date(original.created_at).getTime() >
      envNumber('REFUND_WINDOW_DAYS', 30) * 24 * 60 * 60 * 1000
    ) {
      throw core.appError(400, 'Refund window has passed');
    }
    if (amount > Number(original.amount) - Number(original.refunded_amount)) {
      throw core.appError(400, 'Refund amount exceeds the refundable balance');
    }
    await core.lockWallets(client, [req.appUser.id]);
    const merchant = await core.getUser(client, req.appUser.id);
    await core.verifyPin(client, merchant, pin, occurredAt);
    const result = await refundMerchantPayment(client, original, merchant, amount, merchant, occurredAt);
    await core.recordIdempotency(client, merchant.id, idempotency.key, idempotency.requestHash, result, occurredAt);
    return result;
  });
  return res.status(201).json(refund);
}));

app.post('/payment-requests', asyncRoute(async (req, res) => {
  const actor = req.appUser;
  if (!['customer', 'merchant'].includes(actor.role)) {
    return core.sendError(res, 403, 'Only customer and merchant accounts can request payments');
  }
  await assertActive(actor);
  const { payerPhone, amount, note, expiresInMinutes } = req.body || {};
  if (!payerPhone || amount === undefined) return core.sendError(res, 400, 'payerPhone and amount are required');
  amountOrThrow(amount);
  if (
    expiresInMinutes !== undefined &&
    (!Number.isInteger(expiresInMinutes) || expiresInMinutes < 5 || expiresInMinutes > 1440)
  ) {
    return core.sendError(res, 400, 'expiresInMinutes must be an integer between 5 and 1440');
  }
  if (note !== undefined && String(note).length > 100) {
    return core.sendError(res, 400, 'note must be at most 100 characters');
  }
  const now = await currentTime(req);
  const request = await core.withTransaction(req.teamDb, async (client) => {
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
    const requester = await core.getUser(client, actor.id);
    await assertActive(requester);
    const payer = await findPhone(client, payerPhone);
    if (!payer) throw core.appError(404, 'Payer not found');
    if (payer.role !== 'customer') throw core.appError(400, 'Payer must be a customer account');
    if (payer.id === actor.id) throw core.appError(400, 'Cannot request payment from yourself');
    if (payer.status === 'suspended') throw core.appError(400, 'Payer account is suspended');
    const pending = await client.query(
      `SELECT COUNT(*) AS count FROM payment_requests
        WHERE requester_id = $1 AND status = 'pending' AND expires_at > $2`,
      [actor.id, now],
    );
    if (Number(pending.rows[0].count) >= 10) throw core.appError(409, 'Too many pending payment requests');
    const expiresAt = new Date(
      now.getTime() + (expiresInMinutes || envNumber('REQUEST_DEFAULT_EXPIRY_MINUTES', 60)) * 60000,
    );
    const result = await client.query(
      `INSERT INTO payment_requests (requester_id, payer_id, amount, note, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [actor.id, payer.id, amount, note || null, expiresAt, now],
    );
    return core.mapPaymentRequest(result.rows[0], now);
  });
  return res.status(201).json(request);
}));

app.get('/payment-requests', asyncRoute(async (req, res) => {
  const result = await req.teamDb.query('SELECT * FROM payment_requests ORDER BY created_at DESC, id DESC');
  const now = await currentTime(req);
  let rows = result.rows;
  if (req.appUser.role !== 'admin') {
    rows = rows.filter((row) => row.requester_id === req.appUser.id || row.payer_id === req.appUser.id);
  }
  const output = core.sortAndFilter(
    rows.map((row) => core.mapPaymentRequest(row, now)),
    req,
    ['id', 'requesterId', 'payerId', 'amount', 'status', 'expiresAt', 'createdAt'],
  );
  return res.json(output);
}));

app.get('/payment-requests/:id', asyncRoute(async (req, res) => {
  const result = await req.teamDb.query('SELECT * FROM payment_requests WHERE id = $1', [req.params.id]);
  const row = result.rows[0];
  if (!row) return core.sendError(res, 404, 'Payment request not found');
  if (
    req.appUser.role !== 'admin' &&
    row.requester_id !== req.appUser.id &&
    row.payer_id !== req.appUser.id
  ) {
    return core.sendError(res, 403, 'You do not have permission to view this payment request');
  }
  return res.json(core.mapPaymentRequest(row, await currentTime(req)));
}));

async function acceptRequestMovement(client, request, payer, pin, actor, now) {
  const requesterResult = await client.query('SELECT * FROM users WHERE id = $1', [request.requester_id]);
  const requester = requesterResult.rows[0];
  await assertActive(payer);
  await assertActive(requester);
  await core.lockWallets(client, [payer.id, requester.id]);
  await core.verifyPin(client, payer, pin, now);
  const amount = Number(request.amount);
  const isMerchantPayment = requester.role === 'merchant';
  const type = isMerchantPayment ? 'merchant_payment' : 'send';
  const transactionFee = isMerchantPayment
    ? core.fee(amount, fees.merchantPercent, 0, fees.merchantMax)
    : core.fee(amount, fees.sendPercent, fees.sendMin, fees.sendMax);
  await core.enforceOutgoingLimits(client, payer, amount, now);
  const debit = amount + (isMerchantPayment ? transactionFee : transactionFee);
  if (Number(payer.balance) < debit) throw core.appError(400, 'Insufficient balance');
  if (!isMerchantPayment) await core.enforceBalanceCap(client, requester.id, amount);
  const entries = isMerchantPayment
    ? [
        { userId: payer.id, delta: -amount, kind: type },
        { userId: payer.id, delta: -transactionFee, kind: 'merchant_fee' },
        { userId: requester.id, delta: amount, kind: type },
        { systemAccount: 'FEE_POOL', delta: transactionFee, kind: 'merchant_fee' },
      ]
    : [
        { userId: payer.id, delta: -amount, kind: type },
        { userId: payer.id, delta: -transactionFee, kind: 'fee' },
        { userId: requester.id, delta: amount, kind: type },
        { systemAccount: 'FEE_POOL', delta: transactionFee, kind: 'fee' },
      ];
  const result = await core.createMoneyTransaction(
    client,
    {
      type,
      fromUserId: payer.id,
      toUserId: requester.id,
      amount,
      fee: isMerchantPayment ? 0 : transactionFee,
      merchantFee: isMerchantPayment ? transactionFee : 0,
    },
    entries,
    actor,
    now,
  );
  result.ledgerEntries = await fetchLedger(client, result.id);
  return result;
}

app.post('/payment-requests/:id/accept', asyncRoute(async (req, res) => {
  if (req.appUser.role !== 'customer') {
    return core.sendError(res, 403, 'Only customer accounts can accept payment requests');
  }
  const idempotency = core.validateIdempotency(req);
  const { pin } = req.body || {};
  if (!pin) return core.sendError(res, 400, 'pin is required');
  if (!pinFormat(pin)) return core.sendError(res, 400, 'PIN must be exactly 5 digits');
  const now = await currentTime(req);
  const transaction = await core.withTransaction(req.teamDb, async (client) => {
    const result = await client.query('SELECT * FROM payment_requests WHERE id = $1 FOR UPDATE', [
      req.params.id,
    ]);
    const request = result.rows[0];
    if (!request) throw core.appError(404, 'Payment request not found');
    if (request.payer_id !== req.appUser.id) {
      throw core.appError(403, 'Only the payer can accept this payment request');
    }
    // INTENDED BUG: expires_at is not checked here; an expired pending request can be accepted.
    if (request.status === 'expired') throw core.appError(409, 'Payment request has expired');
    if (request.status !== 'pending') throw core.appError(409, 'Payment request is no longer pending');
    const payer = await core.getUser(client, req.appUser.id);
    const created = await acceptRequestMovement(client, request, payer, pin, payer, now);
    await client.query(
      `UPDATE payment_requests SET status = 'accepted', transaction_id = $2 WHERE id = $1`,
      [request.id, created.id],
    );
    await core.recordIdempotency(
      client,
      payer.id,
      idempotency.key,
      idempotency.requestHash,
      created,
      now,
    );
    return { ...created, paymentRequestId: request.id };
  });
  return res.status(201).json(transaction);
}));

app.post('/payment-requests/:id/decline', asyncRoute(async (req, res) => {
  if (req.appUser.role !== 'customer') {
    return core.sendError(res, 403, 'Only customer accounts can decline payment requests');
  }
  const now = await currentTime(req);
  const outcome = await core.withTransaction(req.teamDb, async (client) => {
    const result = await client.query('SELECT * FROM payment_requests WHERE id = $1 FOR UPDATE', [
      req.params.id,
    ]);
    const request = result.rows[0];
    if (!request) throw core.appError(404, 'Payment request not found');
    if (request.payer_id !== req.appUser.id) {
      throw core.appError(403, 'Only the payer can decline this payment request');
    }
    if (request.status === 'expired') throw core.appError(409, 'Payment request has expired');
    if (request.status !== 'pending') throw core.appError(409, 'Payment request is no longer pending');
    if (new Date(request.expires_at) <= now) {
      await client.query("UPDATE payment_requests SET status = 'expired' WHERE id = $1", [request.id]);
      return { expired: true };
    }
    const declined = await client.query(
      `UPDATE payment_requests SET status = 'declined' WHERE id = $1 RETURNING *`,
      [request.id],
    );
    return { paymentRequest: core.mapPaymentRequest(declined.rows[0], now) };
  });
  if (outcome.expired) return core.sendError(res, 409, 'Payment request has expired');
  return res.json(outcome.paymentRequest);
}));

app.post('/disputes', asyncRoute(async (req, res) => {
  if (req.appUser.role !== 'customer') return core.sendError(res, 403, 'Only customer accounts can open disputes');
  await assertActive(req.appUser);
  const { transactionId, reason, description } = req.body || {};
  if (!transactionId || !reason) return core.sendError(res, 400, 'transactionId and reason are required');
  const reasons = ['not_received', 'wrong_amount', 'unauthorized', 'duplicate'];
  if (!reasons.includes(reason)) {
    return core.sendError(res, 400, 'reason must be one of not_received, wrong_amount, unauthorized, duplicate');
  }
  if (description !== undefined && String(description).length > 500) {
    return core.sendError(res, 400, 'description must be at most 500 characters');
  }
  const now = await currentTime(req);
  const dispute = await core.withTransaction(req.teamDb, async (client) => {
    const result = await client.query('SELECT * FROM transactions WHERE id = $1 FOR UPDATE', [transactionId]);
    const transaction = result.rows[0];
    if (!transaction || transaction.from_user_id !== req.appUser.id) {
      throw core.appError(404, 'Transaction not found');
    }
    if (transaction.type !== 'merchant_payment') throw core.appError(400, 'Only merchant payments can be disputed');
    if (transaction.status === 'reversed') throw core.appError(409, 'Transaction has been reversed');
    if (now.getTime() - new Date(transaction.created_at).getTime() > 7 * 86400000) {
      throw core.appError(400, 'Dispute window has passed');
    }
    if (Number(transaction.refunded_amount) >= Number(transaction.amount)) {
      throw core.appError(409, 'Transaction has already been fully refunded');
    }
    const existing = await client.query('SELECT 1 FROM disputes WHERE transaction_id = $1', [transaction.id]);
    if (existing.rowCount) throw core.appError(409, 'A dispute already exists for this transaction');
    const created = await client.query(
      `INSERT INTO disputes (transaction_id, customer_id, merchant_id, reason, description, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING *`,
      [transaction.id, req.appUser.id, transaction.to_user_id, reason, description || null, now],
    );
    await core.addTimeline(client, transaction.id, 'disputed', req.appUser, now);
    return core.mapDispute(created.rows[0]);
  });
  return res.status(201).json(dispute);
}));

app.get('/disputes', asyncRoute(async (req, res) => {
  const result = await req.teamDb.query('SELECT * FROM disputes ORDER BY created_at DESC, id DESC');
  const rows = req.appUser.role === 'admin'
    ? result.rows
    : result.rows.filter((row) => row.customer_id === req.appUser.id || row.merchant_id === req.appUser.id);
  return res.json(core.sortAndFilter(
    rows.map(core.mapDispute),
    req,
    ['id', 'transactionId', 'customerId', 'merchantId', 'reason', 'status', 'refundedAmount', 'createdAt', 'updatedAt'],
  ));
}));

app.get('/disputes/:id', asyncRoute(async (req, res) => {
  const result = await req.teamDb.query('SELECT * FROM disputes WHERE id = $1', [req.params.id]);
  const row = result.rows[0];
  if (!row) return core.sendError(res, 404, 'Dispute not found');
  if (
    req.appUser.role !== 'admin' &&
    row.customer_id !== req.appUser.id &&
    row.merchant_id !== req.appUser.id
  ) {
    return core.sendError(res, 403, 'You do not have permission to view this dispute');
  }
  return res.json(core.mapDispute(row));
}));

app.post('/kyc', asyncRoute(async (req, res) => {
  if (req.appUser.role !== 'customer') return core.sendError(res, 403, 'Only customer accounts can submit KYC');
  await assertActive(req.appUser);
  const { fullName, nidNumber, dateOfBirth } = req.body || {};
  if (!fullName || !nidNumber || !dateOfBirth) {
    return core.sendError(res, 400, 'fullName, nidNumber and dateOfBirth are required');
  }
  if (String(fullName).length < 2 || String(fullName).length > 100) {
    return core.sendError(res, 400, 'fullName must be 2-100 characters');
  }
  if (!/^(?:\d{10}|\d{13}|\d{17})$/.test(nidNumber)) {
    return core.sendError(res, 400, 'nidNumber must be 10, 13 or 17 digits');
  }
  const parsedBirthDate = new Date(`${dateOfBirth}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) ||
    Number.isNaN(parsedBirthDate.getTime()) ||
    parsedBirthDate.toISOString().slice(0, 10) !== dateOfBirth
  ) {
    return core.sendError(res, 400, 'dateOfBirth must be a valid date in YYYY-MM-DD format');
  }
  const now = await currentTime(req);
  const born = new Date(`${dateOfBirth}T00:00:00Z`);
  const dhakaNow = new Date(now.getTime() + 6 * 3600000);
  const age =
    dhakaNow.getUTCFullYear() -
    born.getUTCFullYear() -
    (dhakaNow.getUTCMonth() < born.getUTCMonth() ||
    (dhakaNow.getUTCMonth() === born.getUTCMonth() && dhakaNow.getUTCDate() < born.getUTCDate()) ? 1 : 0);
  if (age < 18) return core.sendError(res, 400, 'You must be at least 18 years old');
  const created = await core.withTransaction(req.teamDb, async (client) => {
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [req.appUser.id]);
    const user = await core.getUser(client, req.appUser.id);
    if (user.kyc_status === 'submitted') {
      throw core.appError(409, 'KYC is already submitted and awaiting review');
    }
    if (user.kyc_status === 'verified') throw core.appError(409, 'KYC is already verified');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [nidNumber]);
    const existing = await client.query(
      `SELECT 1 FROM kyc_submissions
        WHERE nid_number = $1 AND user_id <> $2 AND status IN ('submitted', 'verified')`,
      [nidNumber, req.appUser.id],
    );
    if (existing.rowCount) throw core.appError(409, 'NID is already registered to another account');
    const result = await client.query(
      `INSERT INTO kyc_submissions (user_id, full_name, nid_number, date_of_birth, created_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [req.appUser.id, fullName, nidNumber, dateOfBirth, now],
    );
    await client.query("UPDATE users SET kyc_status = 'submitted' WHERE id = $1", [req.appUser.id]);
    return core.mapKyc(result.rows[0]);
  });
  return res.status(201).json(created);
}));

app.get('/kyc', asyncRoute(async (req, res) => {
  if (req.appUser.role !== 'customer') return core.sendError(res, 403, 'Only customer accounts have KYC');
  const result = await req.teamDb.query(
    'SELECT * FROM kyc_submissions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
    [req.appUser.id],
  );
  if (!result.rows[0]) return core.sendError(res, 404, 'No KYC submission found');
  return res.json(core.mapKyc(result.rows[0]));
}));

app.use('/admin', requireAdmin);

app.get('/admin/kyc', asyncRoute(async (req, res) => {
  const result = await req.teamDb.query('SELECT * FROM kyc_submissions ORDER BY created_at DESC, id DESC');
  return res.json(core.sortAndFilter(
    result.rows.map(core.mapKyc),
    req,
    ['id', 'userId', 'fullName', 'nidNumber', 'status', 'createdAt'],
  ));
}));

app.post('/admin/kyc/:userId/approve', asyncRoute(async (req, res) => {
  const updated = await core.withTransaction(req.teamDb, async (client) => {
    const result = await client.query(
      `SELECT * FROM kyc_submissions WHERE user_id = $1
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [req.params.userId],
    );
    const submission = result.rows[0];
    if (!submission) throw core.appError(404, 'KYC submission not found');
    if (submission.status !== 'submitted') throw core.appError(409, 'KYC is not awaiting review');
    const now = await core.getNow(client);
    const changed = await client.query(
      `UPDATE kyc_submissions SET status = 'verified', reviewed_at = $2 WHERE id = $1 RETURNING *`,
      [submission.id, now],
    );
    await client.query("UPDATE users SET kyc_status = 'verified', tier = 'FULL' WHERE id = $1", [
      req.params.userId,
    ]);
    return core.mapKyc(changed.rows[0]);
  });
  return res.json(updated);
}));

app.post('/admin/kyc/:userId/reject', asyncRoute(async (req, res) => {
  const { reason } = req.body || {};
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 200) {
    return core.sendError(res, 400, 'reason is required');
  }
  const updated = await core.withTransaction(req.teamDb, async (client) => {
    const result = await client.query(
      `SELECT * FROM kyc_submissions WHERE user_id = $1
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [req.params.userId],
    );
    const submission = result.rows[0];
    if (!submission) throw core.appError(404, 'KYC submission not found');
    if (submission.status !== 'submitted') throw core.appError(409, 'KYC is not awaiting review');
    const now = await core.getNow(client);
    const changed = await client.query(
      `UPDATE kyc_submissions SET status = 'rejected', rejection_reason = $2, reviewed_at = $3
        WHERE id = $1 RETURNING *`,
      [submission.id, reason, now],
    );
    await client.query("UPDATE users SET kyc_status = 'rejected', tier = 'BASIC' WHERE id = $1", [
      req.params.userId,
    ]);
    return core.mapKyc(changed.rows[0]);
  });
  return res.json(updated);
}));

app.post('/admin/agents/:id/float', asyncRoute(async (req, res) => {
  const { amount } = req.body || {};
  if (!isPositiveInteger(amount)) return core.sendError(res, 400, 'amount must be a positive integer (poisha)');
  const now = await currentTime(req);
  const transaction = await core.withTransaction(req.teamDb, async (client) => {
    const target = await core.getUser(client, req.params.id);
    if (!target) throw core.appError(404, 'Agent not found');
    if (target.role !== 'agent') throw core.appError(400, 'Float can only be loaded to agent accounts');
    await core.lockWallets(client, [target.id]);
    const poolResult = await client.query('SELECT balance FROM system_accounts WHERE name = $1 FOR UPDATE', ['FLOAT_POOL']);
    if (Number(poolResult.rows[0].balance) < amount) throw core.appError(400, 'Float pool has insufficient balance');
    const created = await core.createMoneyTransaction(
      client,
      { type: 'float_load', fromUserId: null, toUserId: target.id, amount },
      [
        { systemAccount: 'FLOAT_POOL', delta: -amount, kind: 'float_load' },
        { userId: target.id, delta: amount, kind: 'float_load' },
      ],
      req.appUser,
      now,
    );
    created.ledgerEntries = await fetchLedger(client, created.id);
    return created;
  });
  return res.status(201).json(transaction);
}));

app.post('/admin/users/:id/status', asyncRoute(async (req, res) => {
  const { status } = req.body || {};
  if (!['active', 'suspended'].includes(status)) {
    return core.sendError(res, 400, 'status must be one of active, suspended');
  }
  const result = await req.teamDb.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
  const user = result.rows[0];
  if (!user) return core.sendError(res, 404, 'User not found');
  if (user.role === 'admin') return core.sendError(res, 400, 'Admin accounts cannot be suspended');
  if (user.status === status) return core.sendError(res, 409, `User is already ${status}`);
  const updated = await req.teamDb.query('UPDATE users SET status = $2 WHERE id = $1 RETURNING *', [
    user.id,
    status,
  ]);
  return res.json(core.mapUser(updated.rows[0]));
}));

app.post('/admin/transactions/:id/reverse', asyncRoute(async (req, res) => {
  const now = await currentTime(req);
  const reversal = await core.withTransaction(req.teamDb, async (client) => {
    const result = await client.query('SELECT * FROM transactions WHERE id = $1 FOR UPDATE', [
      req.params.id,
    ]);
    const original = result.rows[0];
    if (!original) throw core.appError(404, 'Transaction not found');
    if (!['send', 'cash_in', 'cash_out', 'merchant_payment'].includes(original.type)) {
      throw core.appError(400, 'Only send, cash_in, cash_out and merchant_payment transactions can be reversed');
    }
    if (original.status === 'reversed') throw core.appError(409, 'Transaction has already been reversed');
    if (Number(original.refunded_amount) > 0) {
      throw core.appError(409, 'Transaction has refunds and cannot be reversed');
    }
    if (
      now.getTime() - new Date(original.created_at).getTime() >
      envNumber('REVERSAL_WINDOW_HOURS', 24) * 60 * 60 * 1000
    ) {
      throw core.appError(400, 'Reversal window has passed');
    }
    const originalEntries = await client.query(
      'SELECT * FROM ledger_entries WHERE transaction_id = $1 ORDER BY created_at, id',
      [original.id],
    );
    const userIds = originalEntries.rows.map((row) => row.user_id).filter(Boolean);
    await core.lockWallets(client, userIds);
    const requiredBalances = new Map();
    for (const entry of originalEntries.rows) {
      if (entry.user_id && entry.direction === 'credit') {
        requiredBalances.set(
          entry.user_id,
          (requiredBalances.get(entry.user_id) || 0) + Number(entry.amount),
        );
      }
    }
    for (const [userId, requiredBalance] of requiredBalances) {
      const balance = await core.getWallet(client, userId);
      if (balance < requiredBalance) {
        throw core.appError(400, 'Recipient has insufficient balance to reverse this transaction');
      }
    }
    const entries = originalEntries.rows.map((entry) => ({
      userId: entry.user_id,
      systemAccount: entry.system_account,
      kind: 'reversal',
      delta: entry.direction === 'credit' ? -Number(entry.amount) : Number(entry.amount),
    }));
    const created = await core.createMoneyTransaction(
      client,
      {
        type: 'reversal',
        fromUserId: original.to_user_id,
        toUserId: original.from_user_id,
        amount: Number(original.amount),
        fee: Number(original.fee),
        agentCommission: Number(original.agent_commission),
        merchantFee: Number(original.merchant_fee),
        parentTransactionId: original.id,
      },
      entries,
      req.appUser,
      now,
    );
    await client.query("UPDATE transactions SET status = 'reversed' WHERE id = $1", [original.id]);
    await core.addTimeline(client, original.id, 'reversed', req.appUser, now);
    created.ledgerEntries = await fetchLedger(client, created.id);
    return created;
  });
  return res.status(201).json(reversal);
}));

app.post('/admin/disputes/:id/review', asyncRoute(async (req, res) => {
  const updated = await core.withTransaction(req.teamDb, async (client) => {
    const result = await client.query('SELECT * FROM disputes WHERE id = $1 FOR UPDATE', [
      req.params.id,
    ]);
    const dispute = result.rows[0];
    if (!dispute) throw core.appError(404, 'Dispute not found');
    if (dispute.status !== 'opened') throw core.appError(409, 'Dispute is not in opened state');
    const changed = await client.query(
      `UPDATE disputes SET status = 'under_review', updated_at = $2 WHERE id = $1 RETURNING *`,
      [dispute.id, await core.getNow(client)],
    );
    return core.mapDispute(changed.rows[0]);
  });
  return res.json(updated);
}));

app.post('/admin/disputes/:id/resolve', asyncRoute(async (req, res) => {
  const { decision, amount, note } = req.body || {};
  if (!['refund', 'reject'].includes(decision)) {
    return core.sendError(res, 400, 'decision must be refund or reject');
  }
  if (decision === 'refund') {
    if (!isPositiveInteger(amount)) return core.sendError(res, 400, 'amount must be a positive integer (poisha)');
    if (amount < 100) return core.sendError(res, 400, 'amount must be at least 100');
  }
  if (decision === 'reject' && !note) return core.sendError(res, 400, 'note is required when rejecting');
  if (note !== undefined && String(note).length > 200) {
    return core.sendError(res, 400, 'note must be at most 200 characters');
  }
  const now = await currentTime(req);
  const resolution = await core.withTransaction(req.teamDb, async (client) => {
    const result = await client.query('SELECT * FROM disputes WHERE id = $1 FOR UPDATE', [
      req.params.id,
    ]);
    const dispute = result.rows[0];
    if (!dispute) throw core.appError(404, 'Dispute not found');
    // INTENDED BUG: there is no under_review state check, so a dispute can be resolved repeatedly.
    let refundTransactionId = null;
    if (decision === 'refund') {
      const originalResult = await client.query('SELECT * FROM transactions WHERE id = $1 FOR UPDATE', [
        dispute.transaction_id,
      ]);
      const original = originalResult.rows[0];
      if (amount > Number(original.amount) - Number(original.refunded_amount)) {
        throw core.appError(400, 'Refund amount exceeds the refundable balance');
      }
      await core.lockWallets(client, [dispute.merchant_id, dispute.customer_id]);
      const merchantAfterLock = await core.getUser(client, dispute.merchant_id);
      const expectedFeeReturn = core.refundFeeReturned(
        Number(original.merchant_fee),
        amount,
        Number(original.amount),
      );
      if (Number(merchantAfterLock.balance) < amount - expectedFeeReturn) {
        throw core.appError(400, 'Merchant has insufficient balance to cover the refund');
      }
      const refund = await refundMerchantPayment(client, original, merchantAfterLock, amount, req.appUser, now);
      refundTransactionId = refund.id;
      const updated = await client.query(
        `UPDATE disputes SET status = 'refunded', refunded_amount = $2, resolution_note = $3,
          updated_at = $4 WHERE id = $1 RETURNING *`,
        [dispute.id, amount, note || null, now],
      );
      await core.addTimeline(client, original.id, 'dispute_resolved', req.appUser, now);
      return { dispute: core.mapDispute(updated.rows[0]), refundTransactionId };
    }
    const updated = await client.query(
      `UPDATE disputes SET status = 'rejected', resolution_note = $2, updated_at = $3
        WHERE id = $1 RETURNING *`,
      [dispute.id, note, now],
    );
    await core.addTimeline(client, dispute.transaction_id, 'dispute_resolved', req.appUser, now);
    return { dispute: core.mapDispute(updated.rows[0]), refundTransactionId };
  });
  const body = resolution.refundTransactionId
    ? { ...resolution.dispute, refundTransactionId: resolution.refundTransactionId }
    : resolution.dispute;
  return res.json(body);
}));

app.use((req, res) => core.sendError(res, 404, 'Not found'));

app.use((error, req, res, _next) => {
  if (res.headersSent) return;
  if (!error.status || error.status >= 500) console.error(error);
  const status = error.status || 500;
  return core.sendError(res, status, status >= 500 ? 'Internal server error' : error.message);
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`wallet-lite listening on port ${PORT}`));
}

module.exports = { app, dbRouter };
