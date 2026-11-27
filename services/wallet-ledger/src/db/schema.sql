DROP TABLE IF EXISTS reconciliation_log CASCADE;
DROP TABLE IF EXISTS payout_webhook_events CASCADE;
DROP TABLE IF EXISTS payouts CASCADE;
DROP TABLE IF EXISTS ledger_entries CASCADE;
DROP TABLE IF EXISTS transfer_saga_steps CASCADE;
DROP TABLE IF EXISTS transfers CASCADE;
DROP TABLE IF EXISTS fx_rates CASCADE;
DROP TABLE IF EXISTS wallet_balance_shards CASCADE;
DROP TABLE IF EXISTS wallets CASCADE;
DROP TABLE IF EXISTS currencies CASCADE;

-- ISO 4217 currencies and their minor-unit exponents. Must mirror
-- src/money/currencies.ts (enforced by a test).
CREATE TABLE currencies (
    code VARCHAR(3) PRIMARY KEY,
    minor_units SMALLINT NOT NULL CHECK (minor_units BETWEEN 0 AND 4)
);

-- All money columns are BIGINT minor units ("_cents" is historical naming;
-- for JPY the minor unit is 1 yen).
--
-- Balance maintenance by account type:
--   USER, ESCROW        app-maintained: balance_cents changes via version-guarded
--                       compare-and-swap under SELECT ... FOR UPDATE. Must be >= 0.
--   FEE_TREASURY        ledger-maintained: balance_cents moves with every ledger
--                       entry inside the O(1) delta trigger. Must be >= 0.
--   FX_POOL, CLEARING   ledger-maintained, and MAY go negative (the platform's FX
--                       position / the external-world mirror).
--
-- Unsharded wallets (USER, ESCROW; shard_count = 0): ledger_balance_cents /
-- ledger_version are a precalculated running total and entry counter on the
-- wallet row, maintained incrementally (one delta per ledger row, O(1)) by
-- trg_ledger_entries_apply_delta. Invariant at every COMMIT:
--   balance_cents = ledger_balance_cents
-- A wallet violating it is "drifted" and frozen pending reconciliation.
--
-- Sharded wallets (FEE_TREASURY, FX_POOL, CLEARING; shard_count > 0): these are
-- touched by almost every transfer in their currency, so a single balance row
-- would serialize all of them. Their money lives in wallet_balance_shards
-- (striped buckets); the wallets row itself is static (balance columns pinned
-- to 0 by CHECK) and is never a lock target. Live balance = SUM(buckets).
CREATE TABLE wallets (
    wallet_id VARCHAR(64) PRIMARY KEY,
    owner_id VARCHAR(100) NOT NULL,
    currency VARCHAR(3) NOT NULL REFERENCES currencies(code),
    account_type VARCHAR(16) NOT NULL DEFAULT 'USER'
        CHECK (account_type IN ('USER', 'ESCROW', 'FEE_TREASURY', 'FX_POOL', 'CLEARING')),
    balance_cents BIGINT NOT NULL DEFAULT 0,
    ledger_balance_cents BIGINT NOT NULL DEFAULT 0,
    ledger_version BIGINT NOT NULL DEFAULT 0,
    -- Number of striped balance buckets (0 = unsharded). Fixed at creation.
    shard_count SMALLINT NOT NULL DEFAULT 0 CHECK (shard_count BETWEEN 0 AND 256),
    version INT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (wallet_id, currency),
    CONSTRAINT wallets_shard_layout
        CHECK ((account_type IN ('FEE_TREASURY', 'FX_POOL', 'CLEARING')) = (shard_count > 0)),
    CONSTRAINT wallets_sharded_row_static
        CHECK (shard_count = 0 OR (balance_cents = 0 AND ledger_balance_cents = 0 AND ledger_version = 0)),
    CONSTRAINT wallets_balance_non_negative
        CHECK (balance_cents >= 0 OR account_type IN ('FX_POOL', 'CLEARING')),
    CONSTRAINT wallets_ledger_balance_non_negative
        CHECK (ledger_balance_cents >= 0 OR account_type IN ('FX_POOL', 'CLEARING')),
    CONSTRAINT wallets_ledger_version_non_negative CHECK (ledger_version >= 0)
);

-- Striped balance buckets for sharded (ledger-maintained) accounts. Each ledger
-- row updates ONE bucket, chosen per transaction, so concurrent transfers in
-- the same currency lock different rows instead of queueing on one. Buckets may
-- individually go negative; the account-level sign rule applies to the SUM.
CREATE TABLE wallet_balance_shards (
    wallet_id VARCHAR(64) NOT NULL REFERENCES wallets(wallet_id),
    shard_no SMALLINT NOT NULL CHECK (shard_no >= 0),
    balance_cents BIGINT NOT NULL DEFAULT 0,
    entry_count BIGINT NOT NULL DEFAULT 0 CHECK (entry_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (wallet_id, shard_no)
);

-- Directional scaled-integer FX rates: rate_scaled = rate * 10^8 where rate is
-- QUOTE units per 1 BASE unit. No implicit inversion (that would add rounding).
CREATE TABLE fx_rates (
    base_currency VARCHAR(3) NOT NULL REFERENCES currencies(code),
    quote_currency VARCHAR(3) NOT NULL REFERENCES currencies(code),
    rate_scaled BIGINT NOT NULL CHECK (rate_scaled > 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (base_currency, quote_currency),
    CHECK (base_currency <> quote_currency)
);

CREATE TABLE transfers (
    transfer_id VARCHAR(64) PRIMARY KEY,
    from_wallet_id VARCHAR(64) NOT NULL REFERENCES wallets(wallet_id),
    to_wallet_id VARCHAR(64) NOT NULL REFERENCES wallets(wallet_id),
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    reference_id VARCHAR(120),
    status VARCHAR(24) NOT NULL DEFAULT 'COMPLETED', -- COMPLETED | PENDING_REVIEW | REVERSED
    reviewed_by VARCHAR(100),
    -- Locked-in quote (deterministic: an AML release uses exactly these numbers).
    source_currency VARCHAR(3) NOT NULL REFERENCES currencies(code),
    dest_currency VARCHAR(3) NOT NULL REFERENCES currencies(code),
    fee_bps INT NOT NULL DEFAULT 0 CHECK (fee_bps BETWEEN 0 AND 10000),
    fee_cents BIGINT NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
    total_debit_cents BIGINT NOT NULL,
    fx_rate_scaled BIGINT NOT NULL CHECK (fx_rate_scaled > 0),
    credited_amount_cents BIGINT NOT NULL CHECK (credited_amount_cents > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (total_debit_cents = amount_cents + fee_cents)
);

-- Append-only audit log of every saga step executed for a transfer, including
-- compensation steps. `seq` gives a total order.
CREATE TABLE transfer_saga_steps (
    seq BIGSERIAL PRIMARY KEY,
    transfer_id VARCHAR(64) NOT NULL REFERENCES transfers(transfer_id),
    step VARCHAR(48) NOT NULL,
    detail TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE ledger_entries (
    entry_id VARCHAR(64) PRIMARY KEY,
    transaction_ref VARCHAR(64) NOT NULL,
    wallet_id VARCHAR(64) NOT NULL,
    currency VARCHAR(3) NOT NULL,
    direction VARCHAR(10) NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    signed_amount_cents BIGINT NOT NULL, -- negative for DEBIT, positive for CREDIT
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- A ledger line can only be booked in its account's own currency.
    FOREIGN KEY (wallet_id, currency) REFERENCES wallets(wallet_id, currency),
    CHECK (
        (direction = 'DEBIT' AND signed_amount_cents < 0)
        OR (direction = 'CREDIT' AND signed_amount_cents > 0)
    )
);

CREATE INDEX idx_ledger_entries_wallet ON ledger_entries (wallet_id);
CREATE INDEX idx_ledger_entries_journal ON ledger_entries (transaction_ref, currency);

CREATE TABLE payouts (
    payout_id VARCHAR(64) PRIMARY KEY,
    wallet_id VARCHAR(64) NOT NULL REFERENCES wallets(wallet_id),
    currency VARCHAR(3) NOT NULL REFERENCES currencies(code),
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    bank_account_ref VARCHAR(120) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PROCESSING', -- PROCESSING, SETTLED, REVERSED, RECONCILIATION_REQUIRED
    idempotency_key VARCHAR(120),
    reconciliation_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE payout_webhook_events (
    event_id VARCHAR(100) PRIMARY KEY,
    payout_id VARCHAR(64) NOT NULL REFERENCES payouts(payout_id),
    event_type VARCHAR(40) NOT NULL,
    outcome VARCHAR(40) NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Audit trail of automatic balance corrections made by the reconciliation
-- worker. event_id is UNIQUE so a redelivered event can never double-correct.
CREATE TABLE reconciliation_log (
    id BIGSERIAL PRIMARY KEY,
    event_id VARCHAR(64) NOT NULL UNIQUE,
    wallet_id VARCHAR(64) NOT NULL REFERENCES wallets(wallet_id),
    currency VARCHAR(3) NOT NULL REFERENCES currencies(code),
    previous_balance_cents BIGINT NOT NULL,
    previous_ledger_balance_cents BIGINT NOT NULL,
    previous_ledger_version BIGINT NOT NULL,
    corrected_balance_cents BIGINT NOT NULL,
    corrected_ledger_version BIGINT NOT NULL,
    source_of_truth VARCHAR(16) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- RULE 1a (O(1) incremental delta tracking): every ledger row applies its delta
-- either to its wallet's precalculated running total (unsharded) or to one
-- striped bucket (sharded fee / FX pool / clearing accounts, whose live balance
-- is the SUM of their buckets). Constant work per row, independent of history
-- length. Sign rules: CHECK constraints on unsharded rows; an under-full-lock
-- total check for debits of sharded non-negative (fee treasury) accounts.
-- ============================================================================
CREATE OR REPLACE FUNCTION apply_ledger_delta() RETURNS TRIGGER AS $$
DECLARE
  acct_type VARCHAR(16);
  shards SMALLINT;
  target_shard INT;
  shard_total NUMERIC;
BEGIN
  -- account_type and shard_count are immutable: a plain read, no row lock.
  SELECT account_type, shard_count INTO acct_type, shards
  FROM wallets WHERE wallet_id = NEW.wallet_id;

  IF shards = 0 THEN
    -- Unsharded (USER / ESCROW): O(1) running total on the wallet row, which
    -- the application has already locked FOR UPDATE in this transaction.
    UPDATE wallets
    SET ledger_balance_cents = ledger_balance_cents + NEW.signed_amount_cents,
        ledger_version = ledger_version + 1,
        updated_at = NOW()
    WHERE wallet_id = NEW.wallet_id;
    RETURN NULL;
  END IF;

  -- Sharded: one bucket per transaction. Concurrent transactions hold distinct
  -- (typically consecutive) xids, so they spread round-robin over the buckets;
  -- every line a transaction writes to this account lands in the same bucket,
  -- keeping the lock order deterministic: (wallet_id, shard_no).
  target_shard := (txid_current() % shards)::INT;

  IF NEW.signed_amount_cents < 0 AND acct_type = 'FEE_TREASURY' THEN
    -- A debit of a NON-NEGATIVE sharded account must see the true total.
    -- Lock every bucket in shard order first: this serializes debits against
    -- each other and against in-flight credits (no write skew across buckets).
    -- Credits, the hot path, never take this branch and stay concurrent.
    FOR i IN 0 .. shards - 1 LOOP
      PERFORM 1 FROM wallet_balance_shards
      WHERE wallet_id = NEW.wallet_id AND shard_no = i
      FOR UPDATE;
    END LOOP;
    SELECT COALESCE(SUM(balance_cents), 0) INTO shard_total
    FROM wallet_balance_shards WHERE wallet_id = NEW.wallet_id;
    IF shard_total + NEW.signed_amount_cents < 0 THEN
      RAISE EXCEPTION 'SHARDED_BALANCE_NON_NEGATIVE: % would go to %',
        NEW.wallet_id, shard_total + NEW.signed_amount_cents
        USING ERRCODE = '23514';
    END IF;
  END IF;

  UPDATE wallet_balance_shards
  SET balance_cents = balance_cents + NEW.signed_amount_cents,
      entry_count = entry_count + 1,
      updated_at = NOW()
  WHERE wallet_id = NEW.wallet_id AND shard_no = target_shard;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_entries_apply_delta
AFTER INSERT ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION apply_ledger_delta();

-- A new wallet starts with an empty ledger: its precalculated totals can't be
-- seeded with arbitrary values.
CREATE OR REPLACE FUNCTION reset_new_wallet_ledger_totals() RETURNS TRIGGER AS $$
BEGIN
  NEW.ledger_balance_cents := 0;
  NEW.ledger_version := 0;
  -- Ledger-maintained account types are sharded (16 buckets unless specified).
  IF NEW.account_type IN ('FEE_TREASURY', 'FX_POOL', 'CLEARING') AND NEW.shard_count = 0 THEN
    NEW.shard_count := 16;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_wallets_reset_ledger_totals
BEFORE INSERT ON wallets
FOR EACH ROW EXECUTE FUNCTION reset_new_wallet_ledger_totals();

-- Pre-create a sharded account's buckets, so the delta trigger only ever
-- UPDATEs an existing row (a plain row lock; no insert races).
CREATE OR REPLACE FUNCTION create_wallet_balance_shards() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.shard_count > 0 THEN
    INSERT INTO wallet_balance_shards (wallet_id, shard_no)
    SELECT NEW.wallet_id, g FROM generate_series(0, NEW.shard_count - 1) AS g;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_wallets_create_balance_shards
AFTER INSERT ON wallets
FOR EACH ROW EXECUTE FUNCTION create_wallet_balance_shards();

-- ============================================================================
-- RULE 1b: balance_cents = ledger_balance_cents for every wallet at COMMIT.
-- O(1): a primary-key lookup of two precalculated columns, never a SUM over
-- history. Deferred, so a transaction may update the balance and post the
-- journal in either order. Every ledger row updates its wallet (RULE 1a), so
-- this single wallets trigger also covers ledger inserts. The violating
-- wallet id is reported in DETAIL so the app can map it to a clean 409.
-- ============================================================================
CREATE OR REPLACE FUNCTION assert_wallet_ledger_sync() RETURNS TRIGGER AS $$
DECLARE
  current_balance BIGINT;
  current_ledger_balance BIGINT;
BEGIN
  SELECT balance_cents, ledger_balance_cents INTO current_balance, current_ledger_balance
  FROM wallets
  WHERE wallet_id = NEW.wallet_id;

  IF FOUND AND current_balance <> current_ledger_balance THEN
    RAISE EXCEPTION 'LEDGER_OUT_OF_SYNC: wallet % has balance_cents=% but ledger_balance_cents=%',
      NEW.wallet_id, current_balance, current_ledger_balance
      USING ERRCODE = '23514', DETAIL = NEW.wallet_id;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_wallets_ledger_sync
AFTER INSERT OR UPDATE ON wallets
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION assert_wallet_ledger_sync();

-- ============================================================================
-- RULE 2: every journal (transaction_ref) must balance to exactly zero in each
-- currency at COMMIT. This is what makes the global per-currency zero-sum
-- invariant hold by construction. Cost is O(lines in this journal) via the
-- (transaction_ref, currency) index: bounded (<= 5 lines), not history-sized.
-- ============================================================================
CREATE OR REPLACE FUNCTION assert_journal_balanced() RETURNS TRIGGER AS $$
DECLARE
  journal_total NUMERIC;
BEGIN
  SELECT COALESCE(SUM(signed_amount_cents), 0) INTO journal_total
  FROM ledger_entries
  WHERE transaction_ref = NEW.transaction_ref
    AND currency = NEW.currency;

  IF journal_total <> 0 THEN
    RAISE EXCEPTION 'UNBALANCED_JOURNAL: % does not balance in % (off by %)',
      NEW.transaction_ref, NEW.currency, journal_total
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_ledger_entries_journal_balanced
AFTER INSERT ON ledger_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION assert_journal_balanced();

-- ============================================================================
-- RULE 3: the ledger is append-only. Corrections are new balancing journals,
-- never edits. (The auditor exists for when these guards are bypassed, e.g.
-- triggers disabled during an ops intervention or a bad restore.)
-- ============================================================================
CREATE OR REPLACE FUNCTION reject_ledger_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'LEDGER_APPEND_ONLY: ledger_entries cannot be updated or deleted'
    USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_entries_append_only
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();

-- ============================================================================
-- Seed data
-- ============================================================================
INSERT INTO currencies (code, minor_units) VALUES
    ('USD', 2), ('EUR', 2), ('GBP', 2), ('JPY', 0);

-- Every wallet starts at zero; opening balances are posted as a balanced seed
-- journal by resetAndSeedDatabase() so balances and ledger agree from day one.
INSERT INTO wallets (wallet_id, owner_id, currency, account_type)
VALUES
    -- Users
    ('wallet_alice', 'user_alice', 'USD', 'USER'),
    ('wallet_bob',   'user_bob',   'USD', 'USER'),
    ('wallet_carol', 'user_carol', 'EUR', 'USER'),
    ('wallet_dave',  'user_dave',  'JPY', 'USER'),
    -- USD system accounts (legacy IDs kept for wallet_treasury / wallet_escrow)
    ('wallet_treasury',         'system_treasury',     'USD', 'CLEARING'),
    ('wallet_escrow',           'system_aml_escrow',   'USD', 'ESCROW'),
    ('wallet_fee_treasury_usd', 'system_fee_treasury', 'USD', 'FEE_TREASURY'),
    ('wallet_fx_pool_usd',      'system_fx_pool',      'USD', 'FX_POOL'),
    -- EUR system accounts
    ('wallet_treasury_eur',     'system_treasury',     'EUR', 'CLEARING'),
    ('wallet_escrow_eur',       'system_aml_escrow',   'EUR', 'ESCROW'),
    ('wallet_fee_treasury_eur', 'system_fee_treasury', 'EUR', 'FEE_TREASURY'),
    ('wallet_fx_pool_eur',      'system_fx_pool',      'EUR', 'FX_POOL'),
    -- GBP system accounts
    ('wallet_treasury_gbp',     'system_treasury',     'GBP', 'CLEARING'),
    ('wallet_escrow_gbp',       'system_aml_escrow',   'GBP', 'ESCROW'),
    ('wallet_fee_treasury_gbp', 'system_fee_treasury', 'GBP', 'FEE_TREASURY'),
    ('wallet_fx_pool_gbp',      'system_fx_pool',      'GBP', 'FX_POOL'),
    -- JPY system accounts
    ('wallet_treasury_jpy',     'system_treasury',     'JPY', 'CLEARING'),
    ('wallet_escrow_jpy',       'system_aml_escrow',   'JPY', 'ESCROW'),
    ('wallet_fee_treasury_jpy', 'system_fee_treasury', 'JPY', 'FEE_TREASURY'),
    ('wallet_fx_pool_jpy',      'system_fx_pool',      'JPY', 'FX_POOL');

-- Rates: QUOTE per 1 BASE, scaled by 10^8.
INSERT INTO fx_rates (base_currency, quote_currency, rate_scaled) VALUES
    ('USD', 'EUR',    92000000),  -- 0.92
    ('EUR', 'USD',   108700000),  -- 1.087
    ('USD', 'GBP',    79000000),  -- 0.79
    ('GBP', 'USD',   126500000),  -- 1.265
    ('USD', 'JPY', 15125000000),  -- 151.25
    ('JPY', 'USD',      660000),  -- 0.0066
    ('EUR', 'GBP',    85800000),  -- 0.858
    ('GBP', 'EUR',   116500000),  -- 1.165
    ('EUR', 'JPY', 16440000000),  -- 164.40
    ('JPY', 'EUR',      608000),  -- 0.00608
    ('GBP', 'JPY', 19150000000),  -- 191.50
    ('JPY', 'GBP',      522000);  -- 0.00522
