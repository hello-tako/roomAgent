import { useCallback, useEffect, useState } from "react";

export type RoomMode = "focus" | "operator";

export const ROOM_MODE_STORAGE_KEY = "kumiro:room-mode";
const ROOM_MODE_EVENT = "kumiro:room-mode-change";

export function normalizeRoomMode(raw: string | null | undefined): RoomMode {
  return raw === "operator" ? "operator" : "focus";
}

export function readStoredRoomMode(): RoomMode {
  if (typeof window === "undefined") return "focus";
  try {
    return normalizeRoomMode(window.localStorage.getItem(ROOM_MODE_STORAGE_KEY));
  } catch {
    return "focus";
  }
}

export function writeStoredRoomMode(mode: RoomMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ROOM_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore restricted storage environments.
  }
  try {
    window.dispatchEvent(new CustomEvent<RoomMode>(ROOM_MODE_EVENT, { detail: mode }));
  } catch {
    // Ignore synthetic window environments without CustomEvent support.
  }
}

export function toggleStoredRoomMode(): RoomMode {
  const next: RoomMode = readStoredRoomMode() === "operator" ? "focus" : "operator";
  writeStoredRoomMode(next);
  return next;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function subscribeRoomMode(onChange: (mode: RoomMode) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (ev: StorageEvent) => {
    if (ev.key === null || ev.key === ROOM_MODE_STORAGE_KEY) {
      onChange(normalizeRoomMode(ev.newValue));
    }
  };
  const onCustom = (ev: Event) => {
    const detail = (ev as CustomEvent<string>).detail;
    onChange(normalizeRoomMode(detail));
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(ROOM_MODE_EVENT, onCustom);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(ROOM_MODE_EVENT, onCustom);
  };
}

export function subscribeRoomModeShortcut(onToggle: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.repeat || !ev.altKey || !ev.shiftKey || ev.ctrlKey || ev.metaKey) return;
    const isO = ev.code === "KeyO" || ev.key.toLowerCase() === "o";
    if (!isO || isEditableEventTarget(ev.target)) return;
    ev.preventDefault();
    onToggle();
  };
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}

export function useRoomMode(): {
  roomMode: RoomMode;
  operatorMode: boolean;
  setRoomMode: (mode: RoomMode) => void;
  toggleRoomMode: () => void;
} {
  const [roomMode, setRoomModeState] = useState<RoomMode>(() => readStoredRoomMode());

  const setRoomMode = useCallback((next: RoomMode) => {
    setRoomModeState(next);
    writeStoredRoomMode(next);
  }, []);

  const toggleRoomMode = useCallback(() => {
    const next = toggleStoredRoomMode();
    setRoomModeState(next);
  }, []);

  useEffect(() => subscribeRoomMode(setRoomModeState), []);
  useEffect(() => subscribeRoomModeShortcut(toggleRoomMode), [toggleRoomMode]);

  return {
    roomMode,
    operatorMode: roomMode === "operator",
    setRoomMode,
    toggleRoomMode,
  };
}
