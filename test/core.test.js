const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/core');

test('percentage fee intentionally rounds half-poisha boundaries down', () => {
  assert.equal(core.fee(100, 0.5), 0);
});

test('final partial refund intentionally loses the fee rounding remainder', () => {
  const first = core.refundFeeReturned(101, 3333, 10050);
  const final = core.refundFeeReturned(101, 6717, 10050);
  assert.equal(first, 33);
  assert.equal(final, 67);
  assert.equal(first + final, 100);
});

test('text filters intentionally remain case-sensitive', () => {
  const rows = [{ type: 'merchant_payment' }, { type: 'send' }];
  const filtered = core.sortAndFilter(
    rows,
    { query: { filter_field: 'type', filter_value: 'SEND' } },
    ['type'],
    'type',
    'asc',
  );
  assert.deepEqual(filtered, []);
});

test('unknown filter fields intentionally raise a server-error-shaped exception', () => {
  assert.throws(
    () =>
      core.sortAndFilter(
        [{ type: 'send' }],
        { query: { filter_field: 'unknown', filter_value: 'x' } },
        ['type'],
      ),
    (error) => error.status === undefined,
  );
});

test('empty sort directions are rejected', () => {
  assert.throws(
    () =>
      core.sortAndFilter(
        [{ type: 'send' }],
        { query: { sort_by: '' } },
        ['type'],
      ),
    (error) => error.status === 400,
  );
});

test('numeric filters are validated even when the list is empty', () => {
  assert.throws(
    () =>
      core.sortAndFilter(
        [],
        { query: { filter_field: 'amount', filter_value: 'not-a-number' } },
        ['amount'],
      ),
    (error) => error.status === 400,
  );
});

test('blank numeric filters are rejected', () => {
  assert.throws(
    () =>
      core.sortAndFilter(
        [{ amount: 0 }],
        { query: { filter_field: 'amount', filter_value: '' } },
        ['amount'],
      ),
    (error) => error.status === 400,
  );
});

test('empty filter fields are rejected', () => {
  assert.throws(
    () =>
      core.sortAndFilter(
        [],
        { query: { filter_field: '', filter_value: 'send' } },
        ['type'],
      ),
    (error) => error.status === 400,
  );
});

test('ledger entries use their creation order to break timestamp ties', () => {
  const timestamp = new Date('2026-01-01T00:00:00.000Z');
  const rows = [
    { createdAt: timestamp, entryOrder: 2 },
    { createdAt: timestamp, entryOrder: 1 },
  ];
  const sorted = core.sortAndFilter(
    rows,
    { query: { sort_by: 'asc' } },
    ['createdAt'],
    'createdAt',
    'desc',
    'entryOrder',
  );
  assert.deepEqual(sorted.map((row) => row.entryOrder), [1, 2]);
});

test('payment-request reads derive expiry from the supplied clock', () => {
  const row = {
    id: 'request',
    requester_id: 'a',
    payer_id: 'b',
    amount: 1000,
    note: null,
    status: 'pending',
    expires_at: new Date('2026-01-01T00:00:00.000Z'),
    transaction_id: null,
    created_at: new Date('2025-12-31T23:00:00.000Z'),
  };
  assert.equal(core.mapPaymentRequest(row, new Date('2026-01-01T00:00:00.000Z')).status, 'expired');
});
