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
  let useMockClock = false;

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
    if (!useMockClock) jasmine.useRealClock();
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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
    expect(view.getDefaultLocation()).toBe("left");
    expect(view.getAllowedLocations()).toEqual(["left", "right"]);

    lumine.config.set("outline-view.showOnRightSide", true);
    expect(view.getDefaultLocation()).toBe("right");
    expect(view.getAllowedLocations()).toEqual(["right", "left"]);
  });

  it("retains original Unicode offsets and text while reusing prepared search candidates", () => {
    view = mainModule.getOutlineView();
    const symbol = { name: "Straße🙂", children: [] };
    view.symbols = [symbol];
    const prepare = spyOn(lumine.tools.fuzzyMatcher, "setCandidates").and.callThrough();
    const first = view.filterSymbols("strasse🙂");
    const matcher = view.searchMatcherCache.matcher;
    expect(first.length).toBe(1);
    expect(first[0].matches).toEqual([0, 1, 2, 3, 4, 4, 5, 6, 7]);
    const pieces = view.highlightMatches(symbol.name, first[0].matches);
    expect(pieces.length).toBe(1);
    expect(pieces[0].children.map((child) => child.text).join("")).toBe(symbol.name);
    view.filterSymbols("str");
    expect(prepare.calls.count()).toBe(1);
    symbol.name = "renamed";
    expect(view.filterSymbols("str")).toEqual([]);
    expect(prepare.calls.count()).toBe(1);
    expect(view.searchMatcherCache.matcher).toBe(matcher);
  });

  it("reuses outline membership and skips unrelated rows until tracked coordinates change", () => {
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
      const membership = spyOn(outline, "shouldIgnoreSymbol").and.callThrough();
      const contains = spyOn(Range.prototype, "containsPoint").and.callThrough();
      for (let index = 0; index < 10; index++) {
        expect(outline.getActiveSymbolForEditor(source)).toBe(symbols[1234]);
      }
      expect(membership.calls.count()).toBe(symbols.length);
      expect(contains.calls.count()).toBeLessThan(symbols.length);
      for (const symbol of symbols) {
        symbol.range.start.row += 512;
        symbol.range.end.row += 512;
      }
      source.getBuffer().append("\n".repeat(512));
      position = new Point(1746, 1);
      expect(outline.getActiveSymbolForEditor(source)).toBe(symbols[1234]);
    } finally {
      owner.destroy();
    }
  });

  describe("workspace serialization", () => {
    it("restores one view and wires a symbol registry delivered later", async () => {
      await lumine.packages.deactivatePackage("outline-view");
      const pack = lumine.packages.getLoadedPackage("outline-view");
      mainModule = pack.mainModule;
      const activate = spyOn(mainModule, "activate").and.callThrough();
      const initialActivation = spyOn(
        lumine.packages,
        "hasActivatedInitialPackages",
      ).and.returnValue(false);
      const state = { deserializer: "outline-view/OutlineView" };
      view = lumine.deserializers.deserialize(state);

      expect(view.serialize()).toEqual(state);
      expect(mainModule.getOutlineView()).toBe(view);
      expect(lumine.deserializers.deserialize(view.serialize())).toBe(view);
      expect(activate).not.toHaveBeenCalled();

      initialActivation.and.callThrough();
      await lumine.packages.activatePackage("outline-view");
      expect(activate.calls.count()).toBe(1);
      expect(mainModule.getOutlineView()).toBe(view);

      const registry = makeSymbolRegistry();
      providerDisposable = mainModule.consumeSymbolRegistry(registry);
      editor = await lumine.workspace.open();
      editor.setText(Array(12).fill("// line").join("\n"));
      registry.invalidate({ editor });
      await view.show();
      await waitForFrames(() => view.element.querySelector("li.outline-view-entry"), {
        description: "the restored outline to receive symbols",
      });
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);

      await lumine.workspace.paneForItem(view).destroyItem(view);
      expect(mainModule.outlineView).toBeNull();
      const reopened = lumine.deserializers.deserialize(state);
      expect(reopened).not.toBe(view);
      expect(mainModule.getOutlineView()).toBe(reopened);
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

      expect(message.querySelector("ul").classList.contains("centered")).toBe(true);
      expect(message.textContent).toBe("Symbol information is unavailable.");
      expect(message.parentElement.classList.contains("panel-empty-state")).toBeTrue();
      expect(message.parentElement.classList.contains("outline-scroller")).toBeTrue();
      expect(
        message.parentElement.contains(view.element.querySelector(".outline-search")),
      ).toBeFalse();
      expect(message.parentElement.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        view.element.querySelector(".outline-search").getBoundingClientRect().bottom,
      );
    });

    it("reports a supported editor with no symbols", async () => {
      const registry = makeSymbolRegistry();
      registry.symbols = [];
      providerDisposable = mainModule.consumeSymbolRegistry(registry);

      const message = await openEmptyView();

      expect(message.textContent).toBe("No symbols");
    });
  });

  describe("with symbol.registry", () => {
    let registry;

    beforeEach(async () => {
      registry = makeSymbolRegistry();
      providerDisposable = mainModule.consumeSymbolRegistry(registry);
      await openEditorAndView();
    });

    it("navigates, collapses and searches a large outline by symbol identity", async () => {
      const root = registry.symbols[1];
      const child = root.children[0];
      root.children = Array.from({ length: 5000 }, (_, i) => ({ ...child, name: "method" + i }));
      view.refs.scroller.style.cssText = "height:180px;flex:none;overflow:auto";
      await view.setSymbols([root], editor);
      expect(names().length).toBeLessThan(80);
      view.moveToIndex(-1);
      expect(selectedName()).toBe("method4999");
      view.collapseSelectedEntry();
      expect(names()).toEqual(["Beta"]);
      expect(selectedName()).toBe("Beta");
      view.expandSelectedEntry();
      view.moveToIndex(-1);
      expect(selectedName()).toBe("method4999");
      view.searchQuery = "method4999";
      view.updateSearchResults();
      await require("@lumine-code/etch").getScheduler().getNextUpdatePromise();
      expect(names()).toContain("method4999");
    });

    it("renders the outline as a nested tree in the dock item", () => {
      expect(view.element.querySelectorAll("li.outline-view-entry").length).toBe(3);
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);

      // `Beta` has children, so it renders as a nested item with a sub-list.
      const nested = view.element.querySelector("li.list-nested-item");
      expect(nested.querySelector(".name-inner").textContent).toBe("Beta");
      expect(nested.querySelectorAll("ul.outline-list li.outline-view-entry").length).toBe(1);

      // Icons are derived from symbol tags through the shared icon registry.
      const alphaName = view.element.querySelector(".name-inner");
      const alphaIcon = alphaName.parentNode.querySelector(".outline-symbol-icon");
      expect(alphaIcon.classList).toContain("icon");
      expect(alphaIcon.classList).toContain("icon-gear");
    });

    it("keeps icon applications across updates to the same elements and targets", async () => {
      await view.update();
      const icon = entryNamed("alpha").querySelector(".outline-symbol-icon");
      const apply = spyOn(lumine.icons, "applyTo").and.callThrough();

      await view.update();
      await view.update();

      expect(entryNamed("alpha").querySelector(".outline-symbol-icon")).toBe(icon);
      expect(icon.classList).toContain("icon-gear");
      expect(
        apply.calls.allArgs().filter(([, target]) => target.context === "outline-view"),
      ).toEqual([]);
    });

    it("replaces a reused icon's changed target and disposes removed and retired icons", async () => {
      await view.update();
      const alpha = entryNamed("alpha").querySelector(".outline-symbol-icon");
      const beta = entryNamed("Beta").querySelector(".outline-symbol-icon");
      const apply = spyOn(lumine.icons, "applyTo").and.callThrough();

      registry.symbols[0].icon = "flame";
      await view.update();

      expect(entryNamed("alpha").querySelector(".outline-symbol-icon")).toBe(alpha);
      expect(alpha.classList).toContain("icon-flame");
      expect(alpha.classList).not.toContain("icon-gear");
      expect(
        apply.calls.allArgs().filter(([, target]) => target.context === "outline-view"),
      ).toEqual([[alpha, { name: "flame", context: "outline-view" }, { setData: false }]]);

      registry.symbols.pop();
      await view.update();
      expect(entryNamed("Beta")).toBeUndefined();
      expect(beta.classList).not.toContain("icon-puzzle");

      await view.destroy();
      expect(alpha.classList).not.toContain("icon-flame");
    });

    it("uses and live-updates the shared kind icon registry", async () => {
      const beta = Array.from(view.element.querySelectorAll(".name-inner")).find(
        (element) => element.textContent === "Beta",
      );
      expect(beta.parentNode.querySelector(".outline-symbol-icon").classList).toContain(
        "icon-puzzle",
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
      expect(document.activeElement).toBe(view.refs.scroller);

      entryNamed("gamma")
        .querySelector(".name-inner")
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await waitForEditorFocus([4, 2]);

      expect(editor.getCursorBufferPosition().isEqual([4, 2])).toBe(true);
      expect(lumine.workspace.getActivePaneContainer()).toBe(lumine.workspace.getCenter());
    });

    it("tracks the current symbol and confirms it without creating keyboard selection", async () => {
      editor.setCursorBufferPosition([5, 3]);
      await waitForFrames(() => currentName() === "gamma", {
        description: "the symbol containing the cursor to become current",
      });
      expect(selectedName()).toBeUndefined();

      lumine.commands.dispatch(view.element, "outline-view:activate-selected-entry");
      await waitForEditorFocus([4, 2]);
      expect(editor.getCursorBufferPosition().isEqual([4, 2])).toBe(true);
      expect(currentName()).toBe("gamma");
      expect(selectedName()).toBeUndefined();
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
        expect(currentName()).toBe(current);
        expect(selectedName()).toBeUndefined();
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
      expect(currentName()).toBe("delta");
      editor.setCursorBufferPosition([5, 1]);
      expect(currentName()).toBe("gamma");
      editor.setCursorBufferPosition([7, 1]);
      expect(currentName()).toBe("Beta");
      expect(selectedName()).toBeUndefined();
    });

    it("keeps the same-row fallback when no range contains the cursor", () => {
      editor.setCursorBufferPosition([2, 3]);
      expect(currentName()).toBe("alpha");
      editor.setCursorBufferPosition([10, 0]);
      expect(currentName()).toBeUndefined();
    });

    it("follows a live column head without changing keyboard selection", () => {
      editor.setCursorBufferPosition([1, 1]);
      const session = editor.beginColumnSelection([1, 1]);
      session.update([5, 3]);
      expect(currentName()).toBe("gamma");
      expect(editor.getCursorCount()).toBe(1);
      expect(selectedName()).toBeUndefined();
      session.cancel();
      expect(currentName()).toBe("alpha");
    });

    it("follows only the last cursor, including cursor additions and removals", () => {
      editor.setCursorBufferPosition([1, 1]);
      const first = editor.getLastCursor();
      expect(currentName()).toBe("alpha");
      const last = editor.addCursorAtBufferPosition([5, 3]);
      expect(currentName()).toBe("gamma");

      first.setBufferPosition([1, 2]);
      expect(currentName()).toBe("gamma");
      last.setBufferPosition([8, 1]);
      expect(currentName()).toBe("Beta");
      last.setBufferPosition([11, 0]);
      expect(currentName()).toBeUndefined();
      last.destroy();

      expect(editor.getLastCursor()).toBe(first);
      expect(currentName()).toBe("alpha");
      expect(selectedName()).toBeUndefined();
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
        expect(currentName()).toBe("delta");
        expect(stackedNames()).toEqual(["Beta", "gamma", "delta"]);
        for (const name of ["Beta", "gamma", "delta"]) {
          expect(getComputedStyle(entryNamed(name)).backgroundColor).toBe(
            "rgba(127, 127, 127, 0.1)",
          );
        }
        for (const name of ["alpha", "epsilon"]) {
          expect(getComputedStyle(entryNamed(name)).backgroundColor).toBe("rgba(0, 0, 0, 0)");
        }

        view.setSelectedSymbol(registry.symbols[1].children[1]);
        expect(selectedName()).toBe("epsilon");
        expect(getComputedStyle(entryNamed("epsilon")).outlineStyle).toBe("dotted");
        expect(stackedNames()).toEqual(["Beta", "gamma", "delta"]);

        const last = editor.addCursorAtBufferPosition([1, 1]);
        expect(currentName()).toBe("alpha");
        expect(stackedNames()).toEqual(["alpha"]);
        expect(selectedName()).toBe("epsilon");
        last.destroy();
        expect(stackedNames()).toEqual(["Beta", "gamma", "delta"]);
        editor.setCursorBufferPosition([11, 0]);
        expect(stackedNames()).toEqual([]);
      });

      it("shades only the visible hierarchy when its branches collapse and expand", () => {
        view.setEntryCollapsed(entryNamed("gamma"), true);
        expect(currentName()).toBe("gamma");
        expect(stackedNames()).toEqual(["Beta", "gamma"]);
        view.setEntryCollapsed(entryNamed("Beta"), true);
        expect(currentName()).toBe("Beta");
        expect(stackedNames()).toEqual(["Beta"]);

        view.setEntryCollapsed(entryNamed("Beta"), false);
        expect(stackedNames()).toEqual(["Beta", "gamma"]);
        view.setEntryCollapsed(entryNamed("gamma"), false);
        expect(currentName()).toBe("delta");
        expect(stackedNames()).toEqual(["Beta", "gamma", "delta"]);
        expect(editor.getCursorBufferPosition().isEqual([5, 5])).toBe(true);
      });

      it("rebuilds the hierarchy background after filtering and symbol replacement", async () => {
        view.refs.searchEditor.setText("delta");
        await waitForFrames(() => names().length === 1 && currentName() === "delta", {
          description: "the current symbol to become a flat search result",
        });
        expect(stackedNames()).toEqual(["delta"]);
        view.refs.searchEditor.setText("epsilon");
        await waitForFrames(() => names().length === 1 && names()[0] === "epsilon", {
          description: "search to hide the current symbol",
        });
        expect(stackedNames()).toEqual([]);
        await view.clearSearch();
        expect(stackedNames()).toEqual(["Beta", "gamma", "delta"]);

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
        expect(stackedNames()).toEqual(["ready"]);
        registry.symbols = previousSymbols;
        registry.invalidate({ editor });
        await waitForFrames(() => currentName() === "delta", {
          description: "the restored tree to rebuild the current hierarchy",
        });
        expect(stackedNames()).toEqual(["Beta", "gamma", "delta"]);
      });
    });

    describe("panel keyboard navigation", () => {
      beforeEach(() => {
        lumine.keymaps.loadBundledKeymaps();
        editor.setCursorBufferPosition([0, 0]);
        view.focus();
      });

      it("reports a clicked symbol once without re-reading selection after activity", async () => {
        const target = entryNamed("Beta");
        const symbol = view.symbolForElement(target);
        const scroller = view.refs.scroller;
        const position = [scroller.scrollTop, scroller.scrollLeft];
        const activate = spyOn(view, "activateSymbol").and.callThrough();
        const open = spyOn(lumine.workspace, "open").and.resolveTo(editor);
        const move = spyOn(editor, "setCursorBufferPosition");
        const reveal = spyOn(lumine.scrollbars, "reveal").and.callFake(() => {
          view.setSelectedSymbol(registry.symbols[0], { scroll: false });
        });
        target.querySelector(".name").dispatchEvent(new MouseEvent("click", { bubbles: true }));
        expect(activate).toHaveBeenCalledOnceWith(symbol, { addCursor: false, clearSearch: false });
        await activate.calls.mostRecent().returnValue;
        expect(reveal).toHaveBeenCalledOnceWith(scroller);
        expect(open.calls.mostRecent().args[0]).toBe(editor);
        expect(move).toHaveBeenCalledOnceWith(symbol.position, { autoscroll: false });
        expect([scroller.scrollTop, scroller.scrollLeft]).toEqual(position);
      });

      it("reports each clicked disclosure once while programmatic tree changes stay quiet", () => {
        const target = entryNamed("Beta");
        const scroller = view.refs.scroller;
        const reveal = spyOn(lumine.scrollbars, "reveal");
        view.setEntryCollapsed(target, true);
        view.setEntryCollapsed(target, false);
        expect(reveal).not.toHaveBeenCalled();
        spyOn(view, "isClickOnCaret").and.returnValue(true);
        for (const collapsed of [true, false]) {
          reveal.calls.reset();
          target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          expect(target.classList.contains("collapsed")).toBe(collapsed);
          expect(reveal).toHaveBeenCalledOnceWith(scroller);
        }
      });

      it("reveals a selected cursor symbol once when expanding its collapsed ancestor", async () => {
        const target = entryNamed("Beta");
        editor.setCursorBufferPosition([4, 2]);
        view.setEntryCollapsed(target, true);
        const reveal = spyOn(lumine.scrollbars, "reveal");
        await view.revealInOutlineView(editor);
        expect(target.classList.contains("collapsed")).toBeFalse();
        expect(reveal).toHaveBeenCalledOnceWith(view.refs.scroller);
      });

      it("ignores foreign rows and native controls without reporting navigation", () => {
        const reveal = spyOn(lumine.scrollbars, "reveal");
        const move = spyOn(view, "activateSymbol");
        const foreign = document.createElement("li");
        foreign.className = "outline-view-entry";
        view.element.appendChild(foreign);
        foreign.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        view.refs.searchEditor.element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        entryNamed("Beta").dispatchEvent(new MouseEvent("click", { bubbles: true, button: 2 }));
        expect(reveal).not.toHaveBeenCalled();
        expect(move).not.toHaveBeenCalled();
        foreign.remove();
      });

      for (const command of [
        "outline-view:activate-selected-entry",
        "outline-view:activate-selected-entry-clear-search",
        "outline-view:activate-selected-entry-add-cursor",
      ]) {
        it(`reveals its own scrollbar exactly once for ${command} without list scrolling`, async () => {
          view.setSelectedSymbol(registry.symbols[0]);
          const scroller = view.refs.scroller;
          const position = [scroller.scrollTop, scroller.scrollLeft];
          const reveal = spyOn(lumine.scrollbars, "reveal");

          await lumine.commands.dispatch(scroller, command);

          expect(reveal).toHaveBeenCalledOnceWith(scroller);
          expect([scroller.scrollTop, scroller.scrollLeft]).toEqual(position);
        });
      }

      it("does not reveal for confirmation without a symbol or for search editing", async () => {
        registry.symbols = [];
        registry.invalidate({ editor });
        await view.populateForEditor(editor);
        expect(view.getActionEntry()).toBeNull();
        const reveal = spyOn(lumine.scrollbars, "reveal");

        await lumine.commands.dispatch(view.refs.scroller, "outline-view:activate-selected-entry");
        await lumine.commands.dispatch(view.refs.scroller, "outline-view:focus-search");
        view.refs.searchEditor.setText("missing");
        await view.update();

        expect(reveal).not.toHaveBeenCalled();
      });

      it("wraps through visible symbols while keeping focus in the list", () => {
        const initialPosition = editor.getCursorBufferPosition();
        view.focus();
        expect(selectedName()).toBeUndefined();
        expect(currentName()).toBe("alpha");
        expect(document.activeElement).toBe(view.refs.scroller);

        pressKey("ArrowUp");
        expect(selectedName()).toBe("gamma");
        pressKey("ArrowDown");
        expect(selectedName()).toBe("alpha");
        pressKey("ArrowDown");
        expect(selectedName()).toBe("Beta");
        pressKey("ArrowLeft");
        expect(entryNamed("Beta").classList.contains("collapsed")).toBe(true);
        pressKey("ArrowDown");
        expect(selectedName()).toBe("alpha");
        pressKey("ArrowUp");
        expect(selectedName()).toBe("Beta");

        expect(editor.getCursorBufferPosition()).toEqual(initialPosition);
        expect(document.activeElement).toBe(view.refs.scroller);
        expect(currentName()).toBe("alpha");
      });

      it("collapses with Left, expands with Right, and collapses a leaf's parent", () => {
        pressKey("ArrowDown");
        pressKey("ArrowLeft");
        expect(entryNamed("Beta").classList.contains("collapsed")).toBe(true);
        pressKey("ArrowLeft");
        expect(entryNamed("Beta").classList.contains("collapsed")).toBe(true);
        pressKey("ArrowRight");
        expect(entryNamed("Beta").classList.contains("collapsed")).toBe(false);
        pressKey("ArrowRight");
        expect(selectedName()).toBe("Beta");
        pressKey("ArrowDown");
        expect(selectedName()).toBe("gamma");
        pressKey("ArrowLeft");
        expect(selectedName()).toBe("Beta");
        expect(entryNamed("Beta").classList.contains("collapsed")).toBe(true);
        expect(document.activeElement).toBe(view.refs.scroller);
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
        expect(selectedName()).toBe("gamma");
        expect(entryNamed("gamma").classList.contains("collapsed")).toBe(true);
        pressKey("ArrowLeft");
        expect(selectedName()).toBe("Beta");
        expect(entryNamed("Beta").classList.contains("collapsed")).toBe(true);
      });

      it("confirms with Enter and focuses the editor", async () => {
        pressKey("ArrowDown");
        pressKey("ArrowDown");
        pressKey("Enter");

        await waitForEditorFocus([4, 2]);
        expect(editor.getCursorBufferPosition().isEqual([4, 2])).toBe(true);
      });

      it("previews keyboard selections without taking focus from the list", async () => {
        lumine.config.set("outline-view.visitEntriesOnKeyboardMovement", true);
        view.focusSearch();
        view.setSelectedSymbol(null);
        editor.setCursorBufferPosition([11, 0]);
        view.focus();
        expect(selectedName()).toBeUndefined();
        expect(currentName()).toBeUndefined();
        expect(editor.getCursorBufferPosition().isEqual([11, 0])).toBe(true);

        pressKey("ArrowDown");
        expect(selectedName()).toBe("alpha");
        expect(currentName()).toBe("alpha");
        pressKey("ArrowDown");
        await waitForFrames(() => editor.getCursorBufferPosition().isEqual([3, 0]), {
          description: "the keyboard selection to preview its symbol",
        });

        expect(selectedName()).toBe("Beta");
        expect(currentName()).toBe("Beta");
        expect(document.activeElement).toBe(view.refs.scroller);
      });

      it("uses Tab to switch focus and Escape to clear search from either surface", async () => {
        pressKey("Tab");
        expect(view.refs.searchEditor.element.contains(document.activeElement)).toBe(true);
        view.refs.searchEditor.setText("gm");
        await waitForFrames(() => names().length === 1, {
          description: "the search to filter symbols",
        });
        pressKey("Escape");
        await waitForFrames(() => names().length === 3, {
          description: "Escape in search to restore the full outline",
        });
        expect(view.refs.searchEditor.getText()).toBe("");
        expect(view.refs.searchEditor.element.contains(document.activeElement)).toBe(true);

        view.refs.searchEditor.setText("gm");
        await waitForFrames(() => names().length === 1, {
          description: "the search to filter symbols again",
        });
        pressKey("Tab");
        expect(document.activeElement).toBe(view.refs.scroller);
        pressKey("Escape");
        await waitForFrames(() => names().length === 3, {
          description: "Escape in the list to restore the full outline",
        });
        expect(view.refs.searchEditor.getText()).toBe("");
        expect(document.activeElement).toBe(view.refs.scroller);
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
        expect(searchEditor.getCursorBufferPosition().isEqual([0, 0])).toBe(true);
        pressKey("ArrowRight");
        expect(searchEditor.getCursorBufferPosition().isEqual([0, 1])).toBe(true);
        pressKey("Home");
        expect(searchEditor.getCursorBufferPosition().isEqual([0, 0])).toBe(true);
        pressKey("End");
        expect(searchEditor.getCursorBufferPosition().isEqual([0, 1])).toBe(true);

        expect(selectedName()).toBe("Beta");
        expect(entryNamed("Beta").classList.contains("collapsed")).toBe(false);
        expect(searchEditor.element.contains(document.activeElement)).toBe(true);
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
        expect(selectedName()).toBe(choices[(currentIndex + 1) % choices.length]);
        pressKey("ArrowDown");
        expect(selectedName()).toBe(choices[(currentIndex + 2) % choices.length]);
        pressKey("ArrowUp");
        expect(selectedName()).toBe(choices[(currentIndex + 1) % choices.length]);
        pressKey("ArrowUp");
        expect(selectedName()).toBe("alpha");

        expect(editor.getCursorBufferPosition().isEqual([0, 0])).toBe(true);
        expect(document.activeElement).toBe(view.refs.scroller);
      });

      it("keeps keyboard selection independent of current cursor tracking", () => {
        pressKey("ArrowDown");
        expect(selectedName()).toBe("Beta");
        expect(currentName()).toBe("alpha");

        editor.setCursorBufferPosition([5, 3]);
        expect(currentName()).toBe("gamma");
        expect(selectedName()).toBe("Beta");
        pressKey("ArrowUp");
        expect(selectedName()).toBe("alpha");
        expect(currentName()).toBe("gamma");
        expect(view.element.querySelectorAll("li.selected").length).toBe(1);
        expect(view.element.querySelectorAll("li.current").length).toBe(1);
      });

      it("shows current text in bold and keyboard choice with a dotted row outline", () => {
        editor.setCursorBufferPosition([8, 1]);
        view.setSelectedSymbol(registry.symbols[1].children[0]);
        const betaName = entryNamed("Beta").querySelector(".name-inner");
        const gamma = entryNamed("gamma");
        const gammaName = gamma.querySelector(".name-inner");

        expect(Number(getComputedStyle(betaName).fontWeight)).toBeGreaterThanOrEqual(600);
        expect(Number(getComputedStyle(gammaName).fontWeight)).toBe(400);
        expect(getComputedStyle(gamma).outlineStyle).toBe("dotted");
        expect(getComputedStyle(gamma, "::before").display).toBe("none");

        editor.setCursorBufferPosition([5, 3]);
        expect(Number(getComputedStyle(betaName).fontWeight)).toBe(400);
        expect(Number(getComputedStyle(gammaName).fontWeight)).toBeGreaterThanOrEqual(600);
        expect(getComputedStyle(gamma).outlineStyle).toBe("dotted");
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

            expect(getComputedStyle(row.querySelector(".name-inner")).color).toBe(
              "rgb(17, 34, 51)",
            );
            expect(getComputedStyle(row).outlineStyle).toBe("dotted");
            expect(getComputedStyle(row).outlineColor).toBe("rgb(171, 205, 239)");
            expect(getComputedStyle(entry, "::before").display).toBe("none");
            expect(
              Number(getComputedStyle(entryNamed("Beta").querySelector(".name-inner")).fontWeight),
            ).toBeGreaterThanOrEqual(600);
            expect(
              Number(getComputedStyle(entryNamed("gamma").querySelector(".name-inner")).fontWeight),
            ).toBe(400);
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
        expect(selectedName()).toBe("Beta");
        expect(view.refs.searchEditor.element.contains(document.activeElement)).toBe(true);
        pressKey("Tab");
        expect(selectedName()).toBe("Beta");
        expect(document.activeElement).toBe(view.refs.scroller);

        lumine.views.getView(editor).focus();
        await waitForFrames(() => selectedName() === undefined, {
          description: "keyboard selection to clear after the outline loses focus",
        });
        expect(currentName()).toBe("alpha");
        editor.setCursorBufferPosition([5, 3]);
        view.focus();
        expect(selectedName()).toBeUndefined();
        pressKey("ArrowDown");
        expect(selectedName()).toBe("alpha");
        expect(currentName()).toBe("gamma");
      });

      it("maps a current child to its collapsed parent and restores it when expanded", () => {
        editor.setCursorBufferPosition([5, 3]);
        expect(currentName()).toBe("gamma");
        view.setSelectedSymbol(registry.symbols[1]);
        view.focusSearch();
        lumine.commands.dispatch(
          view.refs.searchEditor.element,
          "outline-view:collapse-selected-entry",
        );

        expect(document.activeElement).toBe(view.refs.scroller);
        expect(selectedName()).toBe("Beta");
        expect(currentName()).toBe("Beta");
        expect(view.currentSymbol).toBe(registry.symbols[1].children[0]);
        pressKey("ArrowRight");
        expect(currentName()).toBe("gamma");
        expect(selectedName()).toBe("Beta");
        expect(editor.getCursorBufferPosition().isEqual([5, 3])).toBe(true);
      });

      it("preserves visible selection across config, search, and registry refreshes", async () => {
        pressKey("ArrowDown");
        editor.setCursorBufferPosition([5, 3]);
        lumine.config.set("outline-view.nameOverflowStrategy", "ellipsis");
        await waitForFrames(() => view.element.classList.contains("with-ellipsis-strategy"), {
          description: "the changed configuration to redraw the outline",
        });
        expect(selectedName()).toBe("Beta");
        expect(currentName()).toBe("gamma");

        view.refs.searchEditor.setText("a");
        await waitForFrames(() => view.searchResults?.length === 3, {
          description: "all symbols to survive the query",
        });
        expect(selectedName()).toBe("Beta");
        expect(currentName()).toBe("gamma");
        registry.symbols = makeSymbolRegistry().symbols;
        registry.invalidate({ editor });
        await view.populateForEditor(editor);
        expect(selectedName()).toBe("Beta");
        expect(currentName()).toBe("gamma");

        view.refs.searchEditor.setText("gm");
        await waitForFrames(() => names().length === 1, {
          description: "the query to hide the previous keyboard selection",
        });
        expect(selectedName()).toBeUndefined();
        expect(currentName()).toBe("gamma");
        await view.clearSearch();
        expect(selectedName()).toBeUndefined();
        expect(currentName()).toBe("gamma");
      });

      it("creates no keyboard selection from focus, search, or refreshed symbols", async () => {
        expect(selectedName()).toBeUndefined();
        view.focus();
        expect(selectedName()).toBeUndefined();
        view.refs.searchEditor.setText("gm");
        await waitForFrames(() => names().length === 1, {
          description: "the query to show a single result without selecting it",
        });
        expect(selectedName()).toBeUndefined();
        expect(currentName()).toBeUndefined();
        await view.clearSearch();
        registry.invalidate({ editor });
        await view.populateForEditor(editor);
        expect(selectedName()).toBeUndefined();
        expect(currentName()).toBe("alpha");

        editor.setCursorBufferPosition([11, 0]);
        pressKey("Enter");
        await waitForEditorFocus([0, 0]);
        expect(selectedName()).toBeUndefined();
      });

      it("keeps the newer editor active when Alt navigation finishes clearing search", async () => {
        view.setSelectedSymbol(registry.symbols[1].children[0]);
        const clearing = Promise.withResolvers();
        const clearSearch = spyOn(view, "clearSearch").and.returnValue(clearing.promise);
        const position = editor.getCursorBufferPosition();
        const navigation = lumine.commands.dispatch(
          view.refs.scroller,
          "outline-view:activate-selected-entry-clear-search",
        );
        let nextEditor;
        try {
          if (clearSearch.calls.count() !== 1)
            throw new Error("Alt navigation did not enter the delayed search clear.");
          nextEditor = await lumine.workspace.open();
          expect(view.activeEditor).toBe(nextEditor);
          const open = spyOn(lumine.workspace, "open").and.callThrough();

          clearing.resolve();
          await navigation;

          expect(open).not.toHaveBeenCalled();
          expect(lumine.workspace.getCenter().getActivePaneItem()).toBe(nextEditor);
          expect(editor.getCursorBufferPosition().isEqual(position)).toBe(true);
          expect(nextEditor.getCursorBufferPosition().isEqual([0, 0])).toBe(true);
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
          expect(view.refs.searchEditor.getText()).toBe("gm");
          expect(names()).toEqual(["gamma"]);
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
          expect(view.refs.searchEditor.getText()).toBe("");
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

          expect(editor.getCursorBufferPositions().map((point) => point.toArray())).toEqual([
            [0, 0],
            [4, 2],
          ]);
          expect(view.refs.searchEditor.getText()).toBe("gm");
          expect(document.activeElement).toBe(view.refs.scroller);
          expect(currentName()).toBe("gamma");
          expect(selectedName()).toBe("gamma");
        });
      }

      for (const platform of ["win32", "linux", "darwin"]) {
        it(`uses the platform's primary click modifier on ${platform}`, () => {
          const activate = spyOn(view, "activateSymbol");
          const target = entryNamed("gamma").querySelector(".name-inner");
          const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
          Object.defineProperty(process, "platform", { ...descriptor, value: platform });
          try {
            target.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
            if (platform === "darwin") expect(activate).not.toHaveBeenCalled();
            else expect(activate.calls.mostRecent().args[1].addCursor).toBe(true);
            activate.calls.reset();
            target.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
            expect(activate.calls.mostRecent().args[1].addCursor).toBe(platform === "darwin");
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
      expect(selectedName()).toBeUndefined();
      expect(currentName()).toBeUndefined();
    });

    it("follows the workspace center while the outline dock has focus", async () => {
      view.toggleFocus();
      const center = lumine.workspace.getCenter();
      expect(lumine.workspace.getActivePaneContainer()).not.toBe(center);

      const nextEditor = lumine.workspace.buildTextEditor();
      center.getActivePane().addItem(nextEditor);
      center.getActivePane().activateItem(nextEditor);

      expect(lumine.workspace.getActivePaneContainer()).not.toBe(center);
      expect(view.activeEditor).toBe(nextEditor);

      const plainItem = {
        element: document.createElement("div"),
        getTitle: () => "Plain",
      };
      center.getActivePane().addItem(plainItem);
      center.getActivePane().activateItem(plainItem);

      expect(view.activeEditor).toBeNull();
      await waitForFrames(() => names().length === 0, {
        description: "the outline to clear for a non-editor center item",
      });
    });

    it("resolves the active symbol once when multiple cursors move", () => {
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
      const getActiveSymbol = spyOn(view, "getActiveSymbolForEditor").and.callThrough();

      editor.selectRight();

      expect(getActiveSymbol.calls.count()).toBe(1);
    });

    it("hides ignored symbol kinds and their descendants", async () => {
      lumine.config.set("outline-view.ignoredSymbolTypes", ["class"]);
      await waitForFrames(() => names().length === 1, {
        description: "ignored symbols to disappear from the outline",
      });
      expect(names()).toEqual(["alpha"]);
    });

    it("filters symbols from the search panel and clears the query", async () => {
      expect(view.refs.searchEditor.getPlaceholderText()).toBe("Search...");

      view.refs.searchEditor.setText("gm");
      await waitForFrames(() => names().length === 1, {
        description: "the outline search results to render",
      });
      expect(names()).toEqual(["gamma"]);
      expect(view.element.querySelectorAll(".character-match").length).toBe(2);

      lumine.commands.dispatch(view.refs.searchEditor.element, "outline-view:clear-search");
      await waitForFrames(() => names().length === 3, {
        description: "the full outline to return after clearing the search",
      });
      expect(view.refs.searchEditor.getText()).toBe("");
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);
    });
  });
  describe("asynchronous symbol generations", () => {
    let registry;

    beforeAll(() => (useMockClock = true));
    afterAll(() => (useMockClock = false));

    beforeEach(async () => {
      registry = makeSymbolRegistry();
      providerDisposable = mainModule.consumeSymbolRegistry(registry);
      await openEditorAndView();
    });

    it("clears current unavailable results and selection while preserving empty results", async () => {
      editor.setCursorBufferPosition([4, 3]);
      expect(currentName()).toBe("gamma");
      view.setSelectedSymbol(registry.symbols[1]);
      expect(view.getSelectedSymbol()).not.toBeNull();
      registry.symbols = null;
      registry.invalidate();
      await waitForFrames(() => names().length === 0, {
        description: "unavailable results to clear the old outline",
      });
      expect(view.getSelectedSymbol()).toBeNull();
      expect(currentName()).toBeUndefined();
      expect(view.currentSymbol).toBeNull();
      expect(view.element.querySelector("background-tips").textContent).toBe(
        "Symbol information is unavailable.",
      );
      expect(view.editorSymbolsList.has(editor)).toBe(false);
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
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);
      expect(view.symbols).toBe(registry.symbols);
    });

    it("replaces a fast refresh without clearing the tree or cursor and keyboard highlights", async () => {
      editor.setCursorBufferPosition([4, 3]);
      view.focus();
      view.setSelectedSymbol(registry.symbols[1]);
      const previousList = view.refs.list;
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      registry.invalidate({ editor });
      advanceClock(199);
      await view.update();
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);
      expect(selectedName()).toBe("Beta");
      expect(currentName()).toBe("gamma");
      expect(view.refs.list).toBe(previousList);
      expect(view.element.querySelector("background-tips")).toBeNull();

      registry.symbols = makeSymbolRegistry().symbols;
      registry.symbols[0].name = "updated";
      complete(registry.symbols);
      await waitForFrames(() => names()[0] === "updated", {
        description: "the refreshed tree to replace the retained outline",
      });
      expect(selectedName()).toBe("Beta");
      expect(currentName()).toBe("gamma");
      expect(view.element.querySelector("background-tips")).toBeNull();
      advanceClock(1000);
      await view.update();
      expect(names()).toEqual(["updated", "Beta", "gamma"]);
    });

    it("clears symbols after the refresh grace period and restores keyboard selection on completion", async () => {
      view.focus();
      view.setSelectedSymbol(registry.symbols[1]);
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      registry.invalidate({ editor });
      expect(view.symbols).toBe(registry.symbols);
      expect(selectedName()).toBe("Beta");
      advanceClock(200);
      expect(view.symbols).toBeNull();
      expect(view.getSelectedSymbol()).toBeNull();
      expect(view.currentSymbol).toBeNull();
      await waitForFrames(() => names().length === 0, {
        description: "obsolete outline entries to clear before the source replies",
      });
      registry.symbols = makeSymbolRegistry().symbols;
      complete(registry.symbols);
      await waitForFrames(() => selectedName() === "Beta", {
        description: "the refreshed symbols to restore the previous keyboard selection",
      });
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);
    });

    it("restarts the grace period without accepting earlier timers or responses", async () => {
      const pending = [];
      registry.getFileSymbolTree = () => new Promise((resolve) => pending.push(resolve));
      registry.invalidate({ editor });
      advanceClock(150);
      registry.invalidate({ editor });
      advanceClock(100);
      await view.update();
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);
      pending[1](makeSymbolRegistry().symbols);
      await flushMicrotasks();
      await view.update();
      pending[0](null);
      await flushMicrotasks();
      advanceClock(1000);
      await view.update();
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);
      expect(view.element.querySelector("background-tips")).toBeNull();
    });

    it("keeps refresh timers and responses from clearing a newly active editor", async () => {
      let complete;
      const nextSymbols = makeSymbolRegistry().symbols;
      nextSymbols[0].name = "next";
      registry.getFileSymbolTree = (target) =>
        target === editor
          ? new Promise((resolve) => (complete = resolve))
          : Promise.resolve(nextSymbols);
      registry.invalidate({ editor });
      const nextEditor = await lumine.workspace.open();
      await waitForFrames(() => names()[0] === "next", {
        description: "the newly active editor's outline to render",
      });
      advanceClock(200);
      complete(null);
      await flushMicrotasks();
      await view.update();
      expect(view.activeEditor).toBe(nextEditor);
      expect(names()).toEqual(["next", "Beta", "gamma"]);
    });

    it("cancels a pending refresh when the symbol registry is replaced", async () => {
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      registry.invalidate({ editor });
      const replacement = makeSymbolRegistry();
      replacement.symbols[0].name = "replacement";
      view.setRegistry(replacement);
      await waitForFrames(() => names()[0] === "replacement", {
        description: "the replacement registry's tree to render",
      });
      advanceClock(200);
      complete(null);
      await flushMicrotasks();
      await view.update();
      expect(names()).toEqual(["replacement", "Beta", "gamma"]);
    });

    it("cancels a pending refresh when its view is destroyed", async () => {
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      registry.invalidate({ editor });
      await lumine.workspace.paneForItem(view).destroyItem(view);
      const setSymbols = spyOn(view, "setSymbols").and.callThrough();
      advanceClock(200);
      complete(null);
      await flushMicrotasks();
      expect(setSymbols).not.toHaveBeenCalled();
    });

    it("does not restore keyboard selection into another symbol source", async () => {
      registry.symbols[1].providerId = "first-source";
      view.setSelectedSymbol(registry.symbols[1]);
      registry.symbols = makeSymbolRegistry().symbols;
      registry.symbols[1].providerId = "second-source";
      registry.invalidate({ editor });
      await view.populateForEditor(editor);
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);
      expect(view.getSelectedSymbol()).toBeNull();
      expect(selectedName()).toBeUndefined();
    });

    it("discards ranges returned after the buffer changed during a request", async () => {
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      const pending = view.populateForEditor(editor);
      editor.insertText("\n");
      complete(registry.symbols);
      await pending;
      advanceClock(199);
      await view.update();
      expect(names()).toEqual(["alpha", "Beta", "gamma"]);
      expect(view.symbols).toBe(registry.symbols);
      expect(view.editorSymbolsList.has(editor)).toBe(false);
      advanceClock(1);
      await view.update();
      expect(names()).toEqual([]);
      expect(view.symbols).toBeNull();
    });

    it("accepts fresh symbols when folding changes only the editor display", async () => {
      let complete;
      registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
      const pending = view.populateForEditor(editor);
      editor.foldBufferRange([
        [0, 0],
        [1, 0],
      ]);
      expect(editor.isFoldedAtBufferRow(0)).toBe(true);
      const symbols = makeSymbolRegistry().symbols;
      symbols[0].name = "updated";
      complete(symbols);
      await pending;
      expect(names()).toEqual(["updated", "Beta", "gamma"]);
    });
  });
});
