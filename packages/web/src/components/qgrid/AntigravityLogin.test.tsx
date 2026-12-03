import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { AntigravityLoginPanel, type AntigravityLoginPanelProps } from "./AntigravityLogin";

// The panel's stateful wrapper imports the generated client; keep it inert here.
vi.mock("@/services/services.generated", () => ({ QgridService: {} }));

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/** Finds the button whose text matches, in an unrendered element tree. */
function findButton(node: ReactNode, label: string): { onClick: () => void } | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButton(child, label);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return null;
  const { children, onClick } = node.props;
  if (node.type === "button" && onClick && textOf(children).includes(label)) return { onClick };
  return findButton(children, label);
}

function panel(overrides: Partial<AntigravityLoginPanelProps> = {}): AntigravityLoginPanelProps {
  return {
    loginUrl: null,
    code: "",
    starting: false,
    connecting: false,
    checking: false,
    error: null,
    loginCommand: "env HOME=/slots/a agy acp --login",
    onOpen: vi.fn(),
    onCodeChange: vi.fn(),
    onConnect: vi.fn(),
    onCheckLogin: vi.fn(),
    ...overrides,
  };
}

describe("AntigravityLoginPanel", () => {
  it("offers the Google sign-in first and keeps the terminal command as a collapsed fallback", () => {
    const html = renderToStaticMarkup(<AntigravityLoginPanel {...panel()} />);

    expect(html).toContain("Google 로그인 열기");
    expect(html).not.toContain("<input");
    expect(html).toMatch(/<details[^>]*>.*서버 터미널에서 로그인.*env HOME=\/slots\/a agy acp --login/s);
  });

  it("asks for the code after the sign-in opens and connects only with a value", () => {
    const empty = renderToStaticMarkup(
      <AntigravityLoginPanel {...panel({ loginUrl: "https://accounts.google.com/x" })} />,
    );
    expect(empty).toContain("<input");
    expect(empty).toMatch(/<button[^>]*disabled=""[^>]*>연결<\/button>/);

    const props = panel({ loginUrl: "https://accounts.google.com/x", code: "4/code" });
    findButton(AntigravityLoginPanel(props), "연결")?.onClick();
    expect(props.onConnect).toHaveBeenCalledTimes(1);
  });

  it("shows the server's error inline", () => {
    const html = renderToStaticMarkup(
      <AntigravityLoginPanel
        {...panel({ error: "Google sign-in failed: invalid or expired code; start again" })}
      />,
    );

    expect(html).toContain("Google sign-in failed: invalid or expired code; start again");
  });
});
