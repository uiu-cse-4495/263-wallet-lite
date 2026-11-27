**Input validation & auth (3–4)**
- Expired JWT still accepted by authenticated endpoints
- Password validation is not enforced (< 6 chars, whitespace-only, etc.)
- Email is not trimmed of leading/trailing whitespace or validated for format
- Registration accepts invalid Bangladeshi phone numbers

**Money & ledger integrity (5–6)**
- Fee rounding fails at half-poisha boundaries (rounds down instead of half-up)
- Zero or negative amount causes 500 instead of 400
- Concurrent sends from the same user both pass the balance check and overspend
- Ledger entries don't balance to zero (sum ≠ 0) or `balanceAfter` is wrong
- Merchant fee is deducted from the wrong account
- Refund fee-return formula is incorrect; final refund doesn't return the exact remainder

**Idempotency & state (2–3)**
- Repeating a successful request with the same `Idempotency-Key` creates a duplicate transaction
- Concurrent requests with the same key both execute instead of blocking one
- Same idempotency key with a different request body is accepted (no 409)

**Authorization & visibility (2)**
- Any user can read another user's transaction or statement
- Non-admin user can call admin endpoints

**List/query operations (1–2)**
- Text filters are case-sensitive (should be case-insensitive)
- Invalid `filter_field` returns 500 instead of 400

**State transitions (1–2)**
- Payment request can be accepted after `expiresAt`
- Dispute can be resolved twice or resolved without being under_review
