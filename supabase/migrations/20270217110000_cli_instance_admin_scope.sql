-- Pen test F-6: the instance admin API (/api/v1/instance/**) now needs the
-- dedicated `instance.admin` capability on an API key or OAuth token. For the
-- CLI that is the first-party-only scope `instance:admin`, opt-in (the CLI
-- never requests it unless asked: `usertasks login --scopes ...`), and still
-- only useful to a person who is an instance admin. Let the first-party CLI
-- client request it. Additive only.
UPDATE public.oauth_clients
SET allowed_scopes = array_append(allowed_scopes, 'instance:admin')
WHERE client_id = 'usertasks-cli'
  AND is_first_party
  AND NOT ('instance:admin' = ANY (allowed_scopes));
