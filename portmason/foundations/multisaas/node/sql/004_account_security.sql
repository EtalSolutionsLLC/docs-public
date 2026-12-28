ALTER TABLE public.users ADD COLUMN IF NOT EXISTS auth_revision uuid NOT NULL DEFAULT gen_random_uuid();
CREATE TABLE IF NOT EXISTS public.account_authenticators (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  factor_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  secret_ciphertext text NOT NULL,
  last_step bigint NOT NULL DEFAULT -1,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.authenticator_enrollments (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  session_id text NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  secret_ciphertext text NOT NULL,
  password_revision text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS public.account_recovery_codes (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (user_id,code_hash)
);
CREATE TABLE IF NOT EXISTS public.auth_login_challenges (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  factor_id uuid NOT NULL REFERENCES public.account_authenticators(factor_id) ON DELETE CASCADE,
  password_revision text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5)
);
CREATE TABLE IF NOT EXISTS public.account_mail_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify_email','reset_password')),
  password_revision text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_login_challenges_expiry ON public.auth_login_challenges(expires_at);
CREATE INDEX IF NOT EXISTS account_mail_tokens_expiry ON public.account_mail_tokens(expires_at);

DO $grants$
DECLARE permission record; relation_name text;
BEGIN
  FOR permission IN
    SELECT DISTINCT p.grantee,p.privilege_type FROM information_schema.table_privileges p
    WHERE p.table_schema='public' AND p.table_name='sessions'
      AND p.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE') AND p.grantee <> 'PUBLIC'
  LOOP
    FOREACH relation_name IN ARRAY ARRAY[
      'account_authenticators','authenticator_enrollments','account_recovery_codes',
      'auth_login_challenges','account_mail_tokens'
    ] LOOP
      EXECUTE format('GRANT %s ON TABLE public.%I TO %I',
        permission.privilege_type,relation_name,permission.grantee);
    END LOOP;
  END LOOP;
END
$grants$;
