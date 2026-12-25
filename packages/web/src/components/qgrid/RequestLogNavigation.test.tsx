import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { type AdjacentRequestLogs } from "@/lib/request-log-list";

import { RequestLogNavigation } from "./RequestLogNavigation";

const hooks = vi.hoisted(() => ({ useQuery: vi.fn() }));

vi.mock("@tanstack/react-query", () => ({
  useQuery: hooks.useQuery,
  useQueryClient: () => ({}),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    search,
    disabled,
    title,
    children,
  }: {
    to: string;
    search: object;
    disabled?: boolean;
    title?: string;
    children: ReactNode;
  }) => (
    <a
      title={title}
      aria-disabled={disabled}
      href={disabled ? undefined : `${to}?${new URLSearchParams(Object.entries(search))}`}
    >
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));

vi.mock("@/services/services.generated", () => ({ RequestLogService: {} }));

function render(query: { data?: AdjacentRequestLogs; isError?: boolean }) {
  hooks.useQuery.mockReturnValue({ isError: false, ...query });

  const html = renderToStaticMarkup(
    <RequestLogNavigation search={{ id: 10, page: 2, project: "deti" }} />,
  );

  const link = (title: string) => html.match(new RegExp(`<a title="${title}[^>]*>`))?.[0] ?? "";

  return { html, previous: link("이전 로그"), next: link("다음 로그") };
}

describe("RequestLogNavigation", () => {
  beforeEach(() => {
    hooks.useQuery.mockReset();
  });

  it("links to both neighbors and back to the originating list", () => {
    const { html, previous, next } = render({
      data: {
        previous: { id: 11, page: 2, project: "deti" },
        next: { id: 9, page: 3, project: "deti" },
      },
    });

    expect(previous).toContain('href="/requests/show?id=11&amp;page=2&amp;project=deti"');
    expect(next).toContain('href="/requests/show?id=9&amp;page=3&amp;project=deti"');
    expect(html).toContain('href="/logs?page=2&amp;project=deti"');
  });

  it("disables only the side that has no neighbor", () => {
    const { previous, next } = render({ data: { previous: null, next: { id: 9, page: 2 } } });

    expect(previous).toContain('aria-disabled="true"');
    expect(previous).not.toContain("href");
    expect(next).toContain('href="/requests/show?id=9');
  });

  it("disables both sides while loading and reports a failed lookup", () => {
    const loading = render({});
    expect(loading.previous).toContain('aria-disabled="true"');
    expect(loading.next).toContain('aria-disabled="true"');
    expect(loading.html).not.toContain('role="alert"');

    expect(render({ isError: true }).html).toContain('role="alert"');
  });
});
