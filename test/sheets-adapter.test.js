import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadAdapter({ requestAnimationFrame, cancelAnimationFrame } = {}) {
  const source = fs.readFileSync(new URL('../src/sheets-adapter.js', import.meta.url), 'utf8');
  const context = {
    setTimeout,
    clearTimeout,
    requestAnimationFrame,
    cancelAnimationFrame,
    KeyboardEvent: class {
      constructor(type, init) { Object.assign(this, init, { type }); }
    },
    MouseEvent: class {
      constructor(type) { this.type = type; }
    },
  };
  context.globalThis = context;
  vm.runInNewContext(source, context);
  return context.SheetFinder.createSheetsAdapter;
}

function createElement({ ariaLabel, textContent }) {
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
  };
  return {
    ownerDocument: documentRef,
    textContent,
    offsetParent: {},
    getClientRects: () => [{}],
    getAttribute: (name) => name === 'aria-label' ? ariaLabel : null,
    click() {},
  };
}

test('uses the visible sheet name instead of a numbered aria label', async () => {
  const tab = createElement({ ariaLabel: '4信用リスク', textContent: '信用リスク' });
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    querySelectorAll: (selector) => selector.startsWith('.docs-sheet-tab') ? [tab] : [],
    querySelector: () => null,
  };

  const adapter = loadAdapter()(documentRef);
  const { sheets } = await adapter.getSheets();

  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].name, '信用リスク');
});

test('reads the current sheet without opening the all-sheets menu', () => {
  let menuClicks = 0;
  const selectedTab = createElement({ ariaLabel: '2経費', textContent: '経費' });
  const menuControl = {
    ...createElement({ ariaLabel: 'All sheets', textContent: '' }),
    click: () => { menuClicks += 1; },
  };
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    querySelector: (selector) => {
      if (selector.includes('aria-selected="true"')) return selectedTab;
      if (selector.includes('All sheets')) return menuControl;
      return null;
    },
    querySelectorAll: () => [],
  };

  const adapter = loadAdapter()(documentRef);

  assert.equal(adapter.getCurrentSheetName(), '経費');
  assert.equal(menuClicks, 0);
});

test('reads the current sheet from the active class used by Google Sheets', () => {
  const innerName = { textContent: 'シート1' };
  const activeTab = {
    ...createElement({ ariaLabel: 'シート1', textContent: '0シート1' }),
    className: 'goog-inline-block docs-sheet-tab docs-material docs-sheet-active-tab',
    querySelector: (selector) =>
      selector === '.docs-sheet-tab-name, .docs-sheet-tab-text, [data-sheet-name]' ? innerName : null,
    getAttribute: (name) => {
      if (name === 'role') return 'button';
      if (name === 'aria-label') return 'シート1';
      return null;
    },
  };
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    querySelector: (selector) => selector.includes('.docs-sheet-active-tab') ? activeTab : null,
    querySelectorAll: () => [],
  };

  const adapter = loadAdapter()(documentRef);

  assert.equal(activeTab.getAttribute('role'), 'button');
  assert.equal(activeTab.getAttribute('aria-selected'), null);
  assert.equal(adapter.getCurrentSheetName(), 'シート1');
});

test('keeps recognizing the legacy selected-tab class', () => {
  const selectedTab = createElement({ ariaLabel: '旧形式', textContent: '旧形式' });
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    querySelector: (selector) => selector.includes('.docs-sheet-tab-selected') ? selectedTab : null,
    querySelectorAll: () => [],
  };

  const adapter = loadAdapter()(documentRef);

  assert.equal(adapter.getCurrentSheetName(), '旧形式');
});

test('activates a sheet after listing sheets through the all-sheets menu', async () => {
  let menuOpen = false;
  let activated = false;
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    dispatchEvent: () => true,
    querySelector: (selector) => selector.includes('All sheets') ? control : null,
    querySelectorAll: (selector) => {
      if (selector === '.docs-sheet-tab' || selector.startsWith('[role="tab"]')) return [];
      if (selector.includes('menuitem') && menuOpen) return [menuItem];
      return [];
    },
  };
  const control = {
    ownerDocument: documentRef,
    offsetParent: {},
    getClientRects: () => [{}],
    getAttribute: () => null,
    click: () => { menuOpen = !menuOpen; },
  };
  const menuItem = {
    ownerDocument: documentRef,
    textContent: '信用リスク',
    offsetParent: {},
    getClientRects: () => [{}],
    getAttribute: () => null,
    dispatchEvent: (event) => {
      if (event.type === 'mousedown') activated = true;
      return true;
    },
    click: () => {},
  };

  const adapter = loadAdapter()(documentRef);
  await adapter.getSheets();
  await adapter.activateSheet('信用リスク');

  assert.equal(activated, true);
});

test('reports a stable code when no sheets can be found', async () => {
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const adapter = loadAdapter()(documentRef);

  await assert.rejects(
    adapter.getSheets(),
    (error) => error.code === 'SHEETS_NOT_FOUND' && /シート一覧/.test(error.message),
  );
});

test('reports a stable code when the requested sheet cannot be found', async () => {
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const adapter = loadAdapter()(documentRef);

  await assert.rejects(
    adapter.activateSheet('missing'),
    (error) => error.code === 'SHEET_NOT_FOUND' && /missing/.test(error.message),
  );
});

const fastFrames = { requestAnimationFrame: (callback) => setTimeout(callback, 0) };

/**
 * A Google Sheets document stand-in with a tab strip and an "All sheets" menu.
 * `menuDelayPolls` hides the menu items for that many reads after opening;
 * `Infinity` means the menu never renders.
 */
function createSheetsDocument({
  tabs,
  menu,
  current = null,
  menuDelayPolls = 0,
  escapeCloses = false,
  closeDelayMs = 0,
  lateContainerAfterPolls = Infinity,
  failMenuRead = false,
  menuStages = null,
  menuBarOpen = false,
}) {
  const stats = { controlClicks: 0, menuQueries: 0, tabQueries: 0, visibilityChecks: 0 };
  const page = {
    tabs: [...tabs],
    menu: [...menu],
    menuOpen: false,
    readsSinceOpen: 0,
    log: [],
    // Inline opacity of every menu container, captured whenever the open menu
    // is read, an item is activated, or the menu closes.
    opacityLog: [],
  };
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    dispatchEvent: (event) => {
      if (escapeCloses && event.key === 'Escape') closeMenu();
      return true;
    },
  };
  const container = (name, isShown, inline) => ({
    name,
    ownerDocument: documentRef,
    style: createStyle(inline),
    get offsetParent() { return isShown() ? {} : null; },
    getClientRects: () => (isShown() ? [{}] : []),
  });
  // The "All sheets" menu, and a menu-bar menu that Sheets keeps hidden in the
  // document with an inline opacity of its own.
  const sheetsMenu = container('sheets', () => page.menuOpen);
  const menuBarMenu = container('menubar', () => menuBarOpen, { opacity: '0.5' });
  // A container that Sheets adds only after the menu has been open for a while.
  const lateMenu = container('late', () => page.menuOpen);
  page.containers = [sheetsMenu, menuBarMenu];
  const captureOpacity = (event) => {
    page.opacityLog.push({
      event,
      opacity: Object.fromEntries(page.containers.map((item) => [item.name, item.style.opacity])),
    });
  };
  function closeMenu() {
    if (!page.menuOpen) return;
    const close = () => {
      if (!page.menuOpen) return;
      captureOpacity('close');
      page.menuOpen = false;
    };
    if (closeDelayMs) setTimeout(close, closeDelayMs);
    else close();
  }
  const createNode = (text, onActivate) => ({
    ownerDocument: documentRef,
    textContent: text,
    get offsetParent() { return page.menuOpen || !onActivate ? {} : null; },
    getClientRects: () => {
      stats.visibilityChecks += 1;
      return page.menuOpen || !onActivate ? [{}] : [];
    },
    getAttribute: () => null,
    click() {},
    dispatchEvent: (event) => {
      if (event.type === 'mousedown') onActivate?.(text);
      return true;
    },
  });
  const tabNodes = new Map();
  const tabNode = (name) => {
    if (!tabNodes.has(name)) tabNodes.set(name, createNode(name));
    return tabNodes.get(name);
  };
  const menuNodes = new Map();
  const menuNode = (name) => {
    if (!menuNodes.has(name)) {
      menuNodes.set(name, createNode(name, (activated) => {
        captureOpacity(`activate:${activated}`);
        page.activated = activated;
        page.log.push(`activate:${activated}`);
        closeMenu();
      }));
    }
    return menuNodes.get(name);
  };
  const control = {
    ...createNode(''),
    click: () => {
      stats.controlClicks += 1;
      page.readsSinceOpen = 0;
      if (page.menuOpen) {
        page.log.push('close');
        closeMenu();
      } else {
        page.menuOpen = true;
        page.log.push('open');
      }
    },
  };
  documentRef.querySelector = (selector) => {
    if (selector.includes('All sheets')) return control;
    if (selector.includes('aria-selected') && current) return tabNode(current);
    return null;
  };
  documentRef.querySelectorAll = (selector) => {
    if (selector.includes('docs-sheet-tab')) {
      stats.tabQueries += 1;
      return page.tabs.map(tabNode);
    }
    if (selector.includes('menuitem')) {
      stats.menuQueries += 1;
      if (!page.menuOpen) return [];
      page.readsSinceOpen += 1;
      captureOpacity('read');
      if (failMenuRead) throw new Error('menu read failed');
      if (page.readsSinceOpen >= lateContainerAfterPolls && !page.containers.includes(lateMenu)) {
        page.containers.push(lateMenu);
      }
      if (menuStages) {
        // The menu rendered in stages: read N sees stage N, the last stage stays.
        return menuStages[Math.min(page.readsSinceOpen, menuStages.length) - 1].map(menuNode);
      }
      return page.readsSinceOpen > menuDelayPolls ? page.menu.map(menuNode) : [];
    }
    if (selector === '[role="menu"], .goog-menu') return [...page.containers];
    return [];
  };
  return { documentRef, page, stats };
}

/** A minimal inline CSSStyleDeclaration. */
function createStyle(inline = {}) {
  const properties = new Map(Object.entries(inline).map(([name, value]) => [name, { value, priority: '' }]));
  return {
    getPropertyValue: (name) => properties.get(name)?.value ?? '',
    getPropertyPriority: (name) => properties.get(name)?.priority ?? '',
    setProperty: (name, value, priority = '') => { properties.set(name, { value: String(value), priority }); },
    removeProperty: (name) => { properties.delete(name); },
    has: (name) => properties.has(name),
    get opacity() { return properties.get('opacity')?.value ?? ''; },
  };
}

// Array.from returns an array of this realm, which deepEqual can compare.
const names = (response) => Array.from(response.sheets, (sheet) => sheet.name);

test('reports visible tabs before reading the all-sheets menu, then merges menu-only sheets', async () => {
  const { documentRef, stats } = createSheetsDocument({
    tabs: ['A', 'B'],
    menu: ['A', 'B', '非表示'],
    current: 'B',
  });
  const adapter = loadAdapter(fastFrames)(documentRef);
  const partials = [];

  const full = await adapter.getSheets({
    onPartial: (partial) => {
      partials.push({ ...partial, controlClicksSoFar: stats.controlClicks });
    },
  });

  assert.equal(partials.length, 1);
  assert.deepEqual(names(partials[0]), ['A', 'B']);
  assert.equal(partials[0].currentName, 'B');
  assert.equal(partials[0].controlClicksSoFar, 0);
  assert.deepEqual(names(full), ['A', 'B', '非表示']);
  assert.equal(full.currentName, 'B');
});

test('reuses the menu contents while the tab strip is unchanged', async () => {
  const { documentRef, page, stats } = createSheetsDocument({
    tabs: ['A', 'B'],
    menu: ['A', 'B', '非表示'],
  });
  const adapter = loadAdapter(fastFrames)(documentRef);
  await adapter.getSheets();
  const clicksAfterFirstRead = stats.controlClicks;
  const menuQueriesAfterFirstRead = stats.menuQueries;
  let partialCalls = 0;

  const cached = await adapter.getSheets({ onPartial: () => { partialCalls += 1; } });

  assert.deepEqual(names(cached), ['A', 'B', '非表示']);
  assert.equal(stats.controlClicks, clicksAfterFirstRead);
  assert.equal(stats.menuQueries, menuQueriesAfterFirstRead);
  assert.equal(partialCalls, 0);

  // Renaming a tab changes the tab strip and invalidates the cache.
  page.tabs = ['A2', 'B'];
  page.menu = ['A2', 'B', '非表示'];
  const renamed = await adapter.getSheets();
  assert.ok(stats.controlClicks > clicksAfterFirstRead);
  assert.deepEqual(names(renamed), ['A2', 'B', '非表示']);
});

test('invalidates the menu cache when a sheet is hidden, shown, added, or reordered', async () => {
  const { documentRef, page, stats } = createSheetsDocument({
    tabs: ['A', 'B'],
    menu: ['A', 'B', 'C'],
  });
  const adapter = loadAdapter(fastFrames)(documentRef);
  await adapter.getSheets();

  for (const [tabs, menu] of [
    [['A'], ['A', 'B', 'C']],
    [['A', 'B', 'C'], ['A', 'B', 'C']],
    [['A', 'B', 'C', 'D'], ['A', 'B', 'C', 'D']],
    [['B', 'A', 'C', 'D'], ['B', 'A', 'C', 'D']],
  ]) {
    const clicksBefore = stats.controlClicks;
    page.tabs = tabs;
    page.menu = menu;
    const response = await adapter.getSheets();
    assert.ok(stats.controlClicks > clicksBefore, `menu was not reread for tabs ${tabs}`);
    assert.deepEqual(names(response), [...tabs, ...menu.filter((name) => !tabs.includes(name))]);
  }
});

test('force bypasses the menu cache', async () => {
  const { documentRef, page, stats } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
  });
  const adapter = loadAdapter(fastFrames)(documentRef);
  await adapter.getSheets();
  page.menu = ['A', '非表示', '別の非表示'];
  const clicksBefore = stats.controlClicks;

  const response = await adapter.getSheets({ force: true });

  assert.ok(stats.controlClicks > clicksBefore);
  assert.deepEqual(names(response), ['A', '非表示', '別の非表示']);
});

test('reads a synchronously rendered menu without a fixed delay and closes it without rescanning', async () => {
  const { documentRef, page, stats } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
  });
  const adapter = loadAdapter(fastFrames)(documentRef);
  const startedAt = performance.now();

  const response = await adapter.getSheets();

  assert.ok(performance.now() - startedAt < 100, 'menu read waited for a fixed delay');
  assert.deepEqual(names(response), ['A', '非表示']);
  // The read right after opening covers the visible tab, so it is accepted
  // without a confirming read. The close check uses one item's visibility
  // instead of reading the menu again.
  assert.equal(stats.menuQueries, 1);
  // Escape is ignored by this stand-in, so the control toggles the menu closed.
  assert.equal(stats.controlClicks, 2);
  assert.equal(page.menuOpen, false);
});

test('does not toggle the menu again when Escape already closed it', async () => {
  const { documentRef, page, stats } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    escapeCloses: true,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  await adapter.getSheets();

  assert.equal(stats.controlClicks, 1);
  assert.equal(page.menuOpen, false);
});

test('polls until a slowly rendered menu appears', async () => {
  const { documentRef, stats } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    menuDelayPolls: 2,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  const response = await adapter.getSheets();

  assert.deepEqual(names(response), ['A', '非表示']);
  assert.equal(stats.menuQueries, 4);
});

test('gives up on a menu that never renders after the old fixed delay and retries next time', async () => {
  const { documentRef, stats } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    menuDelayPolls: Infinity,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);
  const startedAt = performance.now();

  const response = await adapter.getSheets();
  const elapsed = performance.now() - startedAt;

  assert.deepEqual(names(response), ['A']);
  assert.ok(elapsed >= 100, `gave up after only ${elapsed}ms`);
  assert.ok(elapsed < 400, `waited ${elapsed}ms for the menu`);
  const clicksAfterFirstRead = stats.controlClicks;
  await adapter.getSheets();
  assert.ok(stats.controlClicks > clicksAfterFirstRead, 'an empty menu read was cached');
});

test('scans the tab strip once per request and checks each element once', async () => {
  const { documentRef, stats } = createSheetsDocument({ tabs: ['A', 'B'], menu: ['A', 'B'] });
  const adapter = loadAdapter(fastFrames)(documentRef);
  await adapter.getSheets();
  stats.tabQueries = 0;
  stats.visibilityChecks = 0;

  await adapter.getSheets();

  assert.equal(stats.tabQueries, 1);
  // Two tabs; the cached response needs no menu reads.
  assert.equal(stats.visibilityChecks, 2);
});

test('de-duplicates elements before checking their visibility', async () => {
  let visibilityChecks = 0;
  const tab = {
    ...createElement({ ariaLabel: 'A', textContent: 'A' }),
    getClientRects: () => { visibilityChecks += 1; return [{}]; },
    matches: (selector) => selector === '.docs-sheet-tab' || selector === '[role="tab"][aria-label]',
  };
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    querySelectorAll: (selector) => selector.includes('docs-sheet-tab') ? [tab, tab] : [],
    querySelector: () => null,
  };

  const response = await loadAdapter()(documentRef).getSheets();

  assert.deepEqual(names(response), ['A']);
  assert.equal(visibilityChecks, 1);
});

test('keeps the selector priority order when combining selector passes', async () => {
  const byRole = { ...createElement({ textContent: 'Role tab' }), matches: (selector) => selector.startsWith('[role') };
  const byClass = { ...createElement({ textContent: 'Class tab' }), matches: (selector) => selector === '.docs-sheet-tab' };
  const selectors = [];
  const documentRef = {
    defaultView: { getComputedStyle: () => ({}) },
    // Document order puts the role-only tab first.
    querySelectorAll: (selector) => {
      selectors.push(selector);
      return selector.includes('docs-sheet-tab') ? [byRole, byClass] : [];
    },
    querySelector: () => null,
  };

  const response = await loadAdapter()(documentRef).getSheets();

  assert.deepEqual(names(response), ['Class tab', 'Role tab']);
  assert.equal(selectors.filter((selector) => selector.includes('docs-sheet-tab')).length, 1);
});

test('skips hidden menu containers without checking each of their items', async () => {
  const documentRef = { defaultView: { getComputedStyle: () => ({}) }, dispatchEvent: () => true };
  let itemChecks = 0;
  const hiddenMenu = { ownerDocument: documentRef, offsetParent: null, getClientRects: () => [] };
  const shownMenu = { ownerDocument: documentRef, offsetParent: {}, getClientRects: () => [{}] };
  const item = (text, container) => ({
    ...createElement({ textContent: text }),
    closest: () => container,
    getClientRects: () => { itemChecks += 1; return [{}]; },
  });
  const menuBarItems = Array.from({ length: 50 }, (_, index) => item(`メニュー${index}`, hiddenMenu));
  const sheetItems = [item('A', shownMenu), item('非表示', shownMenu)];
  const control = createElement({ textContent: '' });
  documentRef.querySelector = (selector) => selector.includes('All sheets') ? control : null;
  documentRef.querySelectorAll = (selector) => selector.includes('menuitem') ? [...menuBarItems, ...sheetItems] : [];

  const response = await loadAdapter(fastFrames)(documentRef).getSheets();

  assert.deepEqual(names(response), ['A', '非表示']);
  // Two reads of the two items in the shown menu, plus the close probe.
  assert.equal(itemChecks, 5);
});

test('activating a sheet waits for a menu read in progress', async () => {
  const { documentRef, page } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    menuDelayPolls: 1,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  const listing = adapter.getSheets();
  const activation = adapter.activateSheet('非表示');
  const [response] = await Promise.all([listing, activation]);

  assert.deepEqual(names(response), ['A', '非表示']);
  // The listing opens and closes the menu before the activation opens it.
  assert.deepEqual(page.log, ['open', 'close', 'open', 'activate:非表示']);
  assert.equal(page.menuOpen, false);
});

/**
 * @param {ReturnType<typeof createSheetsDocument>['page']} page
 */
function assertMenusRestored(page) {
  const [sheetsMenu, menuBarMenu, lateMenu] = page.containers;
  assert.equal(sheetsMenu.style.has('opacity'), false, 'the menu kept an inline opacity');
  assert.equal(menuBarMenu.style.opacity, '0.5');
  assert.equal(menuBarMenu.style.getPropertyPriority('opacity'), '');
  if (lateMenu) assert.equal(lateMenu.style.has('opacity'), false, 'a late menu kept an inline opacity');
}

const allHidden = (entry) => Object.values(entry.opacity).every((opacity) => opacity === '0');

test('hides every menu container while reading the all-sheets menu and restores them afterwards', async () => {
  const { documentRef, page } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    menuDelayPolls: 2,
    lateContainerAfterPolls: 2,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  const response = await adapter.getSheets({ force: true });

  assert.deepEqual(names(response), ['A', '非表示']);
  const reads = page.opacityLog.filter((entry) => entry.event === 'read');
  assert.ok(reads.length >= 3);
  // Containers present when the menu opened are hidden before the first read.
  for (const entry of reads) {
    assert.equal(entry.opacity.sheets, '0');
    assert.equal(entry.opacity.menubar, '0');
  }
  // The late container is hidden by the poll that follows its appearance.
  const lateReads = reads.filter((entry) => 'late' in entry.opacity);
  assert.ok(lateReads.length > 0);
  assert.ok(lateReads.every((entry) => entry.opacity.late === '0'));
  assert.ok(page.opacityLog.filter((entry) => entry.event === 'close').every(allHidden));
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('restores menu opacity when the menu never renders', async () => {
  const { documentRef, page } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    menuDelayPolls: Infinity,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  const response = await adapter.getSheets();

  assert.deepEqual(names(response), ['A']);
  assert.ok(page.opacityLog.filter((entry) => entry.event === 'read').every(allHidden));
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('restores menu opacity when reading the menu fails', async () => {
  const { documentRef, page } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    failMenuRead: true,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  await assert.rejects(adapter.getSheets(), /menu read failed/);

  assert.ok(page.opacityLog.length > 0);
  assert.ok(page.opacityLog.every(allHidden));
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('keeps a slowly closing menu hidden until it has closed', async () => {
  const { documentRef, page } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    closeDelayMs: 30,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  await adapter.getSheets();

  const closes = page.opacityLog.filter((entry) => entry.event === 'close');
  assert.equal(closes.length, 1);
  assert.ok(allHidden(closes[0]), 'the menu was shown again before it closed');
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('hides the menu while activating a menu-only sheet and restores it afterwards', async () => {
  const { documentRef, page } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    menuDelayPolls: 1,
    closeDelayMs: 20,
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  await adapter.activateSheet('非表示');

  assert.equal(page.activated, '非表示');
  const activation = page.opacityLog.find((entry) => entry.event === 'activate:非表示');
  assert.ok(activation && allHidden(activation));
  assert.ok(page.opacityLog.every(allHidden));
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('restores menu opacity when the activated sheet is missing from the menu', async () => {
  const { documentRef, page } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  await assert.rejects(adapter.activateSheet('missing'), (error) => error.code === 'SHEET_NOT_FOUND');

  assert.ok(page.opacityLog.length > 0);
  assert.ok(page.opacityLog.every(allHidden));
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('does not touch menu opacity on a cache hit', async () => {
  const { documentRef, page } = createSheetsDocument({ tabs: ['A'], menu: ['A', '非表示'] });
  const adapter = loadAdapter(fastFrames)(documentRef);
  await adapter.getSheets();
  const [sheetsMenu] = page.containers;
  sheetsMenu.style.setProperty('opacity', '0.8');

  await adapter.getSheets();

  assert.equal(sheetsMenu.style.opacity, '0.8');
});

/** Animation frames that are logged in the page log, so tests can see whether one ran. */
const loggedFrames = (page) => ({
  requestAnimationFrame: (callback) => {
    page.log.push('frame');
    setTimeout(callback, 0);
  },
});

test('cancels the animation frame when the fallback timer resolves the frame wait', async () => {
  const { documentRef } = createSheetsDocument({
    tabs: ['A', 'B'],
    menu: ['A', '非表示', 'B'],
  });
  const requested = [];
  const cancelled = [];
  // Frames that never arrive, as in a background tab.
  const adapter = loadAdapter({
    requestAnimationFrame: () => {
      requested.push(requested.length + 1);
      return requested.length;
    },
    cancelAnimationFrame: (id) => cancelled.push(id),
  })(documentRef);

  const response = await adapter.getSheets({ onPartial: () => {} });

  assert.deepEqual(names(response), ['A', 'B', '非表示']);
  assert.ok(requested.length > 0);
  assert.deepEqual(cancelled, requested);
});

test('reads and closes a synchronously rendered menu in the same task as the click', async () => {
  const { documentRef, page, stats } = createSheetsDocument({
    tabs: ['A', 'B'],
    menu: ['A', '非表示', 'B'],
  });
  const adapter = loadAdapter(loggedFrames(page))(documentRef);

  const response = await adapter.getSheets({ onPartial: () => {} });

  assert.deepEqual(names(response), ['A', 'B', '非表示']);
  // Frames run before the click (the partial list is painted first), but none
  // between opening and closing the menu, nor while restoring it.
  assert.ok(page.log.indexOf('frame') < page.log.indexOf('open'));
  assert.deepEqual(page.log.slice(page.log.indexOf('open')), ['open', 'close']);
  assert.equal(stats.menuQueries, 1);
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('activates a menu-only sheet in the same task as opening the menu', async () => {
  const { documentRef, page, stats } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
  });
  const adapter = loadAdapter(loggedFrames(page))(documentRef);

  await adapter.activateSheet('非表示');

  assert.equal(page.activated, '非表示');
  assert.deepEqual(page.log, ['open', 'activate:非表示']);
  assert.equal(stats.menuQueries, 1);
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('keeps polling when the first read has fewer items than the visible tabs', async () => {
  const { documentRef, page, stats } = createSheetsDocument({
    tabs: ['A', 'B', 'C'],
    menu: [],
    menuStages: [['A'], ['A', 'B', 'C', '非表示']],
  });
  const adapter = loadAdapter(loggedFrames(page))(documentRef);

  const response = await adapter.getSheets();

  assert.deepEqual(names(response), ['A', 'B', 'C', '非表示']);
  // The synchronous read, one read seeing a new count, one confirming it.
  assert.equal(stats.menuQueries, 3);
  assert.ok(page.log.includes('frame'));
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});

test('keeps polling when the first read misses a visible tab despite matching the tab count', async () => {
  const { documentRef, stats } = createSheetsDocument({
    tabs: ['A', 'B'],
    menu: [],
    menuStages: [['A', '非表示'], ['A', '非表示', 'B']],
  });
  const adapter = loadAdapter(fastFrames)(documentRef);

  const response = await adapter.getSheets();

  assert.deepEqual(names(response), ['A', 'B', '非表示']);
  assert.equal(stats.menuQueries, 3);
});

test('restores without waiting for a menu that was already open before the click', async () => {
  const { documentRef, page } = createSheetsDocument({
    tabs: ['A'],
    menu: ['A', '非表示'],
    escapeCloses: true,
    menuBarOpen: true,
  });
  const adapter = loadAdapter(loggedFrames(page))(documentRef);
  const startedAt = performance.now();

  const response = await adapter.getSheets();

  assert.ok(performance.now() - startedAt < 60, 'restore waited for the menu that was already open');
  assert.deepEqual(names(response), ['A', '非表示']);
  assert.deepEqual(page.log, ['open']);
  assert.equal(page.menuOpen, false);
  assertMenusRestored(page);
});
