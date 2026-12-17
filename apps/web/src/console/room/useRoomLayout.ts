import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { SetURLSearchParams } from "react-router-dom";
import {
  STAGE_MAX_WIDTH,
  STAGE_MIN_WIDTH,
  getViewportWidth,
  normalizeStageParam,
  persistStageOpen,
  persistStageWidth,
  readInitialStageOpen,
  readPersistedStageWidth,
  viewportTierFor,
  type StageTab,
  type ViewportTier,
} from "./room-utils";

export function useRoomLayout(
  searchParams: URLSearchParams,
  setSearchParams: SetURLSearchParams,
  onOpenSearchShortcut: () => void,
) {
  const [tier, setTier] = useState<ViewportTier>(() => viewportTierFor(getViewportWidth()));
  const [stageOpen, setStageOpen] = useState<boolean>(() =>
    readInitialStageOpen(viewportTierFor(getViewportWidth())),
  );
  const [stageWidth, setStageWidth] = useState<number>(() => readPersistedStageWidth());
  const [stageTab, setStageTab] = useState<StageTab>(
    () => normalizeStageParam(searchParams.get("stage")) ?? "tasks",
  );
  const [browserOffline, setBrowserOffline] = useState<boolean>(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );

  const userToggledRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const sync = () => {
      const nextTier = viewportTierFor(getViewportWidth());
      setTier((prev) => {
        if (prev !== nextTier && !userToggledRef.current) {
          setStageOpen(readInitialStageOpen(nextTier));
        }
        return nextTier;
      });
    };
    window.addEventListener?.("resize", sync);
    const mqWide = window.matchMedia?.("(min-width: 1440px)");
    const mqDesktop = window.matchMedia?.("(min-width: 1024px)");
    mqWide?.addEventListener?.("change", sync);
    mqDesktop?.addEventListener?.("change", sync);
    return () => {
      window.removeEventListener?.("resize", sync);
      mqWide?.removeEventListener?.("change", sync);
      mqDesktop?.removeEventListener?.("change", sync);
      dragCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    const onOnline = () => setBrowserOffline(false);
    const onOffline = () => setBrowserOffline(true);
    window.addEventListener?.("online", onOnline);
    window.addEventListener?.("offline", onOffline);
    return () => {
      window.removeEventListener?.("online", onOnline);
      window.removeEventListener?.("offline", onOffline);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === "f") {
        ev.preventDefault?.();
        onOpenSearchShortcut();
      }
    };
    window.addEventListener?.("keydown", onKeyDown);
    return () => window.removeEventListener?.("keydown", onKeyDown);
  }, [onOpenSearchShortcut]);

  useEffect(() => {
    const requested = normalizeStageParam(searchParams.get("stage"));
    if (requested) {
      setStageTab(requested);
      setStageOpen(true);
    }
  }, [searchParams]);

  const toggleDetails = useCallback(() => {
    userToggledRef.current = true;
    setStageOpen((prev) => {
      const next = !prev;
      if (tier === "wide") persistStageOpen(next);
      return next;
    });
  }, [tier]);

  const closeDetails = useCallback(() => {
    userToggledRef.current = true;
    setStageOpen(false);
    if (tier === "wide") persistStageOpen(false);
  }, [tier]);

  const openStageTab = useCallback(
    (next: StageTab) => {
      userToggledRef.current = true;
      setStageTab(next);
      setStageOpen(true);
      if (tier === "wide") persistStageOpen(true);
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.set("stage", next);
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams, tier],
  );

  const startStageResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = stageWidth;
      let latestW = startW;
      const onMove = (ev: PointerEvent) => {
        latestW = Math.max(
          STAGE_MIN_WIDTH,
          Math.min(STAGE_MAX_WIDTH, startW + (startX - ev.clientX)),
        );
        setStageWidth(latestW);
      };
      const onUp = () => {
        window.removeEventListener?.("pointermove", onMove);
        window.removeEventListener?.("pointerup", onUp);
        persistStageWidth(latestW);
        dragCleanupRef.current = null;
      };
      window.addEventListener?.("pointermove", onMove);
      window.addEventListener?.("pointerup", onUp);
      dragCleanupRef.current = onUp;
    },
    [stageWidth],
  );

  const handleResizeKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const delta = e.key === "ArrowLeft" ? 24 : -24;
    setStageWidth((w) => {
      const next = Math.max(STAGE_MIN_WIDTH, Math.min(STAGE_MAX_WIDTH, w + delta));
      persistStageWidth(next);
      return next;
    });
  }, []);

  return {
    tier,
    stageOpen,
    stageWidth,
    stageTab,
    browserOffline,
    toggleDetails,
    closeDetails,
    openStageTab,
    startStageResize,
    handleResizeKeyDown,
  };
}
