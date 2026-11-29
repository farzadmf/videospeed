/**
 * Content Bridge — ISOLATED world thin bridge for chrome.* API access.
 *
 * Runs at document_start. Communicates with inject.js (MAIN world) via
 * CustomEvents on document.documentElement.
 *
 * Settings handshake:
 *   1. Bridge registers VSC_REQUEST_SETTINGS listener SYNCHRONOUSLY (before
 *      any async work) so it can never miss the MAIN world's request.
 *   2. Bridge kicks off async work (storage read + shadow CSS fetch) in parallel.
 *   3. When MAIN world fires VSC_REQUEST_SETTINGS, the listener waits for the
 *      async work to finish, then responds with VSC_SETTINGS_READY.
 *
 * Once disabled, a document stays inactive until reload: the popup asks for a
 * reload, and a live re-init would reuse the settings snapshot from page load.
 */
import { INVENTORY_EVENT, INVENTORY_PORT, MESSAGE_TYPES } from '../shared/constants.js';
import { applyChanges, pageChanges, pageSettings, rememberSpeedOn } from '../shared/runtime-settings.js';
import { isBlacklisted } from '../utils/blacklist.js';

// Speed limits for page→bridge write validation.
// Duplicated from constants.js (ISOLATED world can't import page modules).
const SPEED_MIN = 0.07;
const SPEED_MAX = 16;

const docEl = document.documentElement;
let bridgeInitialized = false;

// 'pending' until the handshake answers; 'inactive' once aborted or disabled.
let bridgeState = 'pending';

// Sync storage as of the latest change; null until the startup read lands.
let stored = null;

// Set by any enabled toggle involving false, even one that lands before the
// handshake: the settings snapshot read at load no longer holds.
let disabledForDocument = false;

// Open popup inventory ports to this frame.
let inventoryPorts = 0;

function dispatchAbort() {
  docEl.dispatchEvent(new CustomEvent('VSC_SETTINGS_READY', { detail: { abort: true } }));
}

function init() {
  try {
    // Double-injection guard (module-level flag resets on page navigation)
    if (bridgeInitialized) {
      return;
    }
    bridgeInitialized = true;

    // about: documents (blank, srcdoc) have no site URL to check rules
    // against. Fail closed rather than run on a disabled site's child frame.
    if (location.protocol === 'about:') {
      bridgeState = 'inactive';
      docEl.addEventListener('VSC_REQUEST_SETTINGS', dispatchAbort, { once: true });
      return;
    }

    // Kick off settings read early (cheap), but defer shadow CSS fetch
    // until the MAIN world actually requests settings — no point fetching
    // CSS on pages that never initialize a controller.
    const settingsReady = chrome.runtime?.id
      ? chrome.storage.sync.get(null).then(
          (snapshot) => {
            stored = snapshot;
          },
          (error) => {
            console.error('[VSC] Initial settings load failed:', error);
          }
        )
      : Promise.resolve();

    // Register listener SYNCHRONOUSLY so we never miss the MAIN world's request.
    docEl.addEventListener(
      'VSC_REQUEST_SETTINGS',
      async () => {
        const payload = await buildPayload(settingsReady);
        bridgeState = payload.abort ? 'inactive' : 'active';
        docEl.dispatchEvent(new CustomEvent('VSC_SETTINGS_READY', { detail: payload }));

        // A popup that connected while the page was still loading sent its start
        // before MAIN was listening. MAIN asks for settings only once it listens.
        if (bridgeState === 'active' && inventoryPorts > 0) {
          docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: MESSAGE_TYPES.INVENTORY_START } }));
        }
      },
      { once: true }
    );

    // Set up ongoing listeners (these don't depend on the payload)
    setupOngoingListeners();
  } catch (error) {
    console.error('[VSC] Bridge init failed:', error);
  }
}

/** Hostnames of the pages this frame is embedded in, nearest first. */
function ancestorHostnames() {
  const hostnames = [];
  for (const origin of location.ancestorOrigins ?? []) {
    try {
      hostnames.push(new URL(origin).hostname);
    } catch {
      // A sandboxed or opaque ancestor reports the origin "null". URL.canParse needs
      // Chrome 120; we support 111.
    }
  }

  return hostnames;
}

async function buildPayload(settingsReady) {
  await settingsReady;

  if (!stored) {
    return { abort: true };
  }

  const disabled = disabledForDocument || stored.enabled === false;

  // A player in a frame has its own hostname, so a blocked site around it would never
  // match. This world's Location is out of the page's reach.
  const hostnames = [location.hostname, ...ancestorHostnames()];
  const blacklisted = hostnames.some((hostname) => isBlacklisted(stored.blacklist, hostname));

  if (disabled || blacklisted) {
    return { abort: true };
  }

  const settings = pageSettings(stored, location.hostname);

  const getSound = (name) => (chrome.runtime?.id ? chrome.runtime.getURL(`assets/sounds/${name}`) : '');
  const soundUrls = {
    beep: getSound('beep.oga'),
    cartoon_blinking_01: getSound('cartoon_blinking_01.oga'),
    cartoon_blinking_02: getSound('cartoon_blinking_02.oga'),
    game_start: getSound('game_start.oga'),
    new_notification: getSound('new_notification.oga'),
    pop_01: getSound('pop_01.oga'),
    pop_02: getSound('pop_02.oga'),
  };

  return { settings, soundUrls };
}

function setupOngoingListeners() {
  // --- Storage change relay + lifecycle ---
  chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== 'sync') {
      return;
    }

    const before = stored;
    if (stored) {
      stored = applyChanges(stored, changes);
    }

    // Lifecycle: only the popup's enabled toggle triggers teardown. Options
    // page never writes `enabled`, so saving options can't trigger lifecycle —
    // it only relays settings via VSC_STORAGE_CHANGED below. blacklist changes
    // and re-enabling take effect on next page load.
    const enabledChange = changes.enabled;
    if (enabledChange?.oldValue === false || enabledChange?.newValue === false) {
      disabledForDocument = true;
    }
    if (enabledChange?.newValue === false) {
      bridgeState = 'inactive';
      docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: MESSAGE_TYPES.TEARDOWN } }));
      return;
    }
    if (bridgeState !== 'active') {
      return;
    }

    const visibleChanges = pageChanges(before, stored, location.hostname);
    if (visibleChanges) {
      docEl.dispatchEvent(new CustomEvent('VSC_STORAGE_CHANGED', { detail: visibleChanges }));
    }
  });

  // --- Popup inventory port ---
  // The popup connects once per tab with no frameId, so this fires in every frame.
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== INVENTORY_PORT) {
      return;
    }

    // Disabled for this document: stay silent rather than report an empty frame.
    if (bridgeState === 'inactive') {
      port.disconnect();
      return;
    }

    const onInventory = (event) => port.postMessage(event.detail);
    docEl.addEventListener(INVENTORY_EVENT, onInventory);
    inventoryPorts += 1;

    port.onMessage.addListener((message) => {
      docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: message }));
    });

    // Closing the popup disconnects every frame, which is how reporting stops. Stop
    // only once the last port is gone, so one closing does not silence another.
    port.onDisconnect.addListener(() => {
      docEl.removeEventListener(INVENTORY_EVENT, onInventory);
      inventoryPorts -= 1;

      if (inventoryPorts === 0) {
        docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: MESSAGE_TYPES.INVENTORY_STOP } }));
      }
    });

    docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: MESSAGE_TYPES.INVENTORY_START } }));
  });

  // --- Popup/background message relay ---
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // Only the top frame answers: sendMessage broadcasts to every frame, and
    // MAIN reports the hub-wide count, so extra frames would race conflicting
    // replies into the popup's single callback.
    if (request?.type === MESSAGE_TYPES.STATUS) {
      if (window !== window.top) {
        return;
      }

      // MAIN is torn down or never started; answer for it so the popup shows
      // "disabled" rather than stale counts or "unreachable".
      if (bridgeState === 'inactive') {
        sendResponse({ abort: true, controllerCount: 0, initialized: false });
        return;
      }

      const onReply = (e) => {
        docEl.removeEventListener('VSC_STATUS_REPLY', onReply);
        sendResponse(e.detail);
      };
      docEl.addEventListener('VSC_STATUS_REPLY', onReply);

      docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: request }));

      return true; // keep the channel open for the async sendResponse
    }

    if (bridgeState !== 'inactive') {
      docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: request }));
    }
  });

  // --- Storage write-back from MAIN world ---
  const handleWriteStorage = (e) => {
    try {
      if (bridgeState !== 'active') {
        return;
      }

      const data = e.detail;
      if (!data || typeof data !== 'object') {
        return;
      }

      // The stored rememberSpeed decides, not the page: page script can fire this
      // event too. Rounded to the two decimals the page script uses for speeds.
      const speed = data.lastSpeed;
      if (rememberSpeedOn(stored) && typeof speed === 'number' && Number.isFinite(speed)) {
        const lastSpeed = Math.round(Math.min(Math.max(speed, SPEED_MIN), SPEED_MAX) * 100) / 100;
        chrome.storage.sync.set({ lastSpeed });
      }

      // This site's speed goes to the background, the one writer of the shared map.
      // Only a number crosses: the background takes the site from this frame's URL.
      if ('siteSpeed' in data) {
        const speed = data.siteSpeed;
        if (typeof speed === 'number' && Number.isFinite(speed)) {
          chrome.runtime.sendMessage({
            speed: Math.min(Math.max(speed, SPEED_MIN), SPEED_MAX),
            type: MESSAGE_TYPES.SET_SITE_SPEED,
          });
        }
      }
    } catch (err) {
      if (err.message?.includes('Extension context invalidated')) {
        docEl.removeEventListener('VSC_WRITE_STORAGE', handleWriteStorage);
      }
    }
  };
  docEl.addEventListener('VSC_WRITE_STORAGE', handleWriteStorage);
}

init();
