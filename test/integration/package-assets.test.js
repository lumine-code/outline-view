const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));
// The editor loads keymaps and menus through season, which tolerates comments,
// so these files may carry them and JSON.parse alone is the wrong reader.
const readJsonc = (rel) => JSON.parse(read(rel).replace(/^\s*\/\/.*$/gm, ""));

// Guards for the pulsar-outline-view -> outline-view rebrand and the
// TypeScript/Less -> plain CommonJS/CSS modernization. The command prefix,
// config namespace, CSS class root, and package name all move to
// `outline-view`; the consumed service names stay the same.
describe("outline-view package assets", () => {
  it("ships keymaps and menus as JSON, not CSON", () => {
    assert.equal(exists("keymaps/main.json"), true);
    assert.equal(exists("menus/main.json"), true);
    assert.equal(exists("keymaps/pulsar-outline-view.json"), false);
    assert.equal(exists("menus/pulsar-outline-view.json"), false);
    assert.equal(exists("keymaps/outline-view.cson"), false);
    assert.equal(exists("menus/outline-view.cson"), false);
  });

  it("uses the outline-view: command prefix in the keymap and menu", () => {
    const keymap = readJsonc("keymaps/main.json");
    // alt-o is the reveal tier: a bare alt-<letter> per surface, bound to
    // toggle-focus so a second press returns focus to the editor.
    assert.equal(keymap["lumine-workspace"]["alt-o"], "outline-view:toggle-focus");
    assert.equal(keymap[".outline-view"]["enter"], "outline-view:activate-selected-entry");
    assert.ok(!read("keymaps/main.json").includes("pulsar-outline-view:"));

    const menu = JSON.parse(read("menus/main.json"));
    const flat = JSON.stringify(menu);
    assert.ok(flat.includes("outline-view:toggle"));
    assert.ok(!flat.includes("pulsar-outline-view"));
    // Menu entries must use the singular `command` key.
    assert.ok(!flat.includes('"commands"'));
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(exists("styles/main.css"), true);
    assert.equal(exists("styles/pulsar-outline-view.less"), false);
    assert.equal(exists("styles/outline-view.less"), false);
    const css = read("styles/main.css");
    assert.ok(css.includes(".outline-view"));
    assert.ok(css.includes("var(--"));
    assert.ok(!css.includes("pulsar-outline-view"));
    assert.ok(!css.includes('@import "ui-variables"'));
    assert.doesNotMatch(css, /\bfade\(|\bcontrast\(|\blighten\(|\bdarken\(|@[a-z-]+:/);
  });

  it("is named `outline-view`, scopes its dependencies, and drops the build step", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "outline-view");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/outline-view");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/outline-view/issues");
    assert.equal(pkg.main, "./lib/main");
    assert.notEqual(pkg.dependencies["@lumine-code/etch"], undefined);
    assert.equal(pkg.dependencies.etch, undefined);
    assert.equal(pkg.dependencies.classnames, undefined);
    assert.equal(pkg.devDependencies.typescript, undefined);
    assert.equal(exists("tsconfig.json"), false);
    assert.equal(exists("dist"), false);
  });

  it("consumes the hierarchical symbol.registry service", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.consumedServices["outline.provider"], undefined);
    assert.equal(
      pkg.consumedServices["symbol.registry"].versions["^1.1.0"],
      "consumeSymbolRegistry",
    );
    // Raw `symbol.provider` consumption moved into the symbol hub.
    assert.equal(pkg.consumedServices["symbol.provider"], undefined);
    assert.equal(
      pkg.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
  });

  it("defines the config schema under the outline-view namespace without order keys", () => {
    const pkg = JSON.parse(read("package.json"));
    const schema = pkg.configSchema;
    assert.deepEqual(Object.keys(schema).sort(), [
      "ignoredSymbolTypes",
      "nameOverflowStrategy",
      "showOnRightSide",
      "visitEntriesOnKeyboardMovement",
    ]);
    for (const entry of Object.values(schema)) {
      assert.equal(entry.order, undefined);
      assert.notEqual(entry.title, undefined);
      assert.notEqual(entry.description, undefined);
      assert.notEqual(entry.type, undefined);
      // `default` must be the last key of every entry.
      const keys = Object.keys(entry);
      assert.equal(keys[keys.length - 1], "default");
    }
  });

  it("keeps the README description in sync with package.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# outline-view");
    const sentence = lines.find((line, index) => index > 0 && line.trim().length > 0);
    assert.equal(sentence, pkg.description);
  });

  it("has no leftover pulsar / atom-ide / unscoped-etch references in lib", () => {
    const libDir = path.join(root, "lib");
    for (const file of fs.readdirSync(libDir)) {
      if (!file.endsWith(".js")) continue;
      const src = fs.readFileSync(path.join(libDir, file), "utf8");
      assert.ok(!src.toLowerCase().includes("pulsar"));
      assert.ok(!src.includes("atom-ide"));
      assert.ok(!src.includes('require("etch")'));
      assert.ok(!src.includes("classnames"));
    }
  });
});
