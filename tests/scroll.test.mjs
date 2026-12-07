import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { select, zoom } from "d3";

const source = await readFile(new URL("../js/widget.js", import.meta.url), "utf8");
const validDot = "digraph { a -> b; }";
const invalidDot = "digraph {";

// Run the widget lifecycle with real D3 listeners and a stand-in for layout.
async function mount(state = {}, { hasPlugin = true, touchable = false } = {}) {
  const values = { freeze_scroll: false, enable_zoom: true, dot_source: validDot, ...state };
  const observers = new Map();
  const errors = [];
  let svg = null;
  let zoomEnabled = true;
  let zoomBehavior = null;
  const installZoom = () => {
    // Like d3-graphviz, keep the behavior across DOT-only redraws.
    if (svg && zoomEnabled && !zoomBehavior) {
      zoomBehavior = zoom();
      select(svg).call(zoomBehavior);
    }
  };
  let onEnd;
  const graphviz = {
    on(name, callback) {
      if (name === "initEnd") queueMicrotask(callback);
      else if (name === "end") onEnd = callback;
      return this;
    },
    renderDot(dot) {
      if (dot === invalidDot) throw new Error("Invalid DOT");
      if (!svg) {
        svg = new EventTarget();
        if (touchable) {
          svg.ontouchstart = null;
          svg.style = { setProperty() {} };
        }
      }
      installZoom();
      onEnd();
      return this;
    },
    zoom(enabled) {
      zoomEnabled = enabled;
      if (enabled) installZoom();
      else if (zoomBehavior) {
        select(svg).on(".zoom", null);
        zoomBehavior = null;
      }
      return this;
    },
    zoomBehavior: () => zoomBehavior,
  };
  for (const name of ["engine", "fade", "tweenPaths", "tweenShapes", "zoomScaleExtent", "fit"]) {
    graphviz[name] = () => graphviz;
  }
  const element = { querySelector: () => svg };
  const context = createContext({
    document: { getElementById: () => element },
    $: () => ({
      graphviz({ ready }) { ready.call({}); },
      data: () => hasPlugin ? { setup() {} } : undefined,
    }),
  });
  const noop = () => {};
  const imports = {
    d3: { select },
    "d3-graphviz": { graphviz: () => graphviz },
    graphvizsvg: {},
    "./logger": { Logger: { debug: noop, info: noop, error: (...args) => errors.push(args) } },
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
    errors,
    hasZoomListener(type) {
      return svg !== null && Boolean(select(svg).on(`${type}.zoom`));
    },
    async set(changes) {
      // Model batches store all values before dispatching change callbacks in order.
      Object.assign(values, changes);
      await Promise.all(Object.keys(changes).map((name) => observers.get(`change:${name}`)()));
    },
  };
}

function assertFrozen(widget) {
  assert.equal(widget.hasZoomListener("wheel"), false);
  assert.equal(widget.hasZoomListener("mousedown"), true);
}

function assertZoomDisabled(widget) {
  for (const type of ["wheel", "mousedown", "dblclick", "touchstart"]) {
    assert.equal(widget.hasZoomListener(type), false, type);
  }
}

test("initial freeze disables wheel zoom and preserves panning", async () => {
  const widget = await mount({ freeze_scroll: true }, { touchable: true });
  assertFrozen(widget);
  assert.equal(widget.hasZoomListener("touchstart"), true);
});

test("wheel zoom remains enabled by default", async () => {
  const widget = await mount();
  assert.equal(widget.hasZoomListener("wheel"), true);
});

test("freeze survives graph rerenders and zoom re-enabling", async () => {
  const widget = await mount({ freeze_scroll: true });
  await widget.set({ dot_source: "digraph { a -> c; }" });
  assertFrozen(widget);
  await widget.set({ enable_zoom: false });
  assertZoomDisabled(widget);
  await widget.set({ enable_zoom: true });
  assertFrozen(widget);
});

test("freeze can be toggled in both directions", async () => {
  const widget = await mount({ freeze_scroll: true });
  await widget.set({ freeze_scroll: false });
  assert.equal(widget.hasZoomListener("wheel"), true);
  await widget.set({ freeze_scroll: true });
  assertFrozen(widget);
});

test("unfreezing does not enable globally disabled zoom", async () => {
  const widget = await mount({ freeze_scroll: true, enable_zoom: false }, { touchable: true });
  assertZoomDisabled(widget);
  await widget.set({ freeze_scroll: false });
  assertZoomDisabled(widget);
  await widget.set({ dot_source: "digraph { b -> c; }" });
  assertZoomDisabled(widget);
});

test("batched freeze changes do not interrupt enabling zoom", async () => {
  const widget = await mount({ enable_zoom: false });
  await widget.set({ freeze_scroll: true, enable_zoom: true });
  assertFrozen(widget);
  await widget.set({ enable_zoom: false });
  await widget.set({ freeze_scroll: false, enable_zoom: true });
  assert.equal(widget.hasZoomListener("wheel"), true);
});

test("freeze before the first successful render is applied on recovery", async () => {
  const widget = await mount({ dot_source: invalidDot });
  assert.ok(widget.errors.some(([, error]) => error?.message === "Invalid DOT"));
  await widget.set({ freeze_scroll: true });
  await widget.set({ dot_source: validDot });
  assertFrozen(widget);
});

test("freeze is applied even without graphviz.svg plugin data", async () => {
  const widget = await mount({ freeze_scroll: true }, { hasPlugin: false });
  assertFrozen(widget);
});
