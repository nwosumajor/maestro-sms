-- A vault type for documents a family supplied at admission (security finding
-- F26). Its own migration: Postgres refuses to USE an enum value added in the
-- same transaction, and the retag that follows uses it.
ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'ADMISSION';
