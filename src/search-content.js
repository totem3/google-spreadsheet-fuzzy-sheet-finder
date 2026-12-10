// Classic-script copy of src/search.js for the content-script bundle, which
// cannot use ES modules. Keep the two implementations in sync.
(function registerContentSearch(global) {
  /**
   * @typedef {object} SheetMatch
   * @property {string} name Sheet name as given (stringified).
   * @property {number} index Position of the sheet in the input list.
   * @property {number} rank 0: exact, 1: prefix, 2: substring, 3: empty query.
   * @property {number} matchIndex Offset of the match in the normalized name.
   */

  /**
   * Folds a value into the form used for comparisons.
   *
   * @param {unknown} value
   * @returns {string}
   */
  function normalize(value) {
    return String(value ?? '')
      .normalize('NFKC')
      .trim()
      .toLocaleLowerCase('ja-JP');
  }

  /**
   * @param {string} name Normalized sheet name.
   * @param {string} query Normalized query.
   * @returns {Pick<SheetMatch, 'rank' | 'matchIndex'> | null}
   */
  function classifyMatch(name, query) {
    if (!query) return { rank: 3, matchIndex: -1 };
    if (name === query) return { rank: 0, matchIndex: 0 };
    if (name.startsWith(query)) return { rank: 1, matchIndex: 0 };

    const matchIndex = name.indexOf(query);
    return matchIndex >= 0 ? { rank: 2, matchIndex } : null;
  }

  /**
   * @param {SheetMatch} left
   * @param {SheetMatch} right
   * @returns {number}
   */
  function compareMatches(left, right) {
    return left.rank - right.rank ||
      left.matchIndex - right.matchIndex ||
      left.name.length - right.name.length ||
      left.index - right.index;
  }

  /**
   * Returns the sheets matching `query`, best match first. An empty query
   * matches every sheet and keeps the sheet order.
   *
   * @param {unknown[]} sheets
   * @param {unknown} query
   * @returns {SheetMatch[]}
   */
  function searchSheets(sheets, query) {
    const normalizedQuery = normalize(query);

    const matches = sheets.flatMap((rawName, index) => {
      const name = String(rawName);
      const match = classifyMatch(normalize(name), normalizedQuery);
      return match ? [{ name, index, ...match }] : [];
    });

    return normalizedQuery ? matches.sort(compareMatches) : matches;
  }

  global.SheetFinder ||= {};
  global.SheetFinder.contentSearch = { normalize, searchSheets };
})(globalThis);
