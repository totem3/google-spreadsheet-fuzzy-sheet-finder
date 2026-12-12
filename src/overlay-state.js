(function registerOverlayState(global) {
  /**
   * @typedef {object} SheetEntry
   * @property {string} name
   */

  /**
   * @typedef {object} OverlayState
   * @property {boolean} open
   * @property {SheetEntry[]} sheets
   * @property {string | null} currentName
   * @property {string | null} previousName
   * @property {string} query
   * @property {number} selectedIndex
   */

  /** @returns {OverlayState} */
  function createState() {
    return {
      open: false,
      sheets: [],
      currentName: null,
      previousName: null,
      query: '',
      selectedIndex: 0,
    };
  }

  /**
   * @param {unknown} value
   * @returns {string}
   */
  function normalize(value) {
    return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('ja-JP');
  }

  /**
   * Records `currentName` as the current sheet, remembering the old one as the
   * previous sheet. Returns `state` itself when the sheet did not change.
   *
   * @param {OverlayState} state
   * @param {string | null | undefined} currentName
   * @returns {OverlayState}
   */
  function observeCurrentSheet(state, currentName) {
    const nextKey = normalize(currentName);
    if (!nextKey || nextKey === normalize(state.currentName)) return state;
    return {
      ...state,
      currentName,
      previousName: state.currentName || null,
    };
  }

  /**
   * @param {SheetEntry[]} sheets
   * @param {string | null | undefined} name
   * @returns {number}
   */
  function findSheetIndex(sheets, name) {
    const target = normalize(name);
    if (!target) return -1;
    return sheets.findIndex((sheet) => normalize(sheet.name) === target);
  }

  /**
   * Prefers the previous sheet, then the current one, then the first result.
   *
   * @param {SheetEntry[]} results
   * @param {string | null | undefined} currentName
   * @param {string | null | undefined} previousName
   * @returns {number}
   */
  function initialSelectedIndex(results, currentName, previousName) {
    const previousIndex = findSheetIndex(results, previousName);
    if (previousIndex >= 0) return previousIndex;
    const currentIndex = findSheetIndex(results, currentName);
    return currentIndex >= 0 ? currentIndex : 0;
  }

  /**
   * @param {OverlayState} state
   * @param {SheetEntry[]} sheets
   * @param {string | null | undefined} currentName
   * @param {SheetEntry[]} [orderedResults] Sheets in display order.
   * @returns {OverlayState}
   */
  function open(state, sheets, currentName, orderedResults = sheets) {
    const observed = observeCurrentSheet(state, currentName);
    return {
      ...observed,
      open: true,
      sheets: [...sheets],
      query: '',
      selectedIndex: initialSelectedIndex(orderedResults, observed.currentName, observed.previousName),
    };
  }

  /**
   * Replaces the sheet list of an open overlay while keeping what the user
   * typed. The selection stays on the same sheet when it is still listed, and
   * otherwise keeps its position within the new results.
   *
   * @param {OverlayState} state
   * @param {SheetEntry[]} sheets
   * @param {string | null | undefined} currentName
   * @param {SheetEntry[]} results The new sheets filtered by `state.query`, in display order.
   * @param {string | null | undefined} selectedName The sheet selected before the update.
   * @returns {OverlayState}
   */
  function mergeSheets(state, sheets, currentName, results, selectedName) {
    const observed = observeCurrentSheet(state, currentName);
    const keptIndex = findSheetIndex(results, selectedName);
    return {
      ...observed,
      sheets: [...sheets],
      selectedIndex: keptIndex >= 0
        ? keptIndex
        : Math.min(state.selectedIndex, Math.max(0, results.length - 1)),
    };
  }

  /**
   * @param {OverlayState} state
   * @returns {OverlayState}
   */
  function close(state) {
    return {
      ...state,
      open: false,
      query: '',
      selectedIndex: 0,
    };
  }

  /**
   * Moves the selection by `delta`, wrapping around at both ends.
   *
   * @param {OverlayState} state
   * @param {number} delta
   * @param {number} resultCount
   * @returns {OverlayState}
   */
  function moveSelection(state, delta, resultCount) {
    if (!resultCount) return { ...state, selectedIndex: 0 };
    return {
      ...state,
      selectedIndex: (state.selectedIndex + delta + resultCount) % resultCount,
    };
  }

  /**
   * Returns false while an IME composition is in progress, so that the Enter
   * confirming a conversion does not also commit the selection.
   *
   * @param {Partial<Pick<KeyboardEvent, 'isComposing' | 'keyCode'>> | null | undefined} event
   * @returns {boolean}
   */
  function shouldCommitSelection(event) {
    return !event?.isComposing && event?.keyCode !== 229;
  }

  global.SheetFinder ||= {};
  global.SheetFinder.overlayState = {
    close,
    createState,
    initialSelectedIndex,
    mergeSheets,
    moveSelection,
    observeCurrentSheet,
    open,
    shouldCommitSelection,
  };
})(globalThis);
