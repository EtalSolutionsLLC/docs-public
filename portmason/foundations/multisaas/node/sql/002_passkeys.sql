
CREATE TABLE IF NOT EXISTS public.webauthn_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('registration','authentication')),
  challenge text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_lookup
  ON public.webauthn_challenges(user_id, tenant_id, purpose, expires_at);

CREATE TABLE IF NOT EXISTS public.passkeys (
  credential_id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  device_type text,
  backed_up boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_passkeys_user_tenant
  ON public.passkeys(user_id, tenant_id);

-- Account-security tables follow the existing session-table access contract.
DO $grants$
DECLARE permission record;
DECLARE target_role text;
BEGIN
  FOR permission IN
    SELECT DISTINCT grantee, privilege_type
    FROM information_schema.table_privileges
    WHERE table_schema = 'public' AND table_name = 'sessions'
      AND privilege_type IN ('SELECT','INSERT','UPDATE','DELETE')
  LOOP
    target_role := CASE
      WHEN permission.grantee = 'PUBLIC' THEN 'PUBLIC'
      ELSE quote_ident(permission.grantee)
    END;
    EXECUTE format(
      'GRANT %s ON TABLE public.passkeys, public.webauthn_challenges TO %s',
      permission.privilege_type, target_role
    );
  END LOOP;
END
$grants$;
