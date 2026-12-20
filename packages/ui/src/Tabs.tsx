import {
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { cx, FOCUS_RING_CLASS } from "./internal";

export interface TabItem<T extends string = string> {
  id: T;
  label: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
  panelId?: string;
  tabId?: string;
}

export interface TabsProps<T extends string = string> extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "onChange"
> {
  items: readonly TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  label?: string;
  orientation?: "horizontal" | "vertical";
  size?: "sm" | "md";
  ref?: Ref<HTMLDivElement>;
}

/** Shared accessible roving-tabindex tablist primitive using canonical `--k-*` tokens. */
export function Tabs<T extends string = string>({
  items,
  value,
  onChange,
  label,
  orientation = "horizontal",
  size = "md",
  className,
  style,
  "aria-label": ariaLabel,
  ref,
  ...rest
}: TabsProps<T>) {
  const buttonRefs = useRef<Map<T, HTMLButtonElement>>(new Map());

  const enabledItems = items.filter((item) => !item.disabled);
  const activeTabId = enabledItems.some((item) => item.id === value) ? value : enabledItems[0]?.id;

  const focusAndSelect = (nextItem: TabItem<T> | undefined) => {
    if (!nextItem || nextItem.disabled) return;
    buttonRefs.current.get(nextItem.id)?.focus?.();
    if (nextItem.id !== value) {
      onChange(nextItem.id);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentId: T) => {
    if (enabledItems.length === 0) return;
    const currentIndex = enabledItems.findIndex((item) => item.id === currentId);
    if (currentIndex === -1) return;

    const nextKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
    const prevKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";

    if (event.key === nextKey) {
      event.preventDefault?.();
      focusAndSelect(enabledItems[(currentIndex + 1) % enabledItems.length]);
    } else if (event.key === prevKey) {
      event.preventDefault?.();
      focusAndSelect(enabledItems[(currentIndex - 1 + enabledItems.length) % enabledItems.length]);
    } else if (event.key === "Home") {
      event.preventDefault?.();
      focusAndSelect(enabledItems[0]);
    } else if (event.key === "End") {
      event.preventDefault?.();
      focusAndSelect(enabledItems[enabledItems.length - 1]);
    }
  };

  const listStyle: CSSProperties = {
    display: orientation === "vertical" ? "flex" : "inline-flex",
    flexDirection: orientation === "vertical" ? "column" : "row",
    flexWrap: "wrap",
    alignItems: orientation === "vertical" ? "stretch" : "center",
    gap: "4px",
    boxSizing: "border-box",
    padding: "4px",
    borderRadius: "var(--k-radius)",
    border: "1px solid var(--k-border)",
    backgroundColor: "var(--k-bg-elevated)",
  };

  return (
    <div
      ref={ref}
      role="tablist"
      aria-orientation={orientation}
      aria-label={ariaLabel ?? label}
      className={cx(className)}
      style={style ? { ...listStyle, ...style } : listStyle}
      {...rest}
    >
      {items.map((item) => {
        const selected = item.id === value;
        const tabStyle: CSSProperties = {
          display: "inline-flex",
          alignItems: "center",
          justifyContent: orientation === "vertical" ? "flex-start" : "center",
          gap: "6px",
          boxSizing: "border-box",
          minHeight: "40px",
          padding: size === "sm" ? "6px 12px" : "8px 14px",
          borderRadius: "var(--k-radius-sm)",
          border: selected ? "1px solid var(--k-border)" : "1px solid transparent",
          backgroundColor: selected ? "var(--k-surface)" : "transparent",
          color: selected ? "var(--k-text)" : "var(--k-text-secondary)",
          boxShadow: selected ? "var(--k-shadow-xs)" : "none",
          fontFamily: "var(--k-font-sans)",
          fontSize: size === "sm" ? "12px" : "13px",
          fontWeight: selected ? 600 : 500,
          lineHeight: 1.25,
          whiteSpace: "nowrap",
          cursor: item.disabled ? "not-allowed" : "pointer",
          opacity: item.disabled ? 0.5 : 1,
          transition:
            "background-color var(--k-motion-fast) var(--k-ease-out), border-color var(--k-motion-fast) var(--k-ease-out), color var(--k-motion-fast) var(--k-ease-out)",
        };

        return (
          <button
            key={item.id}
            ref={(node) => {
              if (node) {
                buttonRefs.current.set(item.id, node);
              } else {
                buttonRefs.current.delete(item.id);
              }
            }}
            id={item.tabId}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={item.panelId}
            tabIndex={item.disabled ? -1 : item.id === activeTabId ? 0 : -1}
            disabled={item.disabled}
            data-state={selected ? "active" : "inactive"}
            className={FOCUS_RING_CLASS}
            style={tabStyle}
            onClick={() => {
              if (!item.disabled && item.id !== value) {
                onChange(item.id);
              }
            }}
            onKeyDown={(event) => handleKeyDown(event, item.id)}
          >
            <span>{item.label}</span>
            {item.badge !== undefined && item.badge !== null && <span>{item.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}
