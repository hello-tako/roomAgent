-- Rollback: DROP INDEX IF EXISTS idx_w3_shares_artifact; DROP INDEX IF EXISTS idx_w3_thread_msgs_thread; DROP INDEX IF EXISTS idx_w3_threads_room; DROP INDEX IF EXISTS idx_w3_comments_artifact; DROP INDEX IF EXISTS idx_w3_reviews_artifact; DROP INDEX IF EXISTS idx_w3_artifacts_room; DROP INDEX IF EXISTS idx_w3_collab_docs_room;
CREATE INDEX IF NOT EXISTS idx_w3_collab_docs_room ON w3_collab_documents(org_id, room_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_w3_artifacts_room ON w3_rich_artifacts(org_id, room_id, kind, review_status, updated_at);
CREATE INDEX IF NOT EXISTS idx_w3_reviews_artifact ON w3_artifact_reviews(artifact_id, created_at);
CREATE INDEX IF NOT EXISTS idx_w3_comments_artifact ON w3_artifact_comments(artifact_id, resolved, created_at);
CREATE INDEX IF NOT EXISTS idx_w3_threads_room ON w3_message_threads(org_id, room_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_w3_thread_msgs_thread ON w3_thread_messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_w3_shares_artifact ON w3_external_shares(org_id, room_id, artifact_id, expires_at);
