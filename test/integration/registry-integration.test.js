const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Emitter } = require("lumine");
const packagePath = (name) => {
  const sibling = path.resolve(__dirname, "../..", "..", name);
  return fs.existsSync(sibling) ? sibling : name;
};

describe("outline-view real symbol registry integration", () => {
  let editor;
  let view;
  let registry;
  let sourceRegistration;
  let sourceEmitter;
  let otherEditors;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    otherEditors = [];
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    for (const name of ["language-javascript", "symbol", "symbol-tree-sitter"]) {
      await lumine.packages.activatePackage(packagePath(name));
    }
    const pack = await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    registry = lumine.packages.getActivePackage("symbol").mainModule.provideSymbolRegistry();
    lumine.config.set("symbol.documentSource", "auto", { scopeSelector: ".source.js" });
    editor = await lumine.workspace.open(path.resolve(__dirname, "../..", "package.json"));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    // Finish the fixture's initial edit before testing source cache reuse.
    // A late stop-changing event otherwise invalidates that cache mid-test.
    const stoppedChanging = new Promise((resolve) => {
      const subscription = editor.getBuffer().onDidStopChanging(() => {
        subscription.dispose();
        resolve();
      });
    });
    editor.setText("class Outer {\n  inner() {\n    return 1;\n  }\n}\nfunction after() {}\n");
    await stoppedChanging;
    await editor.whenGrammarSettled();
    await registry.getFileSymbolTree(editor);
    view = pack.mainModule.getOutlineView();
    await view.show();
    editor.setCursorBufferPosition([2, 6]);
    await waitForFrames(() => names().includes("inner"), {
      description: "parsed symbols to reach the consumer through ServiceHub",
    });
  });

  afterEach(async () => {
    registry?.setDocumentSource(editor, null);
    sourceRegistration?.dispose();
    sourceRegistration = null;
    sourceEmitter?.dispose();
    sourceEmitter = null;
    for (const other of otherEditors) other.destroy();
    lumine.config.set("symbol.documentSource", "auto", { scopeSelector: ".source.js" });
    editor?.destroy();
    await lumine.packages.deactivatePackage("language-text");
    for (const name of [
      "outline-view",
      "breadcrumbs",
      "symbol-tree-sitter",
      "symbol",
      "language-javascript",
      "language-text",
    ]) {
      await lumine.packages.deactivatePackage(name);
    }
  });

  function names() {
    return Array.from(
      view.element.querySelectorAll(".name-inner"),
      (element) => element.textContent,
    );
  }

  function currentName() {
    return view.element.querySelector("li.current .name-inner")?.textContent;
  }

  async function openBreadcrumbs() {
    const pack = await lumine.packages.activatePackage(packagePath("breadcrumbs"));
    const pane = lumine.workspace.getCenter().getActivePane();
    const breadcrumbsView = pack.mainModule.ensureController().views.get(pane);
    return {
      view: breadcrumbsView,
      names: () =>
        Array.from(
          breadcrumbsView.element.querySelectorAll(".breadcrumbs-symbol"),
          (element) => element.textContent,
        ),
    };
  }

  async function registerSource() {
    sourceEmitter = new Emitter();
    const source = {
      name: "Consumer Structure",
      packageName: "consumer-symbol-fixture",
      mode: "symbols",
      calls: 0,
      complete: null,
      onDidInvalidateDocumentSymbols(callback) {
        return sourceEmitter.on("invalidate", callback);
      },
      getDocumentSymbolSources() {
        return [
          {
            id: "consumer:structure",
            name: "Consumer Structure",
            shortLabel: "Test",
            score: 0.1,
            state: this.mode === "unavailable" ? "unavailable" : "ready",
          },
        ];
      },
      getDocumentSymbols() {
        this.calls++;
        if (this.mode === "empty") return [];
        if (this.mode === "error") throw new Error("Selected source failed");
        if (this.mode === "pending") {
          return new Promise((resolve) => (this.complete = resolve));
        }
        return [
          {
            name: "Semantic",
            tag: "class",
            position: [0, 0],
            range: [
              [0, 0],
              [6, 0],
            ],
          },
        ];
      },
      invalidate() {
        sourceEmitter.emit("invalidate", { editor });
      },
    };
    sourceRegistration = lumine.packages.serviceHub.provide("symbol.document-provider", {
      "1.0.0": source,
    });
    await registry.getFileSymbolTree(editor);
    const descriptor = (await registry.listDocumentSources(editor)).find(
      ({ name }) => name === "Consumer Structure",
    );
    assert.notEqual(descriptor, undefined);
    return { source, id: descriptor.id };
  }

  it("tracks the deepest parsed symbol throughout its body without selecting it", async () => {
    await waitForFrames(() => currentName() === "inner", {
      description: "the cursor inside the method body to mark the method current",
    });
    assert.equal(view.element.querySelector("li.selected"), null);

    editor.setCursorBufferPosition([4, 0]);
    await waitForFrames(() => currentName() === "Outer", {
      description: "the cursor on the class boundary to mark the class current",
    });
    assert.equal(currentName(), "Outer");
    editor.setCursorBufferPosition([5, 9]);
    await waitForFrames(() => currentName() === "after", {
      description: "the cursor on the next function to mark that function current",
    });
    assert.equal(currentName(), "after");
    assert.equal(view.element.querySelector("li.selected"), null);
  });

  it("keeps the current symbol in both consumers while typing past its cached range", async (t) => {
    const breadcrumbs = await openBreadcrumbs();
    editor.setCursorBufferPosition([3, 2]);
    await waitForFrames(() => currentName() === "inner" && breadcrumbs.names().at(-1) === "inner", {
      description: "both consumers to show the method before its closing brace",
    });
    // Keep the provider refresh pending until every immediate assertion has run.
    t.mock.method(editor.getBuffer(), "debouncedEmitDidStopChangingEvent", () => {});
    const tree = view.symbols;
    const rendered = Array.from(breadcrumbs.view.symbolContent.children);
    for (const character of "    ") {
      await editor.insertText(character);
      assert.equal(currentName(), "inner");
      assert.deepEqual(breadcrumbs.names(), ["Outer", "inner"]);
      assert.equal(view.symbols, tree);
      assert.deepEqual(Array.from(breadcrumbs.view.symbolContent.children), rendered);
    }
    assert.equal(registry.peekFileSymbolTree(editor), null);

    // Explicit navigation must still resolve against the moved symbol ranges.
    editor.setCursorBufferPosition([4, 0]);
    assert.equal(currentName(), "Outer");
    assert.deepEqual(breadcrumbs.names(), ["Outer"]);
    editor.setCursorBufferPosition([3, 6]);
    assert.equal(currentName(), "inner");
    assert.deepEqual(breadcrumbs.names(), ["Outer", "inner"]);

    editor.getBuffer().emitDidStopChangingEvent();
    await registry.getFileSymbolTree(editor);
    await waitForFrames(() => view.symbols !== tree && currentName() === "inner", {
      description: "the fresh parsed tree to replace the tracked coordinates",
    });
    assert.deepEqual(breadcrumbs.names(), ["Outer", "inner"]);
  });

  it("keeps a collapsed class when a fresh syntax tree follows edits above it", async () => {
    const outer = () =>
      Array.from(view.element.querySelectorAll(".name-inner"))
        .find((element) => element.textContent === "Outer")
        ?.closest("li");
    const previous = view.symbols;
    assert.equal(view.setEntryCollapsed(outer(), true), true);
    editor.setCursorBufferPosition([0, 0]);
    await editor.insertText("\n");
    await editor.whenGrammarSettled();
    await registry.getFileSymbolTree(editor);
    await waitForFrames(
      () =>
        view.symbols?.length &&
        view.symbols !== previous &&
        view.symbolForElement(outer()) === view.symbols[0],
      {
        description: "the shifted class to render after the source refresh",
      },
    );
    assert.equal(view.symbols[0].position.row, 1);
    assert.equal(outer().classList.contains("collapsed"), true);
    editor.setCursorBufferPosition([3, 5]);
    assert.equal(currentName(), "Outer");
    await view.revealInOutlineView(editor);
    assert.equal(outer().classList.contains("collapsed"), false);
    assert.equal(currentName(), "inner");
  });

  it("navigates real symbols and retires a withdrawn provider generation", async () => {
    const inner = Array.from(view.element.querySelectorAll(".name-inner")).find(
      (element) => element.textContent === "inner",
    );
    inner.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await waitForFrames(
      () =>
        editor.getCursorBufferPosition().isEqual([1, 2]) &&
        lumine.views.getView(editor).contains(document.activeElement),
      { description: "the real symbol navigation to focus its editor" },
    );
    assert.equal(editor.getCursorBufferPosition().isEqual([1, 2]), true);
    await lumine.packages.deactivatePackage("symbol-tree-sitter");
    await waitForFrames(() => names().length === 0, {
      description: "symbols from the withdrawn provider to disappear",
    });
    assert.equal(
      view.element.querySelector("background-tips").textContent,
      "Symbol information is unavailable.",
    );
    await lumine.packages.activatePackage(packagePath("symbol-tree-sitter"));
    await registry.getFileSymbolTree(editor);
    editor.setCursorBufferPosition([2, 6]);
    await waitForFrames(() => names().includes("inner"), {
      description: "the replacement provider to restore symbols",
    });
  });

  it("refreshes unsaved edits and clears symbols for a grammar without tags", async () => {
    editor.setText(editor.getText().replace("inner", "updated"));
    await editor.whenGrammarSettled();
    await registry.getFileSymbolTree(editor);
    editor.setCursorBufferPosition([2, 6]);
    await waitForFrames(() => names().includes("updated"), {
      description: "unsaved symbols to replace the previous names",
    });
    assert.ok(!names().includes("inner"));
    await lumine.packages.activatePackage(packagePath("language-text"));
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    await editor.whenGrammarSettled();
    assert.deepEqual(await registry.getFileSymbolTree(editor), []);
    assert.equal(registry.getDocumentSourceState(editor).status, "ready");
    assert.equal(registry.getDocumentSourceState(editor).source.id, "symbol-tree-sitter");
    await waitForFrames(
      () =>
        names().length === 0 &&
        view.element.querySelector("background-tips")?.textContent === "No symbols",
      { description: "a grammar without tags to render its empty ready state" },
    );
    assert.equal(view.element.querySelector("background-tips").textContent, "No symbols");
  });

  it("switches all consumers through one shared fetch and reuses each current source", async () => {
    const breadcrumbs = await openBreadcrumbs();
    const { source, id } = await registerSource();
    await waitForFrames(() => breadcrumbs.names().includes("inner") && names().includes("inner"), {
      description: "Auto to show the real Tree-sitter result in both consumers",
    });
    registry.setDocumentSource(editor, id);
    await Promise.all([registry.getFileSymbols(editor), registry.getFileSymbolTree(editor)]);
    await waitForFrames(
      () => names().includes("Semantic") && breadcrumbs.names().includes("Semantic"),
      {
        description: "the selected source to replace both consumer trees",
      },
    );
    assert.equal(source.calls, 1);
    assert.ok(!names().includes("inner"));
    assert.ok(!breadcrumbs.names().includes("inner"));
    registry.setDocumentSource(editor, null);
    await waitForFrames(() => names().includes("inner") && breadcrumbs.names().includes("inner"), {
      description: "Auto to restore the shared Tree-sitter result",
    });
    registry.setDocumentSource(editor, id);
    await waitForFrames(
      () => names().includes("Semantic") && breadcrumbs.names().includes("Semantic"),
      {
        description: "switching back to reuse the current selected source cache",
      },
    );
    assert.equal(source.calls, 1);
  });

  describe("fast refreshes", () => {
    for (const trigger of ["typing", "save"]) {
      it(`keeps outline and breadcrumb contents visible while a fast ${trigger} refresh replaces them`, async (t) => {
        const savedPath =
          trigger === "save"
            ? path.join(os.tmpdir(), `lumine-outline-save-${process.pid}-${Date.now()}.js`)
            : null;
        if (savedPath) {
          editor.getBuffer().setPath(savedPath);
          await registry.getFileSymbolTree(editor);
        }
        const breadcrumbs = await openBreadcrumbs();
        const { source, id } = await registerSource();
        registry.setDocumentSource(editor, id);
        await waitForFrames(
          () => names().includes("Semantic") && breadcrumbs.names().includes("Semantic"),
          { description: "the selected source's initial symbols to reach both consumers" },
        );
        const emptyStates = [];
        const observer = new MutationObserver(() => {
          if (
            !names().length ||
            !breadcrumbs.names().length ||
            view.element.querySelector("background-tips")
          ) {
            emptyStates.push(true);
          }
        });
        observer.observe(view.element, { childList: true, subtree: true });
        observer.observe(breadcrumbs.view.element, { childList: true, subtree: true });
        try {
          t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
          source.mode = "pending";
          if (trigger === "typing") {
            editor.insertText(" ");
            t.mock.timers.tick(300);
          } else {
            await editor.save();
          }
          await flushMicrotasks();
          assert.equal(typeof source.complete, "function");
          t.mock.timers.tick(150);
          await view.update();
          assert.deepEqual(names(), ["Semantic"]);
          assert.deepEqual(breadcrumbs.names(), ["Semantic"]);
          assert.equal(view.element.querySelector("background-tips"), null);
          source.complete([
            {
              name: "Updated",
              tag: "class",
              position: [0, 0],
              range: [
                [0, 0],
                [6, 0],
              ],
            },
          ]);
          await waitForFrames(
            () => names().includes("Updated") && breadcrumbs.names().includes("Updated"),
            { description: "fresh symbols to replace both retained consumer views" },
          );
          // A native save notification may have queued file reconciliation.
          t.mock.timers.runAll();
          await flushMicrotasks();
          assert.deepEqual(emptyStates, []);
        } finally {
          t.mock.timers.reset();
          observer.disconnect();
          if (savedPath && fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
        }
      });
    }
  });

  it("clears the selected source's empty, unavailable and failed results without fallback", async () => {
    const breadcrumbs = await openBreadcrumbs();
    const filePath = breadcrumbs.view.fileContent.textContent;
    const { source, id } = await registerSource();
    registry.setDocumentSource(editor, id);
    await waitForFrames(() => names().includes("Semantic"), {
      description: "the selected source's initial tree to render",
    });
    source.mode = "empty";
    source.invalidate();
    assert.deepEqual(await registry.getFileSymbolTree(editor), []);
    await waitForFrames(
      () => view.element.querySelector("background-tips")?.textContent === "No symbols",
      {
        description: "a valid empty result to clear the selected outline",
      },
    );
    assert.deepEqual(breadcrumbs.names(), []);
    assert.equal(breadcrumbs.view.fileContent.textContent, filePath);
    for (const mode of ["unavailable", "error"]) {
      source.mode = "symbols";
      source.invalidate();
      await waitForFrames(
        () => names().includes("Semantic") && breadcrumbs.names().includes("Semantic"),
        {
          description: "the selected source to recover before the next failure",
        },
      );
      source.mode = mode;
      source.invalidate();
      assert.equal(await registry.getFileSymbolTree(editor), null);
      await waitForFrames(() => names().length === 0 && breadcrumbs.names().length === 0, {
        description: "the selected source's failure to clear obsolete symbols",
      });
      assert.ok(!names().includes("inner"));
      assert.equal(breadcrumbs.view.fileContent.textContent, filePath);
    }
  });

  it("keeps file choices independent and applies grammar choices to inheriting editors", async () => {
    const firstPane = lumine.workspace.getCenter().getActivePane();
    const firstBreadcrumbs = await openBreadcrumbs();
    const { source, id } = await registerSource();
    const other = lumine.workspace.buildTextEditor();
    otherEditors.push(other);
    other.setGrammar(editor.getGrammar());
    other.setText(editor.getText());
    const secondPane = firstPane.splitRight({ items: [other] });
    other.setCursorBufferPosition([2, 6]);
    await other.whenGrammarSettled();
    await registry.getFileSymbolTree(other);
    secondPane.activate();
    const secondBreadcrumbs = await openBreadcrumbs();
    await waitForFrames(
      () => names().includes("inner") && secondBreadcrumbs.names().includes("inner"),
      {
        description: "the second editor's Auto source to reach both consumers",
      },
    );

    registry.setDocumentSource(editor, id);
    await waitForFrames(() => firstBreadcrumbs.names().includes("Semantic"), {
      description: "a file choice to change only that editor's breadcrumb tree",
    });
    assert.ok(secondBreadcrumbs.names().includes("inner"));
    assert.ok(names().includes("inner"));
    assert.equal(source.calls, 1);

    const treeSitter = (await registry.listDocumentSources(editor)).find(
      ({ name }) => name === "Tree-sitter",
    );
    registry.setDocumentSource(editor, treeSitter.id);
    await waitForFrames(() => firstBreadcrumbs.names().includes("inner"), {
      description: "the first editor to retain an explicit Tree-sitter file choice",
    });
    registry.setDocumentSource(other, id, { scope: "grammar" });
    await waitForFrames(
      () => names().includes("Semantic") && secondBreadcrumbs.names().includes("Semantic"),
      {
        description: "the grammar choice to refresh its inheriting editor and outline",
      },
    );
    assert.ok(firstBreadcrumbs.names().includes("inner"));
    assert.equal(registry.getDocumentSourceState(editor).scope, "file");
    assert.equal(registry.getDocumentSourceState(other).scope, "grammar");
    assert.equal(source.calls, 2);
  });

  it("withdraws a previous selected source after the grace period while its late response is pending", async () => {
    const breadcrumbs = await openBreadcrumbs();
    const filePath = breadcrumbs.view.fileContent.textContent;
    const { source, id } = await registerSource();
    await waitForFrames(() => names().includes("inner") && breadcrumbs.names().includes("inner"), {
      description: "the initial Tree-sitter result in both views before the source switch",
    });
    assert.equal(registry.getDocumentSourceState(editor).source.id, "symbol-tree-sitter");
    source.mode = "pending";
    registry.setDocumentSource(editor, id);
    await waitForFrames(
      () => source.complete && names().length === 0 && breadcrumbs.names().length === 0,
      {
        description: "the source switch to clear the old outline before a reply",
      },
    );
    const pending = registry.getFileSymbolTree(editor);
    registry.setDocumentSource(editor, null);
    await waitForFrames(() => names().includes("inner") && breadcrumbs.names().includes("inner"), {
      description: "the newer Auto request to restore Tree-sitter symbols",
    });
    source.complete([
      {
        name: "Late",
        position: [0, 0],
        range: [
          [0, 0],
          [6, 0],
        ],
      },
    ]);
    assert.equal(await pending, null);
    await view.update();
    assert.ok(!names().includes("Late"));
    assert.ok(names().includes("inner"));
    assert.ok(!breadcrumbs.names().includes("Late"));
    assert.equal(breadcrumbs.view.fileContent.textContent, filePath);
    assert.equal(
      (await registry.getFileSymbols(editor)).some(({ name }) => name === "Late"),
      false,
    );
  });
});
