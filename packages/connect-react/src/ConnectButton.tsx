"use client";

import { useState } from "react";
import { ConnectModal } from "./ConnectModal";
import { DEFAULT_THEME, themeToCssVars, type ConnectTheme } from "./theme";
import type { ConnectMethod } from "./methods";

/**
 * What the surface knows about the signed-in person. Deliberately a plain shape rather than
 * a session type: this package must not depend on any host app's session model.
 */
export interface ConnectAccount {
  displayName: string;
  orgName?: string;
  roles?: string[];
}

export interface ConnectButtonProps {
  /** `null` means signed out. */
  account: ConnectAccount | null;
  methods: ConnectMethod[];
  onSelect: (method: ConnectMethod) => void;
  onSignOut: () => void;
  theme?: ConnectTheme;
  contextLine?: string;
  /** Overrides the signed-out button label. German. */
  signInLabel?: string;
}

export function ConnectButton({
  account,
  methods,
  onSelect,
  onSignOut,
  theme = DEFAULT_THEME,
  contextLine,
  signInLabel = "Anmelden",
}: ConnectButtonProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const vars = themeToCssVars(theme) as React.CSSProperties;

  if (!account) {
    return (
      <span style={vars}>
        <button type="button" className="nc-trigger" onClick={() => setModalOpen(true)}>
          {signInLabel}
        </button>
        <ConnectModal
          open={modalOpen}
          onClose={() => setModalOpen(false)}
          methods={methods}
          onSelect={(method) => {
            setModalOpen(false);
            onSelect(method);
          }}
          theme={theme}
          contextLine={contextLine}
        />
      </span>
    );
  }

  return (
    <span className="nc-account" style={vars}>
      <button
        type="button"
        className="nc-trigger nc-trigger--account"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
      >
        {account.displayName}
      </button>

      {menuOpen ? (
        <span className="nc-menu" role="menu" data-testid="nc-menu">
          <span className="nc-menu-head">
            <span className="nc-menu-name">{account.displayName}</span>
            {account.orgName ? <span className="nc-menu-org">{account.orgName}</span> : null}
            {account.roles?.length ? (
              <span className="nc-menu-roles">{account.roles.join(", ")}</span>
            ) : null}
          </span>
          <button type="button" className="nc-menu-item" role="menuitem" onClick={onSignOut}>
            Abmelden
          </button>
        </span>
      ) : null}
    </span>
  );
}
