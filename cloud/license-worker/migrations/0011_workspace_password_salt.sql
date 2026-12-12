-- Salt is stored separately so PBKDF2 password verifiers are not reusable across accounts.
ALTER TABLE workspace_users ADD COLUMN password_salt TEXT NOT NULL DEFAULT '';
