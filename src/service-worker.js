const SHEETS_URL_PREFIX = 'https://docs.google.com/spreadsheets/';
const TOGGLE_COMMAND = 'toggle-sheet-finder';
const RELAYED_MESSAGE_TYPES = new Set(['GET_SHEETS', 'ACTIVATE_SHEET']);

/**
 * @param {string} code
 * @param {string} message
 * @returns {{ ok: false, code: string, message: string }}
 */
function failure(code, message) {
  return { ok: false, code, message };
}

/**
 * @param {chrome.tabs.Tab | undefined} tab
 * @returns {boolean}
 */
function isGoogleSheetsTab(tab) {
  return typeof tab?.url === 'string' && tab.url.startsWith(SHEETS_URL_PREFIX);
}

/** @returns {Promise<chrome.tabs.Tab | null>} */
async function getActiveSheetsTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return isGoogleSheetsTab(tab) ? tab : null;
}

/**
 * Forwards `message` to the content script of the active Google Sheets tab
 * and resolves with its response, or with a failure describing why none
 * arrived.
 *
 * @param {{ type: string }} message
 * @returns {Promise<any>}
 */
async function relayToActiveSheet(message) {
  const tab = await getActiveSheetsTab();
  if (!tab?.id) {
    return failure('NOT_SHEETS_TAB', 'Google Sheetsを開いたタブをアクティブにしてください。');
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, message);
    return response || failure(
      'EMPTY_RESPONSE',
      'Google Sheetsから応答がありませんでした。ページを再読み込みしてください。',
    );
  } catch {
    return failure(
      'CONTENT_SCRIPT_UNAVAILABLE',
      'シート画面を読み取れませんでした。Google Sheetsを再読み込みしてください。',
    );
  }
}

/**
 * Asks the active Sheets tab to toggle its overlay. Fire-and-forget: failures
 * are deliberately ignored.
 */
function toggleActiveSheetOverlay() {
  relayToActiveSheet({ type: 'TOGGLE_OVERLAY' }).catch(() => {});
}

chrome.action.onClicked.addListener(() => {
  toggleActiveSheetOverlay();
});

chrome.commands.onCommand.addListener((command) => {
  if (command === TOGGLE_COMMAND) toggleActiveSheetOverlay();
});

/**
 * @param {{ type: string, name?: unknown }} message
 * @param {(response: any) => void} sendResponse
 * @returns {Promise<void>}
 */
async function respondToRelayedMessage(message, sendResponse) {
  if (message.type === 'ACTIVATE_SHEET' && typeof message.name !== 'string') {
    sendResponse(failure('INVALID_SHEET_NAME', '移動先のシート名が不正です。'));
    return;
  }
  sendResponse(await relayToActiveSheet(message));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'TOGGLE_OVERLAY') {
    toggleActiveSheetOverlay();
    return undefined;
  }

  if (!RELAYED_MESSAGE_TYPES.has(message?.type)) return undefined;

  respondToRelayedMessage(message, sendResponse);
  // Keep the channel open for the asynchronous response.
  return true;
});
