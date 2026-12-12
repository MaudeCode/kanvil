-- Keep search available on installations without contrib or permission to install extensions.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX "comment_body_trgm" ON "comments" USING gin ("body" gin_trgm_ops);
EXCEPTION WHEN insufficient_privilege OR feature_not_supported OR undefined_file THEN
  RAISE NOTICE 'Skipping comment search index (%). See docs/infrastructure.md to enable it.', SQLERRM;
END $$;
