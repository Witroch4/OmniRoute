// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ConnectionRow, { type ConnectionRowProps } from "../components/ConnectionRow";

const noop = () => {};

function buildProps(overrides: Partial<ConnectionRowProps>): ConnectionRowProps {
  return {
    connection: { id: "conn-1", provider: "codex", isActive: true, providerSpecificData: {} },
    isCodex: true,
    isOAuth: true,
    isFirst: false,
    isLast: false,
    onMoveUp: noop,
    onMoveDown: noop,
    onToggleActive: noop,
    onToggleRateLimit: noop,
    onRetest: noop,
    onEdit: noop,
    onDelete: noop,
    ...overrides,
  } as ConnectionRowProps;
}

const roots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

function render(props: ConnectionRowProps) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => root.render(<ConnectionRow {...props} />));
  roots.push({ root, el });
  return el;
}

const autoResetButton = (el: HTMLElement) =>
  Array.from(el.querySelectorAll("button")).find((button) =>
    /Auto reset|codexAutoResetShort/.test(button.textContent || "")
  );

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const { root, el } of roots.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
});

describe("ConnectionRow Codex auto reset toggle", () => {
  it("starts off and asks to turn it on", () => {
    const onToggle = vi.fn();
    const button = autoResetButton(render(buildProps({ onToggleCodexAutoReset: onToggle })));
    expect(button?.getAttribute("aria-pressed")).toBe("false");
    act(() => button?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it("shows the stored setting", () => {
    const connection = {
      id: "conn-1",
      provider: "codex",
      isActive: true,
      providerSpecificData: { codexAutoReset: true },
    } as ConnectionRowProps["connection"];
    const el = render(buildProps({ connection, onToggleCodexAutoReset: vi.fn() }));
    expect(autoResetButton(el)?.getAttribute("aria-pressed")).toBe("true");
  });
});
