const { it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

it("paints the outline list background only for opaque trees", (t) => {
  const styles = lumine.themes.requireStylesheet(
    path.join(__dirname, "../..", "styles", "main.css"),
  );
  t.after(() => styles.dispose());
  const panel = document.createElement("div");
  panel.className = "outline-view";
  const port = document.createElement("div");
  port.className = "outline-scroller";
  panel.append(port);
  globalThis.attachToDOM(panel);
  // Compare rendered channels because relative colors serialize differently.
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  for (const [color, expected] of [
    ["#f3f5f7", [243, 245, 247, 255]],
    ["rgb(21 22 23)", [21, 22, 23, 255]],
    ["rgb(20 30 40 / 70%)", [0, 0, 0, 0]],
    ["transparent", [0, 0, 0, 0]],
  ]) {
    panel.style.setProperty("--tree-view-background-color", color);
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = getComputedStyle(port).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    assert.deepEqual([...context.getImageData(0, 0, 1, 1).data], expected, color);
  }
});
