-- Rollback: DROP TABLE IF EXISTS w7_referral_attributions; DROP TABLE IF EXISTS w7_referral_codes;
CREATE TABLE IF NOT EXISTS w7_referral_codes (
  code TEXT PRIMARY KEY,
  owner_org_id TEXT NOT NULL REFERENCES organizations(id),
  owner_user_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'referral' CHECK (kind IN ('referral', 'affiliate')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS w7_referral_attributions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL REFERENCES w7_referral_codes(code) ON DELETE CASCADE,
  referred_org_id TEXT NOT NULL UNIQUE REFERENCES organizations(id),
  stage TEXT NOT NULL DEFAULT 'signed_up' CHECK (stage IN ('signed_up', 'activated', 'paid')),
  reward_note TEXT NOT NULL DEFAULT '',
  payout_status TEXT NOT NULL DEFAULT 'recorded_only' CHECK (payout_status = 'recorded_only'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
