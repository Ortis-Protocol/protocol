import { describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ConnectButton } from "../src/ConnectButton";
import { resolveMethods } from "../src/methods";

const methods = resolveMethods(["email-otp", "social-google"]);

describe("ConnectButton", () => {
  test("signed out, it opens the method picker", () => {
    render(
      <ConnectButton account={null} methods={methods} onSelect={() => {}} onSignOut={() => {}} />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Anmelden"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("choosing a method closes the modal and reports the choice once", () => {
    const onSelect = vi.fn();
    render(
      <ConnectButton account={null} methods={methods} onSelect={onSelect} onSignOut={() => {}} />,
    );
    fireEvent.click(screen.getByText("Anmelden"));
    fireEvent.click(screen.getByText("Mit E-Mail anmelden"));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("signed in, it shows the account and never the picker", () => {
    render(
      <ConnectButton
        account={{
          displayName: "Bürgermeisterin",
          orgName: "Stadt Röbel/Müritz",
          roles: ["Betreiberin"],
        }}
        methods={methods}
        onSelect={() => {}}
        onSignOut={() => {}}
      />,
    );
    expect(screen.queryByText("Anmelden")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Bürgermeisterin"));
    const menu = screen.getByTestId("nc-menu");
    expect(menu).toHaveTextContent("Stadt Röbel/Müritz");
    expect(menu).toHaveTextContent("Betreiberin");
  });

  test("sign out is reported from the account menu", () => {
    const onSignOut = vi.fn();
    render(
      <ConnectButton
        account={{ displayName: "Bürgermeisterin" }}
        methods={methods}
        onSelect={() => {}}
        onSignOut={onSignOut}
      />,
    );
    fireEvent.click(screen.getByText("Bürgermeisterin"));
    fireEvent.click(screen.getByText("Abmelden"));
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  test("the sign-in label can be overridden without touching the package", () => {
    render(
      <ConnectButton
        account={null}
        methods={methods}
        onSelect={() => {}}
        onSignOut={() => {}}
        signInLabel="Anmelden und fortfahren"
      />,
    );
    expect(screen.getByText("Anmelden und fortfahren")).toBeInTheDocument();
  });
});
