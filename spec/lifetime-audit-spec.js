const { Emitter, Point, Range } = require("lumine");
describe("Outline service and pane lifetime audit", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, view, leases, emitters, gates, work;
  function registry() {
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
      destroy: jasmine.createSpy("borrowed registry destroy"),
    };
  }
  function provide(value) {
    const lease = lumine.packages.serviceHub.provide("symbol.registry", "1.1.0", value);
    leases.push(lease);
    return lease;
  }
  function deferred() {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    gates.push(resolve);
    return { promise, resolve };
  }
  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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
  it("keeps the same borrowed registry until the last actual service edge ends", () => {
    const payload = registry(),
      first = provide(payload),
      second = provide(payload);
    view = main.getOutlineView();
    first.dispose();
    expect(main.registry).toBe(payload);
    expect(view.registry).toBe(payload);
    expect(payload.destroy).not.toHaveBeenCalled();
    second.dispose();
    expect(main.registry).toBeNull();
  });
  it("falls back to the newest remaining live registry after a distinct provider withdraws", () => {
    const older = registry(),
      newer = registry();
    provide(older);
    const second = provide(newer);
    view = main.getOutlineView();
    expect(view.registry).toBe(newer);
    second.dispose();
    expect(main.registry).toBe(older);
    expect(view.registry).toBe(older);
    expect(older.destroy).not.toHaveBeenCalled();
    expect(newer.destroy).not.toHaveBeenCalled();
  });
  it("does not reveal an old view while its real pane retirement is pending", async () => {
    view = main.getOutlineView();
    const closeGate = deferred();
    expect(view.show()).toBeTrue();
    const pane = lumine.workspace.paneForItem(view);
    const close = pane.onWillDestroyItem(({ item }) =>
      item === view ? closeGate.promise : undefined,
    );
    leases.push(close);
    const closing = main.deactivate();
    work.push(closing);
    expect(main.subscriptions).toBeNull();
    const dock = lumine.workspace.paneContainerForItem(view);
    dock.hide();
    expect(view.show()).toBeFalse();
    expect(dock.isVisible()).toBeFalse();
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
    expect(replacement).not.toBe(view);
    gate.resolve();
    await closing;
    expect(main.getOutlineView()).toBe(replacement);
  });
  it("shows a loading view immediately without stealing focus while symbols arrive", async () => {
    const gate = deferred(),
      payload = registry();
    const symbols = payload.peekFileSymbolTree();
    payload.peekFileSymbolTree = () => null;
    payload.getFileSymbolTree = () => gate.promise;
    provide(payload);
    view = main.getOutlineView();
    const focused = document.activeElement;
    expect(view.show()).toBeTrue();
    expect(lumine.workspace.paneContainerForItem(view).isVisible()).toBeTrue();
    expect(view.element.querySelector("[role=status]").textContent).toBe("Loading symbols…");
    expect(document.activeElement).toBe(focused);
    gate.resolve(symbols);
    await conditionPromise(() => view.element.querySelector("li.outline-view-entry"));
    expect(view.element.querySelector("[role=status]")).toBeNull();
    expect(document.activeElement).toBe(focused);
  });
  it("does not reopen the previous editor after a symbol action clears search", async () => {
    const payload = registry();
    provide(payload);
    view = main.getOutlineView();
    const clearing = deferred();
    spyOn(view, "clearSearch").and.returnValue(clearing.promise);
    const action = view.activateSymbol(payload.peekFileSymbolTree()[0], { clearSearch: true });
    work.push(action);
    const replacement = await lumine.workspace.open();
    try {
      expect(view.activeEditor).toBe(replacement);
      const open = spyOn(lumine.workspace, "open").and.callThrough();
      const cursor = spyOn(editor, "setCursorBufferPosition");
      clearing.resolve();
      await action;
      expect(open).not.toHaveBeenCalled();
      expect(cursor).not.toHaveBeenCalled();
      expect(lumine.workspace.getCenter().getActivePaneItem()).toBe(replacement);
    } finally {
      replacement.destroy();
    }
  });
  it("cancels a pending symbol reveal when a different editor takes ownership", async () => {
    const payload = registry();
    provide(payload);
    view = main.getOutlineView();
    const workspace = lumine.workspace;
    const open = workspace.open.bind(workspace);
    const opening = deferred();
    let signal;
    spyOn(workspace, "open").and.callFake((target, options) => {
      if (target !== editor) return open(target, options);
      signal = options.signal;
      return opening.promise;
    });
    const action = view.activateSymbol(payload.peekFileSymbolTree()[0]);
    work.push(action);
    const replacement = await workspace.open();
    try {
      expect(view.activeEditor).toBe(replacement);
      expect(signal.aborted).toBe(true);
      const cursor = spyOn(editor, "setCursorBufferPosition");
      const scroll = spyOn(editor, "scrollToZone");
      const focus = spyOn(lumine.views.getView(editor), "focus");
      opening.resolve(editor);
      await action;
      expect(cursor).not.toHaveBeenCalled();
      expect(scroll).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
    } finally {
      replacement.destroy();
    }
  });
  it("releases a pending reveal when its symbol registry withdraws", async () => {
    const payload = registry();
    const edge = provide(payload);
    view = main.getOutlineView();
    const opening = deferred();
    const open = spyOn(lumine.workspace, "open").and.returnValue(opening.promise);
    const action = view.activateSymbol(payload.peekFileSymbolTree()[0]);
    work.push(action);
    const cursor = spyOn(editor, "setCursorBufferPosition");
    edge.dispose();
    expect(open.calls.mostRecent().args[1].signal.aborted).toBeTrue();
    await action;
    opening.resolve(editor);
    await Promise.resolve();
    expect(cursor).not.toHaveBeenCalled();
  });
  it("releases a pending reveal immediately when the same editor changes", async () => {
    const payload = registry();
    provide(payload);
    view = main.getOutlineView();
    const opening = deferred();
    const open = spyOn(lumine.workspace, "open").and.returnValue(opening.promise);
    const action = view.activateSymbol(payload.peekFileSymbolTree()[0]);
    work.push(action);
    editor.setText("changed after selection");
    const cursor = spyOn(editor, "setCursorBufferPosition");
    expect(open.calls.mostRecent().args[1].signal.aborted).toBeTrue();
    await action;
    opening.resolve(editor);
    await Promise.resolve();
    expect(view.activeEditor).toBe(editor);
    expect(cursor).not.toHaveBeenCalled();
  });
  it("settles loading when an edit invalidates the first response", async () => {
    const gate = deferred(),
      payload = registry();
    const symbols = payload.peekFileSymbolTree();
    payload.peekFileSymbolTree = () => null;
    payload.getFileSymbolTree = () => gate.promise;
    provide(payload);
    view = main.getOutlineView();
    expect(view.show()).toBeTrue();
    expect(view.element.querySelector(".dock-loading")).not.toBeNull();

    editor.setText("new content");
    gate.resolve(symbols);
    await conditionPromise(() => !view.element.querySelector(".dock-loading"));

    expect(view.element.querySelector("li.outline-view-entry")).toBeNull();
    expect(view.element.textContent).toContain("Symbol information is unavailable.");
  });
  it("emits destruction once for repeated calls on an actual Etch view", async () => {
    view = main.getOutlineView();
    const destroyed = jasmine.createSpy("destroyed");
    view.onDidDestroy(destroyed);
    await view.destroy();
    await view.destroy();
    expect(destroyed).toHaveBeenCalledTimes(1);
  });
  it("releases a native buffer change subscription while shared symbol data remains pending", async () => {
    const gate = deferred(),
      payload = registry();
    payload.getFileSymbolTree = () => gate.promise;
    provide(payload);
    const buffer = editor.getBuffer();
    const before = buffer.emitter.listenerCountForEventName("did-apply-changes");
    view = main.getOutlineView();
    expect(buffer.emitter.listenerCountForEventName("did-apply-changes")).toBeGreaterThan(before);
    await view.destroy();
    expect(buffer.emitter.listenerCountForEventName("did-apply-changes")).toBe(before);
    expect(editor.isDestroyed()).toBe(false);
    gate.resolve([]);
  });
  it("releases a real invalidation subscription returned by a factory that retires the view", async () => {
    view = main.getOutlineView();
    const payload = registry();
    const subscribe = payload.onDidInvalidateFileSymbols;
    let subscription;
    payload.onDidInvalidateFileSymbols = (callback) => {
      subscription = subscribe(callback);
      spyOn(subscription, "dispose").and.callThrough();
      work.push(main.deactivate());
      return subscription;
    };
    provide(payload);
    await Promise.allSettled(work);
    expect(subscription.dispose).toHaveBeenCalledTimes(1);
  });
  it("releases a native icon allocation returned after its actual render retires the view", async () => {
    provide(registry());
    view = main.getOutlineView();
    await conditionPromise(() => view.symbols?.length);
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    const apply = lumine.icons.applyTo.bind(lumine.icons),
      allocations = [];
    spyOn(lumine.icons, "applyTo").and.callFake((...args) => {
      const allocation = apply(...args);
      spyOn(allocation, "dispose").and.callThrough();
      allocations.push(allocation);
      work.push(main.deactivate());
      return allocation;
    });
    try {
      view.symbols[0].icon = "flame";
      await view.update();
      await Promise.allSettled(work);
      expect(allocations.length).toBeGreaterThan(0);
      for (const allocation of allocations) expect(allocation.dispose).toHaveBeenCalled();
    } finally {
      for (const allocation of allocations) allocation.dispose();
    }
  });
});
