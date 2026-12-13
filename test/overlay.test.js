import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

class FakeElement {
  constructor(tagName, documentRef) {
    this.tagName = tagName;
    this.ownerDocument = documentRef;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.classes = new Set();
    this.classList = {
      add: (name) => this.classes.add(name),
      toggle: (name, force) => {
        if (force) this.classes.add(name);
        else this.classes.delete(name);
      },
    };
    this.dataset = {};
    this.scrollIntoViewCalls = [];
    this.value = '';
    this.text = '';
    this.textWrites = [];
  }

  get textContent() { return this.text; }
  set textContent(value) {
    this.text = String(value);
    this.textWrites.push(this.text);
  }

  set className(value) {
    this.classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  set innerHTML(value) {
    this.ownerDocument.populateDialog(this);
  }

  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      if (child.tagName === 'link') this.ownerDocument.registerStylesheet(child);
    }
    this.children.push(...children);
  }
  attachShadow() {
    const shadow = new FakeElement('shadow-root', this.ownerDocument);
    shadow.parentElement = this;
    shadow.adoptedStyleSheets = [];
    this.ownerDocument.shadowRoot = shadow;
    return shadow;
  }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  // Bubbles through parentElement (input -> backdrop -> shadow root -> host)
  // and records stopPropagation/preventDefault unless the caller overrides them.
  dispatch(type, init = {}) {
    const event = {
      type,
      target: this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...init,
    };
    for (let element = this; element && !event.propagationStopped; element = element.parentElement) {
      element.listeners?.get(type)?.(event);
    }
    return event;
  }
  focus(options) {
    this.focusOptions = options;
    this.ownerDocument.activeElement = this;
  }
  querySelector(selector) { return this.dialogElements?.[selector] || null; }
  remove() {
    this.removed = true;
    if (this.parentElement?.child === this) this.parentElement.child = null;
    this.parentElement = null;
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentElement = null;
    for (const child of children) child.parentElement = this;
    this.children = [...children];
  }
  scrollIntoView(options) {
    const call = {
      element: this,
      options,
      wasAttached: this.isConnected(),
    };
    this.scrollIntoViewCalls.push(call);
    this.ownerDocument.scrollIntoViewCalls.push(call);
  }
  isConnected() {
    let element = this;
    while (element) {
      if (element === this.ownerDocument.body) return true;
      element = element.parentElement;
    }
    return false;
  }
  closest(selector) {
    if (selector === 'button[data-name]' && this.tagName === 'button' && this.dataset.name) return this;
    return null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
}

function createDocument(stylesheetLoadsImmediately) {
  let nextAnimationFrameId = 1;
  let nextTimerId = 1;
  const documentRef = {
    activeElement: null,
    animationFrameCallbacks: new Map(),
    // Manual fake timers: callbacks run only through runTimers().
    timers: new Map(),
    setTimeout(callback, delay) {
      const id = nextTimerId;
      nextTimerId += 1;
      this.timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) {
      this.timers.delete(id);
    },
    runTimers() {
      const timers = [...this.timers.values()];
      this.timers.clear();
      for (const { callback } of timers) callback();
    },
    body: {
      append(element) {
        this.child = element;
        element.parentElement = this;
      },
    },
    cancelAnimationFrame(id) {
      this.animationFrameCallbacks.delete(id);
    },
    createElement: (tagName) => new FakeElement(tagName, documentRef),
    flushAnimationFrames() {
      const callbacks = [...this.animationFrameCallbacks.values()];
      this.animationFrameCallbacks.clear();
      for (const callback of callbacks) callback();
    },
    failStylesheet(stylesheet = this.stylesheets.at(-1)) {
      stylesheet.dispatch('error');
    },
    loadStylesheet(stylesheet = this.stylesheets.at(-1)) {
      stylesheet.dispatch('load');
    },
    queueAnimationFrame(callback) {
      const id = nextAnimationFrameId;
      nextAnimationFrameId += 1;
      this.animationFrameCallbacks.set(id, callback);
      return id;
    },
    registerStylesheet(stylesheet) {
      this.stylesheets.push(stylesheet);
      if (stylesheetLoadsImmediately) this.loadStylesheet(stylesheet);
    },
    scrollIntoViewCalls: [],
    stylesheets: [],
    populateDialog(backdrop) {
      const dialogElements = {
        '.close': new FakeElement('button', documentRef),
        '.dialog': new FakeElement('section', documentRef),
        '.empty': new FakeElement('p', documentRef),
        'input': new FakeElement('input', documentRef),
        '.refresh': new FakeElement('button', documentRef),
        '.results': new FakeElement('div', documentRef),
        '.status': new FakeElement('p', documentRef),
      };
      for (const element of Object.values(dialogElements)) element.parentElement = backdrop;
      backdrop.dialogElements = dialogElements;
      documentRef.dialogElements = dialogElements;
    },
  };
  return documentRef;
}

function loadController(documentRef, adapter, extraContext = {}) {
  const context = {
    cancelAnimationFrame: (id) => documentRef.cancelAnimationFrame(id),
    chrome: { runtime: { getURL: () => '' } },
    clearTimeout: (id) => documentRef.clearTimeout(id),
    document: documentRef,
    Element: FakeElement,
    HTMLElement: FakeElement,
    requestAnimationFrame: (callback) => documentRef.queueAnimationFrame(callback),
    setTimeout: (callback, delay) => documentRef.setTimeout(callback, delay),
    ...extraContext,
  };
  context.globalThis = context;
  for (const path of ['../src/search-content.js', '../src/overlay-state.js', '../src/overlay.js']) {
    vm.runInNewContext(fs.readFileSync(new URL(path, import.meta.url), 'utf8'), context);
  }
  return context.SheetFinder.createOverlayController({
    documentRef,
    adapter,
    normalize: context.SheetFinder.contentSearch.normalize,
    searchSheets: context.SheetFinder.contentSearch.searchSheets,
  });
}

function createSheets(count) {
  return Array.from({ length: count }, (_, index) => ({ name: `シート${index + 1}` }));
}

function findResultByName(documentRef, name) {
  return documentRef.dialogElements['.results'].children
    .find((result) => result.dataset.name === name);
}

function assertScrollCalls(documentRef, expectedElements, block = 'center') {
  assert.equal(documentRef.scrollIntoViewCalls.length, expectedElements.length);
  for (const [index, expectedElement] of expectedElements.entries()) {
    const call = documentRef.scrollIntoViewCalls[index];
    assert.equal(call.element, expectedElement);
    assert.deepEqual(JSON.parse(JSON.stringify(call.options)), {
      block,
      inline: 'nearest',
    });
    assert.equal(call.wasAttached, true);
  }
}

async function flushAsyncWork(documentRef) {
  await new Promise((resolve) => setImmediate(resolve));
  documentRef.flushAnimationFrames();
}

function createDeferred() {
  let reject;
  let resolve;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

test('opening after A to B selects A, while typing resets to the first match', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({
      sheets: [{ name: 'A' }, { name: 'B' }],
      currentName: 'B',
    }),
  });

  controller.observeCurrentSheet('A');
  controller.observeCurrentSheet('B');
  controller.open();
  await new Promise((resolve) => setImmediate(resolve));

  const results = documentRef.dialogElements['.results'];
  assert.equal(results.children[0].dataset.name, 'A');
  assert.equal(results.children[0].classes.has('is-selected'), true);
  assert.equal(results.children[1].classes.has('is-current'), true);

  const input = documentRef.dialogElements.input;
  input.value = 'B';
  input.dispatch('input');

  assert.equal(results.children.length, 1);
  assert.equal(results.children[0].dataset.name, 'B');
  assert.equal(results.children[0].classes.has('is-selected'), true);
});

test('should ignore result-list clicks whose target is not an element', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({
      sheets: [{ name: 'A' }],
      currentName: 'A',
    }),
  });

  controller.open();
  await new Promise((resolve) => setImmediate(resolve));

  const results = documentRef.dialogElements['.results'];
  assert.doesNotThrow(() => results.dispatch('click', { target: {} }));
});

test('initial selection follows the previous sheet in sheet-order results', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({
      sheets: [
        { name: 'Previous sheet with a long name' },
        { name: 'X' },
        { name: 'Current' },
      ],
      currentName: 'Current',
    }),
  });

  controller.observeCurrentSheet('Previous sheet with a long name');
  controller.observeCurrentSheet('Current');
  controller.open();
  await new Promise((resolve) => setImmediate(resolve));

  const selected = documentRef.dialogElements['.results'].children
    .find((result) => result.classes.has('is-selected'));
  assert.equal(selected.dataset.name, 'Previous sheet with a long name');
});

test('should center the selected row rather than the current row when opening a long list', async () => {
  const documentRef = createDocument(true);
  const sheets = createSheets(30);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets, currentName: 'シート1' }),
  });
  controller.observeCurrentSheet('シート21');
  controller.observeCurrentSheet('シート1');

  controller.open();
  await new Promise((resolve) => setImmediate(resolve));

  // Scrolled synchronously with the render, without waiting for a frame.
  const selected = findResultByName(documentRef, 'シート21');
  const current = findResultByName(documentRef, 'シート1');
  assert.equal(selected.classes.has('is-selected'), true);
  assert.equal(current.classes.has('is-current'), true);
  assert.equal(selected.scrollIntoViewCalls.length, 1);
  assertScrollCalls(documentRef, [selected]);
  assert.equal(current.scrollIntoViewCalls.length, 0);
});

test('should keep keyboard navigation in the search input when moving selection down', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  const input = documentRef.dialogElements.input;

  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });

  const selected = findResultByName(documentRef, 'シート2');
  assert.equal(selected.classes.has('is-selected'), true);
  assert.equal(documentRef.activeElement, input);
  assert.equal(documentRef.scrollIntoViewCalls.length, 1);
  assertScrollCalls(documentRef, [selected], 'nearest');
});

test('should scroll the last row into view when ArrowUp wraps from the first row', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;

  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'ArrowUp',
    preventDefault() {},
  });

  const selected = findResultByName(documentRef, 'シート3');
  assert.equal(selected.classes.has('is-selected'), true);
  assert.equal(documentRef.scrollIntoViewCalls.length, 1);
  assertScrollCalls(documentRef, [selected], 'nearest');
});

test('should scroll the first row into view when ArrowDown wraps from the last row', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート3' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;

  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'ArrowDown',
    preventDefault() {},
  });

  const selected = findResultByName(documentRef, 'シート1');
  assert.equal(selected.classes.has('is-selected'), true);
  assert.equal(documentRef.scrollIntoViewCalls.length, 1);
  assertScrollCalls(documentRef, [selected], 'nearest');
});

test('should scroll the results back to the top when typing selects the first match', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(30), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  const input = documentRef.dialogElements.input;
  const results = documentRef.dialogElements['.results'];
  results.scrollTop = 240;

  input.value = 'シート21';
  input.dispatch('input');

  const selected = findResultByName(documentRef, 'シート21');
  assert.equal(results.children.length, 1);
  assert.equal(selected.classes.has('is-selected'), true);
  assert.equal(results.scrollTop, 0);
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
});

test('should scroll the replacement selection into view after refreshing the sheet list', async () => {
  const documentRef = createDocument(true);
  const responses = [
    {
      sheets: [{ name: '前回のシート' }, { name: '現在のシート' }],
      currentName: '現在のシート',
    },
    {
      sheets: [{ name: '追加されたシート' }, { name: '現在のシート' }],
      currentName: '現在のシート',
    },
  ];
  let responseIndex = 0;
  const controller = loadController(documentRef, {
    getSheets: async () => responses[responseIndex++],
  });
  controller.observeCurrentSheet('前回のシート');
  controller.observeCurrentSheet('現在のシート');
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;

  documentRef.dialogElements['.refresh'].dispatch('click');
  await flushAsyncWork(documentRef);

  const selected = findResultByName(documentRef, '現在のシート');
  assert.equal(selected.classes.has('is-selected'), true);
  assertScrollCalls(documentRef, [selected]);
});

test('should scroll each arrow move just enough, without centering', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  const input = documentRef.dialogElements.input;

  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });

  assertScrollCalls(documentRef, [
    findResultByName(documentRef, 'シート2'),
    findResultByName(documentRef, 'シート3'),
  ], 'nearest');
});

test('should wait for the shared stylesheet across reopening and then scroll the latest selection', async () => {
  const documentRef = createDocument(false);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });

  controller.open();
  await new Promise((resolve) => setImmediate(resolve));
  controller.close();
  controller.open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(documentRef.stylesheets.length, 1);
  const input = documentRef.dialogElements.input;
  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  documentRef.flushAnimationFrames();
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);

  documentRef.loadStylesheet();
  documentRef.flushAnimationFrames();
  const selected = findResultByName(documentRef, 'シート2');
  assertScrollCalls(documentRef, [selected]);
});

test('should scroll after the shared stylesheet errors, and only once per settle event', async () => {
  const documentRef = createDocument(false);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });

  controller.open();
  await new Promise((resolve) => setImmediate(resolve));
  controller.close();
  controller.open();
  await new Promise((resolve) => setImmediate(resolve));
  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'ArrowDown',
    preventDefault() {},
  });
  documentRef.flushAnimationFrames();
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);

  documentRef.failStylesheet();
  documentRef.flushAnimationFrames();
  const selected = findResultByName(documentRef, 'シート2');
  assertScrollCalls(documentRef, [selected]);

  // A repeated event, e.g. after the host is re-attached, does not re-render.
  documentRef.loadStylesheet();
  documentRef.flushAnimationFrames();
  assertScrollCalls(documentRef, [selected]);
});

test('should reuse the overlay DOM and scroll immediately when reopening after the stylesheet loaded', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート2' }),
  });

  controller.open();
  await flushAsyncWork(documentRef);
  const firstResults = documentRef.dialogElements['.results'];
  const host = documentRef.body.child;
  controller.close();
  assert.equal(host.isConnected(), false);
  documentRef.scrollIntoViewCalls.length = 0;

  controller.open();
  await flushAsyncWork(documentRef);

  assert.equal(documentRef.body.child, host);
  assert.equal(documentRef.dialogElements['.results'], firstResults);
  assert.equal(documentRef.stylesheets.length, 1);
  assertScrollCalls(documentRef, [findResultByName(documentRef, 'シート2')]);
});

test('should isolate the latest refresh render when the response is deferred', async () => {
  const documentRef = createDocument(true);
  const refreshResponse = createDeferred();
  let requestCount = 0;
  const controller = loadController(documentRef, {
    getSheets: () => {
      requestCount += 1;
      if (requestCount === 1) {
        return Promise.resolve({ sheets: [{ name: '前回のシート' }], currentName: '前回のシート' });
      }
      return refreshResponse.promise;
    },
  });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;

  documentRef.dialogElements['.refresh'].dispatch('click');
  refreshResponse.resolve({ sheets: [{ name: '更新後のシート' }], currentName: '更新後のシート' });
  await new Promise((resolve) => setImmediate(resolve));
  documentRef.flushAnimationFrames();

  const selected = findResultByName(documentRef, '更新後のシート');
  assertScrollCalls(documentRef, [selected]);
});

test('should preserve the selected row without scrolling when refreshing fails', async () => {
  const documentRef = createDocument(true);
  const refreshResponse = createDeferred();
  let requestCount = 0;
  const controller = loadController(documentRef, {
    getSheets: () => {
      requestCount += 1;
      if (requestCount === 1) {
        return Promise.resolve({ sheets: createSheets(3), currentName: 'シート1' });
      }
      return refreshResponse.promise;
    },
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const input = documentRef.dialogElements.input;
  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  documentRef.flushAnimationFrames();
  documentRef.scrollIntoViewCalls.length = 0;

  documentRef.dialogElements['.refresh'].dispatch('click');
  refreshResponse.reject(new Error('一覧取得失敗'));
  await new Promise((resolve) => setImmediate(resolve));

  const selected = findResultByName(documentRef, 'シート2');
  assert.equal(selected.classes.has('is-selected'), true);
  assert.equal(documentRef.dialogElements['.status'].textContent, '一覧取得失敗');
  // The list did not move, so neither does its scroll position.
  assertScrollCalls(documentRef, []);
});

test('should preserve the selected row without scrolling again when activation fails', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const controller = loadController(documentRef, {
    activateSheet: () => activation.promise,
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  const input = documentRef.dialogElements.input;

  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  input.dispatch('keydown', {
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    preventDefault() {},
  });
  activation.reject(new Error('移動失敗'));
  await new Promise((resolve) => setImmediate(resolve));

  const selected = findResultByName(documentRef, 'シート2');
  assert.equal(controller.isOpen(), true);
  assert.equal(selected.classes.has('is-selected'), true);
  assert.equal(documentRef.dialogElements['.status'].textContent, '移動失敗');
  // Only the ArrowDown scrolled; the error render leaves the list in place.
  assertScrollCalls(documentRef, [selected], 'nearest');
});

test('should ignore the UI refresh while a successful activation is pending', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const activatedNames = [];
  let requestCount = 0;
  const controller = loadController(documentRef, {
    activateSheet: (name) => {
      activatedNames.push(name);
      return activation.promise;
    },
    getSheets: async () => {
      requestCount += 1;
      return { sheets: [{ name: '選択シート' }], currentName: '選択シート' };
    },
  });
  controller.open();
  await flushAsyncWork(documentRef);

  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    preventDefault() {},
  });
  documentRef.dialogElements['.refresh'].dispatch('click');
  await flushAsyncWork(documentRef);
  documentRef.runTimers(); // The activating status shows once activation is slow.
  const statusAfterRefresh = documentRef.dialogElements['.status'].textContent;
  const selected = findResultByName(documentRef, '選択シート');
  documentRef.dialogElements['.results'].dispatch('click', { target: selected });
  activation.resolve();
  await flushAsyncWork(documentRef);

  assert.equal(requestCount, 1);
  assert.deepEqual(activatedNames, ['選択シート']);
  assert.equal(statusAfterRefresh, '移動中…');
  assert.equal(controller.isOpen(), false);
});

test('should ignore the public refresh while a failed activation is pending', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const activatedNames = [];
  let requestCount = 0;
  const controller = loadController(documentRef, {
    activateSheet: (name) => {
      activatedNames.push(name);
      return activation.promise;
    },
    getSheets: async () => {
      requestCount += 1;
      return { sheets: [{ name: '選択シート' }], currentName: '選択シート' };
    },
  });
  controller.open();
  await flushAsyncWork(documentRef);

  const selected = findResultByName(documentRef, '選択シート');
  documentRef.dialogElements['.results'].dispatch('click', { target: selected });
  controller.refresh();
  await flushAsyncWork(documentRef);
  documentRef.runTimers(); // The activating status shows once activation is slow.
  const statusAfterRefresh = documentRef.dialogElements['.status'].textContent;
  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    preventDefault() {},
  });
  activation.reject(new Error('移動失敗'));
  await flushAsyncWork(documentRef);

  assert.equal(requestCount, 1);
  assert.deepEqual(activatedNames, ['選択シート']);
  assert.equal(statusAfterRefresh, '移動中…');
  assert.equal(controller.isOpen(), true);
  assert.equal(documentRef.dialogElements['.status'].textContent, '移動失敗');
});

test('should ignore a stale successful Enter activation after closing and reopening', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const activatedNames = [];
  const controller = loadController(documentRef, {
    activateSheet: (name) => {
      activatedNames.push(name);
      return activation.promise;
    },
    getSheets: async () => ({ sheets: [{ name: '選択シート' }], currentName: '選択シート' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const input = documentRef.dialogElements.input;

  input.dispatch('keydown', {
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    preventDefault() {},
  });
  assert.deepEqual(activatedNames, ['選択シート']);
  input.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  activation.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  documentRef.flushAnimationFrames();

  assert.equal(controller.isOpen(), true);
  assert.equal(documentRef.dialogElements['.status'].textContent, '1件のシート');
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
});

test('should ignore a stale failed Enter activation after closing and reopening', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const activatedNames = [];
  const controller = loadController(documentRef, {
    activateSheet: (name) => {
      activatedNames.push(name);
      return activation.promise;
    },
    getSheets: async () => ({ sheets: [{ name: '選択シート' }], currentName: '選択シート' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const input = documentRef.dialogElements.input;

  input.dispatch('keydown', {
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    preventDefault() {},
  });
  assert.deepEqual(activatedNames, ['選択シート']);
  input.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  activation.reject(new Error('古い移動失敗'));
  await new Promise((resolve) => setImmediate(resolve));
  documentRef.flushAnimationFrames();

  assert.equal(controller.isOpen(), true);
  assert.equal(documentRef.dialogElements['.status'].textContent, '1件のシート');
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
});

test('should ignore a stale successful click activation after closing and reopening', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const activatedNames = [];
  const controller = loadController(documentRef, {
    activateSheet: (name) => {
      activatedNames.push(name);
      return activation.promise;
    },
    getSheets: async () => ({ sheets: [{ name: '選択シート' }], currentName: '選択シート' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const selected = findResultByName(documentRef, '選択シート');

  documentRef.dialogElements['.results'].dispatch('click', { target: selected });
  assert.deepEqual(activatedNames, ['選択シート']);
  documentRef.dialogElements.input.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  activation.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  documentRef.flushAnimationFrames();

  assert.equal(controller.isOpen(), true);
  assert.equal(documentRef.dialogElements['.status'].textContent, '1件のシート');
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
});

test('should ignore a stale failed click activation after closing and reopening', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const activatedNames = [];
  const controller = loadController(documentRef, {
    activateSheet: (name) => {
      activatedNames.push(name);
      return activation.promise;
    },
    getSheets: async () => ({ sheets: [{ name: '選択シート' }], currentName: '選択シート' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const selected = findResultByName(documentRef, '選択シート');

  documentRef.dialogElements['.results'].dispatch('click', { target: selected });
  assert.deepEqual(activatedNames, ['選択シート']);
  documentRef.dialogElements.input.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  activation.reject(new Error('古い移動失敗'));
  await new Promise((resolve) => setImmediate(resolve));
  documentRef.flushAnimationFrames();

  assert.equal(controller.isOpen(), true);
  assert.equal(documentRef.dialogElements['.status'].textContent, '1件のシート');
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
});

test('should not scroll for a response that arrives after closing and reopening', async () => {
  const documentRef = createDocument(true);
  const responses = [
    { sheets: [{ name: '閉じる前のシート' }], currentName: '閉じる前のシート' },
    { sheets: [{ name: '再表示後のシート' }], currentName: '再表示後のシート' },
  ];
  let responseIndex = 0;
  const controller = loadController(documentRef, {
    getSheets: async () => responses[responseIndex++],
  });

  controller.open();
  controller.close();
  controller.open();
  await new Promise((resolve) => setImmediate(resolve));

  const selected = findResultByName(documentRef, '再表示後のシート');
  assertScrollCalls(documentRef, [selected]);
});

test('should not request scrolling when search has no selected result', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.scrollIntoViewCalls.length = 0;
  const input = documentRef.dialogElements.input;

  input.value = '一致しない検索語';
  input.dispatch('input');

  assert.equal(documentRef.dialogElements['.results'].children.length, 0);
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
});

test('should activate the selected sheet with Enter when the full list fits', async () => {
  const documentRef = createDocument(true);
  const activatedNames = [];
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(2), currentName: 'シート1' }),
    activateSheet: async (name) => activatedNames.push(name),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const input = documentRef.dialogElements.input;
  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });

  input.dispatch('keydown', {
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    preventDefault() {},
  });
  await flushAsyncWork(documentRef);

  assert.deepEqual(activatedNames, ['シート2']);
  assert.equal(controller.isOpen(), false);
});

/**
 * An adapter that reports `partial` through `onPartial` synchronously and
 * resolves the complete list when the returned `complete` is resolved.
 */
function createTwoPhaseAdapter(partial, extra = {}) {
  const complete = createDeferred();
  const calls = [];
  return {
    calls,
    complete,
    adapter: {
      getSheets: (options) => {
        calls.push(options);
        options?.onPartial?.(partial);
        return complete.promise;
      },
      ...extra,
    },
  };
}

const resultNames = (documentRef) =>
  documentRef.dialogElements['.results'].children.map((result) => result.dataset.name);
const selectedName = (documentRef) =>
  documentRef.dialogElements['.results'].children.find((result) => result.classes.has('is-selected'))?.dataset.name;

test('should show the visible tabs immediately while the complete list loads', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({
    sheets: [{ name: '売上' }, { name: '経費' }],
    currentName: '経費',
  });
  const controller = loadController(documentRef, adapter);

  controller.open();

  // Rendered synchronously, without waiting for the adapter's promise.
  assert.deepEqual(resultNames(documentRef), ['売上', '経費']);
  assert.equal(selectedName(documentRef), '経費');
  // The visible list is counted at once instead of announcing the loading.
  assert.equal(documentRef.dialogElements['.status'].textContent, '2件のシート');
  assert.equal(documentRef.activeElement, documentRef.dialogElements.input);

  complete.resolve({
    sheets: [{ name: '売上' }, { name: '経費' }, { name: '非表示シート' }],
    currentName: '経費',
  });
  await flushAsyncWork(documentRef);

  assert.deepEqual(resultNames(documentRef), ['売上', '経費', '非表示シート']);
  assert.equal(selectedName(documentRef), '経費');
  assert.equal(documentRef.dialogElements['.status'].textContent, '3件のシート');
});

test('should not flip the status while a partial list is shown and the count stays the same', async () => {
  const documentRef = createDocument(true);
  const sheets = [{ name: '売上' }, { name: '経費' }];
  const { adapter, complete } = createTwoPhaseAdapter({ sheets, currentName: '売上' });
  const controller = loadController(documentRef, adapter);

  controller.open();
  const status = documentRef.dialogElements['.status'];
  assert.equal(status.textContent, '2件のシート');
  const writesAfterOpen = status.textWrites.length;

  complete.resolve({ sheets, currentName: '売上' });
  await flushAsyncWork(documentRef);

  assert.equal(status.textContent, '2件のシート');
  assert.equal(status.textWrites.length, writesAfterOpen);
  assert.equal(status.textWrites.includes('シート一覧を読み込み中…'), false);
});

test('should update the status count once when the complete list changes the count', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({
    sheets: [{ name: 'A' }, { name: 'B' }],
    currentName: 'A',
  });
  const controller = loadController(documentRef, adapter);

  controller.open();
  const status = documentRef.dialogElements['.status'];
  status.textWrites.length = 0;
  complete.resolve({ sheets: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], currentName: 'A' });
  await flushAsyncWork(documentRef);

  assert.deepEqual(status.textWrites, ['3件のシート']);
});

test('should show the loading status only while nothing is listed yet', async () => {
  const documentRef = createDocument(true);
  const pending = createDeferred();
  const controller = loadController(documentRef, { getSheets: () => pending.promise });

  controller.open();
  const status = documentRef.dialogElements['.status'];
  assert.equal(status.textContent, 'シート一覧を読み込み中…');
  assert.equal(documentRef.dialogElements['.results'].children.length, 0);

  pending.resolve({ sheets: [{ name: 'A' }], currentName: 'A' });
  await flushAsyncWork(documentRef);
  assert.equal(status.textContent, '1件のシート');
});

test('should keep the shown count while the refresh button forces a fresh read', async () => {
  const documentRef = createDocument(true);
  const responses = [
    { sheets: [{ name: 'A' }, { name: 'B' }], currentName: 'A' },
    { sheets: [{ name: 'A' }, { name: 'B' }], currentName: 'A' },
    { sheets: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], currentName: 'A' },
  ];
  const reads = [];
  const controller = loadController(documentRef, {
    getSheets: (options) => {
      reads.push(createDeferred());
      reads.at(-1).force = Boolean(options?.force);
      return reads.at(-1).promise;
    },
  });
  controller.open();
  reads[0].resolve(responses[0]);
  await flushAsyncWork(documentRef);
  const status = documentRef.dialogElements['.status'];
  const refresh = documentRef.dialogElements['.refresh'];

  status.textWrites.length = 0;
  refresh.dispatch('click');
  assert.equal(reads[1].force, true);
  assert.equal(status.textContent, '2件のシート');
  reads[1].resolve(responses[1]);
  await flushAsyncWork(documentRef);
  assert.deepEqual(status.textWrites, []);

  refresh.dispatch('click');
  reads[2].resolve(responses[2]);
  await flushAsyncWork(documentRef);
  assert.deepEqual(status.textWrites, ['3件のシート']);
});

test('should still show a load error after a partial list', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({ sheets: [{ name: 'A' }], currentName: 'A' });
  const controller = loadController(documentRef, adapter);

  controller.open();
  complete.reject(new Error('読み込み失敗'));
  await flushAsyncWork(documentRef);

  const status = documentRef.dialogElements['.status'];
  assert.equal(status.textContent, '読み込み失敗');
  assert.equal(status.dataset.tone, 'error');
});

test('should keep the query and the selected sheet when the complete list arrives while typing', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({
    sheets: [{ name: '経費2' }, { name: '経費3' }, { name: '売上' }],
    currentName: '売上',
  });
  const controller = loadController(documentRef, adapter);
  controller.open();
  const input = documentRef.dialogElements.input;
  input.value = '経費';
  input.dispatch('input');
  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(selectedName(documentRef), '経費3');

  // The complete list adds an exact match that sorts above the selection.
  complete.resolve({
    sheets: [{ name: '経費2' }, { name: '経費3' }, { name: '売上' }, { name: '経費' }],
    currentName: '売上',
  });
  await flushAsyncWork(documentRef);

  assert.equal(input.value, '経費');
  assert.deepEqual(resultNames(documentRef), ['経費', '経費2', '経費3']);
  assert.equal(selectedName(documentRef), '経費3');
  assert.equal(documentRef.dialogElements['.status'].textContent, '3件のシート');
});

test('should keep the first match selected when only typing before the complete list arrives', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({
    sheets: [{ name: 'Report 2024' }, { name: 'Sales' }],
    currentName: 'Sales',
  });
  const controller = loadController(documentRef, adapter);
  controller.open();
  const input = documentRef.dialogElements.input;
  input.value = 'rep';
  input.dispatch('input');

  complete.resolve({
    sheets: [{ name: 'Report 2024' }, { name: 'Sales' }, { name: 'Report' }],
    currentName: 'Sales',
  });
  await flushAsyncWork(documentRef);

  assert.equal(input.value, 'rep');
  assert.deepEqual(resultNames(documentRef), ['Report', 'Report 2024']);
  // What was highlighted stays highlighted, so Enter does what the user saw.
  assert.equal(selectedName(documentRef), 'Report 2024');
});

test('should select a previous sheet that only the complete list contains when nothing was touched', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({
    sheets: [{ name: '現在' }, { name: 'その他' }],
    currentName: '現在',
  });
  const controller = loadController(documentRef, adapter);
  controller.observeCurrentSheet('前回');
  controller.observeCurrentSheet('現在');
  controller.open();
  assert.equal(selectedName(documentRef), '現在');

  complete.resolve({
    sheets: [{ name: '現在' }, { name: 'その他' }, { name: '前回' }],
    currentName: '現在',
  });
  await flushAsyncWork(documentRef);

  assert.equal(selectedName(documentRef), '前回');
  const current = findResultByName(documentRef, '現在');
  assert.equal(current.classes.has('is-current'), true);
});

test('should activate a sheet from the visible tabs while the complete list is loading', async () => {
  const documentRef = createDocument(true);
  const activatedNames = [];
  const { adapter, complete } = createTwoPhaseAdapter(
    { sheets: [{ name: 'A' }, { name: 'B' }], currentName: 'A' },
    { activateSheet: async (name) => { activatedNames.push(name); } },
  );
  const controller = loadController(documentRef, adapter);
  controller.open();
  const input = documentRef.dialogElements.input;

  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  input.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {} });
  await flushAsyncWork(documentRef);
  complete.resolve({ sheets: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], currentName: 'A' });
  await flushAsyncWork(documentRef);

  assert.deepEqual(activatedNames, ['B']);
  assert.equal(controller.isOpen(), false);
});

test('should not let the complete list overwrite a pending activation status', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const { adapter, complete } = createTwoPhaseAdapter(
    { sheets: [{ name: 'A' }, { name: 'B' }], currentName: 'A' },
    { activateSheet: () => activation.promise },
  );
  const controller = loadController(documentRef, adapter);
  controller.open();

  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {},
  });
  documentRef.runTimers();
  complete.resolve({ sheets: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], currentName: 'A' });
  await flushAsyncWork(documentRef);

  assert.equal(documentRef.dialogElements['.status'].textContent, '移動中…');
  assert.deepEqual(resultNames(documentRef), ['A', 'B', 'C']);

  activation.reject(new Error('移動失敗'));
  await flushAsyncWork(documentRef);
  assert.equal(documentRef.dialogElements['.status'].textContent, '移動失敗');
});

test('should ignore a partial list from a request superseded by closing the overlay', async () => {
  const documentRef = createDocument(true);
  let onPartial;
  const controller = loadController(documentRef, {
    getSheets: (options) => {
      onPartial = options.onPartial;
      return new Promise(() => {});
    },
  });
  controller.open();
  controller.close();

  assert.doesNotThrow(() => onPartial({ sheets: [{ name: '古い' }], currentName: '古い' }));
  assert.equal(controller.isOpen(), false);
});

test('should force a fresh read from the refresh button but not from opening', async () => {
  const documentRef = createDocument(true);
  const requests = [];
  const controller = loadController(documentRef, {
    getSheets: async (options) => {
      requests.push(Boolean(options?.force));
      return { sheets: [{ name: 'A' }], currentName: 'A' };
    },
  });

  controller.open();
  await flushAsyncWork(documentRef);
  documentRef.dialogElements['.refresh'].dispatch('click');
  await flushAsyncWork(documentRef);
  await controller.refresh();

  assert.deepEqual(requests, [false, true, false]);
});

test('should keep the query and selection on an automatic refresh', async () => {
  const documentRef = createDocument(true);
  const responses = [
    { sheets: [{ name: '経費1' }, { name: '経費2' }, { name: '売上' }], currentName: '売上' },
    { sheets: [{ name: '経費0' }, { name: '経費1' }, { name: '経費2' }, { name: '売上' }], currentName: '売上' },
  ];
  let responseIndex = 0;
  const controller = loadController(documentRef, {
    getSheets: async () => responses[responseIndex++],
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const input = documentRef.dialogElements.input;
  input.value = '経費';
  input.dispatch('input');
  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(selectedName(documentRef), '経費2');

  await controller.refresh({ preserveInput: true });
  await flushAsyncWork(documentRef);

  assert.equal(input.value, '経費');
  assert.deepEqual(resultNames(documentRef), ['経費0', '経費1', '経費2']);
  assert.equal(selectedName(documentRef), '経費2');
});

test('should close the overlay with Escape after automatic scrolling', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(30), currentName: 'シート21' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);

  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'Escape',
    preventDefault() {},
  });

  assert.equal(controller.isOpen(), false);
});

async function openWithSheets(documentRef) {
  const calls = { activated: [], getSheets: 0 };
  const controller = loadController(documentRef, {
    activateSheet: async (name) => { calls.activated.push(name); },
    getSheets: async () => {
      calls.getSheets += 1;
      return { sheets: [{ name: '売上' }, { name: '経費' }], currentName: '売上' };
    },
  });
  controller.open();
  await flushAsyncWork(documentRef);
  // Stands in for Sheets' page-level shortcut handlers: the host is what the
  // page sees as the target of events retargeted out of the shadow root.
  const pageEvents = [];
  const host = documentRef.body.child;
  for (const type of ['keydown', 'keyup', 'keypress']) {
    host.addEventListener(type, (event) => pageEvents.push(`${type}:${event.key}`));
  }
  return { calls, controller, pageEvents };
}

test('should keep Cmd+A inside the input without preventing native select all', async () => {
  const documentRef = createDocument(true);
  const { controller, pageEvents } = await openWithSheets(documentRef);
  const input = documentRef.dialogElements.input;

  const event = input.dispatch('keydown', { key: 'a', metaKey: true });

  assert.equal(event.propagationStopped, true);
  assert.equal(event.defaultPrevented, false);
  assert.deepEqual(pageEvents, []);
  assert.equal(controller.isOpen(), true);
});

test('should keep Ctrl/Cmd editing shortcuts inside the overlay without preventing them', async () => {
  const documentRef = createDocument(true);
  const { pageEvents } = await openWithSheets(documentRef);
  const input = documentRef.dialogElements.input;

  for (const key of ['a', 'c', 'v', 'x', 'z']) {
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      const event = input.dispatch('keydown', { key, ...modifier });
      assert.equal(event.propagationStopped, true, key);
      assert.equal(event.defaultPrevented, false, key);
    }
  }
  assert.deepEqual(pageEvents, []);
});

test('should stop keyup and keypress from reaching the page', async () => {
  const documentRef = createDocument(true);
  const { pageEvents } = await openWithSheets(documentRef);
  const input = documentRef.dialogElements.input;

  for (const type of ['keyup', 'keypress']) {
    const event = input.dispatch(type, { key: 'a', metaKey: true });
    assert.equal(event.propagationStopped, true, type);
    assert.equal(event.defaultPrevented, false, type);
  }
  const buttonEvent = documentRef.dialogElements['.refresh'].dispatch('keyup', { key: 'Enter' });
  assert.equal(buttonEvent.propagationStopped, true);
  assert.deepEqual(pageEvents, []);
});

test('should keep Arrow, Enter, and Escape handling in the input while containing them', async () => {
  const documentRef = createDocument(true);
  const { calls, controller, pageEvents } = await openWithSheets(documentRef);
  const input = documentRef.dialogElements.input;

  const down = input.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(down.defaultPrevented, true);
  assert.equal(down.propagationStopped, true);
  assert.equal(selectedName(documentRef), '経費');
  const up = input.dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(up.defaultPrevented, true);
  assert.equal(selectedName(documentRef), '売上');

  const composing = input.dispatch('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
  assert.equal(composing.defaultPrevented, false);
  assert.equal(composing.propagationStopped, true);
  assert.deepEqual(calls.activated, []);

  const enter = input.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(calls.activated, ['売上']);

  const escape = input.dispatch('keydown', { key: 'Escape' });
  assert.equal(escape.defaultPrevented, true);
  assert.equal(escape.propagationStopped, true);
  assert.equal(controller.isOpen(), false);
  assert.deepEqual(pageEvents, []);
});

test('should close with Escape when focus is on the refresh or close button', async () => {
  for (const selector of ['.refresh', '.close']) {
    const documentRef = createDocument(true);
    const { calls, controller, pageEvents } = await openWithSheets(documentRef);

    const event = documentRef.dialogElements[selector].dispatch('keydown', { key: 'Escape' });

    assert.equal(event.propagationStopped, true, selector);
    assert.equal(event.defaultPrevented, true, selector);
    assert.equal(controller.isOpen(), false, selector);
    assert.deepEqual(calls.activated, [], selector);
    assert.deepEqual(pageEvents, [], selector);
  }
});

test('should leave Enter and Space on the overlay buttons to their native click', async () => {
  const documentRef = createDocument(true);
  const { calls, controller, pageEvents } = await openWithSheets(documentRef);
  const refresh = documentRef.dialogElements['.refresh'];
  const sheetReadsBefore = calls.getSheets;

  for (const [key, keyCode] of [['Enter', 13], [' ', 32]]) {
    const event = refresh.dispatch('keydown', { key, isComposing: false, keyCode });
    assert.equal(event.propagationStopped, true, key);
    assert.equal(event.defaultPrevented, false, key);
  }
  assert.deepEqual(calls.activated, []);
  assert.equal(controller.isOpen(), true);

  // The browser turns the un-prevented Enter/Space into a click.
  refresh.dispatch('click');
  await flushAsyncWork(documentRef);
  assert.equal(calls.getSheets, sheetReadsBefore + 1);
  assert.deepEqual(calls.activated, []);

  const close = documentRef.dialogElements['.close'];
  const closeEnter = close.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
  assert.equal(closeEnter.defaultPrevented, false);
  assert.equal(controller.isOpen(), true);
  close.dispatch('click');
  assert.equal(controller.isOpen(), false);
  assert.deepEqual(calls.activated, []);
  assert.deepEqual(pageEvents, []);
});

test('should keep the refresh button enabled while loading quietly with a list shown', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({ sheets: [{ name: 'A' }], currentName: 'A' });
  const controller = loadController(documentRef, adapter);

  controller.open();

  assert.equal(documentRef.dialogElements['.status'].textContent, '1件のシート');
  assert.equal(documentRef.dialogElements['.refresh'].disabled, false);
  complete.resolve({ sheets: [{ name: 'A' }], currentName: 'A' });
  await flushAsyncWork(documentRef);
  assert.equal(documentRef.dialogElements['.refresh'].disabled, false);
});

test('should disable the refresh button while loading with nothing shown', async () => {
  const documentRef = createDocument(true);
  const pending = createDeferred();
  const controller = loadController(documentRef, { getSheets: () => pending.promise });

  controller.open();
  assert.equal(documentRef.dialogElements['.refresh'].disabled, true);

  pending.resolve({ sheets: [{ name: 'A' }], currentName: 'A' });
  await flushAsyncWork(documentRef);
  assert.equal(documentRef.dialogElements['.refresh'].disabled, false);
});

test('should keep focus in the input when the refresh button is pressed', async () => {
  const documentRef = createDocument(true);
  const { controller } = await openWithSheets(documentRef);

  const event = documentRef.dialogElements['.refresh'].dispatch('mousedown');

  assert.equal(event.defaultPrevented, true);
  assert.equal(controller.isOpen(), true);
});

test('should focus the input without scrolling the page', async () => {
  const documentRef = createDocument(true);
  await openWithSheets(documentRef);

  const input = documentRef.dialogElements.input;
  assert.equal(documentRef.activeElement, input);
  assert.deepEqual(JSON.parse(JSON.stringify(input.focusOptions)), { preventScroll: true });
});

test('should show the activating status only once activation takes a while', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const activatedNames = [];
  const controller = loadController(documentRef, {
    activateSheet: (name) => {
      activatedNames.push(name);
      return activation.promise;
    },
    getSheets: async () => ({ sheets: createSheets(2), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const { input } = documentRef.dialogElements;
  const status = documentRef.dialogElements['.status'];
  const refresh = documentRef.dialogElements['.refresh'];
  const close = documentRef.dialogElements['.close'];
  status.textWrites.length = 0;
  const enter = { key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {} };

  input.dispatch('keydown', enter);

  // Nothing changes synchronously.
  assert.deepEqual(status.textWrites, []);
  assert.equal(refresh.disabled, false);
  assert.equal(close.disabled, false);
  assert.equal(documentRef.timers.size, 1);
  assert.equal([...documentRef.timers.values()][0].delay, 150);

  // A second Enter while activating is still ignored.
  input.dispatch('keydown', enter);
  assert.deepEqual(activatedNames, ['シート1']);

  documentRef.runTimers();
  assert.equal(status.textContent, '移動中…');
  assert.equal(refresh.disabled, true);
  assert.equal(close.disabled, true);

  activation.resolve();
  await flushAsyncWork(documentRef);
  assert.equal(controller.isOpen(), false);
});

test('should close without ever showing the activating status when activation is quick', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    activateSheet: async () => {},
    getSheets: async () => ({ sheets: createSheets(2), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const status = documentRef.dialogElements['.status'];
  status.textWrites.length = 0;

  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {},
  });
  await flushAsyncWork(documentRef);

  assert.equal(controller.isOpen(), false);
  // close() cancelled the delayed render.
  assert.equal(documentRef.timers.size, 0);
  assert.deepEqual(status.textWrites, []);
});

test('should show an activation error immediately and cancel the delayed status', async () => {
  const documentRef = createDocument(true);
  const activation = createDeferred();
  const controller = loadController(documentRef, {
    activateSheet: () => activation.promise,
    getSheets: async () => ({ sheets: createSheets(2), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const status = documentRef.dialogElements['.status'];

  documentRef.dialogElements.input.dispatch('keydown', {
    key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {},
  });
  activation.reject(new Error('移動失敗'));
  await flushAsyncWork(documentRef);

  assert.equal(status.textContent, '移動失敗');
  assert.equal(documentRef.timers.size, 0);
  assert.equal(documentRef.dialogElements['.refresh'].disabled, false);
  assert.equal(controller.isOpen(), true);
});

test('should leave the result rows untouched when an automatic refresh brings the same list', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(30), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const input = documentRef.dialogElements.input;
  input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  const rowsBefore = [...documentRef.dialogElements['.results'].children];
  documentRef.scrollIntoViewCalls.length = 0;

  await controller.refresh({ preserveInput: true });
  await flushAsyncWork(documentRef);

  const rowsAfter = documentRef.dialogElements['.results'].children;
  assert.equal(rowsAfter.length, rowsBefore.length);
  for (const [index, row] of rowsBefore.entries()) assert.equal(rowsAfter[index], row);
  assert.equal(selectedName(documentRef), 'シート2');
  // No snap-back to the selection.
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
});

test('should not scroll when the complete list keeps the untouched selection', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({
    sheets: createSheets(20),
    currentName: 'シート15',
  });
  const controller = loadController(documentRef, adapter);
  controller.open();
  const selected = findResultByName(documentRef, 'シート15');
  assertScrollCalls(documentRef, [selected]);
  documentRef.scrollIntoViewCalls.length = 0;

  complete.resolve({ sheets: [...createSheets(20), { name: '非表示' }], currentName: 'シート15' });
  await flushAsyncWork(documentRef);

  assert.equal(selectedName(documentRef), 'シート15');
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
});

test('should center a new untouched selection that only the complete list allows', async () => {
  const documentRef = createDocument(true);
  const { adapter, complete } = createTwoPhaseAdapter({
    sheets: [{ name: '現在' }, { name: 'その他' }],
    currentName: '現在',
  });
  const controller = loadController(documentRef, adapter);
  controller.observeCurrentSheet('前回');
  controller.observeCurrentSheet('現在');
  controller.open();
  documentRef.scrollIntoViewCalls.length = 0;

  complete.resolve({
    sheets: [{ name: '現在' }, { name: 'その他' }, { name: '前回' }],
    currentName: '現在',
  });
  await flushAsyncWork(documentRef);

  assertScrollCalls(documentRef, [findResultByName(documentRef, '前回')]);
});

test('should move the selection between existing rows without rebuilding them', async () => {
  const documentRef = createDocument(true);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const rows = [...documentRef.dialogElements['.results'].children];

  documentRef.dialogElements.input.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });

  assert.deepEqual([...documentRef.dialogElements['.results'].children], rows);
  assert.equal(rows[0].classes.has('is-selected'), false);
  assert.equal(rows[0].attributes.get('aria-selected'), 'false');
  assert.equal(rows[1].classes.has('is-selected'), true);
  assert.equal(rows[1].attributes.get('aria-selected'), 'true');
});

const findBackdrop = (documentRef) =>
  documentRef.shadowRoot.children.find((child) => child.tagName === 'div');

test('should keep the backdrop hidden until the fallback stylesheet settles', async () => {
  const documentRef = createDocument(false);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(30), currentName: 'シート21' }),
  });

  controller.open();
  await flushAsyncWork(documentRef);
  const backdrop = findBackdrop(documentRef);
  assert.equal(documentRef.stylesheets.length, 1);
  assert.equal(backdrop.hidden, true);
  assert.equal(documentRef.scrollIntoViewCalls.length, 0);
  documentRef.activeElement = null; // A hidden input cannot really take focus.

  documentRef.loadStylesheet();

  assert.equal(backdrop.hidden, false);
  assertScrollCalls(documentRef, [findResultByName(documentRef, 'シート21')]);
  assert.equal(documentRef.activeElement, documentRef.dialogElements.input);
});

test('should reveal the backdrop on reopening when the fallback stylesheet settled while closed', async () => {
  const documentRef = createDocument(false);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });

  controller.open();
  controller.close();
  documentRef.loadStylesheet();
  controller.open();
  await flushAsyncWork(documentRef);

  assert.equal(findBackdrop(documentRef).hidden, false);
  assertScrollCalls(documentRef, [findResultByName(documentRef, 'シート1')]);
});

test('should reveal the overlay unstyled if the fallback stylesheet never settles', async () => {
  const documentRef = createDocument(false);
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  });
  controller.open();
  await flushAsyncWork(documentRef);
  const backdrop = findBackdrop(documentRef);
  assert.equal(backdrop.hidden, true);
  assert.deepEqual([...documentRef.timers.values()].map((timer) => timer.delay), [1000]);

  documentRef.runTimers();

  assert.equal(backdrop.hidden, false);
  assert.equal(controller.isOpen(), true);
});

function createStylesheetContext() {
  const fetches = [];
  class FakeCSSStyleSheet {
    replaceSync(text) { this.cssText = text; }
  }
  return {
    fetches,
    context: {
      chrome: { runtime: { getURL: (path) => `chrome-extension://test/${path}` } },
      CSSStyleSheet: FakeCSSStyleSheet,
      fetch: (url) => {
        const response = createDeferred();
        fetches.push({ url, response });
        return response.promise;
      },
    },
  };
}

const cssResponse = { ok: true, text: async () => '.backdrop { display: grid; }' };

test('should adopt the preloaded stylesheet synchronously on the first open', async () => {
  const documentRef = createDocument(false);
  const { context, fetches } = createStylesheetContext();
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(30), currentName: 'シート21' }),
  }, context);

  // Fetched when the controller is created, long before the first open.
  assert.deepEqual(fetches.map((request) => request.url), ['chrome-extension://test/src/overlay.css']);
  fetches[0].response.resolve(cssResponse);
  await flushAsyncWork(documentRef);

  controller.open();
  await flushAsyncWork(documentRef);

  const { shadowRoot } = documentRef;
  assert.equal(shadowRoot.adoptedStyleSheets.length, 1);
  assert.equal(shadowRoot.adoptedStyleSheets[0].cssText, '.backdrop { display: grid; }');
  assert.equal(documentRef.stylesheets.length, 0);
  assert.equal(findBackdrop(documentRef).hidden, false);
  assert.equal(documentRef.timers.size, 0);
  assertScrollCalls(documentRef, [findResultByName(documentRef, 'シート21')]);
});

test('should fall back to the link while the preload is unfinished, then adopt it on reopening', async () => {
  const documentRef = createDocument(false);
  const { context, fetches } = createStylesheetContext();
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  }, context);

  controller.open();
  await flushAsyncWork(documentRef);
  const backdrop = findBackdrop(documentRef);
  assert.equal(documentRef.stylesheets.length, 1);
  assert.equal(backdrop.hidden, true);
  controller.close();

  fetches[0].response.resolve(cssResponse);
  await flushAsyncWork(documentRef);
  controller.open();
  await flushAsyncWork(documentRef);

  const selected = findResultByName(documentRef, 'シート1');
  assert.equal(documentRef.shadowRoot.adoptedStyleSheets.length, 1);
  assert.equal(backdrop.hidden, false);
  assertScrollCalls(documentRef, [selected]);
  // A late load event from the link no longer re-renders.
  documentRef.loadStylesheet();
  assertScrollCalls(documentRef, [selected]);
});

test('should fall back to the link when the preload fails', async () => {
  const documentRef = createDocument(true);
  const { context, fetches } = createStylesheetContext();
  const controller = loadController(documentRef, {
    getSheets: async () => ({ sheets: createSheets(3), currentName: 'シート1' }),
  }, context);
  fetches[0].response.resolve({ ok: false, status: 404, text: async () => '' });
  await flushAsyncWork(documentRef);

  controller.open();
  await flushAsyncWork(documentRef);

  assert.equal(documentRef.shadowRoot.adoptedStyleSheets.length, 0);
  assert.equal(documentRef.stylesheets.length, 1);
  assert.equal(findBackdrop(documentRef).hidden, false);
});
