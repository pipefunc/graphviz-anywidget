import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const source = await readFile(new URL("../js/widget.js", import.meta.url), "utf8");

// Run the real widget lifecycle with stand-ins for rendering and DOM listeners.
async function mount({ freeze_scroll = false, enable_zoom = true } = {}) {
  const values = { freeze_scroll, enable_zoom, dot_source: "digraph { a -> b; }" };
  const observers = new Map();
  const listeners = new Set();
  const svg = {
    on(name) {
      if (name === ".zoom") listeners.clear();
      else listeners.delete(name);
      return this;
    },
    call(behavior) {
      behavior(this);
      return this;
    },
  };
  const zoomBehavior = () => () => {
    listeners.add("wheel.zoom");
    listeners.add("mousedown.zoom");
    listeners.add("touchstart.zoom");
  };
  let onEnd;
  const graphviz = {
    on(name, callback) {
      if (name === "initEnd") queueMicrotask(callback);
      else if (name === "end") onEnd = callback;
      return this;
    },
    renderDot() {
      // A graph render reinstalls zoom listeners before its end callback.
      zoomBehavior()(svg);
      queueMicrotask(() => onEnd());
      return this;
    },
    zoomBehavior,
  };
  for (const name of ["engine", "fade", "tweenPaths", "tweenShapes", "zoomScaleExtent", "zoom", "fit"]) {
    graphviz[name] = () => graphviz;
  }
  const element = { querySelector: () => element };
  const context = createContext({
    queueMicrotask,
    document: { getElementById: () => element },
    $: () => ({
      graphviz({ ready }) { ready.call({}); },
      data: () => ({ setup() {} }),
    }),
  });
  const noop = () => {};
  const imports = {
    d3: { select: () => svg },
    "d3-graphviz": { graphviz: () => graphviz },
    graphvizsvg: {},
    "./logger": { Logger: { debug: noop, info: noop, error: assert.fail } },
    "./helpers": { search: noop, getLegendElements: noop, handleGraphvizSvgEvents: noop },
  };
  const module = new SourceTextModule(source, { context });
  await module.link((specifier) => {
    const exports = imports[specifier];
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  await module.namespace.default.render({
    el: element,
    model: {
      get: (name) => values[name],
      on: (name, callback) => observers.set(name, callback),
    },
  });
  return {
    listeners,
    async set(name, value) {
      values[name] = value;
      await observers.get(`change:${name}`)();
    },
  };
}

function assertFrozen(widget) {
  assert.equal(widget.listeners.has("wheel.zoom"), false);
  assert.equal(widget.listeners.has("mousedown.zoom"), true);
  assert.equal(widget.listeners.has("touchstart.zoom"), true);
}

test("initial freeze disables wheel zoom and preserves panning", async () => {
  assertFrozen(await mount({ freeze_scroll: true }));
});

test("wheel zoom remains enabled by default", async () => {
  const widget = await mount();
  assert.equal(widget.listeners.has("wheel.zoom"), true);
});

test("freeze survives graph rerenders and zoom re-enabling", async () => {
  const widget = await mount({ freeze_scroll: true });
  await widget.set("dot_source", "digraph { a -> c; }");
  assertFrozen(widget);
  await widget.set("enable_zoom", false);
  assert.equal(widget.listeners.size, 0);
  await widget.set("enable_zoom", true);
  assertFrozen(widget);
});

test("freeze can be toggled in both directions", async () => {
  const widget = await mount({ freeze_scroll: true });
  await widget.set("freeze_scroll", false);
  assert.equal(widget.listeners.has("wheel.zoom"), true);
  await widget.set("freeze_scroll", true);
  assertFrozen(widget);
});

test("unfreezing does not enable globally disabled zoom", async () => {
  const widget = await mount({ freeze_scroll: true, enable_zoom: false });
  assert.equal(widget.listeners.size, 0);
  await widget.set("freeze_scroll", false);
  assert.equal(widget.listeners.size, 0);
  await widget.set("dot_source", "digraph { b -> c; }");
  assert.equal(widget.listeners.size, 0);
});
