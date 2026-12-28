
CREATE TABLE IF NOT EXISTS public.workspace_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  email text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  invited_by uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_workspace_invitations_tenant
  ON public.workspace_invitations(tenant_id);

DO $grants$
DECLARE permission record;
DECLARE target_role text;
BEGIN
  FOR permission IN
    SELECT DISTINCT grantee, privilege_type
    FROM information_schema.table_privileges
    WHERE table_schema='public' AND table_name='sessions'
      AND privilege_type IN ('SELECT','INSERT','UPDATE','DELETE')
  LOOP
    target_role := CASE WHEN permission.grantee='PUBLIC'
      THEN 'PUBLIC' ELSE quote_ident(permission.grantee) END;
    EXECUTE format('GRANT %s ON TABLE public.workspace_invitations TO %s',
      permission.privilege_type, target_role);
  END LOOP;
END
$grants$;
