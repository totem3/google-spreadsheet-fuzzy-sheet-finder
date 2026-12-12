(function startContentScript(global) {
  const SHEET_TAB_SELECTOR = '.docs-sheet-tab, [role="tab"]';
  const RELAYED_MESSAGE_TYPES = new Set(['GET_SHEETS', 'ACTIVATE_SHEET']);
  /** Quiet period after the last tab change before the overlay reloads. */
  const REFRESH_DEBOUNCE_MS = 800;

  const sheetFinder = global.SheetFinder;
  const adapter = sheetFinder?.createSheetsAdapter?.();
  const overlay = adapter && sheetFinder?.createOverlayController?.({
    adapter,
    normalize: sheetFinder?.contentSearch?.normalize,
    searchSheets: sheetFinder?.contentSearch?.searchSheets,
  });
  const runtime = global.chrome?.runtime;

  /**
   * @param {any} error
   * @returns {{ ok: false, code: string, message: string }}
   */
  function errorResponse(error) {
    return {
      ok: false,
      code: error?.code || 'CONTENT_SCRIPT_ERROR',
      message: error?.message || 'Google Sheetsの画面を読み取れませんでした。',
    };
  }

  /**
   * Answers a GET_SHEETS or ACTIVATE_SHEET request relayed by the service
   * worker.
   *
   * @param {{ type: string, name?: string }} message
   * @param {(response: object) => void} sendResponse
   * @returns {Promise<void>}
   */
  async function respondToRelayedMessage(message, sendResponse) {
    try {
      if (message.type === 'GET_SHEETS') {
        const { sheets, currentName } = await adapter.getSheets();
        sendResponse({ ok: true, sheets, currentName });
        return;
      }

      await adapter.activateSheet(message.name);
      sendResponse({ ok: true });
    } catch (error) {
      sendResponse(errorResponse(error));
    }
  }

  if (adapter && typeof runtime?.onMessage?.addListener === 'function') {
    runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type === 'TOGGLE_OVERLAY') {
        overlay?.toggle();
        return undefined;
      }

      if (!RELAYED_MESSAGE_TYPES.has(message?.type)) return undefined;

      respondToRelayedMessage(message, sendResponse);
      // Keep the channel open for the asynchronous response.
      return true;
    });
  }

  function observeCurrentSheet() {
    try {
      const currentName = adapter?.getCurrentSheetName?.();
      if (currentName) overlay?.observeCurrentSheet?.(currentName);
    } catch {
      // Sheets can briefly replace the tab DOM while changing sheets.
    }
  }

  /** @returns {Element[]} */
  function querySheetTabs() {
    try {
      return [...(global.document.querySelectorAll?.(SHEET_TAB_SELECTOR) || [])];
    } catch {
      return [];
    }
  }

  observeCurrentSheet();

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let refreshTimer;
  /** @type {Element[]} */
  let observedSheetTabs = [];
  /** @type {Set<Element>} */
  let observedSheetTabSet = new Set();

  function scheduleSheetsRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      // Not forced: the adapter reopens the "All sheets" menu only when the
      // tabs actually changed, so mutations caused by its own menu reads
      // cannot keep refreshing an open overlay. The user's query and
      // selection survive the update.
      if (observedSheetTabs.length) overlay?.refresh({ preserveInput: true });
    }, REFRESH_DEBOUNCE_MS);
  }

  // Watches the tabs themselves, which change attributes when the user
  // switches sheets.
  const sheetTabObserver = new MutationObserver(() => {
    observeCurrentSheet();
    scheduleSheetsRefresh();
  });

  /**
   * Points `sheetTabObserver` at the current set of tab elements.
   *
   * @returns {boolean} Whether the set of tabs changed.
   */
  function rebindSheetTabObserver() {
    const nextTabs = querySheetTabs();
    const unchanged = nextTabs.length === observedSheetTabs.length &&
      nextTabs.every((tab) => observedSheetTabSet.has(tab));
    if (unchanged) return false;

    if (observedSheetTabs.length) sheetTabObserver.disconnect();
    observedSheetTabs = nextTabs;
    observedSheetTabSet = new Set(nextTabs);
    for (const tab of observedSheetTabs) {
      sheetTabObserver.observe(tab, {
        attributeFilter: ['aria-selected', 'class'],
        attributes: true,
      });
    }
    return true;
  }

  /**
   * @param {any} node
   * @returns {boolean}
   */
  function containsSheetTabCandidate(node) {
    try {
      return Boolean(node?.matches?.(SHEET_TAB_SELECTOR) || node?.querySelector?.(SHEET_TAB_SELECTOR));
    } catch {
      return false;
    }
  }

  /**
   * @param {MutationRecord[] | undefined} mutations
   * @returns {boolean}
   */
  function mayChangeSheetTabs(mutations) {
    let hasChildListMutation = false;
    for (const mutation of mutations || []) {
      if (mutation.type !== 'childList') continue;
      hasChildListMutation = true;
      const nodes = [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])];
      if (nodes.some(containsSheetTabCandidate)) return true;
    }
    return hasChildListMutation && observedSheetTabs.some((tab) => tab?.isConnected === false);
  }

  /**
   * @param {any} node
   * @returns {boolean}
   */
  function isInsideObservedSheetTab(node) {
    try {
      if (observedSheetTabSet.has(node)) return true;
      const closestTab = node?.closest?.(SHEET_TAB_SELECTOR);
      return Boolean(closestTab && observedSheetTabSet.has(closestTab));
    } catch {
      return false;
    }
  }

  rebindSheetTabObserver();

  // Watches the document for tabs being added, removed, or re-rendered.
  const structureObserver = new MutationObserver((mutations) => {
    const tabsMayHaveChanged = mayChangeSheetTabs(mutations);
    const tabContentChanged = mutations?.some((mutation) =>
      mutation.type === 'childList' && isInsideObservedSheetTab(mutation.target),
    );

    if (tabsMayHaveChanged && rebindSheetTabObserver()) observeCurrentSheet();
    if (tabsMayHaveChanged || tabContentChanged) scheduleSheetsRefresh();
  });

  if (global.document.body) {
    structureObserver.observe(global.document.body, { childList: true, subtree: true });
  }
})(globalThis);
