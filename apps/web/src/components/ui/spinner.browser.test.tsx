import { describe, expect, it } from "vite-plus/test";

import "../../index.css";
import { render } from "../../../test/render";
import { RefreshIcon } from "./refresh-icon";
import { Spinner } from "./spinner";

const turningElements = () =>
  document
    .getAnimations()
    .filter((animation) => animation.playState === "running")
    .map((animation) => (animation.effect as KeyframeEffect).target as Element);

const centre = (element: Element) => {
  const box = element.getBoundingClientRect();
  return [box.left + box.width / 2, box.top + box.height / 2];
};

describe("spinning icons", () => {
  // Chromium does not composite a rotating SVG under page zoom or display scaling, so it
  // restyles the whole window on every frame of one.
  it("turn a box around the icon, never the SVG itself", async () => {
    await using _screen = await render(
      <div style={{ display: "flex", height: 48 }}>
        <Spinner size="md" />
        <RefreshIcon refreshing size="md" />
      </div>,
    );

    await expect.poll(() => turningElements().length).toBe(2);
    for (const element of turningElements()) {
      expect(element).not.toBeInstanceOf(SVGElement);
      // An icon off the turning box's centre would orbit it, not spin.
      const icon = element.querySelector("svg")!;
      const [boxX, boxY] = centre(element);
      const [iconX, iconY] = centre(icon);
      expect(iconX).toBeCloseTo(boxX!, 0);
      expect(iconY).toBeCloseTo(boxY!, 0);
    }
  });
});
