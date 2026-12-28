import { stateManager } from '../core/state-manager.js';
import { SPEED_LIMITS } from '../shared/constants.js';
import { YouTubeHandler } from '../site-handlers/youtube-handler.js';
import * as dom from '../utils/dom-utils.js';
import { logger } from '../utils/logger.js';
import { getBaseURL } from '../utils/url.js';

/**
 * Event management system for Video Speed Controller
 *
 * @typedef {import('../core/video-controller.js').VideoController} VideoController
 * @typedef {import('../core/config.js').VideoSpeedConfig} VideoSpeedConfig
 */

window.VSC = window.VSC || {};

/**
 * Whether a pointer or click event came from a VSC controller. Inside another
 * component's shadow root, a document listener sees event.target retargeted to that
 * component's host; composedPath() still holds the controller.
 * @param {Event} event
 * @returns {boolean}
 */
function isControllerEvent(event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.length > 0) {
    return path.some((node) => node?.localName === 'vsc-controller');
  }

  return Boolean(event.target?.closest?.('vsc-controller'));
}

export class EventManager {
  /**
   * @param {VideoSpeedConfig} config - config handler
   */
  constructor(config, actionHandler) {
    this.config = config;
    this.actionHandler = actionHandler;
    this.listeners = new Map();
    this.coolDown = false;

    // ratechange is not composed: it stops at a shadow root, so the document listener
    // never sees it for media inside one. Shadow roots that hold a controlled video get
    // their own listener, counted per controller.
    this.shadowRateCounts = new Map();
    this.rateChangeHandler = (event) => this.handleRateChange(event);

    // Event deduplication to prevent duplicate key processing
    this.lastKeyEventSignature = null;

    // UPSTREAM: Fight detection — track how many times a site resets our speed.
    // MyNote: We don't use fight-back; our adjustSpeed handles external ratechanges
    // by always restoring the saved speed. These fields exist for upstream parity.
    // If we ever face aggressive sites that cause rapid back-and-forth stuttering,
    // upstream's approach is to surrender after MAX_FIGHT_COUNT attempts.
    this.fightCount = 0;
    this.fightTimer = null;

    // UPSTREAM: User gesture tracking — timestamp of the last user interaction we
    // did NOT handle (click on page UI, unhandled key). A ratechange arriving within
    // USER_GESTURE_WINDOW_MS of this is treated as intentional and accepted
    // immediately rather than fought.
    // MyNote: We don't use this either since we always force saved speed. But if we
    // ever want to let users use native site controls (e.g. YouTube's speed menu),
    // this is the mechanism to detect that.
    this.lastUserInteractionAt = 0;
  }

  /**
   * Set up all event listeners
   * @param {Document} document - Document to attach events to
   */
  setupEventListeners(document) {
    this.setupKeyboardShortcuts(document);
    this.setupRateChangeListener(document);
    this.setupUserGestureListener(document);
  }

  /**
   * Set up keyboard shortcuts
   * @param {Document} document - Document to attach events to
   */
  setupKeyboardShortcuts(document) {
    const docs = [document];

    try {
      if (dom.inIframe()) {
        docs.push(window.top.document);
      }
    } catch {
      // Cross-origin iframe - ignore
    }

    docs.forEach((doc) => {
      const keyDownHandler = (event) => this.handleKeyDown(event);
      const keyUpHandler = (event) => this.handleKeyUp(event);

      doc.addEventListener('keydown', keyDownHandler, true);
      doc.addEventListener('keyup', keyUpHandler, true);

      // Store reference for cleanup
      if (!this.listeners.has(doc)) {
        this.listeners.set(doc, []);
      }
      this.listeners.get(doc).push({
        type: 'keydown',
        handler: keyDownHandler,
        useCapture: true,
      });
    });
  }

  /**
   * Handle keyup events
   * @param {KeyboardEvent} event - Keyboard event
   * @private
   */
  handleKeyUp(event) {
    // Same check as keydown: with exclusive keys, the page's own keyup listeners on a
    // text field would miss the key.
    if (dom.isTypingContext(dom.keyOrigin(event), event.key)) {
      return;
    }

    const actionItem = this.config.getActionByKeyEvent(event);

    if (actionItem) {
      const wasHandled = this.actionHandler.runAction({ actionItem, event, isKeyUp: true });
      if (!wasHandled) {
        return; // Let it go through normally
      }

      if (this.config.settings.exclusiveKeys) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
  }

  /**
   * Handle keydown events
   * @param {KeyboardEvent} event - Keyboard event
   * @private
   */
  handleKeyDown(event) {
    const { key } = event;

    // IME composition guard (CJK input). Chrome reports key 'Process' where
    // older engines used the deprecated keyCode 229.
    if (event.isComposing || event.key === 'Process') {
      return;
    }

    // Dead key guard (e.g. ^ on French keyboard, Alt+U on macOS for diaeresis)
    // Allow through if the key matches a configured binding (e.g. Alt+U = skip_undo)
    if (event.key === 'Dead' && !this.config.getActionByKeyEvent(event)) {
      return;
    }

    logger.verbose(`Processing keydown event: key=${event.key}, code=${event.code}`);

    // Event deduplication - prevent same key event from being processed multiple times
    const eventSignature = `${key}_${event.timeStamp}_${event.type}`;

    if (this.lastKeyEventSignature === eventSignature) {
      return;
    }

    this.lastKeyEventSignature = eventSignature;

    // Ignore keydown event if typing in an input box
    if (dom.isTypingContext(dom.keyOrigin(event), event.key)) {
      return false;
    }

    // Ignore keydown event if no media elements are present
    const mediaElements = stateManager.getControlledElements();
    if (!mediaElements.length) {
      return false;
    }

    const actionItem = this.config.getActionByKeyEvent(event);

    if (actionItem) {
      const wasHandled = this.actionHandler.runAction({ actionItem, event });
      if (!wasHandled) {
        return; // Let it go through normally
      }

      if (this.config.settings.exclusiveKeys) {
        event.preventDefault();
        event.stopPropagation();
      }
    } else {
      // UPSTREAM: Unhandled key — could be a site shortcut (e.g. YouTube's < > speed keys).
      // Mark as user interaction so an immediately-following ratechange is accepted.
      this.lastUserInteractionAt = event.timeStamp;
      logger.debug(`No key binding found for keyCode: ${key}`);
    }

    return false;
  }

  /**
   * UPSTREAM: Track user interactions that originate outside the VSC controller.
   * Clicks on YouTube's speed menu (or any site's native speed UI) land here.
   * Unhandled keyboard events (e.g. YouTube's < > shortcuts) land in handleKeyDown.
   * Both update lastUserInteractionAt so handleRateChange can distinguish
   * intentional speed changes from automatic site-initiated resets.
   * @param {Document} document
   * @private
   */
  setupUserGestureListener(document) {
    const gestureHandler = (event) => {
      if (isControllerEvent(event)) {
        return;
      }
      this.lastUserInteractionAt = event.timeStamp;
    };

    // pointerdown as well as click: a press-and-hold boost starts while the
    // button is still down, and click only fires on release.
    for (const type of ['click', 'pointerdown']) {
      document.addEventListener(type, gestureHandler, true);

      if (!this.listeners.has(document)) {
        this.listeners.set(document, []);
      }
      this.listeners.get(document).push({ handler: gestureHandler, type, useCapture: true });
    }
  }

  /**
   * Set up rate change event listener
   * @param {Document} document - Document to attach events to
   */
  setupRateChangeListener(document) {
    document.addEventListener('ratechange', this.rateChangeHandler, true);

    // Store reference for cleanup
    if (!this.listeners.has(document)) {
      this.listeners.set(document, []);
    }
    this.listeners.get(document).push({
      type: 'ratechange',
      handler: this.rateChangeHandler,
      useCapture: true,
    });
  }

  /**
   * Listen for ratechange on the shadow root that holds a controlled video.
   * @param {Node} root - The video's getRootNode()
   * @returns {ShadowRoot|null} the root now listened on, for unobserveShadowRateChange()
   */
  observeShadowRateChange(root) {
    if (!(root instanceof ShadowRoot)) {
      return null;
    }

    const count = this.shadowRateCounts.get(root) ?? 0;
    if (count === 0) {
      root.addEventListener('ratechange', this.rateChangeHandler, true);
    }
    this.shadowRateCounts.set(root, count + 1);

    return root;
  }

  /** @param {ShadowRoot|null} root - What observeShadowRateChange() returned */
  unobserveShadowRateChange(root) {
    const count = root && this.shadowRateCounts.get(root);
    if (!count) {
      return;
    }

    if (count > 1) {
      this.shadowRateCounts.set(root, count - 1);
      return;
    }

    root.removeEventListener('ratechange', this.rateChangeHandler, true);
    this.shadowRateCounts.delete(root);
  }

  /**
   * Handle rate change events
   * @param {Event} event - Rate change event
   * @private
   */
  handleRateChange(event) {
    // Upstream later replaced this fight-back model with a formal state machine
    // (SpeedArbiter); we skipped it. See docs/upstream-bookmarks/26cbf2d-speed-arbitration.md.

    // UPSTREAM: Cooldown-based fight-back. When cooldown is active (we just set
    // speed ourselves), block external ratechanges and restore our speed.
    // MyNote: We don't use cooldown/CustomEvent tagging. Our adjustSpeed handles
    // external ratechanges by always restoring the saved speed, which self-terminates
    // after one extra cycle (setting playbackRate to the same value doesn't fire
    // ratechange). Upstream needs cooldown because their setSpeed dispatches a
    // CustomEvent and updates lastSpeed before touching playbackRate — without
    // cooldown, handleRateChange would misclassify their own change as external.
    // if (this.coolDown) {
    //   logger.debug('Rate change event blocked by cooldown');
    //   const video = event.composedPath ? event.composedPath()[0] : event.target;
    //   if (video.readyState < 1) {
    //     logger.debug('Skipping cooldown fight-back during video init (readyState < 1)');
    //     return;
    //   }
    //   if (video.vsc && this.config.settings.lastSpeed !== null) {
    //     const authoritativeSpeed = this.config.settings.lastSpeed;
    //     if (Math.abs(video.playbackRate - authoritativeSpeed) > 0.01) {
    //       logger.info(
    //         `Restoring speed during cooldown from external ${video.playbackRate} to authoritative ${authoritativeSpeed}`
    //       );
    //       this.siteHandlerManager.handleSpeedChange(video, authoritativeSpeed);
    //     }
    //   }
    //   event.stopImmediatePropagation();
    //   return;
    // }

    // Get the actual video element (handle shadow DOM)
    const video = event.composedPath ? event.composedPath()[0] : event.target;

    // Skip if no VSC controller attached
    if (!video.vsc) {
      logger.debug('Skipping ratechange - no VSC controller attached');
      return;
    }

    // Check if this is our own event
    if (event.detail && event.detail.origin === 'videoSpeed') {
      logger.debug('Ignoring extension-originated rate change');
      return;
    }

    // Ignore external ratechanges during video initialization
    if (video.readyState < 1) {
      logger.debug('Ignoring external ratechange during video initialization (readyState < 1)');
      return;
    }

    const rawExternalRate = typeof video.playbackRate === 'number' ? video.playbackRate : NaN;

    // Ignore spurious external ratechanges below our supported MIN to avoid persisting clamped 0.07
    const min = SPEED_LIMITS.MIN;
    // Use <= to also catch values that Chrome already clamped to MIN (e.g., site set 0)
    if (!isNaN(rawExternalRate) && rawExternalRate <= min) {
      logger.debug(`Ignoring external ratechange below MIN: raw=${rawExternalRate}, MIN=${min}`);
      return;
    }

    // UPSTREAM: Fight-back with gesture detection and surrender.
    // MyNote: We don't use this. Our adjustSpeed restores saved speed for all
    // external ratechanges unconditionally. Two reasons upstream uses this instead:
    // 1. Surrender: after MAX_FIGHT_COUNT rapid resets, stop fighting to avoid
    //    stuttering on aggressive sites (DRM players, ad segments forcing 1x).
    // 2. Gesture detection: if user clicked/typed within USER_GESTURE_WINDOW_MS,
    //    accept the change as intentional (lets native site controls work).
    // If we ever face either issue, this is the mechanism to enable.
    // const authoritativeSpeed = this.config.settings.lastSpeed;
    // if (authoritativeSpeed && Math.abs(video.playbackRate - authoritativeSpeed) > 0.01) {
    //   const timeSinceGesture = event.timeStamp - this.lastUserInteractionAt;
    //   const isUserGesture = timeSinceGesture < EventManager.USER_GESTURE_WINDOW_MS;
    //   if (isUserGesture) {
    //     logger.info(
    //       `Accepting site speed change as user-intentional (gesture ${timeSinceGesture}ms ago): ${video.playbackRate}`
    //     );
    //     this.fightCount = 0;
    //     if (this.fightTimer) {
    //       clearTimeout(this.fightTimer);
    //       this.fightTimer = null;
    //     }
    //     this.lastUserInteractionAt = 0;
    //     if (this.actionHandler) {
    //       this.actionHandler.adjustSpeed(video, video.playbackRate);
    //     }
    //     return;
    //   }
    //   this.fightCount++;
    //   if (this.fightTimer) {
    //     clearTimeout(this.fightTimer);
    //   }
    //   this.fightTimer = setTimeout(() => {
    //     this.fightCount = 0;
    //     this.fightTimer = null;
    //   }, EventManager.FIGHT_WINDOW_MS);
    //   if (this.fightCount >= EventManager.MAX_FIGHT_COUNT) {
    //     logger.info(
    //       `Fight detection: surrendering after ${this.fightCount} resets. Accepting site speed ${video.playbackRate}`
    //     );
    //     this.fightCount = 0;
    //     // Fall through to accept the external change below
    //   } else {
    //     const cooldown = Math.min(
    //       EventManager.BASE_COOLDOWN_MS * Math.pow(2, this.fightCount - 1),
    //       EventManager.MAX_COOLDOWN_MS
    //     );
    //     logger.info(
    //       `Fight detection: attempt ${this.fightCount}/${EventManager.MAX_FIGHT_COUNT}, re-applying ${authoritativeSpeed} (cooldown ${cooldown}ms)`
    //     );
    //     this.siteHandlerManager.handleSpeedChange(video, authoritativeSpeed);
    //     this.refreshCoolDown(cooldown);
    //     event.stopImmediatePropagation(); // UPSTREAM: kept — active override, block site handler
    //     return;
    //   }
    // }

    if (this.isTemporaryNativeBoost(video, event)) {
      logger.info(`Accepting temporary native boost: ${video.playbackRate}`);
      video.vsc?.setSpeedVal(video.playbackRate);
      return;
    }

    this.actionHandler?.adjustSpeed(video, video.playbackRate, {
      source: 'external',
    });
  }

  /**
   * A site-driven speed increase that arrived mid-gesture, i.e. YouTube's
   * press-and-hold 2x. Accepting it leaves the site's rate in place instead of
   * restoring the saved speed, and never persists — the site puts the old rate
   * back on release.
   *
   * Scoped to YouTube: a held pointer elsewhere can change rate for reasons
   * that aren't user intent (scrub-preview players adjust rate while dragging).
   * @param {HTMLMediaElement} video
   * @param {Event} event - the ratechange event, for its timeStamp
   * @returns {boolean}
   */
  isTemporaryNativeBoost(video, event) {
    if (!YouTubeHandler.matches()) {
      return false;
    }

    if (event.timeStamp - this.lastUserInteractionAt > EventManager.USER_GESTURE_WINDOW_MS) {
      return false;
    }

    // Upward only: a drop toward 1.0 is the site resetting us, not a boost. Compare with
    // this video's own speed: the site's saved speed may belong to another video.
    const url = getBaseURL(video.currentSrc || video.src);
    const ownSpeed = video.vsc?.sessionSpeed ?? (this.config.settings.sources[url]?.speed || 1);
    return video.playbackRate > ownSpeed;
  }

  /**
   * Start cooldown period to prevent event spam
   */
  refreshCoolDown(duration = EventManager.COOLDOWN_MS) {
    logger.debug(`Begin refreshCoolDown (${duration}ms)`);

    if (this.coolDown) {
      clearTimeout(this.coolDown);
    }

    this.coolDown = setTimeout(() => {
      this.coolDown = false;
    }, duration);

    logger.debug('End refreshCoolDown');
  }

  /**
   * Show controller temporarily
   * @param {Element} controller - Controller element
   */
  showController(controller) {
    // A flash answers the user's action, so only the user's own hide (V) refuses it.
    // startHidden is a resting state the timed flash returns to.
    if (controller.classList.contains('vsc-manual') && controller.classList.contains('vsc-hidden')) {
      return;
    }

    // A visible controller already shows the change. Read what is rendered:
    // startHidden hides through --visibility, not vsc-hidden. One mid-flash is visible
    // only through vsc-show, so it re-arms the timer.
    const style = getComputedStyle(controller);
    const visible = style.display !== 'none' && style.visibility !== 'hidden';
    if (visible && !controller.classList.contains('vsc-show')) {
      return;
    }

    logger.debug('Flashing hidden controller');
    this.actionHandler?.blinkController(controller, 2000);
  }

  /**
   * Clean up all event listeners
   */
  cleanup() {
    this.listeners.forEach((eventList, doc) => {
      eventList.forEach(({ type, handler, useCapture }) => {
        try {
          doc.removeEventListener(type, handler, useCapture);
        } catch (e) {
          logger.warn(`Failed to remove event listener: ${e.message}`);
        }
      });
    });

    this.listeners.clear();

    for (const root of this.shadowRateCounts.keys()) {
      root.removeEventListener('ratechange', this.rateChangeHandler, true);
    }
    this.shadowRateCounts.clear();

    if (this.coolDown) {
      clearTimeout(this.coolDown);
      this.coolDown = false;
    }

    if (this.fightTimer) {
      clearTimeout(this.fightTimer);
      this.fightTimer = null;
    }
    this.fightCount = 0;
  }
}

// UPSTREAM: Time window (ms) after a user interaction in which an external ratechange
// is treated as user-intentional (site native controls) rather than fought back.
EventManager.USER_GESTURE_WINDOW_MS = 300;

// Cooldown duration (ms) for ratechange handling; doubles each fight-back retry
EventManager.COOLDOWN_MS = 200;

// UPSTREAM: Also aliased as BASE_COOLDOWN_MS for fight-back exponential backoff
EventManager.BASE_COOLDOWN_MS = EventManager.COOLDOWN_MS;

// UPSTREAM: Maximum cooldown duration (ms) during fight-back backoff
EventManager.MAX_COOLDOWN_MS = 2000;

// UPSTREAM: Fight detection — surrender after this many rapid site-initiated resets
EventManager.MAX_FIGHT_COUNT = 5;

// UPSTREAM: Fight detection — reset fight count after this quiet period (ms)
EventManager.FIGHT_WINDOW_MS = EventManager.MAX_COOLDOWN_MS + 1000;

// Create singleton instance
window.VSC.EventManager = EventManager;
