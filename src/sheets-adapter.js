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
  const SHEET_NAME_SELECTOR = '.docs-sheet-tab-name, .docs-sheet-tab-text, [data-sheet-name]';
  const SELECTED_TAB_SELECTOR =
    '[role="tab"][aria-selected="true"], .docs-sheet-tab-selected, .docs-sheet-tab.docs-sheet-active-tab';
  /** Time given to the "All sheets" menu to render after it is opened. */
  const MENU_OPEN_DELAY_MS = 120;

  /**
   * @typedef {object} SheetName
   * @property {string} name Display name.
   * @property {string} key Normalized name used for de-duplication.
   */

  /**
   * @param {number} milliseconds
   * @returns {Promise<void>}
   */
  const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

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
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    if (style?.display === 'none' || style?.visibility === 'hidden') return false;
    return element.getClientRects().length > 0 || element.offsetParent !== null;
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
   * Matches every selector in turn and concatenates the results.
   *
   * @param {any} documentRef
   * @param {string[]} selectors
   * @returns {any[]}
   */
  function queryAllSelectors(documentRef, selectors) {
    return selectors.flatMap((selector) => [...documentRef.querySelectorAll(selector)]);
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
   * @returns {SheetName[]}
   */
  function uniqueNames(elements) {
    const names = [];
    const seen = new Set();
    for (const element of elements) {
      if (!isVisible(element)) continue;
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
    return [...new Set(queryAllSelectors(documentRef, TAB_SELECTORS))];
  }

  /**
   * @param {any} documentRef
   * @returns {SheetName[]}
   */
  function getMenuItemNames(documentRef) {
    return uniqueNames(queryAllSelectors(documentRef, MENU_ITEM_SELECTORS));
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
   */
  function closeMenu(documentRef, control) {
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
    if (control && getMenuItemNames(documentRef).length > 0) control.click();
  }

  /**
   * Lists the sheets in the "All sheets" menu, which also covers sheets whose
   * tabs are scrolled out of view.
   *
   * @param {any} documentRef
   * @returns {Promise<SheetName[]>}
   */
  async function readAllSheetsMenu(documentRef) {
    const control = findAllSheetsControl(documentRef);
    if (!control) return [];

    control.click();
    await wait(MENU_OPEN_DELAY_MS);
    try {
      return getMenuItemNames(documentRef);
    } finally {
      closeMenu(documentRef, control);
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
    /** @returns {Promise<{ sheets: SheetName[], currentName: string | null }>} */
    async function getSheets() {
      const visibleNames = uniqueNames(getTabElements(documentRef));
      const menuNames = await readAllSheetsMenu(documentRef);
      const sheets = mergeNames(visibleNames, menuNames);
      if (!sheets.length) {
        throw createSheetsError(
          'シート一覧を取得できませんでした。Google Sheetsを再読み込みしてください。',
          'SHEETS_NOT_FOUND',
        );
      }
      return { sheets, currentName: getCurrentSheetName(documentRef) };
    }

    /**
     * Activates the sheet through its tab, falling back to the "All sheets"
     * menu when the tab is not visible.
     *
     * @param {string} name
     * @returns {Promise<void>}
     */
    async function activateSheet(name) {
      const key = normalize(name);
      const tab = findVisibleElementByKey(getTabElements(documentRef), key);
      if (tab) {
        clickLikeUser(tab, documentRef);
        return;
      }

      const control = findAllSheetsControl(documentRef);
      if (control) {
        control.click();
        await wait(MENU_OPEN_DELAY_MS);
        let activated = false;
        try {
          const menuItem = findVisibleElementByKey(queryAllSelectors(documentRef, MENU_ITEM_SELECTORS), key);
          if (menuItem) {
            clickLikeUser(menuItem, documentRef);
            activated = true;
            return;
          }
        } finally {
          // Choosing a menu item closes the menu by itself.
          if (!activated) closeMenu(documentRef, control);
        }
      }

      throw createSheetsError(`シート「${name}」が見つかりませんでした。`, 'SHEET_NOT_FOUND');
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
