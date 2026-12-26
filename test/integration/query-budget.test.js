const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");

describe("Outline search query budget", () => {
  let view;
  beforeEach(async () => {
    await lumine.packages.activatePackage("outline-view");
    const View = require("../../lib/outline-view");
    view = new View();
  });
  afterEach(() => view.destroy());
  it("shows an unavailable state without reading a giant query and resumes after shrinking", async (t) => {
    let source = TextBuffer.createTextSnapshot("x".repeat(32768));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    const editor = view.refs.searchEditor;
    const original = editor.getText;
    const originalGetText = editor.getText;
    const read = t.mock.method(editor, "getText", () => {
      if (editor.getBuffer().getLength() > 4096) throw new Error("must not read giant query");
      return original.call(editor);
    });
    editor.getBuffer().setText(source);
    await view.update();

    assert.ok(view.element.textContent.includes("Shorten the query to resume"));
    assert.equal(editor.getBuffer().getTextSnapshot().equals(source), true);
    read.mock.mockImplementation(originalGetText);
    editor.setText("small");
    await view.updateSearchResults();
    assert.equal(view.searchQuery, "small");
    assert.ok(!view.element.textContent.includes("Shorten the query to resume"));
  });
});
