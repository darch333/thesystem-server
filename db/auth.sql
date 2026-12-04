-- Sign-in details live apart from the User entity so the password hash never travels with a user record.
CREATE TABLE IF NOT EXISTS auth_credentials (
  user_id text PRIMARY KEY,
  email text NOT NULL,
  password_hash text,
  reset_token_hash text,
  reset_expires timestamptz,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_credentials_email_idx ON auth_credentials (lower(email));
