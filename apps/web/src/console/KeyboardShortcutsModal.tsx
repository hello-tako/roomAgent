import { Keyboard } from "lucide-react";
import { useI18n, type Locale } from "../shared/i18n";
import { Modal } from "../shared/ui";

export interface ShortcutEntry {
  id: string;
  keys: string;
  label: string;
}

const COPY: Record<Locale, { subtitle: string; rows: readonly ShortcutEntry[] }> = {
  en: {
    subtitle: "Active shortcuts across the console.",
    rows: [
      { id: "palette", keys: "⌘K / Ctrl+K", label: "Open command palette" },
      { id: "theme", keys: "Alt+Shift+T", label: "Toggle light or dark theme" },
      { id: "shortcuts", keys: "?", label: "Show keyboard shortcuts" },
      { id: "escape", keys: "Esc", label: "Close modal, menu, or drawer" },
    ],
  },
  vi: {
    subtitle: "Các phím tắt đang hoạt động trong toàn bộ console.",
    rows: [
      { id: "palette", keys: "⌘K / Ctrl+K", label: "Mở bảng lệnh và tìm kiếm" },
      { id: "theme", keys: "Alt+Shift+T", label: "Chuyển giao diện sáng / tối" },
      { id: "shortcuts", keys: "?", label: "Hiển thị phím tắt" },
      { id: "escape", keys: "Esc", label: "Đóng hộp thoại, menu hoặc thanh bên" },
    ],
  },
  ja: {
    subtitle: "コンソール全体で有効なショートカットです。",
    rows: [
      { id: "palette", keys: "⌘K / Ctrl+K", label: "コマンドパレットを開く" },
      { id: "theme", keys: "Alt+Shift+T", label: "ライト / ダークテーマを切り替え" },
      { id: "shortcuts", keys: "?", label: "キーボードショートカットを表示" },
      { id: "escape", keys: "Esc", label: "モーダル・メニュー・ドロワーを閉じる" },
    ],
  },
};

export function KeyboardShortcutsModal({
  open,
  onClose,
  title,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
}) {
  const { locale } = useI18n();
  const copy = COPY[locale];

  return (
    <Modal open={open} onClose={onClose} title={title} subtitle={copy.subtitle} maxWidth="max-w-md">
      <div data-testid="shortcuts-list" className="space-y-2">
        {copy.rows.map((row) => (
          <div
            key={row.id}
            data-testid="shortcut-row"
            className="flex items-center justify-between gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 text-[13px]"
          >
            <span className="flex min-w-0 items-center gap-2 text-[var(--k-text-secondary)]">
              <Keyboard
                className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]"
                aria-hidden="true"
              />
              <span className="truncate">{row.label}</span>
            </span>
            <kbd className="shrink-0 rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)]">
              {row.keys}
            </kbd>
          </div>
        ))}
      </div>
    </Modal>
  );
}
