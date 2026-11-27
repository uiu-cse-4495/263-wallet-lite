const crypto = require('node:crypto');

const OUTGOING_TYPES = ['send', 'cash_out', 'merchant_payment'];
const SYSTEM_ACCOUNTS = new Set(['FEE_POOL', 'FLOAT_POOL']);
const NUMERIC_FILTER_FIELDS = new Set([
  'amount',
  'fee',
  'agentCommission',
  'merchantFee',
  'feeReturned',
  'refundedAmount',
  'balanceAfter',
]);
const DATE_FILTER_FIELDS = new Set(['createdAt', 'expiresAt', 'occurredAt', 'updatedAt']);

const limits = {
  BASIC: {
    perTransaction: Number(process.env.BASIC_PER_TRANSACTION_LIMIT || 500000),
    daily: Number(process.env.BASIC_DAILY_LIMIT || 1000000),
    monthly: Number(process.env.BASIC_MONTHLY_LIMIT || 3000000),
    maxBalance: Number(process.env.BASIC_MAX_BALANCE || 2500000),
  },
  FULL: {
    perTransaction: Number(process.env.FULL_PER_TRANSACTION_LIMIT || 2500000),
    daily: Number(process.env.FULL_DAILY_LIMIT || 5000000),
    monthly: Number(process.env.FULL_MONTHLY_LIMIT || 20000000),
    maxBalance: Number(process.env.FULL_MAX_BALANCE || 50000000),
  },
};

function fee(amount, percent, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  // INTENDED BUG: percentage fees round down rather than half up.
  return Math.min(maximum, Math.max(minimum, Math.floor((amount * percent) / 100)));
}

function refundFeeReturned(merchantFee, amount, originalAmount) {
  // INTENDED BUG: the last partial refund does not recover the rounding remainder.
  return Math.floor((merchantFee * amount) / originalAmount);
}

function appError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

function mapUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    status: row.status,
    kycStatus: row.kyc_status,
    tier: row.tier,
    createdAt: row.created_at,
  };
}

function mapTransaction(row) {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    fromUserId: row.from_user_id,
    toUserId: row.to_user_id,
    amount: Number(row.amount),
    fee: Number(row.fee),
    agentCommission: Number(row.agent_commission),
    merchantFee: Number(row.merchant_fee),
    feeReturned: Number(row.fee_returned),
    refundedAmount: Number(row.refunded_amount),
    parentTransactionId: row.parent_transaction_id,
    reference: row.reference,
    createdAt: row.created_at,
  };
}

function mapLedgerEntry(row) {
  return {
    id: row.id,
    transactionId: row.transaction_id,
    userId: row.user_id,
    systemAccount: row.system_account,
    kind: row.kind,
    direction: row.direction,
    amount: Number(row.amount),
    balanceAfter: Number(row.balance_after),
    createdAt: row.created_at,
  };
}

function mapTimeline(row) {
  return {
    id: row.id,
    transactionId: row.transaction_id,
    event: row.event,
    actorId: row.actor_id,
    actorRole: row.actor_role,
    occurredAt: row.occurred_at,
  };
}

function mapPaymentRequest(row, now = new Date()) {
  let status = row.status;
  if (status === 'pending' && new Date(row.expires_at) <= now) status = 'expired';
  return {
    id: row.id,
    requesterId: row.requester_id,
    payerId: row.payer_id,
    amount: Number(row.amount),
    note: row.note,
    status,
    expiresAt: row.expires_at,
    transactionId: row.transaction_id,
    createdAt: row.created_at,
  };
}

function mapKyc(row) {
  return {
    id: row.id,
    userId: row.user_id,
    fullName: row.full_name,
    nidNumber: row.nid_number,
    dateOfBirth: row.date_of_birth,
    status: row.status,
    rejectionReason: row.rejection_reason,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
  };
}

function mapDispute(row) {
  return {
    id: row.id,
    transactionId: row.transaction_id,
    customerId: row.customer_id,
    merchantId: row.merchant_id,
    reason: row.reason,
    description: row.description,
    status: row.status,
    refundedAmount: Number(row.refunded_amount),
    resolutionNote: row.resolution_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getNow(db) {
  const result = await db.query("SELECT value FROM wallet_settings WHERE key = 'fake_now'");
  return result.rows[0]?.value ? new Date(result.rows[0].value) : new Date();
}

async function getUser(db, id) {
  const result = await db.query(
    `SELECT u.*, w.balance
       FROM users u LEFT JOIN wallets w ON w.user_id = u.id
      WHERE u.id = $1`,
    [id],
  );
  return result.rows[0] || null;
}

async function getWallet(db, userId) {
  const result = await db.query('SELECT balance FROM wallets WHERE user_id = $1', [userId]);
  return result.rows[0] ? Number(result.rows[0].balance) : null;
}

async function withTransaction(db, callback) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query(error.commitTransaction ? 'COMMIT' : 'ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function lockWallets(client, userIds) {
  const ids = [...new Set(userIds.filter(Boolean))].sort();
  if (ids.length) {
    await client.query(
      'SELECT user_id FROM wallets WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR UPDATE',
      [ids],
    );
  }
}

async function postLedger(client, transactionId, entry, occurredAt) {
  const amount = Math.abs(entry.delta);
  const direction = entry.delta < 0 ? 'debit' : 'credit';
  let before;
  if (entry.userId) {
    const result = await client.query('SELECT balance FROM wallets WHERE user_id = $1 FOR UPDATE', [
      entry.userId,
    ]);
    if (!result.rows[0]) throw appError(404, 'Wallet not found');
    before = Number(result.rows[0].balance);
    await client.query('UPDATE wallets SET balance = balance + $2 WHERE user_id = $1', [
      entry.userId,
      entry.delta,
    ]);
  } else {
    if (!SYSTEM_ACCOUNTS.has(entry.systemAccount)) throw new Error('Unknown system account');
    const result = await client.query('SELECT balance FROM system_accounts WHERE name = $1 FOR UPDATE', [
      entry.systemAccount,
    ]);
    if (!result.rows[0]) throw new Error('System account not found');
    before = Number(result.rows[0].balance);
    await client.query('UPDATE system_accounts SET balance = balance + $2 WHERE name = $1', [
      entry.systemAccount,
      entry.delta,
    ]);
  }

  // INTENDED BUG: balanceAfter is the pre-entry balance, not the resulting balance.
  const result = await client.query(
    `INSERT INTO ledger_entries
       (transaction_id, user_id, system_account, kind, direction, amount, balance_after, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      transactionId,
      entry.userId || null,
      entry.systemAccount || null,
      entry.kind,
      direction,
      amount,
      before,
      occurredAt,
    ],
  );
  return mapLedgerEntry(result.rows[0]);
}

async function addTimeline(client, transactionId, event, actor, occurredAt) {
  await client.query(
    `INSERT INTO transaction_timeline (transaction_id, event, actor_id, actor_role, occurred_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [transactionId, event, actor?.id || null, actor?.role || null, occurredAt],
  );
}

async function createMoneyTransaction(client, record, entries, actor, occurredAt) {
  const result = await client.query(
    `INSERT INTO transactions
       (type, status, from_user_id, to_user_id, amount, fee, agent_commission, merchant_fee,
        fee_returned, refunded_amount, parent_transaction_id, reference, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING *`,
    [
      record.type,
      record.status || 'completed',
      record.fromUserId || null,
      record.toUserId || null,
      record.amount,
      record.fee || 0,
      record.agentCommission || 0,
      record.merchantFee || 0,
      record.feeReturned || 0,
      record.refundedAmount || 0,
      record.parentTransactionId || null,
      record.reference || null,
      actor?.id || null,
      occurredAt,
    ],
  );
  const transaction = result.rows[0];
  for (const entry of entries) {
    await postLedger(client, transaction.id, entry, occurredAt);
  }
  await addTimeline(client, transaction.id, 'completed', actor, occurredAt);
  return mapTransaction(transaction);
}

async function fetchTransaction(db, id, options = {}) {
  const result = await db.query('SELECT * FROM transactions WHERE id = $1', [id]);
  if (!result.rows[0]) return null;
  const transaction = mapTransaction(result.rows[0]);
  if (options.includeLedger) {
    const entries = await db.query(
      'SELECT * FROM ledger_entries WHERE transaction_id = $1 ORDER BY created_at ASC, entry_order ASC',
      [id],
    );
    transaction.ledgerEntries = entries.rows.map(mapLedgerEntry);
  }
  if (options.includeTimeline) {
    const events = await db.query(
      'SELECT * FROM transaction_timeline WHERE transaction_id = $1 ORDER BY occurred_at ASC, id ASC',
      [id],
    );
    transaction.timeline = events.rows.map(mapTimeline);
  }
  return transaction;
}

function dhakaPeriod(date, period) {
  const dhakaDate = new Date(date.getTime() + 6 * 60 * 60 * 1000);
  const year = dhakaDate.getUTCFullYear();
  const month = dhakaDate.getUTCMonth();
  const day = dhakaDate.getUTCDate();
  if (period === 'day') {
    return [
      new Date(Date.UTC(year, month, day) - 6 * 60 * 60 * 1000),
      new Date(Date.UTC(year, month, day + 1) - 6 * 60 * 60 * 1000),
    ];
  }
  return [
    new Date(Date.UTC(year, month, 1) - 6 * 60 * 60 * 1000),
    new Date(Date.UTC(year, month + 1, 1) - 6 * 60 * 60 * 1000),
  ];
}

async function getUsage(client, userId, now) {
  const [dayStart, dayEnd] = dhakaPeriod(now, 'day');
  const [monthStart, monthEnd] = dhakaPeriod(now, 'month');
  const result = await client.query(
    `SELECT
       COALESCE(SUM(amount) FILTER (WHERE created_at >= $2 AND created_at < $3), 0) AS daily,
       COALESCE(SUM(amount) FILTER (WHERE created_at >= $4 AND created_at < $5), 0) AS monthly
     FROM transactions
     WHERE from_user_id = $1 AND type = ANY($6::text[]) AND status = 'completed'`,
    [userId, dayStart, dayEnd, monthStart, monthEnd, OUTGOING_TYPES],
  );
  return { dailyUsed: Number(result.rows[0].daily), monthlyUsed: Number(result.rows[0].monthly) };
}

async function enforceOutgoingLimits(client, user, amount, now) {
  const selected = limits[user.tier] || limits.BASIC;
  if (amount > selected.perTransaction) throw appError(400, 'Per-transaction limit exceeded');
  const usage = await getUsage(client, user.id, now);
  if (usage.dailyUsed + amount > selected.daily) throw appError(400, 'Daily limit exceeded');
  if (usage.monthlyUsed + amount > selected.monthly) throw appError(400, 'Monthly limit exceeded');
}

async function enforceBalanceCap(client, userId, creditAmount) {
  const user = await getUser(client, userId);
  if (!user || user.role !== 'customer') return;
  const selected = limits[user.tier] || limits.BASIC;
  if (Number(user.balance) + creditAmount > selected.maxBalance) {
    throw appError(400, 'Recipient wallet balance limit exceeded');
  }
}

async function verifyPin(client, user, input, now) {
  const result = await client.query(
    `SELECT pin_hash, pin_failed_attempts, pin_locked_until
       FROM users WHERE id = $1 FOR UPDATE`,
    [user.id],
  );
  const pinUser = result.rows[0];
  if (pinUser.pin_locked_until && new Date(pinUser.pin_locked_until) > now) {
    throw appError(403, 'PIN is locked. Try again later.');
  }
  const bcrypt = require('bcryptjs');
  if (typeof input !== 'string' || !(await bcrypt.compare(input, pinUser.pin_hash || ''))) {
    const attempts = Number(pinUser.pin_failed_attempts || 0) + 1;
    const lockedUntil =
      attempts >= 3 ? new Date(now.getTime() + 30 * 60 * 1000) : pinUser.pin_locked_until;
    await client.query(
      'UPDATE users SET pin_failed_attempts = $2, pin_locked_until = $3 WHERE id = $1',
      [user.id, attempts >= 3 ? 0 : attempts, lockedUntil],
    );
    const error = appError(401, 'Incorrect PIN');
    error.commitTransaction = true;
    throw error;
  }
  if (Number(pinUser.pin_failed_attempts || 0) > 0 || pinUser.pin_locked_until) {
    await client.query(
      'UPDATE users SET pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = $1',
      [user.id],
    );
  }
}

function validateIdempotency(req) {
  const key = req.get('Idempotency-Key');
  if (!key) throw appError(400, 'Idempotency-Key header is required');
  if (key.length < 8 || key.length > 64) {
    throw appError(400, 'Idempotency-Key must be 8-64 characters');
  }
  return {
    key,
    requestHash: crypto
      .createHash('sha256')
      .update(JSON.stringify({ path: req.path, body: req.body || {} }))
      .digest('hex'),
  };
}

async function recordIdempotency(client, userId, key, requestHash, responseBody, occurredAt) {
  await client.query(
    'DELETE FROM idempotency_records WHERE user_id = $1 AND created_at < $2',
    [userId, new Date(occurredAt.getTime() - 24 * 60 * 60 * 1000)],
  );
  await client.query(
    `INSERT INTO idempotency_records (user_id, idempotency_key, request_hash, response_body, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, key, requestHash, responseBody, occurredAt],
  );
}

function sortAndFilter(
  rows,
  req,
  allowedFields,
  sortField = 'createdAt',
  defaultDirection = 'desc',
  tieBreakField = null,
) {
  const direction = req.query.sort_by === undefined ? defaultDirection : req.query.sort_by;
  if (!['asc', 'desc'].includes(direction)) {
    throw appError(400, 'sort_by must be asc or desc');
  }
  const field = req.query.filter_field;
  const value = req.query.filter_value;
  const hasField = field !== undefined;
  const hasValue = value !== undefined;
  if (hasField !== hasValue || (hasField && (typeof field !== 'string' || field.length === 0))) {
    throw appError(400, 'filter_field and filter_value must be provided together');
  }
  let output = [...rows];
  if (hasField) {
    // INTENDED BUG: unknown filter fields become server errors instead of 400s.
    if (!allowedFields.includes(field)) throw new Error(`Invalid filter_field: ${field}`);
    const expected = String(value);
    const sample = rows.find((row) => row[field] !== null && row[field] !== undefined)?.[field];
    if (
      (NUMERIC_FILTER_FIELDS.has(field) || typeof sample === 'number') &&
      (!expected.trim() || !Number.isFinite(Number(expected)))
    ) {
      throw appError(400, `filter_value for ${field} must be a number`);
    }
    if (typeof sample === 'boolean' && !['true', 'false'].includes(expected)) {
      throw appError(400, `filter_value for ${field} must be true or false`);
    }
    if (DATE_FILTER_FIELDS.has(field) || sample instanceof Date) {
      const timestamp = new Date(expected);
      if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== expected) {
        throw appError(400, `filter_value for ${field} must be an ISO timestamp`);
      }
    }
    output = output.filter((row) => {
      const actual = row[field];
      if (typeof actual === 'boolean') return String(actual) === expected;
      if (typeof actual === 'number') return Number(expected) === actual;
      // INTENDED BUG: text equality is case-sensitive.
      const actualValue = actual instanceof Date ? actual.toISOString() : String(actual ?? '');
      return actualValue === expected;
    });
  }
  const factor = direction === 'asc' ? 1 : -1;
  output.sort((left, right) => {
    const a = left[sortField] == null ? '' : left[sortField];
    const b = right[sortField] == null ? '' : right[sortField];
    const compare =
      a instanceof Date || b instanceof Date
        ? new Date(a).getTime() - new Date(b).getTime()
        : String(a).localeCompare(String(b), undefined, { numeric: true });
    if (compare !== 0 || !tieBreakField) return compare === 0 ? 0 : compare * factor;
    const tieA = left[tieBreakField] == null ? '' : left[tieBreakField];
    const tieB = right[tieBreakField] == null ? '' : right[tieBreakField];
    const tieCompare =
      tieA instanceof Date || tieB instanceof Date
        ? new Date(tieA).getTime() - new Date(tieB).getTime()
        : String(tieA).localeCompare(String(tieB), undefined, { numeric: true });
    return tieCompare === 0 ? 0 : tieCompare * factor;
  });
  return output;
}

module.exports = {
  OUTGOING_TYPES,
  appError,
  createMoneyTransaction,
  enforceBalanceCap,
  enforceOutgoingLimits,
  fee,
  fetchTransaction,
  getNow,
  getUser,
  getUsage,
  getWallet,
  limits,
  mapDispute,
  mapKyc,
  mapLedgerEntry,
  mapPaymentRequest,
  mapTimeline,
  mapTransaction,
  mapUser,
  postLedger,
  recordIdempotency,
  refundFeeReturned,
  sendError,
  sortAndFilter,
  validateIdempotency,
  verifyPin,
  withTransaction,
  lockWallets,
  addTimeline,
};
