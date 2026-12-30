const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter, Icon, Point, Range } = require("lumine");
const fs = require("fs");
const path = require("path");

// A stub following the `symbol.registry` service contract, as provided by
// the symbol hub: the hierarchy and normalized locations are already cached.
function makeSymbolRegistry() {
  const emitter = new Emitter();
  return {
    symbols: [
      {
        name: "alpha",
        position: new Point(0, 0),
        range: new Range([0, 0], [2, 0]),
        tag: "function",
        children: [],
      },
      {
        name: "Beta",
        position: new Point(3, 0),
        range: new Range([3, 0], [9, 0]),
        tag: "class",
        children: [
          {
            name: "gamma",
            position: new Point(4, 2),
            range: new Range([4, 2], [6, 0]),
            tag: "method",
            children: [],
          },
        ],
      },
    ],
    async getFileSymbolTree() {
      return this.symbols;
    },
    peekFileSymbolTree() {
      return this.symbols;
    },
    onDidInvalidateFileSymbols(callback) {
      return emitter.on("did-invalidate-file-symbols", callback);
    },
    invalidate(bundle = { editor: null, provider: null }) {
      emitter.emit("did-invalidate-file-symbols", bundle);
    },
  };
}

describe("outline-view", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule, editor, view, providerDisposable, iconRegistration;

  function names() {
    return Array.from(view.element.querySelectorAll(".name-inner")).map((el) => el.textContent);
  }

  function entryNamed(name) {
    return Array.from(view.element.querySelectorAll(".name-inner"))
      .find((element) => element.textContent === name)
      ?.closest("li.outline-view-entry");
  }

  function selectedName() {
    return view.element.querySelector("li.selected .name-inner")?.textContent;
  }

  function currentName() {
    return view.element.querySelector("li.current .name-inner")?.textContent;
  }

  function pressKey(key, target = document.activeElement, options = {}) {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    Object.defineProperty(event, "target", { get: () => target });
    Object.defineProperty(event, "path", { get: () => [target] });
    lumine.keymaps.handleKeyboardEvent(event);
  }

  async function waitForEditorFocus(position) {
    await waitForFrames(
      () =>
        editor.getCursorBufferPosition().isEqual(position) &&
        lumine.views.getView(editor).contains(document.activeElement),
      { description: "the outline navigation to move and focus the editor" },
    );
  }

  async function openEditorAndView() {
    editor = await lumine.workspace.open();
    editor.setText(Array(12).fill("// line").join("\n"));
    view = mainModule.getOutlineView();
    await view.show();
    await waitForFrames(() => view.element.querySelector("li.outline-view-entry"), {
      description: "the outline to render its first entry",
    });
  }

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pack = await lumine.packages.activatePackage("outline-view");
    mainModule = pack.mainModule;
  });

  afterEach(async () => {
    providerDisposable?.dispose();
    providerDisposable = null;
    iconRegistration?.dispose();
    iconRegistration = null;
    await lumine.packages.deactivatePackage("outline-view");
  });

  it("puts the configured default side first", () => {
    view = mainModule.getOutlineView();
    lumine.config.set("outline-view.showOnRightSide", false);
    assert.equal(view.getDefaultLocation(), "left");
    assert.deepEqual(view.getAllowedLocations(), ["left", "right"]);

    lumine.config.set("outline-view.showOnRightSide", true);
    assert.equal(view.getDefaultLocation(), "right");
    assert.deepEqual(view.getAllowedLocations(), ["right", "left"]);
  });

  it("retains original Unicode offsets and text while reusing prepared search candidates", (t) => {
    view = mainModule.getOutlineView();
    const symbol = { name: "Straße🙂", children: [] };
    view.symbols = [symbol];
    const prepare = t.mock.method(lumine.tools.fuzzyMatcher, "setCandidates");
    const first = view.filterSymbols("strasse🙂");
    const matcher = view.searchMatcherCache.matcher;
    assert.equal(first.length, 1);
    assert.deepEqual(first[0].matches, [0, 1, 2, 3, 4, 4, 5, 6, 7]);
    const pieces = view.highlightMatches(symbol.name, first[0].matches);
    assert.equal(pieces.length, 1);
    assert.equal(pieces[0].children.map((child) => child.text).join(""), symbol.name);
    view.filterSymbols("str");
    assert.equal(prepare.mock.callCount(), 1);
    symbol.name = "renamed";
    assert.deepEqual(view.filterSymbols("str"), []);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(view.searchMatcherCache.matcher, matcher);
  });

  it("reuses outline membership and skips unrelated rows until tracked coordinates change", (t) => {
    const outline = mainModule.getOutlineView();
    const owner = lumine.workspace.buildTextEditor();
    let position = new Point(1234, 1);
    const source = {
      getDisplayCursorBufferPosition: () => position,
      getBuffer: () => owner.getBuffer(),
    };
    const symbols = Array.from({ length: 4096 }, (_, row) => ({
      name: String(row),
      range: new Range([row, 0], [row, 8]),
      children: [],
    }));
    try {
      outline.symbols = symbols;
      const membership = t.mock.method(outline, "shouldIgnoreSymbol");
      const contains = t.mock.method(Range.prototype, "containsPoint");
      for (let index = 0; index < 10; index++) {
        assert.equal(outline.getActiveSymbolForEditor(source), symbols[1234]);
      }
      assert.equal(membership.mock.callCount(), symbols.length);
      assert.ok(contains.mock.callCount() < symbols.length);
      for (const symbol of symbols) {
        symbol.range.start.row += 512;
        symbol.range.end.row += 512;
      }
      source.getBuffer().append("\n".repeat(512));
      position = new Point(1746, 1);
      assert.equal(outline.getActiveSymbolForEditor(source), symbols[1234]);
    } finally {
      owner.destroy();
    }
  });

  describe("workspace serialization", () => {
    it("restores one view and wires a symbol registry delivered later", async (t) => {
      await lumine.packages.deactivatePackage("outline-view");
      const pack = lumine.packages.getLoadedPackage("outline-view");
      mainModule = pack.mainModule;
      const activate = t.mock.method(mainModule, "activate");
      const originalHasActivatedInitialPackages = lumine.packages.hasActivatedInitialPackages;
      const initialActivation = t.mock.method(
        lumine.packages,
        "hasActivatedInitialPackages",
        () => false,
      );
      const state = { deserializer: "outline-view/OutlineView" };
      view = lumine.deserializers.deserialize(state);

      assert.deepEqual(view.serialize(), state);
      assert.equal(mainModule.getOutlineView(), view);
      assert.equal(lumine.deserializers.deserialize(view.serialize()), view);
      assert.equal(activate.mock.callCount(), 0);

      initialActivation.mock.mockImplementation(originalHasActivatedInitialPackages);
      await lumine.packages.activatePackage("outline-view");
      assert.equal(activate.mock.callCount(), 1);
      assert.equal(mainModule.getOutlineView(), view);

      const registry = makeSymbolRegistry();
      providerDisposable = mainModule.consumeSymbolRegistry(registry);
      editor = await lumine.workspace.open();
      editor.setText(Array(12).fill("// line").join("\n"));
      registry.invalidate({ editor });
      await view.show();
      await waitForFrames(() => view.element.querySelector("li.outline-view-entry"), {
        description: "the restored outline to receive symbols",
      });
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);

      await lumine.workspace.paneForItem(view).destroyItem(view);
      assert.equal(mainModule.outlineView, null);
      const reopened = lumine.deserializers.deserialize(state);
      assert.notEqual(reopened, view);
      assert.equal(mainModule.getOutlineView(), reopened);
    });
  });

  describe("empty states", () => {
    async function openEmptyView() {
      editor = await lumine.workspace.open();
      view = mainModule.getOutlineView();
      await view.show();
      await waitForFrames(() => view.element.querySelector("background-tips li"), {
        description: "the outline empty state to render",
      });
      return view.element.querySelector("background-tips");
    }

    it("reports unavailable symbols using the navigation-panel message style", async () => {
      const message = await openEmptyView();

      assert.equal(message.querySelector("ul").classList.contains("centered"), true);
      assert.equal(message.textContent, "Symbol information is unavailable.");
      assert.equal(message.parentElement.classList.contains("panel-empty-state"), true);
      assert.equal(message.parentElement.classList.contains("outline-scroller"), true);
      assert.equal(
        message.parentElement.contains(view.element.querySelector(".outline-search")),
        false,
      );
      assert.ok(
        message.parentElement.getBoundingClientRect().top >=
          view.element.querySelector(".outline-search").getBoundingClientRect().bottom,
      );
    });

    it("reports a supported editor with no symbols", async () => {
      const registry = makeSymbolRegistry();
      registry.symbols = [];
      providerDisposable = mainModule.consumeSymbolRegistry(registry);

      const message = await openEmptyView();

      assert.equal(message.textContent, "No symbols");
    });
  });

  describe("with symbol.registry", () => {
    let registry;

    beforeEach(async () => {
      registry = makeSymbolRegistry();
      providerDisposable = mainModule.consumeSymbolRegistry(registry);
      await openEditorAndView();
    });

    async function scrollPastCurrent(size) {
      editor.setText(Array(size).fill("a method body").join("\n"));
      editor.setCursorBufferPosition([size - 12, 1]);
      registry.symbols = Array.from({ length: size }, (_, row) => ({
        name: "method-" + row + "-" + "x".repeat(90),
        position: new Point(row, 0),
        range: new Range([row, 0], [row, 12]),
        children: [],
      }));
      const port = view.refs.scroller;
      port.style.cssText = "width:180px;height:180px;flex:none;overflow:auto";
      await view.setSymbols(registry.symbols, editor);
      assert.equal(currentName(), registry.symbols[size - 12].name);
      port.scrollTop = 492;
      port.scrollLeft = 35;
      for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
      assert.ok(port.scrollTop > 400);
      assert.ok(port.scrollLeft > 0);
      return port;
    }

    for (const size of [96, 512]) {
      it(`keeps both manual offsets on dock and tab returns in a ${size}-entry outline`, async (t) => {
        const port = await scrollPastCurrent(size);
        const dock = lumine.workspace.paneContainerForItem(view);
        const pane = lumine.workspace.paneForItem(view);
        const offsets = [port.scrollTop, port.scrollLeft];
        const query = t.mock.method(registry, "getFileSymbolTree");
        const paint = t.mock.method(view, "render");
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        for (const tab of [false, true]) {
          if (tab)
            pane.activateItem({
              element: document.createElement("div"),
              getTitle: () => "Other panel",
              getAllowedLocations: () => ["left", "right"],
            });
          else dock.hide();
          await frame();
          port.style.height = tab ? "190px" : "220px";
          await frame();
          if (tab) pane.activateItem(view);
          else dock.show();
          for (let i = 0; i < 3; i++) {
            await frame();
            assert.deepEqual([port.scrollTop, port.scrollLeft], offsets, `return frame ${i}`);
          }
        }
        assert.equal(query.mock.callCount(), 0);
        assert.equal(paint.mock.callCount(), 0);
        dock.hide();
        editor.setCursorBufferPosition([size - 5, 1]);
        dock.show();
        await waitForFrames(
          () => currentName() === registry.symbols[size - 5].name && port.scrollTop > offsets[0],
        );
        const current = view.currentRef.getBoundingClientRect();
        assert.ok(current.top >= port.getBoundingClientRect().top - 1);
        assert.ok(current.bottom <= port.getBoundingClientRect().bottom + 1);
      });
    }

    it("follows the other editor when a split changes ownership behind the hidden dock", async () => {
      const port = await scrollPastCurrent(96);
      const other = lumine.workspace.buildTextEditor();
      other.setGrammar(editor.getGrammar());
      other.setText(editor.getText());
      other.setCursorBufferPosition([1, 1]);
      try {
        const dock = lumine.workspace.paneContainerForItem(view);
        dock.hide();
        const split = lumine.workspace
          .paneForItem(editor)
          .splitRight({ items: [other], activate: false });
        split.activate();
        dock.show();
        await waitForFrames(
          () => view.activeEditor === other && currentName() === registry.symbols[1].name,
        );
        assert.ok(port.scrollTop < 100);
        assert.equal(editor.getCursorBufferPosition().row, 84);
      } finally {
        other.destroy();
      }
    });

    it("lets a keyboard move reveal the selected symbol immediately after reopening", async () => {
      const port = await scrollPastCurrent(512);
      view.hide();
      view.show();
      await lumine.commands.dispatch(port, "outline-view:select-next-entry");
      assert.equal(selectedName(), registry.symbols[501].name);
      assert.ok(port.scrollTop > 1000);
      assert.equal(editor.getCursorBufferPosition().row, 500);
    });

    it("loads only the final editor when the outline tab and document change together", async (t) => {
      const next = await lumine.workspace.open(undefined, { activateItem: false });
      next.setText(Array(256).fill("a method body").join("\n"));
      next.setCursorBufferPosition([230, 1]);
      await next.whenGrammarSettled();
      const panel = lumine.workspace.paneForItem(view);
      panel.activateItem({
        element: document.createElement("div"),
        getTitle: () => "Other panel",
        getAllowedLocations: () => ["left", "right"],
      });
      registry.invalidate({ editor });
      const symbols = Array.from({ length: 256 }, (_, row) => ({
        name: "target-" + row,
        position: new Point(row, 0),
        range: new Range([row, 0], [row, 12]),
        children: [],
      }));
      const query = t.mock.method(registry, "getFileSymbolTree", async () => symbols);
      t.mock.method(registry, "peekFileSymbolTree", (target) => (target === next ? symbols : null));
      const publish = t.mock.method(view, "setSymbols");
      const render = t.mock.method(view, "render");
      const mount = t.mock.method(view, "mountSymbol");
      view.refs.scroller.style.cssText = "height:180px;flex:none;overflow:auto";
      await new Promise((resolve) => requestAnimationFrame(resolve));
      panel.activateItem(view);
      lumine.workspace.paneForItem(next).activateItem(next, { activatePane: true });
      const target = lumine.views.getView(next);
      target.focus();
      await flushMicrotasks();
      assert.equal(currentName(), "target-230", "update the old small tree before paint");
      for (let frame = 1; frame <= 2; frame++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        assert.equal(currentName(), "target-230", "current row on frame " + frame);
        const row = view.currentRef.getBoundingClientRect();
        const port = view.refs.scroller.getBoundingClientRect();
        assert.ok(
          row.height > 0 && row.top >= port.top - 1 && row.bottom <= port.bottom + 1,
          "the destination should be in view on frame " + frame,
        );
        assert.ok(target.contains(document.activeElement), "the editor should keep focus");
        assert.ok(
          !view.element.querySelector(".dock-loading"),
          "the cached list should stay visible",
        );
      }
      assert.equal(query.mock.callCount(), 1);
      assert.ok(query.mock.calls[0].arguments[0] === next, "only the final editor needs a query");
      const mounted = mount.mock.calls.map(({ arguments: [row] }) => row.symbol.position.row);
      assert.equal(mounted.filter((index) => index === 230).length, 1);
      assert.ok(
        mounted.every((index) => index > 128),
        "mount only the destination window",
      );
      assert.equal(publish.mock.callCount(), 1);
      assert.equal(render.mock.callCount(), 1);
    });

    it("skips a cancelled dock return and keeps a cached empty tree out of loading", async (t) => {
      const dock = lumine.workspace.paneContainerForItem(view);
      dock.hide();
      registry.invalidate({ editor });
      const gate = Promise.withResolvers();
      const empty = [];
      t.after(() => gate.resolve(empty));
      const query = t.mock.method(registry, "getFileSymbolTree", () => gate.promise);
      registry.peekFileSymbolTree = () => empty;
      dock.show();
      dock.hide();
      await flushMicrotasks();
      assert.equal(query.mock.callCount(), 0);
      editor.setText("changed while hidden");
      const render = t.mock.method(view, "render");
      dock.show();
      await flushMicrotasks();
      assert.equal(render.mock.callCount(), 1);
      assert.equal(view.element.querySelector("background-tips").textContent, "No symbols");
      const pending = view.symbolRequests.get(editor);
      gate.resolve(empty);
      await pending.ready;
      assert.equal(view.element.querySelector("background-tips").textContent, "No symbols");
      assert.equal(query.mock.callCount(), 1);
    });

    it("refills a stale virtual list before paint and retains the confirmed rows", async (t) => {
      await scrollPastCurrent(512);
      const previous = view.currentRef;
      const next = await lumine.workspace.open(undefined, { activateItem: false });
      next.setText(editor.getText());
      next.setCursorBufferPosition([423, 1]);
      await next.whenGrammarSettled();
      const panel = lumine.workspace.paneForItem(view);
      const queued = view.update();
      panel.activateItem({
        element: document.createElement("div"),
        getTitle: () => "Other panel",
        getAllowedLocations: () => ["left", "right"],
      });
      assert.ok(previous.isConnected, "hiding alone should keep the mounted window");
      lumine.workspace.paneForItem(next).activateItem(next);
      await queued;
      assert.ok(!view.viewport, "a queued write must not recreate the old list while hidden");
      assert.ok(!previous.isConnected, "the previous file should no longer need layout");
      const symbols = registry.symbols.map((symbol, i) => ({ ...symbol, name: "next-" + i }));
      const gate = Promise.withResolvers();
      t.after(() => gate.resolve(symbols));
      registry.peekFileSymbolTree = () => symbols;
      registry.getFileSymbolTree = () => gate.promise;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      panel.activateItem(view);
      await flushMicrotasks();
      assert.equal(currentName(), "next-423", "the cache should be visible before the next frame");
      const current = view.currentRef;
      const pending = view.symbolRequests.get(next);
      gate.resolve(symbols);
      await pending.ready;
      for (let frame = 1; frame <= 2; frame++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        assert.ok(view.currentRef === current, "retain the same row on frame " + frame);
        const row = current.getBoundingClientRect();
        const port = view.refs.scroller.getBoundingClientRect();
        assert.ok(row.height > 0 && row.top >= port.top - 1 && row.bottom <= port.bottom + 1);
      }
    });

    it("refreshes a reused array when the registry invalidates its cached tree", async (t) => {
      const next = await lumine.workspace.open(undefined, { activateItem: false });
      next.setText(editor.getText());
      next.setCursorBufferPosition([5, 1]);
      await next.whenGrammarSettled();
      const symbols = makeSymbolRegistry().symbols;
      const gate = Promise.withResolvers();
      t.after(() => gate.resolve(symbols));
      registry.peekFileSymbolTree = () => symbols;
      registry.getFileSymbolTree = () => gate.promise;
      lumine.workspace.paneForItem(next).activateItem(next);
      const pending = view.symbolRequests.get(next);
      await view.pendingUpdate.completed;
      assert.equal(currentName(), "gamma");
      gate.resolve(symbols);
      await pending.ready;
      const child = symbols[1].children[0];
      child.name = "renamed";
      child.range.end.row = 4;
      registry.invalidate({ editor: next });
      await view.symbolRequests.get(next).ready;
      assert.deepEqual(names(), ["alpha", "Beta", "renamed"]);
      assert.equal(currentName(), "Beta");
    });

    it("keeps a manual offset while a refreshed copy of the visible tree arrives after reopening", async () => {
      const port = await scrollPastCurrent(96);
      const offsets = [port.scrollTop, port.scrollLeft];
      const gate = Promise.withResolvers();
      registry.getFileSymbolTree = () => gate.promise;
      registry.peekFileSymbolTree = () => null;
      registry.invalidate({ editor });
      view.hide();
      view.show();
      const fresh = registry.symbols.map((symbol) => ({ ...symbol }));
      gate.resolve(fresh);
      await waitForFrames(() => view.symbols === fresh && currentName() === fresh[84].name);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      assert.deepEqual([port.scrollTop, port.scrollLeft], offsets);
      await view.revealInOutlineView(editor);
      assert.ok(port.scrollTop > offsets[0]);
    });

    for (const move of [false, true]) {
      it(`restores a delayed result after the loading state only for the same cursor (move ${move})`, async (t) => {
        const port = await scrollPastCurrent(512);
        const offsets = [port.scrollTop, port.scrollLeft];
        const gate = Promise.withResolvers();
        registry.getFileSymbolTree = () => gate.promise;
        registry.peekFileSymbolTree = () => null;
        t.mock.timers.enable({ apis: ["setTimeout"] });
        registry.invalidate({ editor });
        view.hide();
        view.show();
        t.mock.timers.tick(200);
        await view.update();
        assert.ok(view.element.querySelector(".dock-loading"));
        if (move) editor.setCursorBufferPosition([480, 1]);
        const fresh = registry.symbols.map((symbol) => ({ ...symbol }));
        gate.resolve(fresh);
        await waitForFrames(
          () => view.symbols === fresh && currentName() === fresh[move ? 480 : 500].name,
        );
        for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
        if (move) assert.ok(port.scrollTop > offsets[0]);
        else assert.deepEqual([port.scrollTop, port.scrollLeft], offsets);
      });
    }

    for (const size of [32, 4096]) {
      it(`leaves a manually scrolled ${size}-entry outline alone while typing in one symbol`, async (t) => {
        const symbols = registry.symbols;
        for (let row = 3; row < size; row++) {
          symbols.push({
            name: "method" + row,
            position: new Point(row + 10, 0),
            range: new Range([row + 10, 0], [row + 10, 6]),
            children: [],
          });
        }
        view.refs.scroller.style.cssText = "height:120px;flex:none;overflow:auto";
        await view.setSymbols(symbols, editor);
        editor.setCursorBufferPosition([5, 1]);
        assert.equal(currentName(), "gamma");
        const blocks = view.symbolIndex.blocks;
        const resolve = t.mock.method(view, "getClosestVisibleElementForSymbol");
        const scroll = t.mock.method(view, "scrollEntryIntoViewIfNeeded");
        let writes = 0;
        const mutations = new MutationObserver((records) => (writes += records.length));
        mutations.observe(view.refs.list, {
          attributes: true,
          attributeFilter: ["class"],
          subtree: true,
        });
        try {
          view.refs.scroller.scrollTop = 320;
          assert.ok(view.refs.scroller.scrollTop > 0);
          for (const character of "word") await editor.insertText(character);
          editor.moveLeft();
          editor.moveRight();
          assert.equal(currentName(), "gamma");
          assert.equal(resolve.mock.callCount(), 0);
          assert.equal(scroll.mock.callCount(), 0);
          assert.equal(writes + mutations.takeRecords().length, 0);
          assert.ok(view.refs.scroller.scrollTop > 0);
          assert.equal(view.symbolIndex.blocks, blocks);
        } finally {
          mutations.disconnect();
        }
        await editor.insertText("\n");
        assert.notEqual(view.symbolIndex.blocks, blocks);
        editor.setCursorBufferPosition([1, 1]);
        assert.equal(currentName(), "alpha");
        assert.ok(view.refs.scroller.scrollTop < 1);
      });
    }

    it("finishes a coalesced render once and keeps cursor tracking live after it", async (t) => {
      const current = t.mock.method(view, "getActiveSymbolForEditor");
      const icons = t.mock.method(view, "updateIcons");
      await Promise.all([view.update(), view.update(), view.update()]);
      assert.equal(current.mock.callCount(), 1);
      assert.equal(icons.mock.callCount(), 1);
      editor.setCursorBufferPosition([4, 3]);
      assert.equal(currentName(), "gamma");
    });

    for (const mode of ["dock", "tab"]) {
      it(`suspends a hidden ${mode} and resumes with the latest document and cursor`, async (t) => {
        const pane = lumine.workspace.paneForItem(view);
        const other = {
          element: document.createElement("div"),
          getTitle: () => "Other",
          getAllowedLocations: () => ["left", "right"],
        };
        if (mode === "dock") await view.hide();
        else pane.activateItem(other);
        const query = t.mock.method(registry, "getFileSymbolTree");
        const current = t.mock.method(view, "getActiveSymbolForEditor");
        const render = t.mock.method(view, "render");
        editor.setCursorBufferPosition([4, 3]);
        registry.invalidate({ editor });
        const next = await lumine.workspace.open();
        next.setText(Array(12).fill("a line").join("\n"));
        registry.symbols = makeSymbolRegistry().symbols;
        registry.symbols[1].children[0].name = "latest";
        registry.invalidate({ editor: next });
        next.setCursorBufferPosition([5, 1]);
        await new Promise((resolve) => lumine.views.updateDocument(resolve));
        assert.equal(query.mock.callCount(), 0);
        assert.equal(current.mock.callCount(), 0);
        assert.equal(render.mock.callCount(), 0);
        assert.equal(view.show(), true);
        await waitForFrames(() => currentName() === "latest", {
          description: "the resumed outline to follow the new document",
        });
        assert.deepEqual(globalThis.callArgs(query), [[next]]);
        assert.equal(view.activeEditor, next);
      });
    }

    it("opens a hidden outline on reveal and waits for the requested symbol without stealing focus", async (t) => {
      await view.hide();
      editor.setCursorBufferPosition([5, 1]);
      const target = document.activeElement;
      const response = Promise.withResolvers();
      registry.getFileSymbolTree = () => response.promise;
      registry.peekFileSymbolTree = () => null;
      registry.invalidate({ editor });
      const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
      const pending = view.revealInOutlineView(editor);
      assert.equal(lumine.workspace.paneContainerForItem(view).isContentVisible(), true);
      assert.equal(reveal.mock.callCount(), 0);
      const symbols = makeSymbolRegistry().symbols;
      symbols[1].children[0].name = "revealed";
      response.resolve(symbols);
      await pending;
      assert.equal(currentName(), "revealed");
      assert.deepEqual(globalThis.callArgs(reveal), [[view.refs.scroller]]);
      assert.equal(document.activeElement, target);
    });

    it("keeps collapsed branches with their own symbols across tab switches", async () => {
      const first = registry.symbols;
      view.setEntryCollapsed(entryNamed("Beta"), true);
      const second = makeSymbolRegistry().symbols;
      second[1].name = "Other class";
      registry.symbols = second;
      const next = await lumine.workspace.open();
      next.setText(Array(12).fill("a line").join("\n"));
      await waitForFrames(() => entryNamed("Other class"), {
        description: "the second document's class to render",
      });
      assert.equal(entryNamed("Other class").classList.contains("collapsed"), false);
      assert.ok(entryNamed("gamma").offsetHeight > 0);
      registry.symbols = first;
      lumine.workspace.paneForItem(editor).activateItem(editor);
      await waitForFrames(() => entryNamed("Beta"), {
        description: "the first document's class to render",
      });
      assert.equal(entryNamed("Beta").classList.contains("collapsed"), true);
      assert.equal(entryNamed("gamma").offsetHeight, 0);
    });

    it("ignores an old branch between changing the document and painting its replacement", async (t) => {
      const stale = entryNamed("Beta").querySelector(".name-inner");
      const next = await lumine.workspace.open(undefined, { activateItem: false });
      next.setText(Array(12).fill("a line").join("\n"));
      registry.symbols = makeSymbolRegistry().symbols;
      registry.symbols[1].name = "Replacement";
      const activate = t.mock.method(view, "activateSymbol", () => {});
      lumine.workspace.paneForItem(next).activateItem(next);
      stale.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      view.activateSelectedEntry();
      assert.equal(activate.mock.callCount(), 0);
      await waitForFrames(() => entryNamed("Replacement"), {
        description: "the active editor's replacement outline",
      });
      entryNamed("Replacement")
        .querySelector(".name-inner")
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      assert.equal(activate.mock.callCount(), 1);
      assert.equal(activate.mock.calls[0].arguments[0], registry.symbols[1]);
    });

    it("retires the hidden outline's wait and ignores an old reply after reopening", async (t) => {
      editor.setCursorBufferPosition([1, 1]);
      const pending = Promise.withResolvers();
      const request = t.mock.method(registry, "getFileSymbolTree", () => pending.promise);
      const obsolete = view.populateForEditor(editor);
      await view.hide();
      await obsolete;
      const latest = makeSymbolRegistry().symbols;
      latest[0].name = "latest";
      registry.symbols = latest;
      request.mock.mockImplementation(async () => latest);
      view.show();
      await waitForFrames(() => currentName() === "latest", {
        description: "the new response to be rendered",
      });
      pending.resolve(makeSymbolRegistry().symbols);
      await flushMicrotasks();
      assert.equal(currentName(), "latest");
      assert.equal(view.symbols, latest);
    });

    it("never clears the old highlight or opens an old row while replacing the same document's tree", async (t) => {
      editor.setCursorBufferPosition([1, 1]);
      const stale = entryNamed("alpha").querySelector(".name-inner");
      const fresh = makeSymbolRegistry().symbols;
      fresh[1].children[0].name = "replacement";
      const activate = t.mock.method(view, "activateSymbol", () => {});
      const painting = view.setSymbols(fresh, editor);
      editor.setCursorBufferPosition([5, 1]);
      stale.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      assert.equal(activate.mock.callCount(), 0);
      assert.equal(currentName(), "alpha");
      await painting;
      assert.equal(currentName(), "replacement");
    });

    it("navigates, collapses and searches a large outline by symbol identity", async () => {
      const root = registry.symbols[1];
      const child = root.children[0];
      root.children = Array.from({ length: 5000 }, (_, i) => ({ ...child, name: "method" + i }));
      view.refs.scroller.style.cssText = "height:180px;flex:none;overflow:auto";
      view.refs.scroller.style.setProperty("--tree-view-indent-size", "17px");
      await view.setSymbols([root], editor);
      assert.ok(names().length < 80);
      assert.equal(getComputedStyle(entryNamed("method0")).marginLeft, "17px");
      view.moveToIndex(-1);
      assert.equal(selectedName(), "method4999");
      view.collapseSelectedEntry();
      assert.deepEqual(names(), ["Beta"]);
      assert.equal(selectedName(), "Beta");
      view.expandSelectedEntry();
      view.moveToIndex(-1);
      assert.equal(selectedName(), "method4999");
      view.searchQuery = "method4999";
      view.updateSearchResults();
      await require("@lumine-code/etch").getScheduler().getNextUpdatePromise();
      assert.ok(names().includes("method4999"));
    });

    it("renders the outline as a nested tree in the dock item", () => {
      assert.equal(view.element.querySelectorAll("li.outline-view-entry").length, 3);
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);

      // `Beta` has children, so it renders as a nested item with a sub-list.
      const nested = view.element.querySelector("li.list-nested-item");
      assert.equal(nested.querySelector(".name-inner").textContent, "Beta");
      assert.equal(nested.querySelectorAll("ul.outline-list li.outline-view-entry").length, 1);

      // Icons are derived from symbol tags through the shared icon registry.
      const alphaName = view.element.querySelector(".name-inner");
      const alphaIcon = alphaName.parentNode.querySelector(".outline-symbol-icon");
      assert.ok(alphaIcon.classList.contains("icon"));
      assert.ok(alphaIcon.classList.contains("icon-gear"));
    });

    it("keeps icon applications across updates to the same elements and targets", async (t) => {
      await view.update();
      const icon = entryNamed("alpha").querySelector(".outline-symbol-icon");
      const apply = t.mock.method(lumine.icons, "applyTo");

      await view.update();
      await view.update();

      assert.equal(entryNamed("alpha").querySelector(".outline-symbol-icon"), icon);
      assert.ok(icon.classList.contains("icon-gear"));
      assert.deepEqual(
        globalThis.callArgs(apply).filter(([, target]) => target.context === "outline-view"),
        [],
      );
    });

    it("replaces a reused icon's changed target and disposes removed and retired icons", async (t) => {
      await view.update();
      const alpha = entryNamed("alpha").querySelector(".outline-symbol-icon");
      const beta = entryNamed("Beta").querySelector(".outline-symbol-icon");
      const apply = t.mock.method(lumine.icons, "applyTo");

      registry.symbols[0].icon = "flame";
      await view.update();

      assert.equal(entryNamed("alpha").querySelector(".outline-symbol-icon"), alpha);
      assert.ok(alpha.classList.contains("icon-flame"));
      assert.ok(!alpha.classList.contains("icon-gear"));
      assert.deepEqual(
        globalThis.callArgs(apply).filter(([, target]) => target.context === "outline-view"),
        [[alpha, { name: "flame", context: "outline-view" }, { setData: false }]],
      );

      registry.symbols.pop();
      await view.update();
      assert.equal(entryNamed("Beta"), undefined);
      assert.ok(!beta.classList.contains("icon-puzzle"));

      await view.destroy();
      assert.ok(!alpha.classList.contains("icon-flame"));
    });

    it("uses and live-updates the shared kind icon registry", async () => {
      const beta = Array.from(view.element.querySelectorAll(".name-inner")).find(
        (element) => element.textContent === "Beta",
      );
      assert.ok(
        beta.parentNode.querySelector(".outline-symbol-icon").classList.contains("icon-puzzle"),
      );

      iconRegistration = lumine.icons.addProvider(
        {
          id: "outline-view-spec",
          handles: ["kind"],
          usesContext: true,
          iconFor(target) {
            return target.context === "outline-view" && target.kind === "class"
              ? Icon.classes(["icon-flame"])
              : null;
          },
        },
        { priority: 100 },
      );
      await waitForFrames(() => beta.parentNode.querySelector(".outline-symbol-icon.icon-flame"), {
        description: "the outline icon to repaint from the shared provider",
      });

      iconRegistration.dispose();
      iconRegistration = null;
      await waitForFrames(() => beta.parentNode.querySelector(".outline-symbol-icon.icon-puzzle"), {
        description: "the outline icon to return to the core kind mapping",
      });
    });

    it("routes an explicit symbol icon through the shared name registry", async () => {
      registry.symbols[0].icon = "flame";
      registry.invalidate({ editor, provider: null });
      await waitForFrames(
        () =>
          Array.from(view.element.querySelectorAll(".name-inner"))
            .find((element) => element.textContent === "alpha")
            ?.parentNode.querySelector(".outline-symbol-icon.icon-flame"),
        { description: "the explicit symbol icon to render" },
      );

      iconRegistration = lumine.icons.addProvider(
        {
          id: "outline-view-explicit-spec",
          handles: ["name"],
          usesContext: true,
          iconFor(target) {
            return target.context === "outline-view" && target.name === "flame"
              ? Icon.classes(["icon-star"])
              : null;
          },
        },
        { priority: 100 },
      );
      await waitForFrames(
        () =>
          Array.from(view.element.querySelectorAll(".name-inner"))
            .find((element) => element.textContent === "alpha")
            ?.parentNode.querySelector(".outline-symbol-icon.icon-star"),
        { description: "the explicit icon to repaint from the shared provider" },
      );
    });

    it("moves and focuses the editor when a symbol entry is clicked", async () => {
      view.focus();
      assert.equal(document.activeElement, view.refs.scroller);

      entryNamed("gamma")
        .querySelector(".name-inner")
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await waitForEditorFocus([4, 2]);

      assert.equal(editor.getCursorBufferPosition().isEqual([4, 2]), true);
      assert.equal(lumine.workspace.getActivePaneContainer(), lumine.workspace.getCenter());
    });

    it("tracks the current symbol and confirms it without creating keyboard selection", async () => {
      editor.setCursorBufferPosition([5, 3]);
      await waitForFrames(() => currentName() === "gamma", {
        description: "the symbol containing the cursor to become current",
      });
      assert.equal(selectedName(), undefined);

      lumine.commands.dispatch(view.element, "outline-view:activate-selected-entry");
      await waitForEditorFocus([4, 2]);
      assert.equal(editor.getCursorBufferPosition().isEqual([4, 2]), true);
      assert.equal(currentName(), "gamma");
      assert.equal(selectedName(), undefined);
    });

    it("tracks whole symbol bodies, picks nested ranges, and clears outside them", () => {
      for (const [position, current] of [
        [[1, 3], "alpha"],
        [[3, 1], "Beta"],
        [[4, 0], "Beta"],
        [[5, 3], "gamma"],
        [[7, 1], "Beta"],
        [[10, 0], undefined],
      ]) {
        editor.setCursorBufferPosition(position);
        assert.equal(currentName(), current);
        assert.equal(selectedName(), undefined);
      }
    });

    it("prefers the deepest range when nested symbols start at the same position", async () => {
      const gamma = registry.symbols[1].children[0];
      gamma.position = new Point(3, 0);
      gamma.range = new Range([3, 0], [6, 0]);
      gamma.children = [
        {
          name: "delta",
          position: new Point(3, 0),
          range: new Range([3, 0], [4, 0]),
          children: [],
        },
      ];
      registry.invalidate({ editor });
      await waitForFrames(() => names().includes("delta"), {
        description: "the symbols sharing a start position to render",
      });

      editor.setCursorBufferPosition([3, 0]);
      assert.equal(currentName(), "delta");
      editor.setCursorBufferPosition([5, 1]);
      assert.equal(currentName(), "gamma");
      editor.setCursorBufferPosition([7, 1]);
      assert.equal(currentName(), "Beta");
      assert.equal(selectedName(), undefined);
    });

    it("keeps the same-row fallback when no range contains the cursor", () => {
      editor.setCursorBufferPosition([2, 3]);
      assert.equal(currentName(), "alpha");
      editor.setCursorBufferPosition([10, 0]);
      assert.equal(currentName(), undefined);
    });

    it("follows a live column head without changing keyboard selection", () => {
      editor.setCursorBufferPosition([1, 1]);
      const session = editor.beginColumnSelection([1, 1]);
      session.update([5, 3]);
      assert.equal(currentName(), "gamma");
      assert.equal(editor.getCursorCount(), 1);
      assert.equal(selectedName(), undefined);
      session.cancel();
      assert.equal(currentName(), "alpha");
    });

    it("follows only the last cursor, including cursor additions and removals", () => {
      editor.setCursorBufferPosition([1, 1]);
      const first = editor.getLastCursor();
      assert.equal(currentName(), "alpha");
      const last = editor.addCursorAtBufferPosition([5, 3]);
      assert.equal(currentName(), "gamma");

      first.setBufferPosition([1, 2]);
      assert.equal(currentName(), "gamma");
      last.setBufferPosition([8, 1]);
      assert.equal(currentName(), "Beta");
      last.setBufferPosition([11, 0]);
      assert.equal(currentName(), undefined);
      last.destroy();

      assert.equal(editor.getLastCursor(), first);
      assert.equal(currentName(), "alpha");
      assert.equal(selectedName(), undefined);
    });

    describe("cursor hierarchy background", () => {
      function stackedNames() {
        return Array.from(view.element.querySelectorAll("li.outline-view-entry.stack")).map(
          (entry) => entry.querySelector(".name-inner").textContent,
        );
      }

      beforeEach(async () => {
        registry.symbols[1].children[0].children = [
          {
            name: "delta",
            position: new Point(5, 4),
            range: new Range([5, 4], [5, 8]),
            tag: "variable",
            children: [],
          },
        ];
        registry.symbols[1].children.push({
          name: "epsilon",
          position: new Point(7, 2),
          range: new Range([7, 2], [7, 6]),
          tag: "method",
          children: [],
        });
        registry.invalidate({ editor });
        await waitForFrames(() => names().includes("epsilon"), {
          description: "the nested symbols and their sibling to render",
        });
        editor.setCursorBufferPosition([5, 5]);
      });

      it("layers the current symbol and ancestors while keeping keyboard choice independent", () => {
        assert.equal(currentName(), "delta");
        assert.deepEqual(stackedNames(), ["Beta", "gamma", "delta"]);
        for (const name of ["Beta", "gamma", "delta"]) {
          assert.equal(
            getComputedStyle(entryNamed(name)).backgroundColor,
            "rgba(127, 127, 127, 0.1)",
          );
        }
        for (const name of ["alpha", "epsilon"]) {
          assert.equal(getComputedStyle(entryNamed(name)).backgroundColor, "rgba(0, 0, 0, 0)");
        }

        view.setSelectedSymbol(registry.symbols[1].children[1]);
        assert.equal(selectedName(), "epsilon");
        assert.equal(getComputedStyle(entryNamed("epsilon")).outlineStyle, "dotted");
        assert.deepEqual(stackedNames(), ["Beta", "gamma", "delta"]);

        const last = editor.addCursorAtBufferPosition([1, 1]);
        assert.equal(currentName(), "alpha");
        assert.deepEqual(stackedNames(), ["alpha"]);
        assert.equal(selectedName(), "epsilon");
        last.destroy();
        assert.deepEqual(stackedNames(), ["Beta", "gamma", "delta"]);
        editor.setCursorBufferPosition([11, 0]);
        assert.deepEqual(stackedNames(), []);
      });

      it("shades only the visible hierarchy when its branches collapse and expand", () => {
        view.setEntryCollapsed(entryNamed("gamma"), true);
        assert.equal(currentName(), "gamma");
        assert.deepEqual(stackedNames(), ["Beta", "gamma"]);
        view.setEntryCollapsed(entryNamed("Beta"), true);
        assert.equal(currentName(), "Beta");
        assert.deepEqual(stackedNames(), ["Beta"]);

        view.setEntryCollapsed(entryNamed("Beta"), false);
        assert.deepEqual(stackedNames(), ["Beta", "gamma"]);
        view.setEntryCollapsed(entryNamed("gamma"), false);
        assert.equal(currentName(), "delta");
        assert.deepEqual(stackedNames(), ["Beta", "gamma", "delta"]);
        assert.equal(editor.getCursorBufferPosition().isEqual([5, 5]), true);
      });

      it("rebuilds the hierarchy background after filtering and symbol replacement", async () => {
        view.refs.searchEditor.setText("delta");
        await waitForFrames(() => names().length === 1 && currentName() === "delta", {
          description: "the current symbol to become a flat search result",
        });
        assert.deepEqual(stackedNames(), ["delta"]);
        view.refs.searchEditor.setText("epsilon");
        await waitForFrames(() => names().length === 1 && names()[0] === "epsilon", {
          description: "search to hide the current symbol",
        });
        assert.deepEqual(stackedNames(), []);
        await view.clearSearch();
        assert.deepEqual(stackedNames(), ["Beta", "gamma", "delta"]);

        const previousSymbols = registry.symbols;
        registry.symbols = [
          {
            name: "ready",
            position: new Point(5, 0),
            range: new Range([5, 0], [6, 0]),
            tag: "function",
            children: [],
          },
        ];
        registry.invalidate({ editor });
        await waitForFrames(() => currentName() === "ready", {
          description: "the replacement tree to track the current cursor",
        });
        assert.deepEqual(stackedNames(), ["ready"]);
        registry.symbols = previousSymbols;
        registry.invalidate({ editor });
        await waitForFrames(() => currentName() === "delta", {
          description: "the restored tree to rebuild the current hierarchy",
        });
        assert.deepEqual(stackedNames(), ["Beta", "gamma", "delta"]);
      });
    });

    describe("panel keyboard navigation", () => {
      beforeEach(() => {
        lumine.keymaps.loadBundledKeymaps();
        editor.setCursorBufferPosition([0, 0]);
        view.focus();
      });

      it("reports a clicked symbol once without re-reading selection after activity", async (t) => {
        const target = entryNamed("Beta");
        const symbol = view.symbolForElement(target);
        const scroller = view.refs.scroller;
        const position = [scroller.scrollTop, scroller.scrollLeft];
        const activate = t.mock.method(view, "activateSymbol");
        const open = t.mock.method(lumine.workspace, "open", globalThis.mockResult.resolve(editor));
        const move = t.mock.method(editor, "setCursorBufferPosition", () => {});
        const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {
          view.setSelectedSymbol(registry.symbols[0], { scroll: false });
        });
        target.querySelector(".name").dispatchEvent(new MouseEvent("click", { bubbles: true }));
        assert.deepEqual(globalThis.callArgs(activate), [
          [symbol, { addCursor: false, clearSearch: false }],
        ]);
        await activate.mock.calls.at(-1).result;
        assert.deepEqual(globalThis.callArgs(reveal), [[scroller]]);
        assert.equal(open.mock.calls.at(-1).arguments[0], editor);
        assert.deepEqual(globalThis.callArgs(move), [[symbol.position, { autoscroll: false }]]);
        assert.deepEqual([scroller.scrollTop, scroller.scrollLeft], position);
      });

      it("reports each clicked disclosure once while programmatic tree changes stay quiet", (t) => {
        const target = entryNamed("Beta");
        const scroller = view.refs.scroller;
        const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
        view.setEntryCollapsed(target, true);
        view.setEntryCollapsed(target, false);
        assert.equal(reveal.mock.callCount(), 0);
        t.mock.method(view, "isClickOnCaret", () => true);
        for (const collapsed of [true, false]) {
          reveal.mock.resetCalls();
          target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          assert.equal(target.classList.contains("collapsed"), collapsed);
          assert.deepEqual(globalThis.callArgs(reveal), [[scroller]]);
        }
      });

      it("reveals a selected cursor symbol once when expanding its collapsed ancestor", async (t) => {
        const target = entryNamed("Beta");
        editor.setCursorBufferPosition([4, 2]);
        view.setEntryCollapsed(target, true);
        const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
        await view.revealInOutlineView(editor);
        assert.equal(target.classList.contains("collapsed"), false);
        assert.deepEqual(globalThis.callArgs(reveal), [[view.refs.scroller]]);
      });

      it("ignores foreign rows and native controls without reporting navigation", (t) => {
        const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
        const move = t.mock.method(view, "activateSymbol", () => {});
        const foreign = document.createElement("li");
        foreign.className = "outline-view-entry";
        view.element.appendChild(foreign);
        foreign.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        view.refs.searchEditor.element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        entryNamed("Beta").dispatchEvent(new MouseEvent("click", { bubbles: true, button: 2 }));
        assert.equal(reveal.mock.callCount(), 0);
        assert.equal(move.mock.callCount(), 0);
        foreign.remove();
      });

      for (const command of [
        "outline-view:activate-selected-entry",
        "outline-view:activate-selected-entry-clear-search",
        "outline-view:activate-selected-entry-add-cursor",
      ]) {
        it(`reveals its own scrollbar exactly once for ${command} without list scrolling`, async (t) => {
          view.setSelectedSymbol(registry.symbols[0]);
          const scroller = view.refs.scroller;
          const position = [scroller.scrollTop, scroller.scrollLeft];
          const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});

          await lumine.commands.dispatch(scroller, command);

          assert.deepEqual(globalThis.callArgs(reveal), [[scroller]]);
          assert.deepEqual([scroller.scrollTop, scroller.scrollLeft], position);
        });
      }

      it("does not reveal for confirmation without a symbol or for search editing", async (t) => {
        registry.symbols = [];
        registry.invalidate({ editor });
        await view.populateForEditor(editor);
        assert.equal(view.getActionEntry(), null);
        const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});

        await lumine.commands.dispatch(view.refs.scroller, "outline-view:activate-selected-entry");
        await lumine.commands.dispatch(view.refs.scroller, "outline-view:focus-search");
        view.refs.searchEditor.setText("missing");
        await view.update();

        assert.equal(reveal.mock.callCount(), 0);
      });

      it("wraps through visible symbols while keeping focus in the list", () => {
        const initialPosition = editor.getCursorBufferPosition();
        view.focus();
        assert.equal(selectedName(), undefined);
        assert.equal(currentName(), "alpha");
        assert.equal(document.activeElement, view.refs.scroller);

        pressKey("ArrowUp");
        assert.equal(selectedName(), "gamma");
        pressKey("ArrowDown");
        assert.equal(selectedName(), "alpha");
        pressKey("ArrowDown");
        assert.equal(selectedName(), "Beta");
        pressKey("ArrowLeft");
        assert.equal(entryNamed("Beta").classList.contains("collapsed"), true);
        pressKey("ArrowDown");
        assert.equal(selectedName(), "alpha");
        pressKey("ArrowUp");
        assert.equal(selectedName(), "Beta");

        assert.deepEqual(editor.getCursorBufferPosition(), initialPosition);
        assert.equal(document.activeElement, view.refs.scroller);
        assert.equal(currentName(), "alpha");
      });

      it("collapses with Left, expands with Right, and collapses a leaf's parent", () => {
        pressKey("ArrowDown");
        pressKey("ArrowLeft");
        assert.equal(entryNamed("Beta").classList.contains("collapsed"), true);
        pressKey("ArrowLeft");
        assert.equal(entryNamed("Beta").classList.contains("collapsed"), true);
        pressKey("ArrowRight");
        assert.equal(entryNamed("Beta").classList.contains("collapsed"), false);
        pressKey("ArrowRight");
        assert.equal(selectedName(), "Beta");
        pressKey("ArrowDown");
        assert.equal(selectedName(), "gamma");
        pressKey("ArrowLeft");
        assert.equal(selectedName(), "Beta");
        assert.equal(entryNamed("Beta").classList.contains("collapsed"), true);
        assert.equal(document.activeElement, view.refs.scroller);
      });

      it("selects and collapses the parent of an already collapsed branch", async () => {
        registry.symbols[1].children[0].children = [
          {
            name: "delta",
            position: new Point(5, 4),
            range: new Range([5, 4], [5, 8]),
            tag: "variable",
            children: [],
          },
        ];
        registry.invalidate({ editor });
        await waitForFrames(() => names().includes("delta"), {
          description: "the nested branch to render",
        });
        view.setSelectedSymbol(registry.symbols[1].children[0]);
        view.focus();

        pressKey("ArrowLeft");
        assert.equal(selectedName(), "gamma");
        assert.equal(entryNamed("gamma").classList.contains("collapsed"), true);
        pressKey("ArrowLeft");
        assert.equal(selectedName(), "Beta");
        assert.equal(entryNamed("Beta").classList.contains("collapsed"), true);
      });

      it("confirms with Enter and focuses the editor", async () => {
        pressKey("ArrowDown");
        pressKey("ArrowDown");
        pressKey("Enter");

        await waitForEditorFocus([4, 2]);
        assert.equal(editor.getCursorBufferPosition().isEqual([4, 2]), true);
      });

      it("previews keyboard selections without taking focus from the list", async () => {
        lumine.config.set("outline-view.visitEntriesOnKeyboardMovement", true);
        view.focusSearch();
        view.setSelectedSymbol(null);
        editor.setCursorBufferPosition([11, 0]);
        view.focus();
        assert.equal(selectedName(), undefined);
        assert.equal(currentName(), undefined);
        assert.equal(editor.getCursorBufferPosition().isEqual([11, 0]), true);

        pressKey("ArrowDown");
        assert.equal(selectedName(), "alpha");
        assert.equal(currentName(), "alpha");
        pressKey("ArrowDown");
        await waitForFrames(() => editor.getCursorBufferPosition().isEqual([3, 0]), {
          description: "the keyboard selection to preview its symbol",
        });

        assert.equal(selectedName(), "Beta");
        assert.equal(currentName(), "Beta");
        assert.equal(document.activeElement, view.refs.scroller);
      });

      it("uses Tab to switch focus and Escape to clear search from either surface", async () => {
        pressKey("Tab");
        assert.equal(view.refs.searchEditor.element.contains(document.activeElement), true);
        view.refs.searchEditor.setText("gm");
        await waitForFrames(() => names().length === 1, {
          description: "the search to filter symbols",
        });
        pressKey("Escape");
        await waitForFrames(() => names().length === 3, {
          description: "Escape in search to restore the full outline",
        });
        assert.equal(view.refs.searchEditor.getText(), "");
        assert.equal(view.refs.searchEditor.element.contains(document.activeElement), true);

        view.refs.searchEditor.setText("gm");
        await waitForFrames(() => names().length === 1, {
          description: "the search to filter symbols again",
        });
        pressKey("Tab");
        assert.equal(document.activeElement, view.refs.scroller);
        pressKey("Escape");
        await waitForFrames(() => names().length === 3, {
          description: "Escape in the list to restore the full outline",
        });
        assert.equal(view.refs.searchEditor.getText(), "");
        assert.equal(document.activeElement, view.refs.scroller);
      });

      it("keeps Left, Right, Home, and End local to the focused search editor", async () => {
        view.setSelectedSymbol(registry.symbols[1]);
        view.focusSearch();
        const searchEditor = view.refs.searchEditor;
        searchEditor.setText("a");
        await waitForFrames(() => view.searchResults?.length === 3 && names().length === 3, {
          description: "the query to render symbols before editing it",
        });
        view.setSelectedSymbol(registry.symbols[1]);
        searchEditor.setCursorBufferPosition([0, 1]);

        pressKey("ArrowLeft");
        assert.equal(searchEditor.getCursorBufferPosition().isEqual([0, 0]), true);
        pressKey("ArrowRight");
        assert.equal(searchEditor.getCursorBufferPosition().isEqual([0, 1]), true);
        pressKey("Home");
        assert.equal(searchEditor.getCursorBufferPosition().isEqual([0, 0]), true);
        pressKey("End");
        assert.equal(searchEditor.getCursorBufferPosition().isEqual([0, 1]), true);

        assert.equal(selectedName(), "Beta");
        assert.equal(entryNamed("Beta").classList.contains("collapsed"), false);
        assert.equal(searchEditor.element.contains(document.activeElement), true);
      });

      it("starts from the current filtered entry and gives the list focus on movement", async () => {
        view.focusSearch();
        view.refs.searchEditor.setText("a");
        await waitForFrames(() => view.searchResults?.length === 3 && names().length === 3, {
          description: "the query to render its symbol choices",
        });
        const choices = names();
        const currentIndex = choices.indexOf("alpha");

        pressKey("ArrowDown");
        assert.equal(selectedName(), choices[(currentIndex + 1) % choices.length]);
        pressKey("ArrowDown");
        assert.equal(selectedName(), choices[(currentIndex + 2) % choices.length]);
        pressKey("ArrowUp");
        assert.equal(selectedName(), choices[(currentIndex + 1) % choices.length]);
        pressKey("ArrowUp");
        assert.equal(selectedName(), "alpha");

        assert.equal(editor.getCursorBufferPosition().isEqual([0, 0]), true);
        assert.equal(document.activeElement, view.refs.scroller);
      });

      it("keeps keyboard selection independent of current cursor tracking", () => {
        pressKey("ArrowDown");
        assert.equal(selectedName(), "Beta");
        assert.equal(currentName(), "alpha");

        editor.setCursorBufferPosition([5, 3]);
        assert.equal(currentName(), "gamma");
        assert.equal(selectedName(), "Beta");
        pressKey("ArrowUp");
        assert.equal(selectedName(), "alpha");
        assert.equal(currentName(), "gamma");
        assert.equal(view.element.querySelectorAll("li.selected").length, 1);
        assert.equal(view.element.querySelectorAll("li.current").length, 1);
      });

      it("shows current text in bold and keyboard choice with a dotted row outline", () => {
        editor.setCursorBufferPosition([8, 1]);
        view.setSelectedSymbol(registry.symbols[1].children[0]);
        const betaName = entryNamed("Beta").querySelector(".name-inner");
        const gamma = entryNamed("gamma");
        const gammaName = gamma.querySelector(".name-inner");

        assert.ok(Number(getComputedStyle(betaName).fontWeight) >= 600);
        assert.equal(Number(getComputedStyle(gammaName).fontWeight), 400);
        assert.equal(getComputedStyle(gamma).outlineStyle, "dotted");
        assert.equal(getComputedStyle(gamma, "::before").display, "none");

        editor.setCursorBufferPosition([5, 3]);
        assert.equal(Number(getComputedStyle(betaName).fontWeight), 400);
        assert.ok(Number(getComputedStyle(gammaName).fontWeight) >= 600);
        assert.equal(getComputedStyle(gamma).outlineStyle, "dotted");
      });

      it("keeps selected leaf and branch text normal under the real One UI theme", () => {
        const themePackage = lumine.packages.loadPackage("one-theme");
        const themePath = path.join(themePackage.path, "styles", "ui", "main.css");
        const snapshot = lumine.styles.getSnapshot();
        const originalStyle = view.element.getAttribute("style");
        let themeStyle;
        try {
          // Match ThemePackage's priority so the theme loads after package styles.
          themeStyle = lumine.styles.addStyleSheet(fs.readFileSync(themePath, "utf8"), {
            priority: 1,
          });
          view.element.style.setProperty("--text-color", "#112233");
          view.element.style.setProperty("--text-color-highlight", "#abcdef");
          editor.setCursorBufferPosition([8, 1]);

          for (const symbol of [registry.symbols[1].children[0], registry.symbols[1]]) {
            view.setSelectedSymbol(symbol);
            const entry = entryNamed(symbol.name);
            const row = entry.matches(".list-nested-item")
              ? entry.querySelector(":scope > .outline-view-option")
              : entry;

            assert.equal(
              getComputedStyle(row.querySelector(".name-inner")).color,
              "rgb(17, 34, 51)",
            );
            assert.equal(getComputedStyle(row).outlineStyle, "dotted");
            assert.equal(getComputedStyle(row).outlineColor, "rgb(171, 205, 239)");
            assert.equal(getComputedStyle(entry, "::before").display, "none");
            assert.ok(
              Number(
                getComputedStyle(entryNamed("Beta").querySelector(".name-inner")).fontWeight,
              ) >= 600,
            );
            assert.equal(
              Number(getComputedStyle(entryNamed("gamma").querySelector(".name-inner")).fontWeight),
              400,
            );
          }
        } finally {
          themeStyle?.dispose();
          lumine.styles.restoreSnapshot(snapshot);
          if (originalStyle === null) view.element.removeAttribute("style");
          else view.element.setAttribute("style", originalStyle);
        }
      });

      it("preserves selection through Tab and clears it after leaving the panel", async () => {
        pressKey("ArrowDown");
        pressKey("Tab");
        const started = performance.now();
        await waitForFrames(() => performance.now() - started > 100, {
          description: "an internal focus change to outlast the selection reset delay",
        });
        assert.equal(selectedName(), "Beta");
        assert.equal(view.refs.searchEditor.element.contains(document.activeElement), true);
        pressKey("Tab");
        assert.equal(selectedName(), "Beta");
        assert.equal(document.activeElement, view.refs.scroller);

        lumine.views.getView(editor).focus();
        await waitForFrames(() => selectedName() === undefined, {
          description: "keyboard selection to clear after the outline loses focus",
        });
        assert.equal(currentName(), "alpha");
        editor.setCursorBufferPosition([5, 3]);
        view.focus();
        assert.equal(selectedName(), undefined);
        pressKey("ArrowDown");
        assert.equal(selectedName(), "alpha");
        assert.equal(currentName(), "gamma");
      });

      it("maps a current child to its collapsed parent and restores it when expanded", () => {
        editor.setCursorBufferPosition([5, 3]);
        assert.equal(currentName(), "gamma");
        view.setSelectedSymbol(registry.symbols[1]);
        view.focusSearch();
        lumine.commands.dispatch(
          view.refs.searchEditor.element,
          "outline-view:collapse-selected-entry",
        );

        assert.equal(document.activeElement, view.refs.scroller);
        assert.equal(selectedName(), "Beta");
        assert.equal(currentName(), "Beta");
        assert.equal(view.currentSymbol, registry.symbols[1].children[0]);
        pressKey("ArrowRight");
        assert.equal(currentName(), "gamma");
        assert.equal(selectedName(), "Beta");
        assert.equal(editor.getCursorBufferPosition().isEqual([5, 3]), true);
      });

      it("preserves visible selection across config, search, and registry refreshes", async () => {
        pressKey("ArrowDown");
        editor.setCursorBufferPosition([5, 3]);
        lumine.config.set("outline-view.nameOverflowStrategy", "ellipsis");
        await waitForFrames(() => view.element.classList.contains("with-ellipsis-strategy"), {
          description: "the changed configuration to redraw the outline",
        });
        assert.equal(selectedName(), "Beta");
        assert.equal(currentName(), "gamma");

        view.refs.searchEditor.setText("a");
        await waitForFrames(() => view.searchResults?.length === 3, {
          description: "all symbols to survive the query",
        });
        assert.equal(selectedName(), "Beta");
        assert.equal(currentName(), "gamma");
        registry.symbols = makeSymbolRegistry().symbols;
        registry.invalidate({ editor });
        await view.populateForEditor(editor);
        assert.equal(selectedName(), "Beta");
        assert.equal(currentName(), "gamma");

        view.refs.searchEditor.setText("gm");
        await waitForFrames(() => names().length === 1, {
          description: "the query to hide the previous keyboard selection",
        });
        assert.equal(selectedName(), undefined);
        assert.equal(currentName(), "gamma");
        await view.clearSearch();
        assert.equal(selectedName(), undefined);
        assert.equal(currentName(), "gamma");
      });

      it("creates no keyboard selection from focus, search, or refreshed symbols", async () => {
        assert.equal(selectedName(), undefined);
        view.focus();
        assert.equal(selectedName(), undefined);
        view.refs.searchEditor.setText("gm");
        await waitForFrames(() => names().length === 1, {
          description: "the query to show a single result without selecting it",
        });
        assert.equal(selectedName(), undefined);
        assert.equal(currentName(), undefined);
        await view.clearSearch();
        registry.invalidate({ editor });
        await view.populateForEditor(editor);
        assert.equal(selectedName(), undefined);
        assert.equal(currentName(), "alpha");

        editor.setCursorBufferPosition([11, 0]);
        pressKey("Enter");
        await waitForEditorFocus([0, 0]);
        assert.equal(selectedName(), undefined);
      });

      it("keeps the newer editor active when Alt navigation finishes clearing search", async (t) => {
        view.setSelectedSymbol(registry.symbols[1].children[0]);
        const clearing = Promise.withResolvers();
        const clearSearch = t.mock.method(
          view,
          "clearSearch",
          globalThis.mockResult.value(clearing.promise),
        );
        const position = editor.getCursorBufferPosition();
        const navigation = lumine.commands.dispatch(
          view.refs.scroller,
          "outline-view:activate-selected-entry-clear-search",
        );
        let nextEditor;
        try {
          if (clearSearch.mock.callCount() !== 1)
            throw new Error("Alt navigation did not enter the delayed search clear.");
          nextEditor = await lumine.workspace.open();
          assert.equal(view.activeEditor, nextEditor);
          const open = t.mock.method(lumine.workspace, "open");

          clearing.resolve();
          await navigation;

          assert.equal(open.mock.callCount(), 0);
          assert.equal(lumine.workspace.getCenter().getActivePaneItem(), nextEditor);
          assert.equal(editor.getCursorBufferPosition().isEqual(position), true);
          assert.equal(nextEditor.getCursorBufferPosition().isEqual([0, 0]), true);
        } finally {
          clearing.resolve();
          await Promise.allSettled([navigation]);
          nextEditor?.destroy();
        }
      });

      for (const route of ["keyboard", "click"]) {
        it(`preserves search when opening a symbol by ${route}`, async () => {
          view.refs.searchEditor.setText("gm");
          await waitForFrames(() => names().length === 1, {
            description: "the symbol to become the only search result",
          });
          if (route === "keyboard") {
            view.focusSearch();
            pressKey("Enter");
          } else {
            view.focus();
            entryNamed("gamma")
              .querySelector(".name-inner")
              .dispatchEvent(new MouseEvent("click", { bubbles: true }));
          }

          await waitForEditorFocus([4, 2]);
          assert.equal(view.refs.searchEditor.getText(), "gm");
          assert.deepEqual(names(), ["gamma"]);
        });

        it(`clears search and focuses the editor with Alt ${route}`, async () => {
          view.refs.searchEditor.setText("gm");
          await waitForFrames(() => names().length === 1, {
            description: "the symbol to become the only search result",
          });
          if (route === "keyboard") {
            view.focusSearch();
            pressKey("Enter", document.activeElement, { altKey: true });
          } else {
            view.focus();
            entryNamed("gamma")
              .querySelector(".name-inner")
              .dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
          }

          await waitForEditorFocus([4, 2]);
          await waitForFrames(() => names().length === 3, {
            description: "Alt navigation to restore the full outline",
          });
          assert.equal(view.refs.searchEditor.getText(), "");
        });

        it(`adds a cursor and retains panel focus with the primary modifier and ${route}`, async () => {
          view.refs.searchEditor.setText("gm");
          await waitForFrames(() => names().length === 1, {
            description: "the symbol to become the only search result",
          });
          view.setSelectedSymbol(registry.symbols[1].children[0]);
          if (route === "keyboard") {
            view.focusSearch();
            pressKey("Enter", document.activeElement, {
              ctrlKey: process.platform !== "darwin",
              metaKey: process.platform === "darwin",
            });
          } else {
            view.focus();
            entryNamed("gamma")
              .querySelector(".name-inner")
              .dispatchEvent(
                new MouseEvent("click", {
                  bubbles: true,
                  ctrlKey: process.platform !== "darwin",
                  metaKey: process.platform === "darwin",
                }),
              );
          }

          assert.deepEqual(
            editor.getCursorBufferPositions().map((point) => point.toArray()),
            [
              [0, 0],
              [4, 2],
            ],
          );
          assert.equal(view.refs.searchEditor.getText(), "gm");
          assert.equal(document.activeElement, view.refs.scroller);
          assert.equal(currentName(), "gamma");
          assert.equal(selectedName(), "gamma");
        });
      }

      for (const platform of ["win32", "linux", "darwin"]) {
        it(`uses the platform's primary click modifier on ${platform}`, (t) => {
          const activate = t.mock.method(view, "activateSymbol", () => {});
          const target = entryNamed("gamma").querySelector(".name-inner");
          const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
          Object.defineProperty(process, "platform", { ...descriptor, value: platform });
          try {
            target.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
            if (platform === "darwin") assert.equal(activate.mock.callCount(), 0);
            else assert.equal(activate.mock.calls.at(-1).arguments[1].addCursor, true);
            activate.mock.resetCalls();
            target.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
            assert.equal(activate.mock.calls.at(-1).arguments[1].addCursor, platform === "darwin");
          } finally {
            Object.defineProperty(process, "platform", descriptor);
          }
        });
      }
    });

    it("refreshes when the registry invalidates the active editor", async () => {
      registry.symbols = [
        {
          name: "ready",
          position: new Point(1, 0),
          range: new Range([1, 0], [2, 0]),
          tag: "function",
          children: [],
        },
      ];

      registry.invalidate({ editor, provider: null });

      await waitForFrames(() => names().length === 1 && names()[0] === "ready", {
        description: "the invalidated registry result to render",
      });
      assert.equal(selectedName(), undefined);
      assert.equal(currentName(), undefined);
    });

    it("follows the workspace center while the outline dock has focus", async () => {
      view.toggleFocus();
      const center = lumine.workspace.getCenter();
      assert.notEqual(lumine.workspace.getActivePaneContainer(), center);

      const nextEditor = lumine.workspace.buildTextEditor();
      center.getActivePane().addItem(nextEditor);
      center.getActivePane().activateItem(nextEditor);

      assert.notEqual(lumine.workspace.getActivePaneContainer(), center);
      assert.equal(view.activeEditor, nextEditor);

      const plainItem = {
        element: document.createElement("div"),
        getTitle: () => "Plain",
      };
      center.getActivePane().addItem(plainItem);
      center.getActivePane().activateItem(plainItem);

      assert.equal(view.activeEditor, null);
      await waitForFrames(() => names().length === 0, {
        description: "the outline to clear for a non-editor center item",
      });
    });

    it("resolves the active symbol once when multiple cursors move", (t) => {
      editor.setSelectedBufferRanges([
        [
          [0, 1],
          [0, 1],
        ],
        [
          [4, 3],
          [4, 3],
        ],
        [
          [8, 1],
          [8, 1],
        ],
      ]);
      const getActiveSymbol = t.mock.method(view, "getActiveSymbolForEditor");

      editor.selectRight();

      assert.equal(getActiveSymbol.mock.callCount(), 1);
    });

    it("hides ignored symbol kinds and their descendants", async () => {
      lumine.config.set("outline-view.ignoredSymbolTypes", ["class"]);
      await waitForFrames(() => names().length === 1, {
        description: "ignored symbols to disappear from the outline",
      });
      assert.deepEqual(names(), ["alpha"]);
    });

    it("filters symbols from the search panel and clears the query", async () => {
      assert.equal(view.refs.searchEditor.getPlaceholderText(), "Search...");

      view.refs.searchEditor.setText("gm");
      await waitForFrames(() => names().length === 1, {
        description: "the outline search results to render",
      });
      assert.deepEqual(names(), ["gamma"]);
      assert.equal(view.element.querySelectorAll(".character-match").length, 2);

      lumine.commands.dispatch(view.refs.searchEditor.element, "outline-view:clear-search");
      await waitForFrames(() => names().length === 3, {
        description: "the full outline to return after clearing the search",
      });
      assert.equal(view.refs.searchEditor.getText(), "");
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);
    });
  });
  describe("asynchronous symbol generations", () => {
    let registry;
    beforeEach(async () => {
      registry = makeSymbolRegistry();
      providerDisposable = mainModule.consumeSymbolRegistry(registry);
      await openEditorAndView();
    });

    function startRefreshClock(t) {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      return (ms) => t.mock.timers.tick(ms);
    }

    afterEach((t) => t.mock.timers.reset());

    it("clears current unavailable results and selection while preserving empty results", async () => {
      editor.setCursorBufferPosition([4, 3]);
      assert.equal(currentName(), "gamma");
      view.setSelectedSymbol(registry.symbols[1]);
      assert.notEqual(view.getSelectedSymbol(), null);
      registry.symbols = null;
      registry.invalidate();
      await waitForFrames(() => names().length === 0, {
        description: "unavailable results to clear the old outline",
      });
      assert.equal(view.getSelectedSymbol(), null);
      assert.equal(currentName(), undefined);
      assert.equal(view.currentSymbol, null);
      assert.equal(
        view.element.querySelector("background-tips").textContent,
        "Symbol information is unavailable.",
      );
      assert.equal(view.editorSymbolsList.has(editor), false);
      registry.symbols = [];
      registry.invalidate();
      await waitForFrames(
        () => view.element.querySelector("background-tips").textContent === "No symbols",
        {
          description: "a valid empty result to show No symbols",
        },
      );
    });

    it("ignores a superseded null response after a newer tree arrives", async () => {
      const pending = [];
      registry.getFileSymbolTree = () => new Promise((resolve) => pending.push(resolve));
      const previous = view.populateForEditor(editor);
      const current = view.populateForEditor(editor);
      await previous;
      pending[1](registry.symbols);
      await current;
      pending[0](null);
      await flushMicrotasks();
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);
      assert.equal(view.symbols, registry.symbols);
    });

    it("replaces a fast refresh without clearing the tree or cursor and keyboard highlights", async (t) => {
      editor.setCursorBufferPosition([4, 3]);
      view.focus();
      view.setSelectedSymbol(registry.symbols[1]);
      const previousList = view.refs.list;
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      const tick = startRefreshClock(t);
      registry.invalidate({ editor });
      tick(199);
      await view.update();
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);
      assert.equal(selectedName(), "Beta");
      assert.equal(currentName(), "gamma");
      assert.equal(view.refs.list, previousList);
      assert.equal(view.element.querySelector("background-tips"), null);

      registry.symbols = makeSymbolRegistry().symbols;
      registry.symbols[0].name = "updated";
      complete(registry.symbols);
      await waitForFrames(() => names()[0] === "updated", {
        description: "the refreshed tree to replace the retained outline",
      });
      assert.equal(selectedName(), "Beta");
      assert.equal(currentName(), "gamma");
      assert.equal(view.element.querySelector("background-tips"), null);
      tick(1000);
      await view.update();
      assert.deepEqual(names(), ["updated", "Beta", "gamma"]);
    });

    it("clears symbols after the refresh grace period and restores keyboard selection on completion", async (t) => {
      view.focus();
      view.setSelectedSymbol(registry.symbols[1]);
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      const tick = startRefreshClock(t);
      registry.invalidate({ editor });
      assert.equal(view.symbols, registry.symbols);
      assert.equal(selectedName(), "Beta");
      tick(200);
      assert.equal(view.symbols, null);
      assert.equal(view.getSelectedSymbol(), null);
      assert.equal(view.currentSymbol, null);
      await waitForFrames(() => names().length === 0, {
        description: "obsolete outline entries to clear before the source replies",
      });
      const loader = view.element.querySelector(".dock-loading");
      assert.ok(loader.hasAttribute("data-loading-ready"));
      assert.equal(getComputedStyle(loader).animationDelay, "0s");
      registry.symbols = makeSymbolRegistry().symbols;
      complete(registry.symbols);
      await waitForFrames(() => selectedName() === "Beta", {
        description: "the refreshed symbols to restore the previous keyboard selection",
      });
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);
    });

    it("restarts the grace period without accepting earlier timers or responses", async (t) => {
      const pending = [];
      registry.getFileSymbolTree = () => new Promise((resolve) => pending.push(resolve));
      const tick = startRefreshClock(t);
      registry.invalidate({ editor });
      tick(150);
      registry.invalidate({ editor });
      tick(100);
      await view.update();
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);
      pending[1](makeSymbolRegistry().symbols);
      await flushMicrotasks();
      await view.update();
      pending[0](null);
      await flushMicrotasks();
      tick(1000);
      await view.update();
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);
      assert.equal(view.element.querySelector("background-tips"), null);
    });

    it("keeps refresh timers and responses from clearing a newly active editor", async (t) => {
      const nextEditor = await lumine.workspace.open(undefined, { activateItem: false });
      let complete;
      const nextSymbols = makeSymbolRegistry().symbols;
      nextSymbols[0].name = "next";
      registry.getFileSymbolTree = (target) =>
        target === editor
          ? new Promise((resolve) => (complete = resolve))
          : Promise.resolve(nextSymbols);
      const tick = startRefreshClock(t);
      registry.invalidate({ editor });
      lumine.workspace.paneForItem(nextEditor).activateItem(nextEditor);
      await waitForFrames(() => names()[0] === "next", {
        description: "the newly active editor's outline to render",
      });
      tick(200);
      complete(null);
      await flushMicrotasks();
      await view.update();
      assert.equal(view.activeEditor, nextEditor);
      assert.deepEqual(names(), ["next", "Beta", "gamma"]);
    });

    it("cancels a pending refresh when the symbol registry is replaced", async (t) => {
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      const tick = startRefreshClock(t);
      registry.invalidate({ editor });
      const replacement = makeSymbolRegistry();
      replacement.symbols[0].name = "replacement";
      view.setRegistry(replacement);
      await waitForFrames(() => names()[0] === "replacement", {
        description: "the replacement registry's tree to render",
      });
      tick(200);
      complete(null);
      await flushMicrotasks();
      await view.update();
      assert.deepEqual(names(), ["replacement", "Beta", "gamma"]);
    });

    it("cancels a pending refresh when its view is destroyed", async (t) => {
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      const tick = startRefreshClock(t);
      registry.invalidate({ editor });
      await lumine.workspace.paneForItem(view).destroyItem(view);
      const setSymbols = t.mock.method(view, "setSymbols");
      tick(200);
      complete(null);
      await flushMicrotasks();
      assert.equal(setSymbols.mock.callCount(), 0);
    });

    it("does not restore keyboard selection into another symbol source", async () => {
      registry.symbols[1].providerId = "first-source";
      view.setSelectedSymbol(registry.symbols[1]);
      registry.symbols = makeSymbolRegistry().symbols;
      registry.symbols[1].providerId = "second-source";
      registry.invalidate({ editor });
      await view.populateForEditor(editor);
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);
      assert.equal(view.getSelectedSymbol(), null);
      assert.equal(selectedName(), undefined);
    });

    it("discards ranges returned after the buffer changed during a request", async (t) => {
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      const tick = startRefreshClock(t);
      const pending = view.populateForEditor(editor);
      editor.insertText("\n");
      complete(registry.symbols);
      await pending;
      tick(199);
      await view.update();
      assert.deepEqual(names(), ["alpha", "Beta", "gamma"]);
      assert.equal(view.symbols, registry.symbols);
      assert.equal(view.editorSymbolsList.has(editor), false);
      tick(1);
      await view.update();
      assert.deepEqual(names(), []);
      assert.equal(view.symbols, null);
    });

    it("accepts fresh symbols when folding changes only the editor display", async () => {
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      const pending = view.populateForEditor(editor);
      editor.foldBufferRange([
        [0, 0],
        [1, 0],
      ]);
      assert.equal(editor.isFoldedAtBufferRow(0), true);
      const symbols = makeSymbolRegistry().symbols;
      symbols[0].name = "updated";
      complete(symbols);
      await pending;
      assert.deepEqual(names(), ["updated", "Beta", "gamma"]);
    });
  });
});
