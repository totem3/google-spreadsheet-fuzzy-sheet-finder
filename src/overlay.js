(function registerOverlay(global) {
  const STYLESHEET_PATH = 'src/overlay.css';
  const DIALOG_MARKUP = `
        <section class="dialog" role="dialog" aria-modal="true" aria-label="シートへ移動">
          <div class="search-row">
            <label class="search-box">
              <span class="search-icon" aria-hidden="true">⌕</span>
              <input type="search" autocomplete="off" placeholder="シート名を入力" aria-label="シート名を検索" aria-controls="sheet-finder-results">
            </label>
            <button class="icon-button refresh" type="button" aria-label="シート一覧を更新" title="更新">↻</button>
            <button class="icon-button close" type="button" aria-label="閉じる" title="閉じる">Esc</button>
          </div>
          <p class="status" role="status" aria-live="polite"></p>
          <div id="sheet-finder-results" class="results" role="listbox" aria-label="シート検索結果"></div>
          <p class="empty" hidden></p>
        </section>`;
  const LOAD_ERROR_MESSAGE = 'シート一覧を取得できませんでした。Google Sheetsを再読み込みしてください。';
  const ACTIVATE_ERROR_MESSAGE = 'シートへ移動できませんでした。';
  // A quick switch closes the overlay before this, so its status never flashes.
  const ACTIVATING_STATUS_DELAY_MS = 150;
  // Shows the overlay unstyled rather than not at all if the <link> fallback
  // never reports load or error.
  const STYLESHEET_SETTLE_TIMEOUT_MS = 1000;

  /**
   * @typedef {object} SheetEntry
   * @property {string} name
   */

  /**
   * @typedef {object} SheetsResponse
   * @property {SheetEntry[]} [sheets]
   * @property {string | null} [currentName]
   */

  /**
   * @typedef {object} GetSheetsOptions
   * @property {boolean} [force] Read the full list again instead of using a cache.
   * @property {(partial: SheetsResponse) => void} [onPartial] Receives an
   *   incomplete list (the visible tabs) while the full list is still loading.
   */

  /**
   * @typedef {object} SheetsAdapter
   * @property {(options?: GetSheetsOptions) => Promise<SheetsResponse>} getSheets
   * @property {(name: string) => Promise<void>} activateSheet
   */

  /**
   * @typedef {object} RefreshOptions
   * @property {boolean} [force] Bypass the adapter's cache.
   * @property {boolean} [preserveInput] Keep the query and selected sheet,
   *   as for an automatic refresh while the user may be typing.
   */

  /**
   * One exclusive lifecycle status; `error` holds the message to show.
   *
   * @typedef {object} ViewState
   * @property {string} error
   * @property {'idle' | 'loading' | 'activating' | 'error'} status
   */

  /**
   * @typedef {object} OverlayUi
   * @property {HTMLElement} backdrop
   * @property {HTMLButtonElement} close
   * @property {HTMLElement} dialog
   * @property {HTMLElement} empty
   * @property {HTMLInputElement} input
   * @property {HTMLButtonElement} refresh
   * @property {HTMLElement} results
   * @property {HTMLElement} status
   */

  /**
   * How render() scrolls the results: not at all, just enough to show the
   * selected row, the selected row to the middle, or back to the first row.
   *
   * @typedef {'none' | 'nearest' | 'center' | 'top'} ScrollMode
   */

  /**
   * @typedef {object} RenderOptions
   * @property {ScrollMode} [scroll]
   */

  /**
   * @param {number} index
   * @returns {string}
   */
  const resultElementId = (index) => `sheet-result-${index}`;

  /**
   * @param {object} options
   * @param {Document} [options.documentRef]
   * @param {SheetsAdapter} options.adapter
   * @param {(sheets: string[], query: string) => SheetEntry[]} options.searchSheets
   * @param {(value: unknown) => string} options.normalize
   */
  function createOverlayController({ documentRef = global.document, adapter, searchSheets, normalize }) {
    const stateApi = global.SheetFinder.overlayState;
    let state = stateApi.createState();
    /** @type {ViewState} */
    let view = { error: '', status: 'idle' };

    // DOM, built on the first open and reused afterwards. The host is attached
    // to the page only while the overlay is open.
    /** @type {HTMLElement | undefined} */
    let host;
    /** @type {ShadowRoot | undefined} */
    let shadowRoot;
    /** @type {OverlayUi | undefined} */
    let ui;
    // Whether the overlay stylesheet applies (or failed to load). Until then
    // the backdrop stays hidden and nothing is scrolled, since the layout is
    // meaningless.
    let stylesheetReady = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let stylesheetSettleTimer;
    // overlay.css as a constructable stylesheet, fetched when the content
    // script starts so that the first open can apply it synchronously.
    /** @type {CSSStyleSheet | undefined} */
    let preloadedStylesheet;
    // What the result rows currently show, so that a render with the same
    // list only moves the selection instead of rebuilding the rows.
    /** @type {string | undefined} */
    let renderedListKey;
    let renderedSelectedIndex = -1;
    // The activating status is shown only once activation takes a while.
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let activatingTimer;
    let activatingShown = false;
    // Whether the user typed or moved the selection since the list was last
    // reset. A late, more complete list then keeps their selection instead of
    // recomputing the initial one.
    let selectionTouched = false;

    // Bumped on every open/close so that a pending activation can tell that
    // the overlay it started in is gone.
    let overlayGeneration = 0;
    // Bumped on every sheet request and on close, so that only the latest
    // response is applied.
    let requestToken = 0;

    // A call rather than an inline comparison, so that type narrowing does
    // not outlive the awaits and calls that change the view.
    const isActivating = () => view.status === 'activating';

    preloadStylesheet();

    /**
     * Replaces the view state. Leaving (or re-entering) the activating state
     * also drops its pending or shown status.
     *
     * @param {ViewState} next
     * @returns {void}
     */
    function setView(next) {
      clearTimeout(activatingTimer);
      activatingTimer = undefined;
      activatingShown = false;
      view = next;
    }

    function focusInput() {
      ui?.input.focus({ preventScroll: true });
    }

    /**
     * Fetches overlay.css (a web-accessible resource) into a constructable
     * stylesheet. Where that is unavailable or fails, the <link> fallback in
     * attachStylesheet() is used instead.
     *
     * @returns {void}
     */
    function preloadStylesheet() {
      const url = global.chrome?.runtime?.getURL?.(STYLESHEET_PATH);
      if (!url || typeof global.fetch !== 'function' || typeof global.CSSStyleSheet !== 'function') return;
      global.fetch(url)
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.text();
        })
        .then((cssText) => {
          const sheet = new global.CSSStyleSheet();
          sheet.replaceSync(cssText);
          preloadedStylesheet = sheet;
        })
        .catch(() => {});
    }

    function markStylesheetSettled() {
      // Re-attaching the host may fire the link's event again; settle only once.
      if (stylesheetReady) return;
      stylesheetReady = true;
      clearTimeout(stylesheetSettleTimer);
      stylesheetSettleTimer = undefined;
      if (!ui) return;
      ui.backdrop.hidden = false;
      if (!state.open) return;
      // Rendered again now that the layout is real, and focused again since
      // the input could not take focus while hidden.
      render({ scroll: 'center' });
      if (view.status !== 'activating') focusInput();
    }

    /**
     * Applies the preloaded stylesheet, which takes effect synchronously.
     *
     * @param {ShadowRoot} shadow
     * @returns {boolean} Whether it was applied.
     */
    function adoptPreloadedStylesheet(shadow) {
      if (!preloadedStylesheet || !('adoptedStyleSheets' in shadow)) return false;
      shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, preloadedStylesheet];
      markStylesheetSettled();
      return true;
    }

    /**
     * @param {ShadowRoot} shadow
     * @returns {void}
     */
    function attachStylesheet(shadow) {
      if (adoptPreloadedStylesheet(shadow)) return;

      // Fallback while the preload is unfinished or unsupported: the backdrop
      // stays hidden until the link settles, so it never paints unstyled.
      const link = documentRef.createElement('link');
      link.rel = 'stylesheet';
      link.href = global.chrome?.runtime?.getURL?.(STYLESHEET_PATH) || '';
      link.addEventListener('load', markStylesheetSettled);
      link.addEventListener('error', markStylesheetSettled);
      stylesheetSettleTimer = setTimeout(markStylesheetSettled, STYLESHEET_SETTLE_TIMEOUT_MS);
      shadow.append(link);
    }

    /**
     * @param {HTMLElement} backdrop
     * @returns {OverlayUi}
     */
    function queryUi(backdrop) {
      return {
        backdrop,
        close: /** @type {HTMLButtonElement} */ (backdrop.querySelector('.close')),
        dialog: /** @type {HTMLElement} */ (backdrop.querySelector('.dialog')),
        empty: /** @type {HTMLElement} */ (backdrop.querySelector('.empty')),
        input: /** @type {HTMLInputElement} */ (backdrop.querySelector('input')),
        refresh: /** @type {HTMLButtonElement} */ (backdrop.querySelector('.refresh')),
        results: /** @type {HTMLElement} */ (backdrop.querySelector('.results')),
        status: /** @type {HTMLElement} */ (backdrop.querySelector('.status')),
      };
    }

    /**
     * @param {OverlayUi} elements
     * @returns {void}
     */
    function bindUiEvents(elements) {
      const { backdrop } = elements;
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) close();
      });
      // Keyboard events are composed, so without this they would bubble out
      // of the shadow root to Sheets' document-level shortcut handlers (which
      // see only the host element and e.g. select all cells on Cmd+A). Only
      // propagation is stopped; the default action is kept so native text
      // editing in the input still works.
      for (const type of ['keydown', 'keyup', 'keypress']) {
        backdrop.addEventListener(type, handleBackdropKey);
      }
      elements.close.addEventListener('click', close);
      // Keeps focus (and the caret) in the input when the button is clicked.
      elements.refresh.addEventListener('mousedown', (event) => event.preventDefault());
      elements.refresh.addEventListener('click', () => requestSheets({ force: true }));
      elements.input.addEventListener('input', () => {
        selectionTouched = true;
        state = { ...state, query: ui.input.value, selectedIndex: 0 };
        render({ scroll: 'top' });
      });
      elements.input.addEventListener('keydown', handleKeydown);
      elements.results.addEventListener('click', (event) => {
        if (!(event.target instanceof Element)) return;
        const button = event.target.closest('button[data-name]');
        if (button instanceof HTMLElement) activateSelected(button.dataset.name);
      });
    }

    function ensureDom() {
      if (host && shadowRoot) {
        // A preload that finished after the first open replaces a <link>
        // that has not settled yet.
        if (!stylesheetReady) adoptPreloadedStylesheet(shadowRoot);
        documentRef.body.append(host);
        return;
      }

      host = documentRef.createElement('div');
      host.id = 'sheet-finder-overlay-host';
      host.setAttribute('aria-live', 'polite');
      shadowRoot = host.attachShadow({ mode: 'open' });

      const backdrop = documentRef.createElement('div');
      backdrop.className = 'backdrop';
      backdrop.innerHTML = DIALOG_MARKUP;
      // Revealed by markStylesheetSettled(), which attachStylesheet() calls
      // at once when the preloaded stylesheet can be adopted.
      backdrop.hidden = true;
      ui = queryUi(backdrop);
      bindUiEvents(ui);

      attachStylesheet(shadowRoot);
      shadowRoot.append(backdrop);

      documentRef.body.append(host);
    }

    /**
     * Keeps every key event inside the overlay and lets Escape close it when
     * focus is on a button (the input handles its own keys in handleKeydown).
     * Enter/Space on the buttons keep their native click behavior.
     *
     * @param {KeyboardEvent} event
     * @returns {void}
     */
    function handleBackdropKey(event) {
      event.stopPropagation();
      if (event.type !== 'keydown' || event.key !== 'Escape') return;
      if (event.target === ui?.input) return;
      event.preventDefault();
      close();
    }

    /**
     * @param {KeyboardEvent} event
     * @returns {void}
     */
    function handleKeydown(event) {
      switch (event.key) {
        case 'Escape':
          event.preventDefault();
          close();
          return;

        case 'ArrowDown':
        case 'ArrowUp': {
          event.preventDefault();
          selectionTouched = true;
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          state = stateApi.moveSelection(state, delta, getResults().length);
          render({ scroll: 'nearest' });
          return;
        }

        case 'Enter': {
          if (!stateApi.shouldCommitSelection(event)) return;
          event.preventDefault();
          const result = getResults()[state.selectedIndex];
          if (result) activateSelected(result.name);
        }
      }
    }

    function getResults() {
      return searchSheets(state.sheets.map((sheet) => sheet.name), state.query);
    }

    /** @returns {string | undefined} */
    function selectedSheetName() {
      return getResults()[state.selectedIndex]?.name;
    }

    /**
     * @param {string} className
     * @param {string} text
     * @returns {HTMLSpanElement}
     */
    function createTextSpan(className, text) {
      const span = documentRef.createElement('span');
      span.className = className;
      span.textContent = text;
      return span;
    }

    /**
     * @param {SheetEntry} result
     * @param {number} index
     * @param {string} currentKey Normalized name of the current sheet.
     * @returns {HTMLButtonElement}
     */
    function createResultButton(result, index, currentKey) {
      const isSelected = index === state.selectedIndex;
      const button = documentRef.createElement('button');
      button.type = 'button';
      button.className = 'result';
      button.dataset.name = result.name;
      button.id = resultElementId(index);
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(isSelected));
      if (isSelected) button.classList.add('is-selected');
      if (currentKey && normalize(result.name) === currentKey) button.classList.add('is-current');

      button.append(
        createTextSpan('result-index', String(index + 1).padStart(2, '0')),
        createTextSpan('result-name', result.name),
      );
      return button;
    }

    /**
     * @param {number} resultCount
     * @returns {string}
     */
    function describeStatus(resultCount) {
      if (view.error) return view.error;
      // Once a list is shown (visible tabs or a cached list), loading goes on
      // quietly: the count stays, and changes only if the list does.
      if (view.status === 'loading' && !state.sheets.length) return 'シート一覧を読み込み中…';
      if (activatingShown) return '移動中…';
      return `${resultCount}件のシート`;
    }

    /**
     * @param {Element | undefined} element
     * @param {boolean} selected
     * @returns {void}
     */
    function setResultSelected(element, selected) {
      if (!element) return;
      element.classList.toggle('is-selected', selected);
      element.setAttribute('aria-selected', String(selected));
    }

    /**
     * Rebuilds the result rows only when the listed sheets (or the current
     * one) changed; otherwise just moves the selection, so that a background
     * update with the same list leaves the rows untouched.
     *
     * @param {SheetEntry[]} results
     * @param {number} selectedIndex
     * @returns {void}
     */
    function renderResults(results, selectedIndex) {
      const currentKey = normalize(state.currentName);
      const listKey = JSON.stringify([currentKey, ...results.map((result) => result.name)]);
      if (listKey !== renderedListKey) {
        ui.results.replaceChildren(
          ...results.map((result, index) => createResultButton(result, index, currentKey)),
        );
        renderedListKey = listKey;
      } else if (selectedIndex !== renderedSelectedIndex) {
        setResultSelected(ui.results.children[renderedSelectedIndex], false);
        setResultSelected(ui.results.children[selectedIndex], true);
      }
      renderedSelectedIndex = selectedIndex;
    }

    /**
     * @param {ScrollMode} mode
     * @param {number} selectedIndex
     * @returns {void}
     */
    function scrollResults(mode, selectedIndex) {
      if (mode === 'none') return;
      if (mode === 'top') {
        ui.results.scrollTop = 0;
        return;
      }
      ui.results.children[selectedIndex]?.scrollIntoView({ block: mode, inline: 'nearest' });
    }

    /**
     * @param {RenderOptions} [options]
     * @returns {void}
     */
    function render({ scroll = 'none' } = {}) {
      if (!ui) return;

      const results = getResults();
      state = {
        ...state,
        selectedIndex: Math.min(state.selectedIndex, Math.max(0, results.length - 1)),
      };
      const { selectedIndex } = state;

      // Assigning an unchanged value is skipped so that a background update
      // cannot disturb the caret or an IME composition.
      if (ui.input.value !== state.query) ui.input.value = state.query;
      ui.input.setAttribute('aria-activedescendant', results[selectedIndex] ? resultElementId(selectedIndex) : '');
      ui.empty.hidden = results.length !== 0;
      ui.empty.textContent = view.error || (state.sheets.length ? '一致するシートがありません' : 'シート一覧がありません');

      renderResults(results, selectedIndex);
      // Scrolled synchronously, in the same frame as the rows. Without the
      // stylesheet the layout is meaningless; markStylesheetSettled() renders
      // again with a scroll.
      if (stylesheetReady) scrollResults(scroll, selectedIndex);

      ui.status.dataset.tone = view.error ? 'error' : 'normal';
      // Skipping an unchanged text keeps the live region from announcing it again.
      const statusText = describeStatus(results.length);
      if (ui.status.textContent !== statusText) ui.status.textContent = statusText;
      // Like the status, a quiet load with a list shown leaves the button as is.
      ui.refresh.disabled = activatingShown || (view.status === 'loading' && !state.sheets.length);
      ui.close.disabled = activatingShown;
    }

    /**
     * Shows `response` as the sheet list.
     *
     * @param {SheetsResponse} response
     * @param {boolean} keepInput Keep the query, and the selection once the
     *   user moved it, rather than starting over.
     * @returns {ScrollMode} How to scroll when rendering the new list: only
     *   when the selected sheet changed, so that a background update keeps
     *   the list where it is.
     */
    function applySheets(response, keepInput) {
      const sheets = response.sheets || [];
      const names = sheets.map((sheet) => sheet.name);
      // Undefined on the first list of an open session, which always scrolls.
      const selectedName = selectedSheetName();
      if (!keepInput || !selectionTouched) {
        // Nothing typed or selected yet: pick the initial selection again, so
        // that a previous sheet missing from a partial list is still chosen.
        const query = keepInput ? state.query : '';
        state = stateApi.open(state, sheets, response.currentName, searchSheets(names, ''));
        state = { ...state, query };
        if (!keepInput) selectionTouched = false;
        return selectedSheetName() === selectedName ? 'none' : 'center';
      }

      const results = searchSheets(names, state.query);
      state = stateApi.mergeSheets(state, sheets, response.currentName, results, selectedName);
      // The user's sheet is gone: show its replacement without jumping.
      return selectedSheetName() === selectedName ? 'none' : 'nearest';
    }

    /**
     * Loads the sheet list. Visible tabs reported through `onPartial` are shown
     * at once; the complete list is merged in when it arrives.
     *
     * @param {RefreshOptions} [options]
     * @returns {Promise<void>}
     */
    async function requestSheets({ force = false, preserveInput = false } = {}) {
      if (!state.open || view.status === 'activating') return;
      const token = ++requestToken;
      const isStale = () => !state.open || token !== requestToken;
      // After the first list of this request, later ones are merged into it.
      let keepInput = preserveInput;
      setView({ error: '', status: 'loading' });

      try {
        const pending = adapter.getSheets({
          force,
          onPartial: (partial) => {
            if (isStale()) return;
            const scroll = applySheets(partial, keepInput);
            keepInput = true;
            render({ scroll });
          },
        });
        // Rendered after the adapter had its chance to report the visible tabs
        // synchronously, so the loading status is not written just to be
        // replaced by the list in the same task.
        render();
        const response = await pending;
        if (isStale()) return;
        const scroll = applySheets(response, keepInput);
        // A sheet may already be activating from the partial list.
        if (view.status === 'loading') setView({ error: '', status: 'idle' });
        render({ scroll });
        // Opening the "All sheets" menu can move focus into the page.
        if (!isActivating()) focusInput();
      } catch (error) {
        if (isStale() || isActivating()) return;
        setView({ error: error?.message || LOAD_ERROR_MESSAGE, status: 'error' });
        render();
        focusInput();
      }
    }

    /**
     * @param {string} name
     * @returns {Promise<void>}
     */
    async function activateSelected(name) {
      // Activation is allowed while the complete list is still loading, since
      // the visible tabs are already listed.
      if (view.status === 'activating') return;
      const generation = overlayGeneration;
      const isStale = () => !state.open || generation !== overlayGeneration;
      setView({ error: '', status: 'activating' });
      // Not rendered now: a quick switch closes the overlay before the status
      // (and the disabled buttons) would show. setView() and close() cancel it.
      activatingTimer = setTimeout(() => {
        activatingTimer = undefined;
        if (isStale() || view.status !== 'activating') return;
        activatingShown = true;
        render();
      }, ACTIVATING_STATUS_DELAY_MS);

      try {
        await adapter.activateSheet(name);
        if (isStale()) return;
        close();
      } catch (error) {
        if (isStale()) return;
        setView({ error: error?.message || ACTIVATE_ERROR_MESSAGE, status: 'error' });
        render();
      }
    }

    function open() {
      if (state.open) return;
      overlayGeneration += 1;
      ensureDom();
      state = stateApi.open(state, [], null);
      selectionTouched = false;
      // Renders the loading state, or the list itself when the adapter can
      // answer synchronously (visible tabs) or from its cache.
      requestSheets();
      focusInput();
    }

    function close() {
      overlayGeneration += 1;
      requestToken += 1;
      state = stateApi.close(state);
      setView({ error: '', status: 'idle' });
      // Keep the DOM for the next open; only detach it from the page.
      host?.remove();
    }

    /**
     * @param {RefreshOptions} [options]
     * @returns {Promise<void>}
     */
    function refresh(options) {
      return requestSheets(options);
    }

    function toggle() {
      if (state.open) close();
      else open();
    }

    /**
     * @param {string} name
     * @returns {void}
     */
    function observeCurrentSheet(name) {
      state = stateApi.observeCurrentSheet(state, name);
    }

    return {
      close,
      isOpen: () => state.open,
      observeCurrentSheet,
      open,
      refresh,
      toggle,
    };
  }

  global.SheetFinder ||= {};
  global.SheetFinder.createOverlayController = createOverlayController;
})(globalThis);
