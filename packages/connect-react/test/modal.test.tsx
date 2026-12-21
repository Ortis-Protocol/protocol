import { describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ConnectModal } from "../src/ConnectModal";
import { resolveMethods } from "../src/methods";

const methods = resolveMethods(["email-otp", "qr-app-connect"]);

describe("ConnectModal", () => {
  test("renders exactly the methods it is given, in order", () => {
    render(<ConnectModal open onClose={() => {}} methods={methods} onSelect={() => {}} />);
    const buttons = screen.getAllByRole("button").map((b) => b.textContent);
    expect(buttons[0]).toBe("Mit E-Mail anmelden");
    expect(buttons[1]).toBe("Mit Ihrer Community-App anmelden");
  });

  test("a tenant with one method shows one method and no dead buttons", () => {
    render(
      <ConnectModal
        open
        onClose={() => {}}
        methods={resolveMethods(["email-otp"])}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("Mit E-Mail anmelden")).toBeInTheDocument();
    expect(screen.queryByText("Mit Google anmelden")).not.toBeInTheDocument();
  });

  test("selecting a method reports the whole method, not just an id", () => {
    const onSelect = vi.fn();
    render(<ConnectModal open onClose={() => {}} methods={methods} onSelect={onSelect} />);
    fireEvent.click(screen.getByText("Mit E-Mail anmelden"));
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "email-otp", hint: "email" }),
    );
  });

  test("it is a dialog, labelled by its title", () => {
    render(<ConnectModal open onClose={() => {}} methods={methods} onSelect={() => {}} />);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("aria-labelledby");
  });

  test("escape and the backdrop both dismiss, a click inside does not", () => {
    const onClose = vi.fn();
    render(<ConnectModal open onClose={onClose} methods={methods} onSelect={() => {}} />);

    fireEvent.click(screen.getByTestId("nc-panel"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("nc-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  test("background scroll is locked while open and restored exactly as found", () => {
    document.body.style.overflow = "clip";
    const view = render(
      <ConnectModal open onClose={() => {}} methods={methods} onSelect={() => {}} />,
    );
    expect(document.body.style.overflow).toBe("hidden");
    view.unmount();
    expect(document.body.style.overflow).toBe("clip");
  });

  test("closed renders nothing at all", () => {
    render(
      <ConnectModal open={false} onClose={() => {}} methods={methods} onSelect={() => {}} />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("a context line appears only when supplied", () => {
    const view = render(
      <ConnectModal open onClose={() => {}} methods={methods} onSelect={() => {}} />,
    );
    expect(screen.queryByTestId("nc-context")).not.toBeInTheDocument();
    view.rerender(
      <ConnectModal
        open
        onClose={() => {}}
        methods={methods}
        onSelect={() => {}}
        contextLine="Amt Röbel-Müritz"
      />,
    );
    expect(screen.getByTestId("nc-context")).toHaveTextContent("Amt Röbel-Müritz");
  });
});
