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
  /**
   * Upper bound on how long hidden menus stay hidden after they were told to
   * close, in case Sheets closes them asynchronously. Restoring a menu that is
   * still open would show it for a moment.
   */
  const MENU_CLOSE_TIMEOUT_MS = 120;
  /** Frame interval used when animation frames are unavailable or paused. */
  // Long enough that a normally rendering tab is always woken by the frame
  // (even at 30Hz or under load) rather than by the timer between frames.
  const FRAME_FALLBACK_MS = 50;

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
      /** @type {number | undefined} */
      let frameId;
      // Whichever fires first cancels the other, so no stray callback is left
      // queued for a later frame.
      const timer = setTimeout(() => {
        if (frameId !== undefined && typeof global.cancelAnimationFrame === 'function') {
          global.cancelAnimationFrame(frameId);
        }
        resolve();
      }, Math.max(0, maxDelay));
      if (typeof global.requestAnimationFrame === 'function') {
        frameId = global.requestAnimationFrame(() => {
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
   * @typedef {object} MenuHider
   * @property {() => void} hide Makes every menu container in the document
   *   transparent, including ones added since the last call.
   * @property {() => Promise<void>} restore Waits, up to a bound, until the
   *   containers that opened after `markOpening` are closed, then puts the
   *   inline opacity of every hidden container back.
   * @property {() => void} markOpening Remembers which hidden containers are
   *   already shown, right before the adapter opens a menu.
   * @property {() => any} findOpened A hidden container that is shown now but
   *   was not when `markOpening` ran, or null.
   */

  /**
   * Keeps the menus that the adapter opens from ever being painted.
   *
   * Only `opacity` is changed: unlike `display` and `visibility`, it leaves
   * the boxes and computed styles that `isVisible` relies on untouched, so
   * the menu can still be read and its items clicked. The previous inline
   * value and priority of each container are restored afterwards, so the
   * page's own menus behave as before.
   *
   * @param {any} documentRef
   * @returns {MenuHider}
   */
  function createMenuHider(documentRef) {
    /** @type {Map<any, { value: string, priority: string }>} */
    const hidden = new Map();
    /** @type {Set<any>} */
    const shownBeforeOpening = new Set();

    /**
     * @param {any} container
     * @returns {boolean}
     */
    const isShown = (container) => {
      try {
        return isVisible(container);
      } catch {
        return false;
      }
    };

    function hide() {
      const containers = documentRef.querySelectorAll?.(MENU_CONTAINER_SELECTOR) ?? [];
      for (const container of containers) {
        const style = container?.style;
        if (hidden.has(container) || typeof style?.setProperty !== 'function') continue;
        hidden.set(container, {
          value: style.getPropertyValue('opacity'),
          priority: style.getPropertyPriority('opacity'),
        });
        // `important` also wins over the page's own stylesheet rules.
        style.setProperty('opacity', '0', 'important');
      }
    }

    function restoreNow() {
      for (const [container, { value, priority }] of hidden) {
        try {
          if (value) container.style.setProperty('opacity', value, priority);
          else container.style.removeProperty('opacity');
        } catch {
          // A container that cannot be restored must not keep the others hidden.
        }
      }
      hidden.clear();
    }

    async function restore() {
      try {
        const deadline = now() + MENU_CLOSE_TIMEOUT_MS;
        for (;;) {
          // Only menus opened by the adapter are waited for. A menu that was
          // already open before the click is not ours to close, and waiting
          // for it would only hold the restore back for the full timeout.
          // When nothing is waited for, this runs synchronously up to
          // `restoreNow`, in the same task as the close.
          const stillOpen = findOpened() !== null;
          const remaining = deadline - now();
          if (!stillOpen || remaining <= 0) break;
          // Also covers a container that the closing menu added late.
          hide();
          await nextFrame(Math.min(FRAME_FALLBACK_MS, remaining));
        }
      } finally {
        restoreNow();
      }
    }

    function markOpening() {
      for (const container of hidden.keys()) {
        if (isShown(container)) shownBeforeOpening.add(container);
      }
    }

    function findOpened() {
      for (const container of hidden.keys()) {
        if (!shownBeforeOpening.has(container) && isShown(container)) return container;
      }
      return null;
    }

    return { hide, restore, markOpening, findOpened };
  }

  /**
   * Reads the menu that was just opened.
   *
   * Common path: Google Sheets builds the menu synchronously in the click
   * handler. The first read then runs in the same task as the click and, when
   * `isComplete` accepts it, the items are returned synchronously, so that the
   * caller closes the menu in that same task and no frame with the menu open
   * is ever painted. Hiding by opacity alone was not enough to prevent the
   * flicker on real pages.
   *
   * Only a menu that is empty or incomplete on the first read is polled, once
   * per frame, until `isDone` accepts it, its item count is stable across two
   * reads, or the timeout passes. Menu containers stay transparent while
   * polling, as a second layer against the menu being shown.
   *
   * @param {any} documentRef
   * @param {MenuHider} hider Hides menu containers before each read. Reads
   *   after the first run in animation frame callbacks, which come before the
   *   frame is painted.
   * @param {(items: any[]) => boolean} isComplete Accepts the synchronous first
   *   read. Must only return true for items known to be the whole menu, or to
   *   hold everything the caller needs.
   * @param {(items: any[]) => boolean} [isDone] Ends polling early when true.
   * @returns {any[] | Promise<any[]>} The items, synchronously when the first
   *   read is accepted; otherwise a promise of the last items read.
   */
  function readOpenedMenu(documentRef, hider, isComplete, isDone) {
    hider.hide();
    const items = getVisibleMenuItems(documentRef);
    if (items.length && isComplete(items)) return items;
    return pollMenuItems(documentRef, hider, items.length, isDone);
  }

  /**
   * @param {any} documentRef
   * @param {MenuHider} hider
   * @param {number} previousCount Item count of the synchronous first read.
   * @param {(items: any[]) => boolean} [isDone]
   * @returns {Promise<any[]>}
   */
  async function pollMenuItems(documentRef, hider, previousCount, isDone) {
    const deadline = now() + MENU_OPEN_TIMEOUT_MS;
    for (;;) {
      await nextFrame(Math.min(FRAME_FALLBACK_MS, Math.max(0, deadline - now())));
      hider.hide();
      const items = getVisibleMenuItems(documentRef);
      if (items.length && (items.length === previousCount || isDone?.(items))) return items;
      if (deadline - now() <= 0) return items;
      previousCount = items.length;
    }
  }

  /**
   * Whether a synchronous first read of the "All sheets" menu can be trusted
   * to be the whole menu: its names must cover every visible tab. Sheets
   * lists sheets in tab order with hidden ones interleaved, so a menu cut
   * short anywhere before the last visible tab fails this check (which also
   * implies at least as many items as visible tabs). A label mismatch between
   * tabs and menu items only falls back to polling, never to a wrong result.
   *
   * Residual risk: a menu rendered in stages whose first stage already covers
   * every visible tab (for example, hidden sheets appended after the last
   * visible one in a later task) would be read incompletely and cached until
   * the tab strip changes or the list is refreshed with `force`.
   *
   * @param {SheetName[]} menuNames
   * @param {SheetName[]} visibleNames
   * @returns {boolean}
   */
  function coversVisibleTabs(menuNames, visibleNames) {
    // Without known tabs there is nothing to check against; poll instead.
    if (!visibleNames.length) return false;
    const menuKeys = new Set(menuNames.map((item) => item.key));
    return visibleNames.every((item) => menuKeys.has(item.key));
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
   * When the menu is complete on the read right after the click, the click,
   * the read, and the close all happen in one task without an `await`, so the
   * menu is never painted.
   *
   * @param {any} documentRef
   * @param {SheetName[]} visibleNames The visible tabs, used to judge whether
   *   the synchronous first read is the whole menu.
   * @returns {Promise<SheetName[]>}
   */
  async function readAllSheetsMenu(documentRef, visibleNames) {
    const control = findAllSheetsControl(documentRef);
    if (!control) return [];

    const hider = createMenuHider(documentRef);
    /** @type {any[]} */
    let items = [];
    try {
      openMenuHidden(control, hider);
      const read = readOpenedMenu(
        documentRef,
        hider,
        (candidates) => coversVisibleTabs(uniqueNames(candidates, true), visibleNames),
      );
      // No `await` on the synchronous path: see `readOpenedMenu`.
      items = Array.isArray(read) ? read : await read;
      return uniqueNames(items, true);
    } finally {
      try {
        // Without items, the container that opened tells whether it closed.
        closeMenu(documentRef, control, items[0] ?? hider.findOpened());
      } finally {
        await hider.restore();
      }
    }
  }

  /**
   * Opens a menu through its control without letting it be painted. Menus
   * that Sheets keeps in the document are hidden before the click; menus
   * created by the click are hidden right after it, in the same task.
   *
   * @param {any} control
   * @param {MenuHider} hider
   */
  function openMenuHidden(control, hider) {
    hider.hide();
    hider.markOpening();
    control.click();
    hider.hide();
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
        const names = await readAllSheetsMenu(documentRef, visibleNames);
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
          const hider = createMenuHider(documentRef);
          /** @type {any[]} */
          let items = [];
          let activated = false;
          try {
            openMenuHidden(control, hider);
            // The polled items are visible already; match on labels only.
            const findItem = (/** @type {any[]} */ candidates) =>
              candidates.find((element) => normalize(getLabel(element)) === key);
            const hasItem = (/** @type {any[]} */ candidates) => Boolean(findItem(candidates));
            const read = readOpenedMenu(documentRef, hider, hasItem, hasItem);
            // When the item is there on the first read, the click, the item
            // activation, and the restore (when Sheets closes the menu
            // synchronously) all run in one task, with no frame in between.
            items = Array.isArray(read) ? read : await read;
            const menuItem = findItem(items);
            if (menuItem) {
              clickLikeUser(menuItem, documentRef);
              activated = true;
              return;
            }
          } finally {
            try {
              // Choosing a menu item closes the menu by itself.
              if (!activated) closeMenu(documentRef, control, items[0] ?? hider.findOpened());
            } finally {
              await hider.restore();
            }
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
