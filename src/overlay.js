(function registerOverlay(global) {
  const STYLESHEET_PATH = 'src/overlay.css';
  const DIALOG_MARKUP = `
        <section class="dialog" role="dialog" aria-modal="true" aria-labelledby="sheet-finder-title">
          <div class="dialog-header">
            <div class="heading-group">
              <span class="brand-mark" aria-hidden="true">↗</span>
              <div>
                <p class="eyebrow">SHEET FINDER</p>
                <h1 id="sheet-finder-title">シートへ移動</h1>
              </div>
            </div>
            <div class="header-actions">
              <button class="header-button refresh" type="button" aria-label="シート一覧を更新" title="更新">↻</button>
              <button class="header-button close" type="button" aria-label="閉じる" title="閉じる">Esc</button>
            </div>
          </div>

          <label class="search-box">
            <span class="search-icon" aria-hidden="true">⌕</span>
            <input type="search" autocomplete="off" placeholder="シート名を入力" aria-label="シート名を検索" aria-controls="sheet-finder-results">
            <kbd>↑↓</kbd>
          </label>

          <div class="result-meta">
            <p class="status" role="status" aria-live="polite"></p>
            <span class="meta-hint">Enterで移動</span>
          </div>
          <div id="sheet-finder-results" class="results" role="listbox" aria-label="シート検索結果"></div>
          <p class="empty" hidden></p>
        </section>`;
  const LOAD_ERROR_MESSAGE = 'シート一覧を取得できませんでした。Google Sheetsを再読み込みしてください。';
  const ACTIVATE_ERROR_MESSAGE = 'シートへ移動できませんでした。';

  /**
   * @typedef {object} SheetEntry
   * @property {string} name
   */

  /**
   * @typedef {object} SheetsAdapter
   * @property {() => Promise<{ sheets?: SheetEntry[], currentName?: string | null }>} getSheets
   * @property {(name: string) => Promise<void>} activateSheet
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

    // DOM, present only while the overlay is open.
    /** @type {HTMLElement | undefined} */
    let host;
    /** @type {OverlayUi | undefined} */
    let ui;
    /** @type {HTMLLinkElement | undefined} */
    let stylesheet;
    // Scrolling is deferred until the stylesheet settles, since the layout is
    // meaningless before then.
    let stylesheetReady = false;
    /** @type {number | undefined} */
    let scrollFrameId;

    // Bumped on every open/close so that a pending activation can tell that
    // the overlay it started in is gone.
    let overlayGeneration = 0;
    // Bumped on every sheet request and on close, so that only the latest
    // response is applied.
    let requestToken = 0;

    const isBusy = () => view.status === 'loading' || view.status === 'activating';

    /**
     * @param {ShadowRoot} shadow
     * @returns {void}
     */
    function attachStylesheet(shadow) {
      const link = documentRef.createElement('link');
      link.rel = 'stylesheet';
      link.href = global.chrome?.runtime?.getURL?.(STYLESHEET_PATH) || '';
      const markStylesheetSettled = () => {
        // Ignore a stylesheet from an overlay instance that was already closed.
        if (stylesheet !== link) return;
        stylesheetReady = true;
        if (state.open) render();
      };
      link.addEventListener('load', markStylesheetSettled);
      link.addEventListener('error', markStylesheetSettled);
      // Assign before appending: the load event may fire synchronously.
      stylesheet = link;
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
      elements.close.addEventListener('click', close);
      elements.refresh.addEventListener('click', requestSheets);
      elements.input.addEventListener('input', () => {
        state = { ...state, query: ui.input.value, selectedIndex: 0 };
        render();
      });
      elements.input.addEventListener('keydown', handleKeydown);
      elements.results.addEventListener('click', (event) => {
        if (!(event.target instanceof Element)) return;
        const button = event.target.closest('button[data-name]');
        if (button instanceof HTMLElement) activateSelected(button.dataset.name);
      });
    }

    function ensureDom() {
      if (host) return;

      host = documentRef.createElement('div');
      host.id = 'sheet-finder-overlay-host';
      host.setAttribute('aria-live', 'polite');
      const shadow = host.attachShadow({ mode: 'open' });
      attachStylesheet(shadow);

      const backdrop = documentRef.createElement('div');
      backdrop.className = 'backdrop';
      backdrop.innerHTML = DIALOG_MARKUP;
      shadow.append(backdrop);

      ui = queryUi(backdrop);
      bindUiEvents(ui);

      documentRef.body.append(host);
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
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          state = stateApi.moveSelection(state, delta, getResults().length);
          render();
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

    function cancelScheduledScroll() {
      if (scrollFrameId === undefined) return;
      global.cancelAnimationFrame(scrollFrameId);
      scrollFrameId = undefined;
    }

    /**
     * @param {Element} element
     * @returns {void}
     */
    function scheduleScrollIntoView(element) {
      scrollFrameId = global.requestAnimationFrame(() => {
        scrollFrameId = undefined;
        element.scrollIntoView({
          block: 'center',
          inline: 'nearest',
        });
      });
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
     * @returns {HTMLButtonElement}
     */
    function createResultButton(result, index) {
      const isSelected = index === state.selectedIndex;
      const button = documentRef.createElement('button');
      button.type = 'button';
      button.className = 'result';
      button.dataset.name = result.name;
      button.id = resultElementId(index);
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(isSelected));
      if (isSelected) button.classList.add('is-selected');
      if (normalize(result.name) === normalize(state.currentName)) button.classList.add('is-current');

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
      if (view.status === 'loading') return 'シート一覧を読み込み中…';
      if (view.status === 'activating') return '移動中…';
      return `${resultCount}件のシート`;
    }

    function render() {
      cancelScheduledScroll();
      if (!ui) return;

      const results = getResults();
      state = {
        ...state,
        selectedIndex: Math.min(state.selectedIndex, Math.max(0, results.length - 1)),
      };
      const { selectedIndex } = state;

      ui.input.value = state.query;
      ui.input.setAttribute('aria-activedescendant', results[selectedIndex] ? resultElementId(selectedIndex) : '');
      ui.results.replaceChildren();
      ui.empty.hidden = results.length !== 0;
      ui.empty.textContent = view.error || (state.sheets.length ? '一致するシートがありません' : 'シート一覧がありません');

      for (const [index, result] of results.entries()) {
        ui.results.append(createResultButton(result, index));
      }

      const selectedElement = ui.results.children[selectedIndex];
      if (selectedElement && stylesheetReady) scheduleScrollIntoView(selectedElement);

      ui.status.dataset.tone = view.error ? 'error' : 'normal';
      ui.status.textContent = describeStatus(results.length);
      ui.refresh.disabled = isBusy();
      ui.close.disabled = view.status === 'activating';
    }

    async function requestSheets() {
      if (!state.open || view.status === 'activating') return;
      const token = ++requestToken;
      const isStale = () => !state.open || token !== requestToken;
      view = { error: '', status: 'loading' };
      render();

      try {
        const response = await adapter.getSheets();
        if (isStale()) return;
        const sheets = response.sheets || [];
        const orderedResults = searchSheets(sheets.map((sheet) => sheet.name), '');
        state = stateApi.open(state, sheets, response.currentName, orderedResults);
        view = { error: '', status: 'idle' };
        render();
        ui.input.focus();
      } catch (error) {
        if (isStale()) return;
        view = { error: error?.message || LOAD_ERROR_MESSAGE, status: 'error' };
        render();
        ui.input.focus();
      }
    }

    /**
     * @param {string} name
     * @returns {Promise<void>}
     */
    async function activateSelected(name) {
      if (isBusy()) return;
      const generation = overlayGeneration;
      const isStale = () => !state.open || generation !== overlayGeneration;
      view = { error: '', status: 'activating' };
      render();

      try {
        await adapter.activateSheet(name);
        if (isStale()) return;
        close();
      } catch (error) {
        if (isStale()) return;
        view = { error: error?.message || ACTIVATE_ERROR_MESSAGE, status: 'error' };
        render();
      }
    }

    function open() {
      if (state.open) return;
      overlayGeneration += 1;
      ensureDom();
      state = stateApi.open(state, [], null);
      view = { error: '', status: 'loading' };
      render();
      ui.input.focus();
      requestSheets();
    }

    function close() {
      overlayGeneration += 1;
      requestToken += 1;
      cancelScheduledScroll();
      state = stateApi.close(state);
      view = { error: '', status: 'idle' };
      host?.remove();
      host = undefined;
      stylesheet = undefined;
      stylesheetReady = false;
      ui = undefined;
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
      refresh: requestSheets,
      toggle,
    };
  }

  global.SheetFinder ||= {};
  global.SheetFinder.createOverlayController = createOverlayController;
})(globalThis);
