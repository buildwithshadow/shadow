import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.doUnmock("../src/CircleWalletDiagnostic");
  vi.resetModules();
});

test("loading the route module does not start the wallet check", async () => {
  const load = vi.fn(() => ({ CircleWalletDiagnostic: () => <h1>Wallet check</h1> }));
  vi.doMock("../src/CircleWalletDiagnostic", load);
  const { WalletCheckRoute } = await import("../src/WalletCheckRoute");
  expect(load).not.toHaveBeenCalled();
  render(<WalletCheckRoute />);
  expect(screen.getByRole("status").textContent).toContain("Loading wallet check");
  await screen.findByRole("heading", { name: "Wallet check" });
  expect(load).toHaveBeenCalledTimes(1);
});

test("a missing wallet chunk offers a reload and a way home", async () => {
  vi.doMock("../src/CircleWalletDiagnostic", () => { throw new Error("Chunk unavailable"); });
  const { WalletCheckRoute } = await import("../src/WalletCheckRoute");
  render(<WalletCheckRoute />);
  expect((await screen.findByRole("alert")).textContent).toContain("No wallet request was made");
  expect(screen.getByRole("link", { name: "Back to Shadow" }).getAttribute("href")).toBe("/");
  expect(screen.getByRole("button").textContent).toBe("Reload wallet check");
});
