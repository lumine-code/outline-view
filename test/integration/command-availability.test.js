const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("outline reveal availability", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  it("requires a captured document editor without opening the view", async () => {
    const main = (await lumine.packages.activatePackage("outline-view")).mainModule;
    const available = () =>
      lumine.commands.canDispatch(
        lumine.workspace.getElement(),
        "outline-view:reveal-in-outline-view",
      );
    assert.equal(available(), false);
    const editor = await lumine.workspace.open();
    assert.equal(available(), true);
    assert.equal(main.outlineView, null);
    editor.destroy();
    assert.equal(available(), false);
    await lumine.packages.deactivatePackage("outline-view");
  });
  it("reveals the invoking window's document and rejects an empty auxiliary window", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const main = (await lumine.packages.activatePackage("outline-view")).mainModule;
    const first = await lumine.workspace.open();
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const second = lumine.workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    const reveal = t.mock.fn();
    t.mock.method(
      main,
      "getOutlineView",
      ((value) => () => {
        return value;
      })({ revealInOutlineView: reveal }),
    );
    try {
      await lumine.commands.dispatch(second.getElement(), "outline-view:reveal-in-outline-view");
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[second]],
      );
      assert.equal(first.isDestroyed(), false);
      second.destroy();
      assert.equal(
        lumine.commands.canDispatch(extra.getElement(), "outline-view:reveal-in-outline-view"),
        false,
      );
      assert.equal(
        main.commandEditor({ context: { editor: null, embeddedEditor: null, window: extra } }),
        null,
      );
    } finally {
      first.destroy();
      await lumine.workspace.discardEditorWindows();
      await lumine.packages.deactivatePackage("outline-view");
    }
  });
});
