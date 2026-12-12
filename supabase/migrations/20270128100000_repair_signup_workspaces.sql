-- One-off data repair for the hosted usertasks.com sandbox (Nov 2026): it fixed
-- the founder's role on, and removed empty leftover workspaces from, a fixed
-- list of sandbox workspaces created by the old beta self-signup. It has
-- already run there. Those workspaces never exist on any other install, so on
-- self-hosted installs this migration has always been a no-op; the body is
-- kept as a no-op so the migration history stays continuous.
SELECT 1;
