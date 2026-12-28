-- Passkey names (foundation 0.18.0). Each passkey gets a name its owner can change: new passkeys
-- are named after their provider ("Google Password Manager", "YubiKey 5 Series"), and existing
-- ones become "Passkey added <date>". The AAGUID is kept so a provider can be named again later.
-- Additive and safe to re-run: code older than 0.18.0 keeps working, because new rows default to
-- "Passkey".

ALTER TABLE public.passkeys ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE public.passkeys ADD COLUMN IF NOT EXISTS aaguid text;

UPDATE public.passkeys
SET name = 'Passkey added ' || to_char(created_at AT TIME ZONE 'UTC', 'Mon FMDD, YYYY')
WHERE name IS NULL OR btrim(name) = '';

ALTER TABLE public.passkeys ALTER COLUMN name SET DEFAULT 'Passkey';
ALTER TABLE public.passkeys ALTER COLUMN name SET NOT NULL;

DO $names$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.passkeys'::regclass AND conname = 'passkeys_name_length'
  ) THEN
    ALTER TABLE public.passkeys
      ADD CONSTRAINT passkeys_name_length CHECK (char_length(name) BETWEEN 1 AND 64);
  END IF;
END
$names$;
