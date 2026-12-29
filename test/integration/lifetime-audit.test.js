const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter, Point, Range } = require("lumine");
describe("Outline service and pane lifetime audit", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, view, leases, emitters, gates, work;
  function registry(t) {
    const emitter = new Emitter();
    emitters.push(emitter);
    const tree = [
      {
        name: "Owned outline",
        position: new Point(0, 0),
        range: new Range([0, 0], [1, 0]),
        children: [],
      },
    ];
    return {
      getFileSymbolTree: async () => tree,
      peekFileSymbolTree: () => tree,
      onDidInvalidateFileSymbols: (cb) => emitter.on("invalidate", cb),
      destroy: t.mock.fn(),
    };
  }
  function provide(value) {
    const lease = lumine.packages.serviceHub.provide("symbol.registry", "1.1.0", value);
    leases.push(lease);
    return lease;
  }
  function deferred() {
    const gate = Promise.withResolvers();
    gates.push(gate.resolve);
    return gate;
  }
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    leases = [];
    emitters = [];
    gates = [];
    work = [];
    main = (await lumine.packages.activatePackage("outline-view")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("controlled\noutline");
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    view = null;
  });
  afterEach(async () => {
    for (const resolve of gates) resolve();
    await Promise.allSettled(work);
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("outline-view");
    if (view) {
      const pane = lumine.workspace.paneForItem(view);
      if (pane) await pane.destroyItem(view, true);
    }
    for (const emitter of emitters) emitter.dispose();
    editor.destroy();
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
  });
  it("keeps the same borrowed registry until the last actual service edge ends", (t) => {
    const payload = registry(t),
      first = provide(payload),
      second = provide(payload);
    view = main.getOutlineView();
    first.dispose();
    assert.equal(main.registry, payload);
    assert.equal(view.registry, payload);
    assert.equal(payload.destroy.mock.callCount(), 0);
    second.dispose();
    assert.equal(main.registry, null);
  });
  it("falls back to the newest remaining live registry after a distinct provider withdraws", (t) => {
    const older = registry(t),
      newer = registry(t);
    provide(older);
    const second = provide(newer);
    view = main.getOutlineView();
    assert.equal(view.registry, newer);
    second.dispose();
    assert.equal(main.registry, older);
    assert.equal(view.registry, older);
    assert.equal(older.destroy.mock.callCount(), 0);
    assert.equal(newer.destroy.mock.callCount(), 0);
  });
  it("does not reveal an old view while its real pane retirement is pending", async () => {
    view = main.getOutlineView();
    const closeGate = deferred();
    assert.equal(view.show(), true);
    const pane = lumine.workspace.paneForItem(view);
    const close = pane.onWillDestroyItem(({ item }) =>
      item === view ? closeGate.promise : undefined,
    );
    leases.push(close);
    const closing = main.deactivate();
    work.push(closing);
    assert.equal(main.subscriptions, null);
    const dock = lumine.workspace.paneContainerForItem(view);
    dock.hide();
    assert.equal(view.show(), false);
    assert.equal(dock.isVisible(), false);
    closeGate.resolve();
    await closing;
  });
  it("keeps the newer view when an old real pane close completes after replacement activation", async () => {
    view = main.getOutlineView();
    await view.show();
    const gate = deferred(),
      pane = lumine.workspace.paneForItem(view);
    leases.push(pane.onWillDestroyItem(({ item }) => (item === view ? gate.promise : undefined)));
    const closing = main.deactivate();
    work.push(closing);
    main.activate();
    const replacement = main.getOutlineView();
    assert.notEqual(replacement, view);
    gate.resolve();
    await closing;
    assert.equal(main.getOutlineView(), replacement);
  });
  it("shows a loading view immediately without stealing focus while symbols arrive", async (t) => {
    const gate = deferred(),
      payload = registry(t);
    const symbols = payload.peekFileSymbolTree();
    payload.peekFileSymbolTree = () => null;
    payload.getFileSymbolTree = () => gate.promise;
    provide(payload);
    view = main.getOutlineView();
    const focused = document.activeElement;
    assert.equal(view.show(), true);
    assert.equal(lumine.workspace.paneContainerForItem(view).isVisible(), true);
    const loading = view.element.querySelector("[role=status]");
    assert.equal(loading.textContent, "Loading symbols…");
    assert.equal(loading.hasAttribute("data-loading-ready"), false);
    assert.equal(document.activeElement, focused);
    gate.resolve(symbols);
    await conditionPromise(() => view.element.querySelector("li.outline-view-entry"));
    assert.equal(view.element.querySelector("[role=status]"), null);
    assert.equal(document.activeElement, focused);
  });
  it("does not reopen the previous editor after a symbol action clears search", async (t) => {
    const payload = registry(t);
    provide(payload);
    view = main.getOutlineView();
    const clearing = deferred();
    t.mock.method(view, "clearSearch", globalThis.mockResult.value(clearing.promise));
    const action = view.activateSymbol(payload.peekFileSymbolTree()[0], { clearSearch: true });
    work.push(action);
    const replacement = await lumine.workspace.open();
    try {
      assert.equal(view.activeEditor, replacement);
      const open = t.mock.method(lumine.workspace, "open");
      const cursor = t.mock.method(editor, "setCursorBufferPosition", () => {});
      clearing.resolve();
      await action;
      assert.equal(open.mock.callCount(), 0);
      assert.equal(cursor.mock.callCount(), 0);
      assert.equal(lumine.workspace.getCenter().getActivePaneItem(), replacement);
    } finally {
      replacement.destroy();
    }
  });
  it("cancels a pending symbol reveal when a different editor takes ownership", async (t) => {
    const payload = registry(t);
    provide(payload);
    view = main.getOutlineView();
    const workspace = lumine.workspace;
    const open = workspace.open.bind(workspace);
    const opening = deferred();
    let signal;
    t.mock.method(workspace, "open", (target, options) => {
      if (target !== editor) return open(target, options);
      signal = options.signal;
      return opening.promise;
    });
    const action = view.activateSymbol(payload.peekFileSymbolTree()[0]);
    work.push(action);
    const replacement = await workspace.open();
    try {
      assert.equal(view.activeEditor, replacement);
      assert.equal(signal.aborted, true);
      const cursor = t.mock.method(editor, "setCursorBufferPosition", () => {});
      const scroll = t.mock.method(editor, "scrollToZone", () => {});
      const focus = t.mock.method(lumine.views.getView(editor), "focus", () => {});
      opening.resolve(editor);
      await action;
      assert.equal(cursor.mock.callCount(), 0);
      assert.equal(scroll.mock.callCount(), 0);
      assert.equal(focus.mock.callCount(), 0);
    } finally {
      replacement.destroy();
    }
  });
  it("releases a pending reveal when its symbol registry withdraws", async (t) => {
    const payload = registry(t);
    const edge = provide(payload);
    view = main.getOutlineView();
    const opening = deferred();
    const open = t.mock.method(
      lumine.workspace,
      "open",
      globalThis.mockResult.value(opening.promise),
    );
    const action = view.activateSymbol(payload.peekFileSymbolTree()[0]);
    work.push(action);
    const cursor = t.mock.method(editor, "setCursorBufferPosition", () => {});
    edge.dispose();
    assert.equal(open.mock.calls.at(-1).arguments[1].signal.aborted, true);
    await action;
    opening.resolve(editor);
    await Promise.resolve();
    assert.equal(cursor.mock.callCount(), 0);
  });
  it("releases a pending reveal immediately when the same editor changes", async (t) => {
    const payload = registry(t);
    provide(payload);
    view = main.getOutlineView();
    const opening = deferred();
    const open = t.mock.method(
      lumine.workspace,
      "open",
      globalThis.mockResult.value(opening.promise),
    );
    const action = view.activateSymbol(payload.peekFileSymbolTree()[0]);
    work.push(action);
    editor.setText("changed after selection");
    const cursor = t.mock.method(editor, "setCursorBufferPosition", () => {});
    assert.equal(open.mock.calls.at(-1).arguments[1].signal.aborted, true);
    await action;
    opening.resolve(editor);
    await Promise.resolve();
    assert.equal(view.activeEditor, editor);
    assert.equal(cursor.mock.callCount(), 0);
  });
  it("settles loading when an edit invalidates the first response", async (t) => {
    const gate = deferred(),
      payload = registry(t);
    const symbols = payload.peekFileSymbolTree();
    payload.peekFileSymbolTree = () => null;
    payload.getFileSymbolTree = () => gate.promise;
    provide(payload);
    view = main.getOutlineView();
    assert.equal(view.show(), true);
    assert.notEqual(view.element.querySelector(".dock-loading"), null);

    editor.setText("new content");
    gate.resolve(symbols);
    await conditionPromise(() => !view.element.querySelector(".dock-loading"));

    assert.equal(view.element.querySelector("li.outline-view-entry"), null);
    assert.ok(view.element.textContent.includes("Symbol information is unavailable."));
  });
  it("emits destruction once for repeated calls on an actual Etch view", async (t) => {
    view = main.getOutlineView();
    const destroyed = t.mock.fn();
    view.onDidDestroy(destroyed);
    await view.destroy();
    await view.destroy();
    assert.equal(destroyed.mock.callCount(), 1);
  });
  it("releases a native buffer change subscription while shared symbol data remains pending", async (t) => {
    const gate = deferred(),
      payload = registry(t);
    payload.getFileSymbolTree = () => gate.promise;
    provide(payload);
    const buffer = editor.getBuffer();
    const before = buffer.emitter.listenerCountForEventName("did-apply-changes");
    view = main.getOutlineView();
    assert.equal(buffer.emitter.listenerCountForEventName("did-apply-changes"), before);
    view.show();
    assert.ok(buffer.emitter.listenerCountForEventName("did-apply-changes") > before);
    await view.destroy();
    assert.equal(buffer.emitter.listenerCountForEventName("did-apply-changes"), before);
    assert.equal(editor.isDestroyed(), false);
    gate.resolve([]);
  });
  it("releases a real invalidation subscription returned by a factory that retires the view", async (t) => {
    view = main.getOutlineView();
    const payload = registry(t);
    const subscribe = payload.onDidInvalidateFileSymbols;
    let subscription;
    payload.onDidInvalidateFileSymbols = (callback) => {
      subscription = subscribe(callback);
      t.mock.method(subscription, "dispose");
      work.push(main.deactivate());
      return subscription;
    };
    provide(payload);
    await Promise.allSettled(work);
    assert.equal(subscription.dispose.mock.callCount(), 1);
  });
  it("releases a native icon allocation returned after its actual render retires the view", async (t) => {
    provide(registry(t));
    view = main.getOutlineView();
    view.show();
    await conditionPromise(() => view.symbols?.length);
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    const apply = lumine.icons.applyTo.bind(lumine.icons),
      allocations = [];
    t.mock.method(lumine.icons, "applyTo", (...args) => {
      const allocation = apply(...args);
      t.mock.method(allocation, "dispose");
      allocations.push(allocation);
      work.push(main.deactivate());
      return allocation;
    });
    try {
      view.symbols[0].icon = "flame";
      await view.update();
      await Promise.allSettled(work);
      assert.ok(allocations.length > 0);
      for (const allocation of allocations) assert.ok(allocation.dispose.mock.callCount() > 0);
    } finally {
      for (const allocation of allocations) allocation.dispose();
    }
  });
});
