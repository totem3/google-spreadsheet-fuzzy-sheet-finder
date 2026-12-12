(function registerSheetsAdapter(global) {
  const TAB_SELECTORS = [
    '.docs-sheet-tab',
    '[role="tab"][aria-label]',
    '[role="tab"][data-tooltip]',
  ];
  const ALL_SHEETS_SELECTORS = [
    '[aria-label*="All sheets" i]',
    '[aria-label*="すべてのシート"]',
    '[data-tooltip*="All sheets" i]',
    '[data-tooltip*="すべてのシート"]',
    '[title*="All sheets" i]',
    '[title*="すべてのシート"]',
  ];
  const MENU_ITEM_SELECTORS = [
    '[role="menu"] [role="menuitem"]',
    '.goog-menuitem',
  ];
  /** Containers whose visibility decides the visibility of their items. */
  const MENU_CONTAINER_SELECTOR = '[role="menu"], .goog-menu';
  const SHEET_NAME_SELECTOR = '.docs-sheet-tab-name, .docs-sheet-tab-text, [data-sheet-name]';
  const SELECTED_TAB_SELECTOR =
    '[role="tab"][aria-selected="true"], .docs-sheet-tab-selected, .docs-sheet-tab.docs-sheet-active-tab';
  /**
   * Upper bound on how long to wait for the "All sheets" menu to render. It
   * equals the fixed delay used before polling was introduced, so the worst
   * case is not slower; usually the items are found within a frame or two.
   */
  const MENU_OPEN_TIMEOUT_MS = 120;
  /** Frame interval used when animation frames are unavailable or paused. */
  const FRAME_FALLBACK_MS = 16;

  /**
   * @typedef {object} SheetName
   * @property {string} name Display name.
   * @property {string} key Normalized name used for de-duplication.
   */

  /** @returns {number} */
  const now = () => global.performance?.now?.() ?? Date.now();

  /**
   * Resolves on the next animation frame, or after `maxDelay` when no frame
   * arrives first (for example in a background tab).
   *
   * @param {number} [maxDelay]
   * @returns {Promise<void>}
   */
  function nextFrame(maxDelay = FRAME_FALLBACK_MS) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, maxDelay));
      if (typeof global.requestAnimationFrame === 'function') {
        global.requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve();
        });
      }
    });
  }

  /**
   * Resolves once the browser had a chance to paint, so that work started
   * afterwards does not hold back the frame showing the partial sheet list.
   *
   * @returns {Promise<void>}
   */
  async function afterNextPaint() {
    await nextFrame(50);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /**
   * @param {unknown} value
   * @returns {string}
   */
  function normalize(value) {
    return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('ja-JP');
  }

  /**
   * @param {unknown} text
   * @returns {string}
   */
  function collapseWhitespace(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
  }

  /**
   * @param {any} element
   * @returns {boolean}
   */
  function isVisible(element) {
    if (!element) return false;
    // Elements without boxes are rejected before the computed-style lookup.
    // The result is the same conjunction as checking the style first.
    if (element.getClientRects().length === 0 && element.offsetParent === null) return false;
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    return style?.display !== 'none' && style?.visibility !== 'hidden';
  }

  /**
   * Reads the sheet name shown by a tab or menu item.
   *
   * @param {any} element
   * @returns {string}
   */
  function getLabel(element) {
    const explicitName = collapseWhitespace(element.querySelector?.(SHEET_NAME_SELECTOR)?.textContent);
    if (explicitName) return explicitName;

    const visibleText = collapseWhitespace(element.textContent);
    if (visibleText) return visibleText;

    return collapseWhitespace(
      element.getAttribute('aria-label') ||
      element.getAttribute('data-tooltip') ||
      element.getAttribute('title') ||
      element.textContent,
    );
  }

  /**
   * Matches all selectors in a single document pass and returns each element
   * once, grouped by the first selector it matches. This is the order that
   * querying every selector in turn and dropping repeats would give, without
   * walking the document once per selector.
   *
   * @param {any} documentRef
   * @param {string[]} selectors
   * @returns {any[]}
   */
  function queryAllSelectors(documentRef, selectors) {
    const elements = [...documentRef.querySelectorAll(selectors.join(', '))];
    if (selectors.length < 2) return elements;

    const groups = selectors.map(() => /** @type {any[]} */ ([]));
    for (const element of elements) {
      const index = typeof element.matches === 'function'
        ? selectors.findIndex((selector) => element.matches(selector))
        : 0;
      groups[Math.max(0, index)].push(element);
    }
    return groups.flat();
  }

  /**
   * @param {any[]} elements
   * @param {string} key Normalized sheet name.
   * @returns {any}
   */
  function findVisibleElementByKey(elements, key) {
    return elements.find((element) => isVisible(element) && normalize(getLabel(element)) === key);
  }

  /**
   * @param {Iterable<any>} elements
   * @param {boolean} [knownVisible] Skip the visibility check for elements
   *   that were already filtered.
   * @returns {SheetName[]}
   */
  function uniqueNames(elements, knownVisible = false) {
    const names = [];
    const seen = new Set();
    // De-duplicate elements before the comparatively expensive checks.
    for (const element of new Set(elements)) {
      if (!knownVisible && !isVisible(element)) continue;
      const name = getLabel(element);
      const key = normalize(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      names.push({ name, key });
    }
    return names;
  }

  /**
   * @param {...SheetName[]} groups
   * @returns {SheetName[]} The first occurrence of each key, in order.
   */
  function mergeNames(...groups) {
    const result = [];
    const seen = new Set();
    for (const item of groups.flat()) {
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      result.push(item);
    }
    return result;
  }

  /**
   * @param {any} documentRef
   * @returns {any} The first visible "All sheets" control, or null.
   */
  function findAllSheetsControl(documentRef) {
    for (const selector of ALL_SHEETS_SELECTORS) {
      const control = documentRef.querySelector(selector);
      if (isVisible(control)) return control;
    }
    return null;
  }

  /**
   * @param {any} documentRef
   * @returns {any[]} Tab elements without duplicates, visible or not.
   */
  function getTabElements(documentRef) {
    return queryAllSelectors(documentRef, TAB_SELECTORS);
  }

  /**
   * Returns the visible menu items. Google Sheets keeps the hidden menus of
   * its menu bar in the document, so visibility is decided once per menu
   * container before individual items are checked.
   *
   * @param {any} documentRef
   * @returns {any[]}
   */
  function getVisibleMenuItems(documentRef) {
    /** @type {Map<any, boolean>} */
    const containerVisibility = new Map();
    const items = [];
    for (const item of queryAllSelectors(documentRef, MENU_ITEM_SELECTORS)) {
      const container = item.closest?.(MENU_CONTAINER_SELECTOR) || null;
      if (container) {
        let visible = containerVisibility.get(container);
        if (visible === undefined) {
          visible = isVisible(container);
          containerVisibility.set(container, visible);
        }
        if (!visible) continue;
      }
      if (isVisible(item)) items.push(item);
    }
    return items;
  }

  /**
   * Polls, once per frame, until the visible menu items stop changing or the
   * timeout passes. The first check runs synchronously after the menu opened.
   *
   * @param {any} documentRef
   * @param {(items: any[]) => boolean} [isDone] Ends polling early when true.
   * @returns {Promise<any[]>} The last visible menu items read.
   */
  async function waitForMenuItems(documentRef, isDone) {
    const deadline = now() + MENU_OPEN_TIMEOUT_MS;
    let previousCount = -1;
    for (;;) {
      const items = getVisibleMenuItems(documentRef);
      if (items.length && (items.length === previousCount || isDone?.(items))) return items;
      const remaining = deadline - now();
      if (remaining <= 0) return items;
      previousCount = items.length;
      await nextFrame(Math.min(FRAME_FALLBACK_MS, remaining));
    }
  }

  /**
   * @param {any} documentRef
   * @returns {string | null}
   */
  function getCurrentSheetName(documentRef) {
    const selected = documentRef.querySelector(SELECTED_TAB_SELECTOR);
    return selected && isVisible(selected) ? getLabel(selected) : null;
  }

  /**
   * Sheets reacts to mouse events rather than to `click()` alone, so replay
   * the full mousedown/mouseup/click sequence when possible.
   *
   * @param {any} element
   * @param {any} documentRef
   */
  function clickLikeUser(element, documentRef) {
    element.focus?.();
    const MouseEventConstructor = documentRef.defaultView?.MouseEvent || globalThis.MouseEvent;
    if (typeof element.dispatchEvent !== 'function' || typeof MouseEventConstructor !== 'function') {
      element.click();
      return;
    }

    for (const type of ['mousedown', 'mouseup', 'click']) {
      element.dispatchEvent(new MouseEventConstructor(type, {
        bubbles: true,
        cancelable: true,
        view: documentRef.defaultView,
      }));
    }
  }

  /**
   * @param {any} documentRef
   * @param {any} control The control that opened the menu.
   * @param {any} [probeItem] An item of the opened menu. Its visibility tells
   *   whether the menu is still open without reading the whole menu again.
   */
  function closeMenu(documentRef, control, probeItem) {
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    documentRef.defaultView?.dispatchEvent?.(event);
    documentRef.dispatchEvent(event);

    // Sheets may handle Escape on a different event target. If the menu is
    // still open, toggle it closed through the same control used to open it.
    if (control && probeItem && isVisible(probeItem)) control.click();
  }

  /**
   * Lists the sheets in the "All sheets" menu, which also covers sheets whose
   * tabs are hidden or scrolled out of view.
   *
   * @param {any} documentRef
   * @returns {Promise<SheetName[]>}
   */
  async function readAllSheetsMenu(documentRef) {
    const control = findAllSheetsControl(documentRef);
    if (!control) return [];

    control.click();
    /** @type {any[]} */
    let items = [];
    try {
      items = await waitForMenuItems(documentRef);
      return uniqueNames(items, true);
    } finally {
      closeMenu(documentRef, control, items[0]);
    }
  }

  /**
   * @param {string} message
   * @param {string} code
   * @returns {Error & { code: string }}
   */
  function createSheetsError(message, code) {
    return Object.assign(new Error(message), { code });
  }

  /**
   * @param {any} [documentRef]
   */
  function createSheetsAdapter(documentRef = document) {
    /**
     * The last successful "All sheets" read, keyed by the visible tabs at that
     * time. Adding, removing, renaming, reordering, hiding, or showing a sheet
     * changes the tab strip and therefore the key. Keying on the tabs, rather
     * than on DOM mutation notifications, means that mutations caused by
     * opening and closing the menu itself can never invalidate the cache and
     * start another read.
     *
     * @type {{ signature: string, menuNames: SheetName[] } | null}
     */
    let menuCache = null;
    // Serializes everything that opens the "All sheets" menu.
    /** @type {Promise<unknown>} */
    let menuQueue = Promise.resolve();

    /**
     * @template T
     * @param {() => Promise<T>} task
     * @returns {Promise<T>}
     */
    function runMenuTask(task) {
      const run = menuQueue.then(task, task);
      menuQueue = run.catch(() => {});
      return run;
    }

    /**
     * @param {SheetName[]} names
     * @returns {string}
     */
    const signatureOf = (names) => names.map((item) => item.key).join('\u0000');

    /**
     * @param {SheetName[]} sheets
     * @returns {{ sheets: SheetName[], currentName: string | null }}
     */
    function completeResponse(sheets) {
      if (!sheets.length) {
        throw createSheetsError(
          'シート一覧を取得できませんでした。Google Sheetsを再読み込みしてください。',
          'SHEETS_NOT_FOUND',
        );
      }
      return { sheets, currentName: getCurrentSheetName(documentRef) };
    }

    /**
     * Lists every sheet. The visible tabs are read first; the "All sheets"
     * menu is opened only when the tabs changed since its last read, or when
     * `force` is set.
     *
     * @param {object} [options]
     * @param {boolean} [options.force] Ignore the cached menu contents.
     * @param {(partial: { sheets: SheetName[], currentName: string | null }) => void} [options.onPartial]
     *   Receives the visible tabs before the menu is read, so that they can be
     *   shown without waiting for the menu. Not called on a cache hit.
     * @returns {Promise<{ sheets: SheetName[], currentName: string | null }>}
     */
    async function getSheets({ force = false, onPartial } = {}) {
      const visibleNames = uniqueNames(getTabElements(documentRef));
      const signature = signatureOf(visibleNames);
      if (!force && menuCache?.signature === signature) {
        return completeResponse(mergeNames(visibleNames, menuCache.menuNames));
      }

      if (onPartial && visibleNames.length) {
        onPartial({ sheets: visibleNames, currentName: getCurrentSheetName(documentRef) });
        // Let the partial list reach the screen before touching the menu.
        await afterNextPaint();
      }

      const menuNames = await runMenuTask(async () => {
        // A read queued behind another one may find a fresh cache.
        if (!force && menuCache?.signature === signature) return menuCache.menuNames;
        const names = await readAllSheetsMenu(documentRef);
        // An empty read (no control, or the menu did not open in time) is not
        // cached, so that the next request tries again.
        if (names.length) menuCache = { signature, menuNames: names };
        return names;
      });
      return completeResponse(mergeNames(visibleNames, menuNames));
    }

    /**
     * Activates the sheet through its tab, falling back to the "All sheets"
     * menu when the tab is not visible.
     *
     * @param {string} name
     * @returns {Promise<void>}
     */
    function activateSheet(name) {
      // Waits for a menu read in progress, so that clicking a tab cannot close
      // the menu underneath it.
      return runMenuTask(async () => {
        const key = normalize(name);
        const tab = findVisibleElementByKey(getTabElements(documentRef), key);
        if (tab) {
          clickLikeUser(tab, documentRef);
          return;
        }

        const control = findAllSheetsControl(documentRef);
        if (control) {
          control.click();
          /** @type {any[]} */
          let items = [];
          let activated = false;
          try {
            // The polled items are visible already; match on labels only.
            const findItem = (/** @type {any[]} */ candidates) =>
              candidates.find((element) => normalize(getLabel(element)) === key);
            items = await waitForMenuItems(documentRef, (candidates) => Boolean(findItem(candidates)));
            const menuItem = findItem(items);
            if (menuItem) {
              clickLikeUser(menuItem, documentRef);
              activated = true;
              return;
            }
          } finally {
            // Choosing a menu item closes the menu by itself.
            if (!activated) closeMenu(documentRef, control, items[0]);
          }
        }

        throw createSheetsError(`シート「${name}」が見つかりませんでした。`, 'SHEET_NOT_FOUND');
      });
    }

    return {
      getSheets,
      activateSheet,
      getCurrentSheetName: () => getCurrentSheetName(documentRef),
    };
  }

  global.SheetFinder ||= {};
  global.SheetFinder.createSheetsAdapter = createSheetsAdapter;
})(globalThis);
