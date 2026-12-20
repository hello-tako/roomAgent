-- Rollback: DROP INDEX IF EXISTS idx_w4_education_submissions_room; DROP INDEX IF EXISTS idx_w4_agency_clients_org; DROP INDEX IF EXISTS idx_w4_support_tickets_sla; DROP INDEX IF EXISTS idx_w4_research_sources_room; DROP INDEX IF EXISTS idx_w4_commerce_products_room; DROP INDEX IF EXISTS idx_w4_creator_storyboards_room; DROP INDEX IF EXISTS idx_w4_pack_installations_org_room;
CREATE INDEX IF NOT EXISTS idx_w4_pack_installations_org_room
  ON w4_pack_installations (org_id, room_id, installed_at DESC);

CREATE INDEX IF NOT EXISTS idx_w4_creator_storyboards_room
  ON w4_creator_storyboards (org_id, room_id, scene_no ASC);

CREATE INDEX IF NOT EXISTS idx_w4_commerce_products_room
  ON w4_commerce_products (org_id, room_id, publish_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_w4_research_sources_room
  ON w4_research_sources (org_id, room_id, verification_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_w4_support_tickets_sla
  ON w4_support_tickets (org_id, room_id, approval_status, sla_due_at ASC);

CREATE INDEX IF NOT EXISTS idx_w4_agency_clients_org
  ON w4_agency_clients (org_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_w4_education_submissions_room
  ON w4_education_submissions (org_id, room_id, review_status, created_at DESC);
