-- Match the current normalizeRepoSlug() representation used by lease writes.
-- File paths remain untouched because path components can be case-sensitive.
UPDATE leases
SET repo = lower(trim(repo))
WHERE repo <> lower(trim(repo));
