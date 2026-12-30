const {
  CompositeDisposable,
  ListViewport,
  Disposable,
  Emitter,
  Point,
  SourceRequest,
  TextEditor,
} = require("lumine");
const etch = require("@lumine-code/etch");

const OUTLINE_VIEW_URI = "lumine://outline-view";
const SYMBOL_REFRESH_GRACE_PERIOD = 200;
const SYMBOL_BLOCK_SIZE = 64;

// Providers can return crossing or unordered ranges. Preserve tree order,
// but skip whole groups whose ranges cannot touch the cursor row.
function rowBlocks(symbols) {
  const blocks = [];
  for (let start = 0; start < symbols.length; start += SYMBOL_BLOCK_SIZE) {
    const end = Math.min(start + SYMBOL_BLOCK_SIZE, symbols.length);
    let first = Infinity,
      last = -Infinity;
    for (let i = start; i < end; i++) {
      const { range } = symbols[i];
      first = Math.min(first, range.start.row);
      last = Math.max(last, range.end.row);
    }
    blocks.push({ start, end, first, last });
  }
  return blocks;
}

function classNames(...args) {
  const classes = [];
  for (const arg of args) {
    if (!arg) continue;
    if (typeof arg === "string") {
      classes.push(arg);
    } else {
      for (const key of Object.keys(arg)) {
        if (arg[key]) classes.push(key);
      }
    }
  }
  return classes.join(" ");
}

function iconTargetForSymbol(symbol) {
  const explicit = symbol.icon;
  if (explicit?.startsWith("type-")) {
    return { kind: explicit.slice("type-".length), context: "outline-view" };
  }
  if (explicit) {
    const name = explicit.startsWith("icon-") ? explicit.slice("icon-".length) : explicit;
    return { name, context: "outline-view" };
  }
  const kind = symbol.tag ?? symbol.kind;
  return kind ? { kind, context: "outline-view" } : { name: "code", context: "outline-view" };
}

function titleForSymbol(symbol) {
  let kindTag = "";
  const kind = symbol.tag ?? symbol.kind;
  if (kind) {
    kindTag = ` (${kind})`;
  } else if (symbol.icon) {
    kindTag = ` (${symbol.icon})`;
  }
  return `${symbol.name}${kindTag}`;
}

function sameSymbol(current, previous) {
  return (
    current &&
    previous &&
    (current === previous ||
      (current.name === previous.name &&
        current.position.isEqual(previous.position) &&
        current.providerId === previous.providerId &&
        current.providerName === previous.providerName))
  );
}

// The dock item. Renders the symbols of the active editor as a collapsible
// tree with independent cursor tracking and temporary keyboard selection.
class OutlineView {
  constructor(registry = null) {
    this.registry = null;
    this.registryDisposable = null;
    this.registryRevision = 0;
    this.editorSymbolsList = new WeakMap();
    this.symbolRequests = new Map();
    this.symbolRefresh = null;
    this.navigation = null;
    this.destroyed = false;
    this.retired = false;
    this.symbolEntryToRefTable = new Map();
    this.refToSymbolEntryTable = new Map();
    this.disposables = new CompositeDisposable();
    this.iconDisposables = new CompositeDisposable();
    this.iconApplications = new Map();
    this.iconUpdate = 0;
    this.emitter = new Emitter();
    this.symbols = null;
    this.currentSymbol = null;
    this.currentRef = null;
    this.currentStackRefs = [];
    this.selectedSymbol = null;
    this.selectedRef = null;
    this.selectionBeforeRefresh = null;
    this.selectionResetTimer = null;
    this.activeEditor = null;
    this.activeEditorDisposables = null;
    this.dockVisible = false;
    this.revealPending = false;
    this.symbolId = 1;
    this.collapsedBranches = new WeakMap();
    this.searchQuery = "";
    this.searchResults = null;
    this.searchUpdateTimer = null;
    this.config = lumine.config.get("outline-view");

    etch.initialize(this);
    this.scrollbarGeometry = null;
    if (typeof lumine.scrollbars.createPageScroller === "function") {
      this.scrollNavigation = lumine.scrollbars.bindNavigation(this.refs.scroller, {
        wheel: true,
        onScroll: () => this.viewport?.update(),
        stepsOnly: true,
      });
      this.disposables.add(this.scrollNavigation);
    }
    this.disposables.add(
      lumine.scrollbars.observe(this.refs.scroller, (geometry) => {
        this.scrollbarGeometry = geometry;
      }),
      lumine.textEditors.add(this.refs.searchEditor, { role: "input" }),
      this.refs.searchEditor.onDidChange(() => {
        if (this.retired) return;
        this.readSearchQuery();
      }),
    );

    this.element.addEventListener("click", (event) => {
      if (this.retired) return;
      if (event.button !== 0 || (process.platform === "darwin" && event.ctrlKey)) return;
      if (!this.activeEditor || !this.hasCurrentTree()) return;
      const target = event.target?.closest("li.outline-view-entry");
      if (!target || !this.refs.scroller.contains(target)) return;
      const symbol = this.symbolForElement(target);
      if (!symbol) return;
      if (this.isClickOnCaret(event)) {
        if (!target.querySelector(":scope > .list-tree")) return;
        lumine.scrollbars.reveal(this.refs.scroller);
        this.collapseEntry(target);
        return;
      }
      this.activateSymbol(symbol, {
        addCursor: process.platform === "darwin" ? event.metaKey : event.ctrlKey,
        clearSearch: event.altKey,
      });
    });

    this.handleEvents();
    this.setRegistry(registry);
  }

  retire() {
    if (this.retired) return;
    this.retired = true;
    this.pausedTree = null;
    this.viewport?.dispose();
    this.symbolIndex = null;
    this.cancelSymbolRequests();
    this.clearSymbolRefresh();
    clearTimeout(this.searchUpdateTimer);
    clearTimeout(this.selectionResetTimer);
    this.iconApplications.clear();
    const resources = [
      this.activeEditorDisposables,
      this.registryDisposable,
      this.iconDisposables,
      this.disposables,
    ].filter(Boolean);
    this.activeEditorDisposables = null;
    this.registryDisposable = null;
    new CompositeDisposable(...resources).dispose();
  }

  destroy() {
    if (this.destroyPromise) return this.destroyPromise;
    const { promise, resolve, reject } = Promise.withResolvers();
    this.destroyPromise = promise;
    this.destroyed = true;
    this.searchMatcherCache = null;
    let failure;
    try {
      this.retire();
      this.emitter.emit("did-destroy");
    } catch (error) {
      failure = error;
    }
    this.emitter.dispose();
    try {
      Promise.resolve(etch.destroy(this)).then(
        () => (failure ? reject(failure) : resolve()),
        reject,
      );
    } catch (error) {
      reject(error);
    }
    return promise;
  }

  onDidDestroy(callback) {
    if (this.destroyed) return new Disposable();
    return this.emitter.on("did-destroy", callback);
  }

  getTitle() {
    return "Outline";
  }

  getURI() {
    return OUTLINE_VIEW_URI;
  }

  serialize() {
    return { deserializer: "outline-view/OutlineView" };
  }

  getIconName() {
    return "list-unordered";
  }

  getDefaultLocation() {
    return this.config?.showOnRightSide ? "right" : "left";
  }

  getAllowedLocations() {
    // When the workspace chooses a dock location for an item, it picks the
    // first one indicated in this array.
    return this.getDefaultLocation() === "left" ? ["left", "right"] : ["right", "left"];
  }

  isPermanentDockItem() {
    return false;
  }

  getPreferredWidth() {
    if (!this.refs?.list) return;
    this.refs.list.style.width = "min-content";
    const result = this.refs.list.offsetWidth;
    this.refs.list.style.width = "";
    return result;
  }

  handleEvents() {
    this.disposables.add(
      lumine.config.onDidChange("outline-view", ({ newValue }) => {
        this.config = newValue;
        this.pausedTree = null;
        this.symbolIndex = null;
        if (!this.dockVisible) return;
        this.searchResults = this.filterSymbols(this.searchQuery);
        this.update();
      }),
      lumine.workspace.getCenter().observeActivePaneItem((item) => {
        if (item === this.activeEditor) return;
        if (lumine.workspace.isTextEditor(item)) {
          this.switchToEditor(item);
        } else {
          this.clearActiveEditor();
        }
      }),
      lumine.workspace.observeDockItemVisibility(this, (visible) => {
        if (this.retired) return;
        if (!visible) {
          this.revealPending = false;
          if (!this.dockVisible) return;
          this.pauseTree();
          this.dockVisible = false;
          // A hidden dock may stay alive for the entire workspace session.
          // Drop its cursor observers and its own waits, not the shared fetch.
          this.cancelSymbolRequests();
          this.clearSymbolRefresh();
          this.activeEditorDisposables?.dispose();
          clearTimeout(this.searchUpdateTimer);
          return;
        }
        this.revealPending = true;
        this.finishReveal({ deferLoad: true });
      }),
      lumine.commands.add(this.element, {
        "core:move-up": (event) => this.moveUp(event),
        "core:move-down": (event) => this.moveDown(event),
        "core:move-to-top": (event) => this.moveToTop(event),
        "core:move-to-bottom": (event) => this.moveToBottom(event),
        "outline-view:select-previous-entry": {
          description: "Select the previous visible symbol without leaving the outline.",
          didDispatch: (event) => this.moveUp(event),
        },
        "outline-view:select-next-entry": {
          description: "Select the next visible symbol without leaving the outline.",
          didDispatch: (event) => this.moveDown(event),
        },
        "outline-view:collapse-selected-entry": {
          description: "Collapse the selected branch, or select and collapse its parent.",
          didDispatch: () => this.collapseSelectedEntry(),
        },
        "outline-view:expand-selected-entry": {
          description: "Expand the selected symbol's children.",
          didDispatch: () => this.expandSelectedEntry(),
        },
        "outline-view:activate-selected-entry": {
          description: "Jump to the selected symbol and focus its editor.",
          didDispatch: () => this.activateSelectedEntry(),
        },
        "outline-view:activate-selected-entry-clear-search": {
          description: "Jump to the selected symbol, clear search, and focus its editor.",
          didDispatch: () => this.activateSelectedEntry({ clearSearch: true }),
        },
        "outline-view:activate-selected-entry-add-cursor": {
          description: "Add a cursor at the selected symbol, keeping the outline focused.",
          didDispatch: () => this.activateSelectedEntry({ addCursor: true }),
        },
        "outline-view:clear-search": {
          description: "Empty the outline's search field.",
          didDispatch: () => this.clearSearch(),
        },
        "outline-view:focus-search": {
          description: "Put the cursor in the outline's search field.",
          didDispatch: () => this.focusSearch(),
        },
        "outline-view:toggle-search-focus": {
          description: "Move focus between the search field and the tree.",
          didDispatch: () => this.toggleSearchFocus(),
        },
        "outline-view:unfocus": {
          description: "Return focus to the editor, leaving the outline open.",
          didDispatch: () => this.unfocus(),
        },
      }),
    );

    this.element.addEventListener("focus", () => this.focus());
    this.element.addEventListener("focusout", () => this.resetSelectionOnFocusOut());
  }

  setRegistry(registry) {
    if (this.retired) return;
    this.pausedTree = null;
    const revision = ++this.registryRevision;
    const owns = () =>
      !this.retired && this.registryRevision === revision && this.registry === registry;
    this.clearSymbolRefresh();
    const previous = this.registryDisposable;
    this.registryDisposable = null;
    this.registry = registry;
    this.cancelSymbolRequests();
    this.editorSymbolsList = new WeakMap();
    this.navigation?.dispose();
    previous?.dispose();
    if (!owns()) return;

    if (registry) {
      const subscription = registry.onDidInvalidateFileSymbols(({ editor }) => {
        if (!owns()) return;
        this.cancelSymbolRequests(editor);
        if (editor) this.editorSymbolsList.delete(editor);
        else this.editorSymbolsList = new WeakMap();
        if (!this.dockVisible || !this.activeEditor) return;
        if (editor && editor !== this.activeEditor) return;
        if (this.selectedSymbol) {
          this.selectionBeforeRefresh = {
            editor: this.activeEditor,
            symbol: this.selectedSymbol,
          };
        }
        this.populateForEditor(this.activeEditor);
      });
      if (!owns()) {
        subscription.dispose();
        return;
      }
      this.registryDisposable = subscription;
    }

    if (!this.dockVisible || !this.activeEditor) return;
    this.setSymbols(null);
    if (registry) this.populateForEditor(this.activeEditor);
  }

  isFocused() {
    const active = document.activeElement;
    return this.element === active || this.element.contains(active);
  }

  hasCurrentTree() {
    // Both an editor switch and a fresh result in the same editor can
    // precede the DOM patch. Cursor and click events still see the old IDs.
    return (
      !this.retired &&
      this.dockVisible &&
      this.renderedOwner === this.activeEditorDisposables &&
      this.renderedSymbols === this.symbols
    );
  }

  // Move the selection up to the previous item.
  moveUp(event) {
    return this.moveDelta(event, -1);
  }

  // Move the selection down to the next item.
  moveDown(event) {
    return this.moveDelta(event, 1);
  }

  moveDelta(event, delta) {
    event.stopImmediatePropagation();
    if (!this.hasCurrentTree()) return;
    const items = this.viewport?.items ?? this.getVisibleListItems();
    if (!items.length) return;

    let index = this.viewport
      ? (this.viewport.positions.get(this.symbolForElement(this.selectedRef ?? this.currentRef)) ??
        -1)
      : items.indexOf(this.selectedRef ?? this.currentRef);
    if (index === -1) index = delta > 0 ? -1 : 0;
    const newIndex = (index + delta + items.length) % items.length;

    return this.moveToIndex(newIndex, items);
  }

  // Move to the symbol at the given index in the flat list of visible
  // symbols. A negative index counts from the end.
  moveToIndex(index, items) {
    if (!this.hasCurrentTree()) return;
    if (!items) {
      items = this.viewport?.items ?? this.getVisibleListItems();
    }
    if (items.length === 0) return;

    if (index < 0) {
      index = items.length + index;
    }

    const symbol = this.viewport ? items[index]?.symbol : this.symbolForElement(items[index]);
    if (!symbol) return;

    const editor = this.activeEditor;
    lumine.scrollbars.reveal(this.refs.scroller);
    this.setSelectedSymbol(symbol);
    this.focus();
    if (this.config?.visitEntriesOnKeyboardMovement && editor && editor === this.activeEditor) {
      // Keyboard preview stays synchronous and never opens or focuses a pane.
      this.navigation?.dispose();
      if (this.retired || editor.isDestroyed()) return;
      const buffer = editor.getBuffer();
      const revision = buffer.getTextRevision();
      editor.setCursorBufferPosition(symbol.position, { autoscroll: false });
      if (
        !this.retired &&
        editor === this.activeEditor &&
        !editor.isDestroyed() &&
        buffer.getTextRevision() === revision
      )
        editor.scrollToZone();
    }
  }

  moveToTop(event) {
    event.stopImmediatePropagation();
    this.moveToIndex(0);
  }

  moveToBottom(event) {
    event.stopImmediatePropagation();
    this.moveToIndex(-1);
  }

  collapseSelectedEntry() {
    const element = this.getActionEntry();
    if (!element) return;
    lumine.scrollbars.reveal(this.refs.scroller);
    this.setSelectedSymbol(this.symbolForElement(element));
    this.focus();
    if (this.setEntryCollapsed(element, true)) return;

    const parent = this.parentEntry(element);
    if (!parent) return;
    const symbol = this.symbolForElement(parent);
    this.setEntryCollapsed(parent, true);
    this.setSelectedSymbol(symbol);
  }

  expandSelectedEntry() {
    const element = this.getActionEntry();
    if (!element) return;
    lumine.scrollbars.reveal(this.refs.scroller);
    this.setSelectedSymbol(this.symbolForElement(element));
    this.focus();
    this.setEntryCollapsed(element, false);
  }

  collapseEntry(element) {
    return this.setEntryCollapsed(element, !element.classList.contains("collapsed"));
  }

  // Keep the registry's tracked Point, without holding the whole old subtree.
  // The next result can replace every symbol object after a single edit.
  isBranchCollapsed(symbol) {
    const records = this.collapsedBranches.get(this.activeEditor)?.get(symbol.name);
    const saved = records?.find((record) => sameSymbol(symbol, record));
    if (!saved) return false;
    saved.position = symbol.position;
    return true;
  }

  rememberBranch(symbol, collapsed) {
    if (!this.activeEditor) return;
    let branches = this.collapsedBranches.get(this.activeEditor);
    if (!branches) {
      if (!collapsed) return;
      this.collapsedBranches.set(this.activeEditor, (branches = new Map()));
    }
    const { name, position, providerId, providerName } = symbol;
    const records = branches.get(name) ?? [];
    if (collapsed) {
      records.push({ name, position, providerId, providerName });
      branches.set(name, records);
    } else {
      const remaining = records.filter((record) => !sameSymbol(symbol, record));
      if (remaining.length) branches.set(name, remaining);
      else branches.delete(name);
    }
  }

  setEntryCollapsed(element, collapsed) {
    const childrenGroup = element.querySelector(":scope > .list-tree");
    if (!childrenGroup || element.classList.contains("collapsed") === collapsed) return false;
    const symbol = this.symbolForElement(element);
    if (!symbol) return false;
    this.rememberBranch(symbol, collapsed);
    if (this.viewport) {
      this.projectSymbols();
      this.setCurrentSymbol(this.currentSymbol, { scroll: false });
      if (this.selectedSymbol) this.setSelectedSymbol(this.selectedSymbol);
      return true;
    }
    childrenGroup.classList.toggle("hidden", collapsed);
    element.classList.toggle("collapsed", collapsed);
    this.setCurrentSymbol(this.currentSymbol);
    if (this.selectedSymbol) this.setSelectedSymbol(this.selectedSymbol);
    return true;
  }

  activateSelectedEntry(options = {}) {
    const element = this.getActionEntry();
    if (!element) return;
    const symbol = this.symbolForElement(element);
    if (!symbol || this.retired) return;
    if (options.addCursor) this.focus();
    return this.activateSymbol(symbol, options);
  }

  async activateSymbol(symbol, options = {}) {
    const editor = this.activeEditor;
    const owner = this.activeEditorDisposables;
    if (!symbol || !editor || !owner || owner.disposed || editor.isDestroyed() || this.retired)
      return;
    const position = Point.fromObject(symbol.position, true);
    const pane = lumine.workspace.paneForItem(editor);
    const window = pane?.getContainer()?.getWindow();
    const request = new SourceRequest(
      editor,
      owner,
      window ? { item: editor, pane, window } : null,
    );
    const previous = this.navigation;
    this.navigation = request;
    try {
      previous?.dispose();
      this.scrollNavigation?.interrupt();
      lumine.scrollbars.reveal(this.refs.scroller);
      if (!request.current()) return;
      if (options.addCursor) {
        editor.addCursorAtBufferPosition(position);
        return;
      }
      if (options.clearSearch) {
        await request.wait(this.clearSearch());
        if (!request.current()) return;
      }
      const opened = await request.wait(
        lumine.workspace.open(editor, { searchAllPanes: true, signal: request.signal }),
      );
      if (opened !== editor || !request.current()) return;
      editor.setCursorBufferPosition(position, { autoscroll: false });
      if (!request.current()) return;
      editor.scrollToZone();
      if (!request.current()) return;
      const element = lumine.views.getView(editor);
      if (request.current()) element?.focus();
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      if (this.navigation === request) this.navigation = null;
      request.dispose();
    }
  }

  parentEntry(element) {
    if (!this.viewport) return element.parentElement?.closest("li.outline-view-entry");
    const parent = this.parents.get(this.symbolForElement(element));
    return parent ? this.elementForSymbol(parent) : null;
  }

  elementForSymbol(symbol) {
    if (this.viewport) return this.viewport.ensure(this.viewport.positions.get(symbol));
    const ref = this.symbolEntryToRefTable.get(symbol);
    if (!ref) return null;
    return this.refs?.[ref] ?? null;
  }

  symbolForElement(element) {
    const ref = element?.dataset.id;
    if (!ref) return null;
    return this.refToSymbolEntryTable.get(ref) ?? null;
  }

  handleEditorEvents() {
    const editor = this.activeEditor;
    const disposables = this.activeEditorDisposables;
    if (!editor || !disposables) return;
    disposables.add(
      editor.getBuffer().onDidApplyChanges(({ beforeRevision, afterRevision, changes }) => {
        // The row index ignores columns. A batch that only adjusts columns
        // keeps every block intact, including when coordinates move in place.
        if (disposables.disposed || this.activeEditorDisposables !== disposables) return;
        const index = this.symbolIndex;
        if (!index?.blocks || index.revision !== beforeRevision) return;
        if (
          changes.every(
            ({ oldRange, newRange }) =>
              oldRange.start.row === oldRange.end.row &&
              oldRange.start.row === newRange.start.row &&
              oldRange.start.row === newRange.end.row,
          )
        )
          index.revision = afterRevision;
      }),
      editor.onDidChangeGrammar(() => {
        this.clearSymbolRefresh();
        this.setSymbols(null, editor);
      }),
      editor.onDidChangeDisplayCursorBufferPosition(() => {
        if (disposables.disposed || !this.hasCurrentTree() || !this.symbols?.length) return;
        const symbol = this.getActiveSymbolForEditor(editor);
        if (symbol !== this.currentSymbol) this.setCurrentSymbol(symbol);
      }),
    );
  }

  pauseTree() {
    const editor = this.activeEditor;
    if (
      !editor ||
      !this.hasCurrentTree() ||
      !this.symbols?.length ||
      this.renderedQuery !== this.searchQuery ||
      this.pendingUpdate
    )
      return;
    this.pausedTree = {
      current: SourceRequest.capture(editor),
      refresh: this.symbolRequests.has(editor) || Boolean(this.symbolRefresh),
    };
  }

  finishReveal({ deferLoad = false } = {}) {
    if (this.retired || !this.revealPending) return;
    const editor = this.activeEditor;
    const paused = this.pausedTree;
    const resume = paused?.current() && this.renderedQuery === this.searchQuery;
    const refresh =
      resume && (paused.refresh || this.editorSymbolsList.get(editor) !== this.symbols);
    // A dock tab can become visible just before the center selects a
    // different document. Keep an unchanged tree usable immediately,
    // but start fresh work only for the final editor in this turn.
    if (deferLoad && (!resume || refresh)) {
      queueMicrotask(() => this.finishReveal());
      return;
    }
    this.revealPending = false;
    this.dockVisible = true;
    if (!resume) {
      if (editor) this.switchToEditor(editor, { reveal: true });
      else this.setSymbols(null, null, { immediate: true });
      return;
    }
    // The scroller and the mounted rows survived the dock transition. Keep
    // their position when only focus or panel visibility changed.
    this.pausedTree = null;
    this.activeEditorDisposables = new CompositeDisposable();
    this.renderedOwner = this.activeEditorDisposables;
    this.handleEditorEvents();
    if (refresh) {
      this.populateForEditor(editor, { returning: true });
      return;
    }
    const current = this.getActiveSymbolForEditor(editor);
    if (current !== this.currentSymbol) {
      this.setSelectedSymbol(null);
      this.setCurrentSymbol(current);
    }
  }

  switchToEditor(editor, { reveal = false } = {}) {
    if (this.retired) return;
    this.pausedTree = null;
    this.clearSymbolRefresh();
    this.activeEditorDisposables?.dispose();
    this.selectionBeforeRefresh = null;
    this.setSelectedSymbol(null);
    this.setCurrentSymbol(null);

    this.activeEditor = editor;
    this.activeEditorDisposables = new CompositeDisposable();
    if (!this.dockVisible) return this.discardViewport();
    this.handleEditorEvents();
    if (!this.registry) return this.setSymbols(null, editor, { immediate: reveal });
    const cached = this.registry.peekFileSymbolTree(editor);
    const tree = cached ?? this.editorSymbolsList.get(editor);
    // A dock activation may itself run in an animation callback. Replace
    // the previous document before that callback's frame gets painted.
    this.setSymbols(tree ?? [], editor, { immediate: reveal && tree != null });
    return this.populateForEditor(editor, { cached });
  }

  clearActiveEditor() {
    this.pausedTree = null;
    this.clearSymbolRefresh();
    this.activeEditorDisposables?.dispose();
    this.selectionBeforeRefresh = null;
    this.activeEditorDisposables = null;
    this.setSelectedSymbol(null);
    this.setCurrentSymbol(null);
    this.activeEditor = null;
    if (this.dockVisible) this.setSymbols(null);
    else this.discardViewport();
  }

  discardViewport() {
    // A different document invalidated the paused tree. Don't lay out
    // its mounted rows when the tab strip reveals the dock again.
    this.viewport?.dispose();
    this.viewport = null;
  }

  cancelSymbolRequests(editor) {
    if (editor) {
      this.symbolRequests.get(editor)?.request.dispose();
      this.symbolRequests.delete(editor);
    } else {
      for (const { request } of this.symbolRequests.values()) request.dispose();
      this.symbolRequests.clear();
    }
  }

  async populateForEditor(editor, { returning = false, cached } = {}) {
    if (!editor || editor.isDestroyed() || this.retired) return;
    this.cancelSymbolRequests(editor);
    if (!this.registry || editor.getGrammar() === lumine.grammars.nullGrammar) {
      if (editor === this.activeEditor) this.clearSymbolRefresh();
      return this.setSymbols(null, editor);
    }
    // The registry shares the tree fetch with other views. This request owns
    // only the outline's wait and may warm the cache after focus moves.
    const pending = { request: new SourceRequest(editor, this.disposables), returning, cached };
    this.symbolRequests.set(editor, pending);
    pending.ready = this.loadSymbols(editor, pending);
    return pending.ready;
  }

  async loadSymbols(editor, pending) {
    const { request } = pending;
    let symbols = null;
    let current;
    try {
      if (editor === this.activeEditor) {
        this.scheduleSymbolRefresh(editor, pending);
        if (!this.symbols?.length && !pending.cached) etch.updateSync(this);
      }
      if (request.current()) symbols = await request.wait(this.registry.getFileSymbolTree(editor));
    } catch (error) {
      if (request.current()) console.error("Unable to load Outline symbols", error);
    } finally {
      current = request.current();
      request.dispose();
    }
    if (this.symbolRequests.get(editor) !== pending) return;
    this.symbolRequests.delete(editor);
    // An edit can cancel the hub request before its next invalidation. Its
    // ranges cannot replace the tree retained for the current grace period.
    if (!current) {
      this.editorSymbolsList.delete(editor);
      if (this.activeEditor === editor && !this.symbols?.length)
        return this.setSymbols(null, editor);
      return;
    }
    this.clearSymbolRefresh(request);
    // The registry publishes complete trees. A confirmation of the same
    // snapshot must not remount its rows. Invalidation requests always go
    // through setSymbols, even if they reuse the same array.
    if (
      editor === this.activeEditor &&
      symbols &&
      symbols === pending.cached &&
      symbols === this.symbols
    )
      return this.pendingUpdate?.completed;
    return this.setSymbols(symbols, editor, { restore: pending.restore });
  }

  clearSymbolRefresh(request) {
    if (!this.symbolRefresh || (request && this.symbolRefresh.request !== request)) return;
    clearTimeout(this.symbolRefresh.timer);
    this.symbolRefresh = null;
  }

  scheduleSymbolRefresh(editor, pending) {
    this.clearSymbolRefresh();
    if (!this.symbols?.length) return;
    const { request } = pending;
    const mode = editor.getBuffer().getLanguageMode();
    const refresh = { request, timer: null };
    this.symbolRefresh = refresh;
    refresh.timer = setTimeout(() => {
      if (this.symbolRefresh !== refresh) return;
      this.symbolRefresh = null;
      if (
        this.destroyed ||
        editor.isDestroyed() ||
        this.activeEditor !== editor ||
        editor.getBuffer().getLanguageMode() !== mode
      )
        return;
      if (this.selectedSymbol) {
        this.selectionBeforeRefresh = { editor, symbol: this.selectedSymbol };
      }
      // The loading placeholder removes the list and both scroll ranges.
      // Save only a returning, still current view, just before that happens.
      if (pending.returning && request.current() && this.hasCurrentTree() && this.symbols?.length) {
        const { name, position, providerId, providerName } = this.currentSymbol ?? this.symbols[0];
        const { scrollTop, scrollLeft } = this.refs.scroller;
        pending.restore = {
          symbol: { name, position, providerId, providerName },
          cursor: editor.getDisplayCursorBufferPosition(),
          query: this.searchQuery,
          geometry: this.viewport?.geometry,
          scrollTop,
          scrollLeft,
        };
      }
      this.setSymbols(null, editor, { afterGrace: true });
    }, SYMBOL_REFRESH_GRACE_PERIOD);
  }

  toggle() {
    if (this.retired) return;
    const item = lumine.workspace.toggleDockItem(this);
    this.finishReveal();
    return item;
  }

  // Reveal and focus the panel, or hand focus back to the editor when it
  // already has it. This is what the keystroke binds rather than `toggle`:
  // pressing it a second time should return you to your work, not hide a panel
  // you are looking at.
  toggleFocus() {
    if (this.retired) return;
    if (this.isFocused()) {
      this.unfocus();
      return;
    }
    if (
      this.show({ focus: true }) &&
      lumine.workspace.paneContainerForItem(this)?.isContentVisible()
    ) {
      this.focus();
    }
  }

  show(options) {
    if (this.retired || lumine.workspace.showDockItem(this, options) !== this) return false;
    // An explicit command needs its loading state and keyboard target now.
    this.finishReveal();
    return true;
  }

  hide() {
    lumine.workspace.hide(this);
  }

  focus() {
    if (this.retired) return;
    this.refs.scroller.focus();
  }

  resetSelectionOnFocusOut() {
    if (this.retired) return;
    clearTimeout(this.selectionResetTimer);
    this.selectionResetTimer = setTimeout(() => {
      if (!this.destroyed && !this.isFocused()) {
        this.selectionBeforeRefresh = null;
        this.setSelectedSymbol(null);
      }
    }, 75);
  }

  focusSearch() {
    this.refs.searchEditor?.element.focus();
  }

  toggleSearchFocus() {
    const searchElement = this.refs.searchEditor?.element;
    if (searchElement?.contains(document.activeElement)) {
      this.focus();
    } else {
      this.focusSearch();
    }
  }

  didMouseDownSearch(event) {
    if (event.target?.closest(".icon-remove-close")) return;
    const searchElement = this.refs.searchEditor?.element;
    if (searchElement && (!searchElement.hasFocus || !searchElement.hasFocus())) {
      event.preventDefault();
      searchElement.focus();
    }
  }

  clearSearch() {
    this.searchQuery = "";
    this.refs.searchEditor?.setText("");
    clearTimeout(this.searchUpdateTimer);
    return this.updateSearchResults();
  }

  readSearchQuery() {
    const editor = this.refs.searchEditor;
    if (editor.getBuffer().getLength() > 4096) {
      this.searchError =
        "Outline queries are limited to 4096 UTF-16 units. Shorten the query to resume.";
      this.searchQuery = "";
      this.searchResults = [];
      clearTimeout(this.searchUpdateTimer);
      return this.update();
    }
    this.searchError = null;
    this.searchQuery = editor.getText();
    this.scheduleSearchUpdate();
  }

  scheduleSearchUpdate() {
    if (this.retired) return;
    clearTimeout(this.searchUpdateTimer);
    this.searchUpdateTimer = setTimeout(() => this.updateSearchResults(), 50);
  }

  updateSearchResults() {
    this.searchResults = this.filterSymbols(this.searchQuery);
    return this.update();
  }

  unfocus() {
    lumine.workspace.getCenter().getActivePane().activate();
  }

  setSymbols(symbols, editor, { afterGrace = false, restore, immediate = false } = {}) {
    if (this.retired) return Promise.resolve();
    const target = editor ?? this.activeEditor;
    if (target && symbols === null) this.editorSymbolsList.delete(target);
    if (editor && editor !== this.activeEditor) {
      // A current response may warm an editor that no longer has focus.
      if (symbols !== null) this.editorSymbolsList.set(editor, symbols);
      return Promise.resolve();
    }
    this.symbols = symbols;
    this.restorePosition = restore;
    this.waitedForSymbols = afterGrace;
    this.symbolIndex = null;
    this.searchMatcherCache = null;
    if (symbols === null) {
      if (!afterGrace) this.selectionBeforeRefresh = null;
      this.setSelectedSymbol(null);
      this.setCurrentSymbol(null);
    }
    if (this.activeEditor && symbols !== null) {
      this.editorSymbolsList.set(this.activeEditor, symbols);
    }
    this.searchResults = this.filterSymbols(this.searchQuery);
    return this.update({ immediate });
  }

  getActiveSymbolForEditor(editor) {
    editor ??= this.activeEditor;
    if (!editor) return null;

    const position = editor.getDisplayCursorBufferPosition();
    if (!position) return null;
    const allSymbols = this.getFlatSymbols();
    if (!allSymbols.length) return null;
    // The registry adjusts ranges in place while the next tree is pending.
    // Reuse membership during edits, but never stale row boundaries.
    const revision = editor.getBuffer().getTextRevision();
    const index = this.symbolIndex;
    if (!index.blocks || index.revision !== revision) {
      index.revision = revision;
      index.blocks = rowBlocks(allSymbols);
    }

    let candidate = null;
    let sameRow = null;
    for (const block of index.blocks) {
      if (position.row < block.first || position.row > block.last) continue;
      for (let i = block.start; i < block.end; i++) {
        const symbol = allSymbols[i];
        const range = symbol.range;
        if (range.containsPoint(position)) {
          // Parents precede their descendants. Prefer the innermost containing
          // range, including children that begin at the same position.
          if (!candidate || candidate.range.containsRange(range)) candidate = symbol;
        } else if (
          !sameRow &&
          (range.start.row === position.row || range.end.row === position.row)
        ) {
          sameRow = symbol;
        }
      }
    }

    return candidate ?? sameRow;
  }

  setCurrentSymbol(symbol, { scroll = true } = {}) {
    this.currentRef?.classList.remove("current");
    for (const entry of this.currentStackRefs) entry.classList.remove("stack");
    this.currentStackRefs = [];
    this.currentSymbol = symbol;
    this.currentRef = symbol ? this.getClosestVisibleElementForSymbol(symbol) : null;
    this.currentRef?.classList.add("current");
    for (let entry = this.currentRef; entry; entry = this.parentEntry(entry)) {
      entry.classList.add("stack");
      this.currentStackRefs.push(entry);
    }
    if (scroll && !this.selectedRef) this.scrollEntryIntoViewIfNeeded(this.currentRef);
  }

  setSelectedSymbol(newSymbol, { scroll = true } = {}) {
    this.selectedRef?.classList.remove("selected");
    this.selectedSymbol = null;
    this.selectedRef = null;

    if (!newSymbol) return;

    const newElement = this.getClosestVisibleElementForSymbol(newSymbol);
    if (!newElement) return;

    this.selectedSymbol = this.symbolForElement(newElement);
    this.selectedRef = newElement;
    this.selectedRef.classList.add("selected");
    if (scroll) {
      this.scrollNavigation?.interrupt();
      this.scrollEntryIntoViewIfNeeded(this.selectedRef);
    }
  }

  scrollEntryIntoViewIfNeeded(entry) {
    if (!entry) return;
    if (this.viewport) {
      this.viewport.reveal(this.viewport.positions.get(this.symbolForElement(entry)));
      return;
    }
    let element = entry;
    if (element.classList.contains("list-nested-item")) {
      element = element.querySelector(".list-item");
    }
    if (!element) return;

    const rect = element.getBoundingClientRect();
    const container = this.refs.scroller;
    const containerRect = container.getBoundingClientRect();
    const safeBottom = Math.max(
      containerRect.top,
      containerRect.bottom - (this.scrollbarGeometry?.scrollEndInset || 0),
    );

    if (rect.bottom > safeBottom || rect.top < containerRect.top) {
      container.scrollTop +=
        rect.top < containerRect.top ? rect.top - containerRect.top : rect.bottom - safeBottom;
    }
  }

  getActionEntry() {
    if (!this.hasCurrentTree()) return null;
    return (
      this.selectedRef ??
      this.currentRef ??
      this.viewport?.ensure(0) ??
      this.getVisibleListItems()[0] ??
      null
    );
  }

  getSelectedSymbol() {
    return this.selectedSymbol;
  }

  getClosestVisibleElementForSymbol(symbol) {
    if (this.viewport) {
      while (symbol && !this.viewport.positions.has(symbol)) symbol = this.parents.get(symbol);
      return symbol ? this.elementForSymbol(symbol) : null;
    }
    let element = this.elementForSymbol(symbol);
    if (!element) return null;

    while ((element?.offsetHeight ?? 1) === 0) {
      const parentNode = element?.parentNode;
      if (!parentNode) return null;
      element = parentNode.closest("li");
    }
    return element ?? null;
  }

  async revealInOutlineView(editor) {
    if (this.retired || !editor || editor.isDestroyed()) return;
    if (!this.dockVisible && !this.show()) return;
    if (!this.dockVisible) return;
    if (editor !== this.activeEditor) this.switchToEditor(editor);
    const owner = this.activeEditorDisposables;
    const pending = this.symbolRequests.get(editor);
    if (!this.symbols?.length || pending?.returning) await pending?.ready;
    if (this.pendingUpdate) await this.pendingUpdate.completed;
    if (
      !this.hasCurrentTree() ||
      this.activeEditor !== editor ||
      (pending?.returning && this.symbolRequests.has(editor)) ||
      owner !== this.activeEditorDisposables ||
      owner?.disposed
    )
      return;
    const symbol = this.getActiveSymbolForEditor(editor);
    if (!symbol) return;

    if (this.viewport && !this.viewport.positions.has(symbol)) {
      for (let parent = this.parents.get(symbol); parent; parent = this.parents.get(parent))
        this.rememberBranch(parent, false);
      this.projectSymbols();
    }
    const element = this.elementForSymbol(symbol);
    if (!element) return;

    this.scrollNavigation?.interrupt();
    lumine.scrollbars.reveal(this.refs.scroller);
    while (element.offsetHeight === 0) {
      const nearestCollapsedNode = element.closest(".collapsed");
      if (!nearestCollapsedNode) break;
      this.collapseEntry(nearestCollapsedNode);
    }

    this.setCurrentSymbol(symbol, { scroll: false });
    this.scrollEntryIntoViewIfNeeded(element);
  }

  update({ immediate = false } = {}) {
    if (this.retired) return Promise.resolve();
    if (immediate) etch.updateSync(this);
    const rendering = immediate ? Promise.resolve() : etch.update(this);
    // Etch returns the same promise for writes in one frame. Share the
    // subsequent measurements and icon pass across those writes as well.
    if (this.pendingUpdate?.rendering === rendering) return this.pendingUpdate.completed;
    const update = (this.pendingUpdate = { rendering });
    update.completed = rendering.then(() => {
      if (this.pendingUpdate !== update) return;
      this.pendingUpdate = null;
      if (!this.hasCurrentTree()) return;
      const previous =
        this.selectedSymbol ??
        (this.symbols !== null && this.selectionBeforeRefresh?.editor === this.activeEditor
          ? this.selectionBeforeRefresh.symbol
          : null);
      const selected =
        previous &&
        (this.elementForSymbol(previous)
          ? previous
          : this.getFlatSymbols().find((symbol) => sameSymbol(symbol, previous)));
      if (this.symbols !== null) this.selectionBeforeRefresh = null;
      this.setSelectedSymbol(selected, { scroll: false });
      const current = this.getActiveSymbolForEditor();
      const same = this.currentRef && sameSymbol(current, this.currentSymbol);
      const restore = this.restorePosition;
      this.restorePosition = null;
      const returning =
        restore &&
        this.searchQuery === restore.query &&
        sameSymbol(current ?? this.symbols?.[0], restore.symbol) &&
        restore.cursor.isEqual(this.activeEditor.getDisplayCursorBufferPosition());
      if (returning) {
        this.scrollNavigation?.interrupt();
        if (restore.geometry && this.viewport?.items.length === restore.geometry.count)
          this.viewport.setGeometry(restore.geometry);
        this.refs.scroller.scrollTop = restore.scrollTop;
        this.refs.scroller.scrollLeft = restore.scrollLeft;
        this.viewport?.update();
      }
      this.setCurrentSymbol(current, { scroll: !this.selectedRef && !same && !returning });
      this.updateIcons();
    });
    return update.completed;
  }

  updateIcons() {
    if (this.retired) return;
    const revision = ++this.iconUpdate;
    const isCurrent = () => !this.retired && this.iconUpdate === revision;
    for (const [symbol, id] of this.symbolEntryToRefTable) {
      if (!isCurrent()) return;
      const element = this.refs?.[`symbol-icon-${id}`];
      if (!element) continue;
      const target = iconTargetForSymbol(symbol);
      if (!isCurrent()) return;
      const previous = this.iconApplications.get(element);
      // The registry refreshes its live applications when providers change.
      if (previous && previous.name === target.name && previous.kind === target.kind) {
        previous.revision = revision;
        continue;
      }
      if (previous) this.releaseIcon(element, previous.allocation);
      if (!isCurrent()) return;
      const allocation = lumine.icons.applyTo(element, target, { setData: false });
      if (!isCurrent()) {
        allocation.dispose();
        return;
      }
      this.iconApplications.set(element, {
        name: target.name,
        kind: target.kind,
        allocation,
        revision,
      });
      this.iconDisposables.add(allocation);
    }
    for (const [element, { allocation, revision: seen }] of this.iconApplications) {
      if (seen === revision) continue;
      this.releaseIcon(element, allocation);
      if (!isCurrent()) return;
    }
  }

  releaseIcon(element, allocation) {
    this.iconApplications.delete(element);
    this.iconDisposables.remove(allocation);
    allocation.dispose();
  }

  renderSymbol(symbol, options = {}) {
    if (this.shouldIgnoreSymbol(symbol)) return null;
    const id = this.windowed ? `window-${this.symbolId++}` : String(this.symbolId++);
    this.symbolEntryToRefTable.set(symbol, id);
    this.refToSymbolEntryTable.set(id, symbol);

    let children = null;
    if (symbol.children && !options.flat) {
      children = symbol.children.map((child) => this.renderSymbol(child)).filter(Boolean);
    }

    const nameContents = options.matches
      ? this.highlightMatches(symbol.name, options.matches)
      : [symbol.name];

    const name = etch.dom(
      "div",
      { className: "name" },
      etch.dom("span", { className: "outline-symbol-icon", ref: `symbol-icon-${id}` }),
      etch.dom("div", { className: "name-inner", title: titleForSymbol(symbol) }, ...nameContents),
    );

    if (options.branch || (children && children.length > 0)) {
      return etch.dom(
        "li",
        { className: "list-nested-item outline-view-entry", dataset: { id }, ref: id },
        etch.dom("div", { className: "outline-view-option list-item", tabIndex: -1 }, name),
        etch.dom("ul", { className: "outline-list list-tree" }, ...(children ?? [])),
      );
    }
    return etch.dom(
      "li",
      {
        className: "outline-view-entry outline-view-option list-item",
        tabIndex: -1,
        dataset: { id },
        ref: id,
      },
      name,
    );
  }

  writeAfterUpdate() {
    if (!this.windowed || this.viewport?.body !== this.refs.list) this.discardViewport();
    if (!this.windowed) {
      // Small trees reuse branch elements by position. A class toggled by
      // the previous editor must never hide an unrelated branch in this one.
      for (const [symbol, id] of this.symbolEntryToRefTable) {
        if (!symbol.children?.length) continue;
        const entry = this.refs[id];
        if (!entry?.classList.contains("list-nested-item")) continue;
        const collapsed = this.isBranchCollapsed(symbol);
        entry.classList.toggle("collapsed", collapsed);
        entry.lastElementChild.classList.toggle("hidden", collapsed);
      }
      return;
    }
    // A write queued before the tab was hidden must not recreate its
    // discarded rows or measure a port that no longer has a layout box.
    if (!this.dockVisible && !this.viewport) return;
    this.viewport ??= new ListViewport(this.refs.scroller, this.refs.list, {
      key: (row) => row.symbol,
      pinned: () => [
        this.selectedSymbol,
        this.currentSymbol,
        ...this.currentStackRefs.map((el) => this.symbolForElement(el)),
      ],
      mount: (row) => this.mountSymbol(row),
    });
    const reveal =
      !this.currentSymbol &&
      !this.selectedSymbol &&
      !this.selectionBeforeRefresh &&
      !this.restorePosition &&
      !this.searchResults;
    this.projectSymbols(reveal ? this.getActiveSymbolForEditor() : null);
  }

  projectSymbols(reveal) {
    const rows = [];
    let target;
    this.parents = new WeakMap();
    if (this.searchResults) {
      for (const { symbol, matches } of this.searchResults)
        rows.push({ symbol, matches, depth: 0 });
    } else {
      const stack = this.symbols
        .slice()
        .reverse()
        .map((symbol) => ({ symbol, depth: 0, hidden: false }));
      while (stack.length) {
        const { symbol, depth, hidden } = stack.pop();
        if (this.shouldIgnoreSymbol(symbol)) continue;
        const children = symbol.children ?? [];
        const collapsed = children.length > 0 && this.isBranchCollapsed(symbol);
        if (!hidden) {
          if (symbol === reveal) target = rows.length;
          rows.push({
            symbol,
            depth,
            collapsed,
            branch: children.some((child) => !this.shouldIgnoreSymbol(child)),
          });
        }
        for (let i = children.length - 1; i >= 0; i--) {
          this.parents.set(children[i], symbol);
          stack.push({ symbol: children[i], depth: depth + 1, hidden: hidden || collapsed });
        }
      }
    }
    // On a document switch the cursor can be hundreds of rows away from
    // the previous window. Mount there first. The normal reveal refines
    // this estimate against the actual row and scrollbar geometry.
    let scrollTop;
    if (target != null) {
      const { estimate, port } = this.viewport;
      const top = target * estimate;
      const bottom = top + estimate - port.clientHeight;
      const offset = port.scrollTop;
      if (offset > top || offset < bottom) scrollTop = Math.min(top, Math.max(offset, bottom));
    }
    this.viewport.setItems(rows, { scrollTop });
  }

  mountSymbol({ symbol, depth, branch, collapsed, matches }) {
    const node = this.renderSymbol(symbol, { flat: true, branch, matches });
    const element = etch.render(node);
    element.style.marginLeft = `calc(${depth} * var(--tree-view-indent-size, calc(var(--ui-icon-size) + var(--ui-icon-spacing))))`;
    element.classList.toggle("collapsed", !!collapsed);
    element.setAttribute("role", "treeitem");
    element.setAttribute("aria-level", String(depth + 1));
    if (branch) element.setAttribute("aria-expanded", String(!collapsed));
    const icon = lumine.icons.applyTo(
      element.querySelector(".outline-symbol-icon"),
      iconTargetForSymbol(symbol),
      { setData: false },
    );
    const id = element.dataset.id;
    return {
      element,
      destroy: () => {
        icon.dispose();
        if (this.symbolEntryToRefTable.get(symbol) === id)
          this.symbolEntryToRefTable.delete(symbol);
        this.refToSymbolEntryTable.delete(id);
      },
    };
  }

  render() {
    this.renderedOwner = this.activeEditorDisposables;
    this.renderedSymbols = this.symbols;
    this.renderedQuery = this.searchQuery;
    this.symbolEntryToRefTable.clear();
    this.refToSymbolEntryTable.clear();
    this.symbolId = 1;

    const symbols = this.symbols ?? [];
    const pending = this.symbolRequests.get(this.activeEditor);
    this.windowed = (this.searchResults ?? this.getFlatSymbols()).length > 200;
    const symbolElements = this.windowed
      ? []
      : this.searchResults
        ? this.searchResults
            .map(({ symbol, matches }) => this.renderSymbol(symbol, { flat: true, matches }))
            .filter(Boolean)
        : symbols.map((symbol) => this.renderSymbol(symbol)).filter(Boolean);
    const rootClasses = classNames("tool-panel", "outline-view", {
      "with-ellipsis-strategy": this.config?.nameOverflowStrategy === "ellipsis",
    });

    let contents;
    const populated = this.windowed || symbolElements.length > 0;
    if (populated) {
      contents = etch.dom(
        "ul",
        {
          className:
            "outline-list outline-list-root full-menu focusable-panel list-tree has-collapsable-children",
          ref: "list",
          attributes: { role: this.windowed ? "tree" : undefined },
        },
        ...symbolElements,
      );
    } else if (!symbols.length && pending && pending.cached !== symbols) {
      contents = etch.dom(
        "div",
        {
          className: "dock-loading",
          attributes: {
            role: "status",
            ...(this.waitedForSymbols ? { "data-loading-ready": "" } : {}),
          },
        },
        etch.dom(
          "span",
          { className: "dock-loading-icon", attributes: { "aria-hidden": "true" } },
          etch.dom("span", { className: "icon icon-list-unordered" }),
        ),
        etch.dom("span", {}, "Loading symbols…"),
      );
    } else {
      const message =
        this.searchError ||
        (this.searchResults
          ? "No results"
          : this.symbols === null
            ? "Symbol information is unavailable."
            : "No symbols");
      contents = etch.dom(
        "background-tips",
        {},
        etch.dom("ul", { className: "centered background-message" }, etch.dom("li", {}, message)),
      );
    }

    const search = etch.dom(
      "div",
      {
        className: "outline-search close-icon-host",
        on: { mousedown: (event) => this.didMouseDownSearch(event) },
      },
      etch.dom(TextEditor, {
        ref: "searchEditor",
        mini: true,
        placeholderText: "Search...",
      }),
      etch.dom("button", {
        type: "button",
        className: "icon-remove-close close-icon native-key-bindings",
        attributes: { "aria-label": "Clear outline search" },
        on: {
          mousedown: (event) => event.preventDefault(),
          click: () => this.clearSearch(),
        },
      }),
    );

    return etch.dom(
      "div",
      { className: rootClasses, tabIndex: -1, ref: "root" },
      search,
      etch.dom(
        "div",
        {
          className: `outline-scroller${populated ? "" : " panel-empty-state"}`,
          ref: "scroller",
          tabIndex: -1,
          attributes: { "data-scrollbar": "auto" },
        },
        contents,
      ),
    );
  }

  filterSymbols(query) {
    if (this.searchError) return [];
    if (!query || this.symbols === null) return null;
    const symbols = this.getFlatSymbols();
    let cache = this.searchMatcherCache;
    if (
      !cache ||
      cache.names.length !== symbols.length ||
      symbols.some((symbol, i) => symbol.name !== cache.names[i])
    ) {
      const names = symbols.map((symbol) => symbol.name);
      const matcher = cache?.matcher;
      if (matcher) matcher.setCandidates(names);
      cache = this.searchMatcherCache = {
        names,
        matcher:
          matcher ?? lumine.tools.fuzzyMatcher.setCandidates(names, { ignoreDiacritics: true }),
      };
    }
    return cache.matcher
      .match(query, { recordMatchIndexes: true })
      .map(({ id, score, matchIndexes }) => ({
        symbol: symbols[id],
        index: id,
        score,
        matches: matchIndexes,
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }

  highlightMatches(text, matches) {
    const contents = [];
    let lastIndex = 0;
    let start = -1,
      end = -1;
    const flush = () => {
      if (start < 0) return;
      if (start > lastIndex) contents.push(text.slice(lastIndex, start));
      contents.push(etch.dom("span", { className: "character-match" }, text.slice(start, end)));
      lastIndex = end;
    };
    for (const index of matches) {
      if (index < 0 || index >= text.length || index < end) continue;
      if (index === end) end++;
      else {
        flush();
        start = index;
        end = index + 1;
      }
    }
    flush();
    if (lastIndex < text.length) contents.push(text.slice(lastIndex));
    return contents;
  }

  shouldIgnoreSymbol(symbol) {
    const ignoredSymbolTypes = this.config?.ignoredSymbolTypes ?? [];
    if (symbol.kind && ignoredSymbolTypes.includes(symbol.kind)) return true;
    if (symbol.tag && ignoredSymbolTypes.includes(symbol.tag)) return true;
    if (symbol.icon && ignoredSymbolTypes.includes(symbol.icon)) return true;
    return false;
  }

  getFlatSymbols() {
    if (!this.symbols) return [];
    if (this.symbolIndex?.tree === this.symbols) return this.symbolIndex.flat;
    const results = [];
    const stack = this.symbols.slice().reverse();
    while (stack.length) {
      const symbol = stack.pop();
      if (this.shouldIgnoreSymbol(symbol)) continue;
      results.push(symbol);
      const children = symbol.children;
      if (children) for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    this.symbolIndex = { tree: this.symbols, flat: results };
    return results;
  }

  isClickOnCaret(event) {
    const element = event.target;
    if (element?.matches(".name")) return false;

    // The caret comes from generated content in a `::before` CSS rule. There
    // is no way to detect whether it was clicked on directly, but the space
    // allocated to the caret on the left side can be measured, telling
    // whether the mouse was in that zone.
    const elRect = element.getBoundingClientRect();
    const nameRect = element.querySelector(".name")?.getBoundingClientRect();
    if (!nameRect) return false;

    const distance = nameRect.left - elRect.left;
    return event.offsetX < distance;
  }

  getVisibleListItems() {
    const choices = this.element.querySelectorAll("li.list-item, li.list-nested-item");
    return Array.from(choices).filter((choice) => choice.offsetHeight > 0);
  }
}

module.exports = OutlineView;
