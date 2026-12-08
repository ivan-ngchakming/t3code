import type { ModUiNode } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { ModStatusLine } from "../chat/ModStatusLine";
import { ModUiTree } from "./ModUiTree";

const SCRIPT = `<img src=x onerror="window.__modUiInjected=true">`;

const allTypes: ModUiNode = {
  type: "Box",
  props: { flexDirection: "column" },
  children: [
    { type: "Text", props: { bold: true }, children: ["Title ", SCRIPT] },
    {
      type: "Button",
      props: { key: "go", label: "Go" },
      press: { plugin: "probe", handle: 7 },
    },
    { type: "Link", props: { href: "https://example.com" }, children: ["example"] },
    { type: "Code", props: { source: "const a = 1;", language: "ts" } },
    { type: "Markdown", props: { text: "**strong** words" } },
    {
      type: "Svg",
      props: {
        source: `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>alert(1)</script><rect width="4" height="4"/></svg>`,
        alt: "square",
      },
    },
    { type: "Progress", props: { label: "Done", value: 3, max: 4 } },
    { type: "Unknown" },
    { type: "Unknown" },
  ],
};

describe("ModUiTree", () => {
  it("draws the allowlisted node types and nothing a mod sends as HTML", async () => {
    const onPress = vi.fn();
    await using screen = await render(
      <ModUiTree tree={{ status: "ok", tree: allTypes }} paused={false} onPress={onPress} />,
    );
    await expect.element(screen.getByText("Title", { exact: false })).toBeVisible();
    expect(screen.container.textContent).toContain(SCRIPT);
    expect(screen.container.querySelector("img[src='x']")).toBeNull();
    await expect
      .element(screen.getByRole("link", { name: "example" }))
      .toHaveAttribute("href", "https://example.com");
    await expect.element(screen.getByText("const a = 1;")).toBeVisible();
    await expect.element(screen.getByText("strong")).toBeVisible();
    const svg = screen.getByRole("img", { name: "square" });
    await expect.element(svg).toBeVisible();
    expect(decodeURIComponent(svg.element().getAttribute("src") ?? "")).not.toContain("script");
    await expect.element(screen.getByRole("progressbar", { name: "Done" })).toBeVisible();
    expect(screen.container.querySelectorAll("[data-mod-ui-unknown]")).toHaveLength(2);
    for (const unknown of screen.container.querySelectorAll("[data-mod-ui-unknown]")) {
      expect(unknown.childNodes).toHaveLength(0);
    }
    expect((window as { __modUiInjected?: boolean }).__modUiInjected).toBeUndefined();

    await userEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(onPress).toHaveBeenCalledWith({ plugin: "probe", handle: 7 }, "go");
  });

  it("draws a non-http link as plain text", async () => {
    await using screen = await render(
      <ModUiTree
        tree={{
          status: "ok",
          tree: { type: "Link", props: { href: "javascript:alert(1)" }, children: ["click"] },
        }}
        paused={false}
        onPress={() => {}}
      />,
    );
    await expect.element(screen.getByText("click")).toBeVisible();
    expect(screen.container.querySelector("a")).toBeNull();
  });

  it("lays a box out in character cells", async () => {
    await using screen = await render(
      <ModUiTree
        tree={{
          status: "ok",
          tree: {
            type: "Box",
            props: { width: 20, paddingX: 1, flexDirection: "row" },
            children: [
              { type: "Text", children: ["a"] },
              { type: "Text", children: ["b"] },
            ],
          },
        }}
        paused={false}
        onPress={() => {}}
      />,
    );
    const box = screen.container.querySelector<HTMLElement>("[data-mod-ui-box]");
    expect(box?.style.width).toBe("20ch");
    expect(box?.style.paddingLeft).toBe("1ch");
    expect(box?.style.paddingRight).toBe("1ch");
    expect(box?.style.flexDirection).toBe("row");
    const [first, second] = [screen.getByText("a"), screen.getByText("b")].map((text) =>
      text.element().getBoundingClientRect(),
    );
    expect(second!.left).toBeGreaterThan(first!.left);
    expect(second!.top).toBe(first!.top);
  });

  it("draws an engine answer as an empty box and an invalid tree as a notice", async () => {
    await using screen = await render(
      <ModUiTree
        tree={{ status: "ok", tree: { type: "Unknown" } }}
        paused={false}
        onPress={() => {}}
      />,
    );
    expect(screen.container.querySelectorAll("[data-mod-ui-unknown]")).toHaveLength(1);
    await screen.rerender(
      <ModUiTree tree={{ status: "invalid" }} paused={false} onPress={() => {}} />,
    );
    await expect
      .element(screen.getByText("This pane is too large or invalid to draw"))
      .toBeVisible();
  });

  it("sizes a button to one cell row of the grid at a desktop width", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(
      <ModUiTree
        tree={{
          status: "ok",
          tree: { type: "Button", props: { label: "Go" }, press: { plugin: "p", handle: 1 } },
        }}
        paused={false}
        onPress={() => {}}
      />,
    );
    const button = screen.getByRole("button", { name: "Go" }).element() as HTMLElement;
    const grid = getComputedStyle(button.closest(".font-mono") as HTMLElement);
    const style = getComputedStyle(button);
    expect({ fontSize: style.fontSize, height: style.height }).toEqual({
      fontSize: grid.fontSize,
      height: grid.lineHeight,
    });
  });

  it("disables buttons and says why while paused", async () => {
    const onPress = vi.fn();
    await using screen = await render(
      <ModUiTree tree={{ status: "ok", tree: allTypes }} paused onPress={onPress} />,
    );
    await expect.element(screen.getByRole("button", { name: "Go" })).toBeDisabled();
    await expect.element(screen.getByText("Paused until the next turn")).toBeVisible();
  });
});

describe("ModStatusLine", () => {
  it("shows every mod's status on one cut line with the full text in a tooltip", async () => {
    const statuses = {
      echo: "5",
      alpha: "1",
      delta: "4",
      charlie: "3",
      bravo: "two waiting for a very long time",
    };
    await using screen = await render(
      <div style={{ width: "200px" }}>
        <ModStatusLine statuses={statuses} paused={false} />
      </div>,
    );
    const line = screen.container.querySelector<HTMLElement>("[data-mod-status-line]");
    const full =
      "alpha: 1 · bravo: two waiting for a very long time · charlie: 3 · delta: 4 · echo: 5";
    expect(line?.textContent).toBe(full);
    expect(line!.scrollWidth).toBeGreaterThan(line!.clientWidth);
    expect(line!.getBoundingClientRect().height).toBeLessThan(30);
    await userEvent.hover(line!);
    await vi.waitFor(() => {
      const viewport = document.querySelector('[data-slot="tooltip-viewport"]');
      expect(viewport?.textContent).toBe(full);
    });
  });

  it("draws nothing without a status and dims while paused", async () => {
    await using screen = await render(<ModStatusLine statuses={{ r: "" }} paused={false} />);
    expect(screen.container.querySelector("[data-mod-status-line]")).toBeNull();
    await screen.rerender(<ModStatusLine statuses={{ p: "a" }} paused />);
    expect(
      screen.container.querySelector("[data-mod-status-line]")?.getAttribute("data-paused"),
    ).toBe("true");
  });
});
