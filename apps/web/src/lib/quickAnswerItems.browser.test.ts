import "~/index.css";

import { expect, it } from "vite-plus/test";

import { measureQuickAnswerMarker } from "./quickAnswerItems";

function measureBulletAt(item: HTMLElement, scale: number) {
  const original = Object.getOwnPropertyDescriptor(window, "devicePixelRatio")!;
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: scale });
  try {
    return measureQuickAnswerMarker(item)!;
  } finally {
    Object.defineProperty(window, "devicePixelRatio", original);
  }
}

it("finds a bullet closer to its text as the display's scale grows", () => {
  const root = document.createElement("div");
  root.dataset.assistantCitationSource = "message";
  root.innerHTML = `<ul style="list-style: disc; padding-left: 40px; font: 14px/22px sans-serif"><li>Pears</li></ul>`;
  document.body.append(root);
  try {
    const item = root.querySelector("li")!;
    const gap = (scale: number) => {
      const { left, textLeft } = measureBulletAt(item, scale);
      return textLeft - left;
    };
    // The browser paints 7 device pixels of the gap, which are 3.5 CSS pixels at 200%.
    const narrowed = gap(1) - gap(2);
    expect(narrowed).toBeGreaterThan(2.4);
    expect(narrowed).toBeLessThan(4.6);
  } finally {
    root.remove();
  }
});
