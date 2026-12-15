import { useEffect, useState } from "react";
import { SkeletonRows } from "../shared/ui";
import { ApiError, type RoomDetailResponse } from "../api/kumiro";
import { useI18n } from "../shared/i18n";

export const rooms = "/app/rooms";
export const roomPath = (id: string) => `${rooms}/${encodeURIComponent(id)}`;
export type Detail = RoomDetailResponse;
export function useText() {
  const { locale } = useI18n();
  return (vi: string, en: string) => (locale === "vi" ? vi : en);
}

export function useAction() {
  const t = useText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(
        t("Không thể hoàn tất. Thử lại.", "Could not complete. Try again.") +
          (e instanceof ApiError ? ` (${e.code})` : ""),
      );
    } finally {
      setBusy(false);
    }
  }
  const notice = busy ? (
    <small role="status">{t("Đang xử lý…", "Working…")}</small>
  ) : (
    error && (
      <small className="error" role="alert">
        {error}
      </small>
    )
  );
  return { run, busy, notice, setError };
}

// Start a new read only after the preceding one settles. Never publish a stale room's result.
export function useRead<T>(load: () => Promise<T>, interval = 0) {
  const t = useText();
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const refresh = () => retry((n) => n + 1);
  useEffect(() => {
    let active = true,
      timer: number;
    async function read() {
      try {
        const result = await load();
        if (active) {
          setData(result);
          setFailed(false);
        }
      } catch (e) {
        if (active) {
          if (e instanceof ApiError && [401, 403, 404].includes(e.status)) setData(undefined);
          setFailed(true);
        }
      }
      if (active && interval) timer = window.setTimeout(read, interval);
    }
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [attempt, interval]);
  const notice = failed ? (
    <div role="alert">
      <button className="error inline" onClick={refresh}>
        {t("Không tải được · Thử lại", "Couldn’t load · Retry")}
      </button>
    </div>
  ) : (
    !data && <SkeletonRows rows={3} />
  );
  return { data, notice, refresh, failed };
}
