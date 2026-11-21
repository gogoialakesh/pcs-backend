-- Email verification is now required before a student can sign in.
-- Accounts created before this rule existed were never sent a verification
-- email, so they are treated as verified rather than locked out.
UPDATE "users" SET "isEmailVerified" = true WHERE "isEmailVerified" = false;
