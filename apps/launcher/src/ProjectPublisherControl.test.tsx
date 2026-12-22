import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { useProjectPublisher } from "./projectPublisherStore";
import { ProjectPublisherCard, ProjectPublisherControl } from "./ProjectPublisherControl";
vi.mock("./projectPublisherStore", () => ({ useProjectPublisher: vi.fn() }));

const state = {
  status: { ok: true, service: "project-publisher-control" as const, port: 8765, url: "http://publisher", root: "publisher", available: true, running: false, healthy: false, managed: false, external: false, operation: null },
  stale: false, action: "" as "" | "start" | "stop", error: "", start: vi.fn(async () => {}), stop: vi.fn(async () => {})
};
beforeEach(() => { vi.clearAllMocks(); vi.mocked(useProjectPublisher).mockReturnValue(state); });

it("routes both the tile and the top play button through the same start", () => {
  const card = ProjectPublisherCard();
  const bar = ProjectPublisherControl({});
  const cardButton = card.props.children[0] as ReactElement<{ onClick: () => void }>;
  const barButton = bar.props.children[0].props.children[2] as ReactElement<{ onClick: () => void }>;
  cardButton.props.onClick(); barButton.props.onClick();
  expect(state.start).toHaveBeenCalledTimes(2);
  expect(state.stop).not.toHaveBeenCalled();
});

it("renders the actual error in both surfaces, outside the disabled button", () => {
  vi.mocked(useProjectPublisher).mockReturnValue({ ...state, error: "HTTP 401: Owner authorization required" });
  for (const component of [<ProjectPublisherCard />, <ProjectPublisherControl />]) {
    const html = renderToStaticMarkup(component);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Войди как владелец."); expect(html).not.toContain("Owner authorization");
  }
});

it("disables the tile and play during a shared launch without claiming it is open", () => {
  vi.mocked(useProjectPublisher).mockReturnValue({ ...state, action: "start" });
  const html = renderToStaticMarkup(<><ProjectPublisherCard /><ProjectPublisherControl /></>);
  expect((html.match(/disabled=""/g) ?? []).length).toBe(2);
  expect(html).toContain("запускается");
  expect(html).not.toContain("открыто");
});

it("routes the square button to stop and blocks external processes", () => {
  vi.mocked(useProjectPublisher).mockReturnValue({ ...state, status: { ...state.status, running: true, healthy: true } });
  ProjectPublisherControl({}).props.children[0].props.children[2].props.onClick();
  expect(state.stop).toHaveBeenCalledOnce();
  vi.mocked(useProjectPublisher).mockReturnValue({ ...state, status: { ...state.status, external: true } });
  expect(renderToStaticMarkup(<ProjectPublisherCard />)).toContain('disabled=""');
});

it("keeps controls disabled when the last healthy status could not be refreshed", () => {
  vi.mocked(useProjectPublisher).mockReturnValue({ ...state, stale: true, error: "offline",
    status: { ...state.status, running: true, healthy: true } });
  const html = renderToStaticMarkup(<><ProjectPublisherCard /><ProjectPublisherControl /></>);
  expect((html.match(/disabled=""/g) ?? []).length).toBe(2);
  expect(html).toContain("нет свежих данных");
  expect(html).not.toContain("работает");
});
