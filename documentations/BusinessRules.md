# Wallet-Lite — Part 2 of 3: Business Rules

> Part 1 covers setup and assignment notes. Part 3 covers the API reference.
> This part holds the rules the API must obey: money conservation, fees, limits, PIN, idempotency, data models, lifecycles and permissions.

## Money Conservation

Every balance change is a **ledger entry**, and every transaction's ledger entries sum to zero. Besides user wallets there are three **system accounts**:

| Account | Initial balance | Purpose |
|---|---|---|
| `FLOAT_POOL` | `INITIAL_FLOAT_POOL` = `1000000000` | Source of all money. Admin loads agent float from it. |
| `COMMISSION_POOL` | `INITIAL_COMMISSION_POOL` = `100000000` | Pays agent commission on cash-in. |
| `FEE_POOL` | `0` | Collects fees. Pays back merchant fee on refunds. |

Invariants that must hold after **every** request (successful or not), checkable from `GET /_internal/db-state`:

1. `totals.totalMoney == totals.expectedTotal`.
2. For every transaction, the signed sum of its `ledgerEntries` (credit = +, debit = −) is `0`.
3. For every wallet, `balance` == the signed sum of that wallet's ledger entries.
4. No wallet or system account balance is ever negative.
5. A failed request (any 4xx) changes **nothing**: no balance, no ledger entry, no transaction row, no counter except the PIN failure counter.

---

## Business Rules

### Rounding
All percentage calculations are done on integer poisha and **rounded half up** to the nearest poisha (`round(100.5) = 101`), unless a rule says *floor*. Percentages are stored as basis points (`100 bps` = 1%).

### Fees and commissions

| Type | Who pays | Formula | Min | Cap | Goes to |
|---|---|---|---|---|---|
| `send` | Sender, on top of `amount` | `round(amount × SEND_FEE_BPS / 10000)` clamped to [min, cap] | `SEND_FEE_MIN` | `SEND_FEE_CAP` | `FEE_POOL` |
| `cash_in` | Nobody (customer pays no fee) | Agent **commission** = `round(amount × CASHIN_COMMISSION_BPS / 10000)` | none | none | `COMMISSION_POOL` → agent |
| `cash_out` | Customer, on top of `amount` | `round(amount × CASHOUT_FEE_BPS / 10000)` clamped to [min, cap] | `CASHOUT_FEE_MIN` | `CASHOUT_FEE_CAP` | Agent gets `floor(fee × AGENT_SHARE_PERCENT / 100)`; the rest to `FEE_POOL` |
| `merchant_payment` | Merchant, **deducted** from what the merchant receives | `min(round(amount × MERCHANT_FEE_BPS / 10000), MERCHANT_FEE_CAP)` | none | `MERCHANT_FEE_CAP` | `FEE_POOL` |

The clamp is applied after rounding: `fee = min(max(rounded, MIN), CAP)`.

Worked examples (default config):

| Case | amount | Calculation | fee |
|---|---|---|---|
| send, below minimum | 20000 | 1% = 200 → raised to min | **500** |
| send, rounding | 150050 | 1% = 1500.5 → half up | **1501** |
| send, above cap | 300000 | 1% = 3000 → capped | **2500** |
| cash_out | 100000 | 1.5% = 1500; agent share `floor(1500 × 0.70)` = 1050 | **1500** (pool gets 450) |
| cash_out, min | 12345 | 1.5% = 185.175 → 185 → raised to min | **1000** (agent 700, pool 300) |
| cash_in commission | 100100 | 0.5% = 500.5 → half up | **501** |
| merchant_payment | 10050 | 1% = 100.5 → half up | **101** (merchant receives 9949) |

### Transaction amounts
- `amount` must be a positive **integer** (poisha) of at least `MIN_TXN_AMOUNT` (`1000`, i.e. 10.00 BDT).
- Money-out transactions need `amount + fee` ≤ the payer's balance.

### KYC tiers and limits
Customers start as `BASIC`; admin approval of their KYC makes them `FULL`. Agents and merchants are always treated as `FULL` for limit purposes and have **no maximum balance**.

| Limit (poisha) | BASIC | FULL | Applies to |
|---|---|---|---|
| Per transaction | `500000` | `2500000` | `amount` (fee excluded) of each outgoing transaction |
| Daily total | `1000000` | `5000000` | Sum of `amount` of outgoing transactions in the current Dhaka day |
| Monthly total | `3000000` | `20000000` | Sum of `amount` of outgoing transactions in the current Dhaka calendar month |
| Maximum balance | `2500000` | `50000000` | A **customer** wallet may not exceed this after a credit |

Rules:
- "Outgoing" = `send`, `cash_out` and `merchant_payment` initiated by the user (including via an accepted payment request). `cash_in`, refunds, float loads and fees are **not** counted.
- Limits are **inclusive**: an amount exactly equal to the per-transaction limit is allowed; a running total that lands exactly on the daily/monthly limit is allowed; one poisha more is not.
- Usage counts only transactions with status `completed`. A **reversed** transaction no longer counts toward usage.
- The day starts at `00:00:00` Asia/Dhaka (inclusive) and ends at `23:59:59.999`; the month starts at the first day `00:00:00` Dhaka. A transaction created at `23:59:59` Dhaka belongs to that day, one at `00:00:00` the next day belongs to the next.
- The **maximum balance** check applies to `send` and `cash_in` recipients who are customers. Refunds and reversals are exempt.
- The tier change on KYC approval takes effect immediately; usage already accumulated that day still counts.

### PIN
- Exactly 5 digits, set at registration, hashed with bcrypt.
- Required on: `send`, `cash-in` (agent's PIN), `cash-out`, `merchant-payment`, `refund` (merchant's PIN), accepting a payment request, and changing the PIN.
- **Lockout:** `PIN_MAX_ATTEMPTS` (3) **consecutive** wrong PINs lock the PIN for `PIN_LOCK_MINUTES` (30). The wrong attempt that reaches 3 already returns the *locked* response (403), not the *invalid PIN* response.
- A correct PIN resets the consecutive-failure counter to 0.
- While locked, even the **correct** PIN is rejected, and further attempts neither extend the lock nor increase the counter.
- At the exact instant `lockedUntil` is reached the lock is over (`now >= lockedUntil` → unlocked). On unlock the counter is 0.
- The counter is per user, shared by all PIN-protected endpoints.

### Idempotency
- `Idempotency-Key` header (8–64 characters) is **required** on `POST /transactions/send`, `/cash-in`, `/cash-out`, `/merchant-payment`, `POST /transactions/:id/refund` and `POST /payment-requests/:id/accept`.
- Keys are scoped **per user**. Two users may use the same key independently.
- **Same user + same key + same request body** after a `2xx` result: no new transaction, no ledger entries. The original status code and body are returned again, plus response header `Idempotent-Replayed: true`. (Only `2xx` results are remembered; a request that failed with `4xx` may be retried with the same key.)
- **Same user + same key + different body** → `409`.
- **Same key while the first request is still being processed** → exactly one of them executes; the other gets `409`.
- Keys expire after 24 hours (clock-controlled).
- "Same body" means the same endpoint path and the same JSON fields (field order and whitespace are irrelevant).

### Concurrency
Concurrent requests must behave as if they ran one after another. A wallet balance can never go negative, a limit can never be exceeded by racing requests, and a transaction can never be refunded beyond its amount by racing refunds.

### Account status
Users are `active` or `suspended`. A suspended user can still log in and read (`GET`) their own data, but cannot start any money movement or create, accept or decline payment requests, disputes or KYC submissions. Nobody can send money **to** a suspended user.

---

## Data Models

### User
```json
{
  "id": "uuid",
  "name": "Alice Rahman",
  "email": "alice@example.com",
  "phone": "01711111111",
  "role": "customer | agent | merchant | admin",
  "status": "active | suspended",
  "kycStatus": "unverified | submitted | verified | rejected",
  "tier": "BASIC | FULL",
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```
> `passwordHash`, `pinHash`, `pinFailedAttempts` and `pinLockedUntil` exist on the internal row but are **never returned** by any endpoint (`db-state` is the exception for `pinFailedAttempts` and `pinLockedUntil`). `kycStatus` and `tier` are only meaningful for customers; for other roles `kycStatus` is `verified` and `tier` is `FULL`.

### Wallet
```json
{
  "userId": "uuid",
  "balance": 250000
}
```

### Transaction
```json
{
  "id": "uuid",
  "type": "send | cash_in | cash_out | merchant_payment | refund | reversal | float_load",
  "status": "completed | reversed",
  "fromUserId": "uuid | null",
  "toUserId": "uuid | null",
  "amount": 100000,
  "fee": 1500,
  "agentCommission": 1050,
  "merchantFee": 0,
  "feeReturned": 0,
  "refundedAmount": 0,
  "parentTransactionId": "uuid | null",
  "reference": "string | null",
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```
> - `fee` is the fee charged to the **payer** (`send`, `cash_out`); `merchantFee` is the fee charged to the **merchant** (`merchant_payment`). The unused one is `0`.
> - `agentCommission` is the commission paid to the agent (`cash_in`, `cash_out`), else `0`.
> - `refundedAmount` only grows on `merchant_payment` transactions. `feeReturned` is only set on `refund` transactions.
> - `parentTransactionId` is set on `refund` and `reversal` transactions and points to the original.
> - `reference` is an optional free-text note (max 100 characters) given by the sender.
> - `fromUserId`/`toUserId` are `null` for the system side of a `float_load` (`fromUserId`).

### LedgerEntry
```json
{
  "id": "uuid",
  "transactionId": "uuid",
  "account": "uuid | FLOAT_POOL | COMMISSION_POOL | FEE_POOL",
  "kind": "principal | fee | commission | fee_refund",
  "direction": "debit | credit",
  "amount": 100000,
  "balanceAfter": 400000,
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```
> `account` is a user's UUID for a wallet entry, or a system account name. A user's **statement** is the list of that user's ledger entries.

#### Ledger entries per transaction type

| Type | Entries (account — kind — direction — amount) |
|---|---|
| `send` | sender — principal — debit — `amount`; sender — fee — debit — `fee`; recipient — principal — credit — `amount`; `FEE_POOL` — fee — credit — `fee` |
| `cash_in` | agent — principal — debit — `amount`; customer — principal — credit — `amount`; `COMMISSION_POOL` — commission — debit — `c`; agent — commission — credit — `c` |
| `cash_out` | customer — principal — debit — `amount`; customer — fee — debit — `fee`; agent — principal — credit — `amount`; agent — commission — credit — `share`; `FEE_POOL` — fee — credit — `fee − share` |
| `merchant_payment` | customer — principal — debit — `amount`; merchant — principal — credit — `amount`; merchant — fee — debit — `merchantFee`; `FEE_POOL` — fee — credit — `merchantFee` |
| `refund` | merchant — principal — debit — `r`; merchant — fee_refund — credit — `feeReturned`; customer — principal — credit — `r`; `FEE_POOL` — fee_refund — debit — `feeReturned` |
| `reversal` | Exactly the original transaction's entries with `direction` flipped |
| `float_load` | `FLOAT_POOL` — principal — debit — `amount`; agent — principal — credit — `amount` |

### PaymentRequest
```json
{
  "id": "uuid",
  "requesterId": "uuid",
  "payerId": "uuid",
  "amount": 50000,
  "note": "Lunch split",
  "status": "pending",
  "expiresAt": "2026-01-01T01:00:00.000Z",
  "transactionId": "uuid | null",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```
> `transactionId` is set when the request is accepted. `expiresAt` is exact; see Payment Request Lifecycle below.

### Dispute
```json
{
  "id": "uuid",
  "transactionId": "uuid",
  "customerId": "uuid",
  "merchantId": "uuid",
  "reason": "not_received | wrong_amount | unauthorized | duplicate",
  "description": "string | null",
  "status": "opened",
  "resolutionNote": "string | null",
  "refundedAmount": 0,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

### KycSubmission
```json
{
  "id": "uuid",
  "userId": "uuid",
  "fullName": "Alice Rahman",
  "nidNumber": "1234567890",
  "dateOfBirth": "1999-05-20",
  "status": "submitted",
  "rejectionReason": "string | null",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

### TransactionTimelineEvent
```json
{
  "id": "uuid",
  "transactionId": "uuid",
  "event": "created",
  "actorId": "uuid",
  "actorRole": "customer",
  "occurredAt": "2026-01-01T00:00:00.000Z"
}
```
> `event` is one of `created`, `refunded`, `reversed`, `disputed`, `dispute_resolved`. One event is recorded on the **original** transaction each time something happens to it: creation (actor = initiator), every refund (actor = merchant, or admin if via dispute), a reversal (actor = admin), a dispute being opened (actor = customer), and a dispute being resolved (actor = admin).

---

## Lifecycles

### Payment Request Lifecycle

```
pending ──[accept: payer]───► accepted
   │
   ├──[decline: payer]──────► declined
   │
   └──[time passes]─────────► expired
```

- `pending` is the only state with transitions; `accepted`, `declined` and `expired` are final.
- A request expires when the clock reaches `expiresAt`: at `now >= expiresAt` it is `expired`; one instant earlier it is still `pending`. Expiry is evaluated on every read and action, so `GET` shows `expired` as soon as it is true.
- Accepting runs a normal transaction on behalf of the payer: a `send` if the requester is a customer, a `merchant_payment` if the requester is a merchant. **All the rules of that transaction apply** (PIN, limits, fee, balance, idempotency). If the transaction fails, the request stays `pending`.
- A customer may have at most `MAX_PENDING_REQUESTS` (10) `pending` requests as requester at once. Expired ones do not count.

### Dispute Lifecycle

```
opened ──[admin review]──► under_review ──[admin resolve: refund]──► refunded
                                │
                                └────────[admin resolve: reject]───► rejected
```

| Action | Endpoint | Who can do it | Allowed from |
|---|---|---|---|
| Open | `POST /disputes` | Customer who made the payment | (new) |
| Start review | `POST /admin/disputes/:id/review` | Admin | `opened` |
| Refund | `POST /admin/disputes/:id/resolve` (`refund`) | Admin | `under_review` |
| Reject | `POST /admin/disputes/:id/resolve` (`reject`) | Admin | `under_review` |

> Only `merchant_payment` transactions can be disputed, only by the paying customer, only within `DISPUTE_WINDOW_DAYS` (7) of the payment, and only **once** per transaction. A resolved dispute is final.

### KYC Lifecycle

```
unverified ──[submit]──► submitted ──[approve]──► verified   (tier = FULL)
                             │
                             └──────[reject]────► rejected ──[submit again]──► submitted
```

| Action | Endpoint | Who can do it | Allowed from |
|---|---|---|---|
| Submit | `POST /kyc` | Customer | `unverified`, `rejected` |
| Approve | `POST /admin/kyc/:userId/approve` | Admin | `submitted` |
| Reject | `POST /admin/kyc/:userId/reject` | Admin | `submitted` |

> `verified` is final. Rejection keeps the tier at `BASIC`. Only `verified` gives `FULL`.

---

## Permission Summary

| Action | Requirement |
|---|---|
| Register / login | Anyone (`admin` role cannot be registered) |
| View wallet / statement | Customer, agent or merchant — own data only |
| Send money | Role `customer`; own PIN |
| Cash-in | Role `agent`; own PIN |
| Cash-out | Role `customer`; own PIN |
| Merchant payment | Role `customer`; own PIN |
| Refund | Requester's `id` must equal the payment's `toUserId` and role `merchant`; own PIN |
| View transaction / timeline | Requester's `id` must equal exactly one of the transaction's `fromUserId`, `toUserId`; or role `admin`. No other user may view it |
| Create payment request | Role `customer` or `merchant` |
| Accept / decline payment request | Requester's `id` must equal the request's `payerId` (role `customer`) |
| View payment request | Requester, payer, or admin |
| Open dispute | Requester's `id` must equal the payment's `fromUserId` (role `customer`) |
| View dispute | The dispute's customer, its merchant, or admin |
| Submit KYC / view own KYC | Role `customer` |
| Approve / reject KYC, review / resolve dispute, load float, suspend, reverse | Role `admin` |
| Money into a suspended user | Not allowed; suspended users cannot start any money movement |
