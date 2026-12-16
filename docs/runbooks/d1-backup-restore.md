# D1 FTS5-Safe Backup, Restore & Time Travel Runbook

**Ngôn ngữ / Language:** Tiếng Việt & English operational runbook for **RoomAgent / Kumiro** D1 databases (`kumiro-prod-db` and `ai-company-os-staging`).

---

## 1. Bối cảnh & Rủi ro FTS5 / Context & FTS5 Caveat

Migration `0041_room_board.sql` khởi tạo bảng ảo tìm kiếm toàn văn FTS5 cho ghi chú phòng (`room_memory` / `room_notes`):

```sql
CREATE VIRTUAL TABLE room_notes_fts USING fts5(body, tokenize='trigram');
```

SQLite tự động tạo **5 shadow tables** nội bộ đi kèm mỗi bảng FTS5:

- `room_notes_fts_data`
- `room_notes_fts_idx`
- `room_notes_fts_content`
- `room_notes_fts_docsize`
- `room_notes_fts_config`

**Vì sao `sqlite3 .dump` và raw D1 export/import bị lỗi?**
Khi khôi phục trực tiếp một bản dump thô chứa cả `CREATE TABLE` và `INSERT INTO` cho các shadow table (`*_data`, `*_idx`, `*_content`, `*_docsize`, `*_config`), SQLite/D1 gặp xung đột schema hoặc lỗi toàn vẹn chỉ mục sau khi `CREATE VIRTUAL TABLE room_notes_fts` chạy.

**Giải pháp chuẩn (Standard Solution):**

1. Loại bỏ toàn bộ 5 shadow tables khỏi dump (`*_data`, `*_idx`, `*_content`, `*_docsize`, `*_config`).
2. Giữ nguyên toàn bộ bảng dữ liệu thường (`organizations`, `rooms`, `tasks`, `room_memory`, `room_notes`, `billing_plans`, `d1_backup_manifests`, v.v.) cùng `rowid` gốc.
3. Tạo lại bảng ảo FTS5 (`CREATE VIRTUAL TABLE ... USING fts5(...)`), đồng bộ nội dung gốc nếu là standalone FTS5, và chạy:
   ```sql
   INSERT INTO "room_notes_fts"("room_notes_fts") VALUES('rebuild');
   ```
4. Tạo lại các trigger (`room_notes_insert`, `room_notes_update`, `room_notes_remove`) sau khi nạp dữ liệu.
5. Kiểm tra checksum SHA-256 deterministic trước khi thực thi khôi phục.

---

## 2. Công cụ Sao lưu & Khôi phục Local/SQLite (`scripts/backup-d1-fts5.mjs`)

Script sử dụng `node:sqlite` (`DatabaseSync` trên Node >= 22) và tự động fallback sang `python3` `sqlite3` stdlib nếu `node:sqlite` không khả dụng, không cần thêm npm dependency ngoài.

### 2.1. Xuất bản sao lưu an toàn FTS5 (Export)

```bash
# Chụp bookmark Time Travel trước khi sao lưu (nếu áp dụng cho remote D1)
# Capture Time Travel bookmark first if applicable
node scripts/backup-d1-fts5.mjs export \
  --db /path/to/local-d1.sqlite \
  --out-dir /path/to/backups/2026-12-15 \
  --bookmark "<time-travel-bookmark>"
```

Đầu ra trong `--out-dir`:

- `dump.sql`: SQL deterministic (đã loại bỏ shadow tables, chèn `INSERT INTO "room_notes_fts"("room_notes_fts") VALUES('rebuild');`, giữ triggers ở cuối).
- `manifest.json`: gồm `tables`, `fts_tables`, `excluded_shadow_tables`, `row_counts`, `bookmark_hint`, `backup_at`, và `sha256` (khớp cấu trúc bảng `d1_backup_manifests` trong `0055_w1_backup_manifests.sql`).

### 2.2. Kiểm tra tính toàn vẹn gói sao lưu (Verify SHA-256)

```bash
node scripts/backup-d1-fts5.mjs verify --in /path/to/backups/2026-12-15
```

### 2.3. Khôi phục vào DB mới & Rebuild FTS5 (Restore)

```bash
node scripts/backup-d1-fts5.mjs restore \
  --in /path/to/backups/2026-12-15 \
  --target-db /path/to/restored.sqlite
```

> Thêm `--overwrite` nếu cố ý ghi đè tệp SQLite đích đã tồn tại. Script luôn kiểm tra SHA-256 trước khi ghi, chạy `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, `INSERT INTO "room_notes_fts"("room_notes_fts") VALUES('integrity-check')`, và đối chiếu `row_counts` từng bảng.

### 2.4. Làm sạch bản `wrangler d1 export --remote` (Sanitize Remote D1 SQL Export)

Khi xuất từ Cloudflare D1 bằng Wrangler (`--remote`), chạy `sanitize` trước khi nạp lại qua `wrangler d1 execute --file` hoặc `restore`:

```bash
# 1. Xuất từ D1 (ví dụ staging)
pnpm --filter @ai-company/api exec wrangler d1 export ai-company-os-staging \
  --remote \
  --config apps/api/wrangler.staging.jsonc \
  --output /tmp/raw-staging-export.sql

# 2. Loại bỏ FTS5 shadow tables & thêm lệnh rebuild
node scripts/backup-d1-fts5.mjs sanitize \
  --in /tmp/raw-staging-export.sql \
  --out /tmp/clean-staging-export.sql

# 3. Kiểm tra thử bằng restore local SQLite
node scripts/backup-d1-fts5.mjs restore \
  --in /tmp/clean-staging-export.sql \
  --target-db /tmp/verify-staging.sqlite
```

---

## 3. Cloudflare D1 Time Travel (Production & Staging)

Cloudflare D1 Time Travel là cơ chế khôi phục điểm thời gian (Point-in-Time Recovery) ưu tiên trước khi thực hiện migration (`0050`..`0059` hoặc bất kỳ thay đổi schema nào).

### 3.1. Lấy thông tin Bookmark hiện tại / Capture Bookmark Before Changes

**Staging (`ai-company-os-staging`):**

```bash
WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec wrangler d1 time-travel info ai-company-os-staging \
  --config apps/api/wrangler.staging.jsonc
```

**Production (`kumiro-prod-db`):**

```bash
WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec wrangler d1 time-travel info kumiro-prod-db \
  --config apps/api/wrangler.kumiro.jsonc
```

Lưu lại chuỗi `bookmark` trả về (ví dụ `BOOKMARK_PRE_CHANGE`) và ghi nhận vào nhật ký vận hành (hoặc `d1_backup_manifests.bookmark_hint`). Có thể kiểm tra bookmark tại một mốc UTC cụ thể bằng `--timestamp`:

```bash
WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec wrangler d1 time-travel info kumiro-prod-db \
  --timestamp="2026-12-15T16:00:00Z" \
  --config apps/api/wrangler.kumiro.jsonc
```

### 3.2. Khôi phục D1 bằng Time Travel / Restore with Time Travel

> **Cảnh báo / Warning:** Khôi phục Time Travel đưa toàn bộ trạng thái D1 về thời điểm bookmark; mọi giao dịch ghi sau mốc đó sẽ bị hoàn tác. Chỉ thực hiện theo quy trình incident/rollback đã được owner phê duyệt và đồng bộ rollback Worker nếu schema thay đổi.

**Khôi phục theo Bookmark (khuyến nghị / recommended):**

```bash
# Staging
WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec wrangler d1 time-travel restore ai-company-os-staging \
  --bookmark "$BOOKMARK_PRE_CHANGE" \
  --config apps/api/wrangler.staging.jsonc

# Production
WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec wrangler d1 time-travel restore kumiro-prod-db \
  --bookmark "$BOOKMARK_PRE_CHANGE" \
  --config apps/api/wrangler.kumiro.jsonc
```

**Hoặc khôi phục theo mốc thời gian ISO-8601 (Restore by timestamp):**

```bash
WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec wrangler d1 time-travel restore kumiro-prod-db \
  --timestamp="2026-12-15T16:00:00Z" \
  --config apps/api/wrangler.kumiro.jsonc
```

---

## 4. Kiểm tra Hậu khôi phục / Post-Restore Verification (Zero-PII)

Sau khi khôi phục (bằng `backup-d1-fts5.mjs` hoặc `wrangler d1 time-travel restore`), chỉ chạy truy vấn đếm tổng hợp và kiểm tra FTS5 — **tuyệt đối không in email, token, org ID hoặc nội dung người dùng ra log CI/terminal**.

1. **Kiểm tra số dòng bảng cốt lõi & FTS5 (Aggregate counts & FTS5 query):**

   ```sql
   SELECT COUNT(*) AS orgs FROM organizations;
   SELECT COUNT(*) AS rooms FROM rooms;
   SELECT COUNT(*) AS tasks FROM tasks;
   SELECT COUNT(*) AS notes FROM room_memory WHERE superseded_by IS NULL;
   SELECT COUNT(*) AS fts_hits FROM room_notes_fts WHERE room_notes_fts MATCH 'rollback';
   INSERT INTO room_notes_fts(room_notes_fts) VALUES('integrity-check');
   ```

   Nếu chỉ mục FTS5 bị lệch sau một thao tác khôi phục thủ công, chạy lại:

   ```sql
   INSERT INTO room_notes_fts(room_notes_fts) VALUES('rebuild');
   ```

2. **Kiểm tra health endpoint của API Worker:**
   - Staging/Prod: `GET /healthz` phải trả HTTP `200`.
3. **Kiểm tra tự động offline trong repo:**
   ```bash
   node --test scripts/test-backup-d1-fts5.mjs
   ```
