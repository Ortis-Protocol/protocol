"use client";

import { useEffect, useId, useRef } from "react";
import { DEFAULT_THEME, themeToCssVars, type ConnectTheme } from "./theme";
import type { ConnectMethod } from "./methods";

export interface ConnectModalProps {
  open: boolean;
  onClose: () => void;
  /** Already resolved from tenant config — the modal renders exactly these, in order. */
  methods: ConnectMethod[];
  onSelect: (method: ConnectMethod) => void;
  theme?: ConnectTheme;
  /** Optional line under the title, e.g. the Amt's name. */
  contextLine?: string;
}

const FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function ConnectModal({
  open,
  onClose,
  methods,
  onSelect,
  theme = DEFAULT_THEME,
  contextLine,
}: ConnectModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  // Escape closes from anywhere, including before focus has entered the panel. Tab is
  // cycled inside the panel: a dialog a keyboard user can walk out of is not modal.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const nodes = panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (!nodes || nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Lock background scroll while open, and restore exactly what was there before —
  // assigning "" would clobber a page that had set its own overflow.
  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [open]);

  // Move focus into the panel so a keyboard user is inside the dialog, not behind it, and
  // return it to whatever opened the modal on close.
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>("button")?.focus();
    return () => opener?.focus?.();
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="nc-backdrop"
      data-testid="nc-backdrop"
      onClick={onClose}
      style={themeToCssVars(theme) as React.CSSProperties}
    >
      <div
        ref={panelRef}
        className="nc-panel"
        data-testid="nc-panel"
        data-layout={theme.layout}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        // A click inside the panel must not reach the backdrop's close handler.
        onClick={(event) => event.stopPropagation()}
      >
        {theme.logo ? <img className="nc-logo" src={theme.logo} alt="" /> : null}

        <h2 className="nc-title" id={titleId}>
          {theme.copy.title}
        </h2>
        {theme.copy.subtitle ? <p className="nc-subtitle">{theme.copy.subtitle}</p> : null}
        {contextLine ? (
          <p className="nc-context" data-testid="nc-context">
            {contextLine}
          </p>
        ) : null}

        <div className="nc-methods">
          {methods.map((method, index) => (
            <button
              key={method.id}
              type="button"
              className={index === 0 ? "nc-method nc-method--primary" : "nc-method"}
              onClick={() => onSelect(method)}
            >
              {method.label}
            </button>
          ))}
        </div>

        <button type="button" className="nc-close" onClick={onClose}>
          Abbrechen
        </button>
      </div>
    </div>
  );
}
