import { stateManager } from '../core/state-manager.js';
import { SPEED_LIMITS } from '../shared/constants.js';
import { DragHandler } from '../ui/drag-handler.js';
import { logger } from '../utils/logger.js';
import { getBaseURL } from '../utils/url.js';

/**
 * Action handling system for Video Speed Controller
 *
 * @typedef {import('./video-controller.js').VideoController} VideoController
 * @typedef {import('./config.js').VideoSpeedConfig} VideoSpeedConfig
 * @typedef {import('../utils/event-manager.js').EventManager} EventManager
 */

window.VSC = window.VSC || {};

/**
 * @param {string|Object} actionItem - A built-in action name (blink, drag, ...) with no
 *   binding, or a key binding with its action and values
 * @returns {{actionName: string, value: *, value2: *}}
 */
function parseActionItem(actionItem) {
  if (typeof actionItem === 'string') {
    return { actionName: actionItem, value: undefined, value2: undefined };
  }

  return {
    actionName: actionItem.action.name,
    value: actionItem.value || actionItem.action.value,
    value2: actionItem.value2 || actionItem.action.value2,
  };
}

export class ActionHandler {
  /**
   * @param {VideoSpeedConfig} config - Config handler
   * @param {EventManager} eventManager - Event manager
   */
  constructor({ config, eventManager, siteHandlerManager }) {
    this.config = config;
    this.eventManager = eventManager;
    this.siteHandlerManager = siteHandlerManager;
  }

  /**
   * Execute an action on media elements
   * @param {string} action - Action to perform
   * @param {*} value - Action value
   * @param {Event} event - Event object (optional)
   */
  runAction({ actionItem, event, wrapperDiv = null, isKeyUp = false }) {
    logger.debug('runAction Begin:', actionItem);

    const mediaTags = stateManager.getControlledElements();

    const { actionName, value, value2 } = parseActionItem(actionItem);

    if (actionName === 'drag') {
      const draggable = event.target.closest('.draggable');
      return this.executeAction({ actionName, value, value2, video: draggable, event, wrapperDiv });
    }

    // Get the controller that was used if called from a button press event
    let targetController = null;
    if (event) {
      targetController = event.target.getRootNode().host;
    }

    // Return true (meaning: "we handled it") if the action applied to at least one of our media elements
    const result = mediaTags.some((video) => {
      const wrapperDiv = video.vsc?.wrapperDiv;

      if (!wrapperDiv) {
        return false; // We didn't handle it
      }

      // Don't change video speed if the video has a different controller
      // Only apply this check for button clicks (when targetController is set)
      if (event && targetController && targetController !== wrapperDiv) {
        return false; // We didn't handle it
      }

      if (!video.currentSrc && !video.src) {
        logger.debug('runAction not handling because src is empty', video);
        return false; // We didn't handle it
      }

      // display reads rendered visibility, so a flash first would make V hide
      // instead of show; blink flashes on its own.
      if (actionName !== 'display' && actionName !== 'blink') {
        this.eventManager.showController(wrapperDiv);
      }

      if (!video.classList.contains('vsc-cancelled')) {
        // MyNote: for keyup events, I assume that if we reach here, it means that we had an action
        //         that was handled by keydown, so returning true to indicate that it's a "VSC key".
        if (isKeyUp) {
          return true;
        }

        const handled = this.executeAction({ actionName, value, value2, video, event });
        if (handled && event instanceof KeyboardEvent && this.config.settings.flashOnShortcut) {
          video.vsc.flash();
        }
        return handled;
      }
    });

    logger.debug('runAction End');

    return result;
  }

  /**
   * Run one action on one named video, for a popup command. Unlike runAction it never
   * moves on to another video, and it reports whether the action took effect.
   * @param {Object} options
   * @param {string|Object} options.actionItem - As for runAction
   * @param {HTMLMediaElement|null} options.video - The target, or null when it is gone
   * @returns {Promise<'applied'|'refused'|'unknown-target'>}
   */
  async runActionOnVideo({ actionItem, video }) {
    if (!video?.isConnected || !video.vsc) {
      return 'unknown-target';
    }

    // runAction skips these too: a video with no source cannot play or change speed.
    if ((!video.currentSrc && !video.src) || video.classList.contains('vsc-cancelled')) {
      return 'refused';
    }

    const { actionName, value, value2 } = parseActionItem(actionItem);

    try {
      // Play returns a promise the autoplay policy can reject; awaiting it is the
      // only way to know the video actually started.
      const result = await this.executeAction({ actionName, value, value2, video });
      return result === false ? 'refused' : 'applied';
    } catch (error) {
      logger.debug(`[runActionOnVideo] ${actionName} refused: ${error.message}`);
      return 'refused';
    }
  }

  /**
   * Execute specific action on a video element
   * @param {string} action - Action to perform
   * @param {*} value - Action value
   * @param {HTMLMediaElement} video - Video element
   * @param {Event} e - Event object (optional)
   * @private
   */
  executeAction({ actionName, value, value2, video, event, wrapperDiv }) {
    const percent = (value * video.duration) / 100;
    const step = Math.min(value2 || 5, percent); // Only used for rewind and advance
    const source = 'action-handler';

    if (actionName.startsWith('fixspeed')) {
      const speedStr = actionName.split('_')[1];
      const speedValue = Number(`${speedStr[0]}.${speedStr[1]}`);
      this.adjustSpeed(video, speedValue, { source });
      return true;
    }

    switch (actionName) {
      case 'rewind':
        logger.debug('Rewind');
        this.seek(video, -step);
        return true;

      case 'advance':
        logger.debug('Fast forward');
        this.seek(video, step);
        return true;

      case 'faster':
        logger.debug('Increase speed');
        this.adjustSpeed(video, value, { relative: true, source });
        return true;

      case 'slower': {
        logger.debug('Decrease speed');
        this.adjustSpeed(video, -value, { relative: true, source });
        return true;
      }

      case 'reset': {
        logger.debug('Reset speed');
        const fastBinding = this.config.getActionByName('fast');
        this.resetSpeed(video, value, fastBinding?.value || fastBinding?.action?.value);
        return true;
      }

      case 'display': {
        logger.debug('Display action triggered');
        const wrapperDiv = video.vsc.wrapperDiv;

        // MyNote: this is checked in runAction, so do we need it here?!
        // if (!controller) {
        //   logger.error('No controller found for video');
        //   return;
        // }

        // Oppose what is rendered, not the vsc-hidden class: startHidden hides
        // via --visibility, so a plain toggle made the first press a no-op.
        const style = getComputedStyle(wrapperDiv);
        const isVisible = style.display !== 'none' && style.visibility !== 'hidden';
        wrapperDiv.classList.add('vsc-manual');
        wrapperDiv.classList.toggle('vsc-hidden', isVisible);

        // Clear any pending timers that might interfere with manual toggle
        // This prevents delays when manually hiding/showing the controller
        if (wrapperDiv.blinkTimeOut !== undefined) {
          clearTimeout(wrapperDiv.blinkTimeOut);
          wrapperDiv.blinkTimeOut = undefined;
        }

        // Remove vsc-show class immediately when manually hiding
        if (wrapperDiv.classList.contains('vsc-hidden')) {
          wrapperDiv.classList.remove('vsc-show');
          logger.debug('Removed vsc-show class for immediate manual hide');
        }

        return true;
      }

      case 'blink':
        logger.debug('Showing controller momentarily');
        this.blinkController(video.vsc.wrapperDiv, value);
        return true;

      case 'drag':
        DragHandler.handleDrag({ video, event, wrapperDiv });
        return true;

      case 'fast': {
        logger.debug('Preferred speed');
        const resetBinding = this.config.getActionByName('reset');
        this.resetSpeed(video, value, resetBinding?.value || resetBinding?.action?.value);
        return true;
      }

      case 'pause':
        return this.pause(video) ?? true;

      case 'muted':
        this.muted(video);
        return true;

      case 'vol_up':
        this.volumeUp(video, value);
        return true;

      case 'vol_down':
        this.volumeDown(video, value);
        return true;

      case 'mark':
        this.setMark(video);
        return true;

      case 'jump':
        this.jumpToMark(video);
        return true;

      case 'skip_do':
        logger.debug('Skip current segment');
        this.siteHandlerManager.getCurrentHandler().doSkip?.(video);
        return true;

      case 'skip_undo':
        logger.debug('Undo segment skip');
        this.siteHandlerManager.getCurrentHandler().undoSkip?.(video);
        return true;

      case 'pip_toggle':
        return this.togglePip(video);

      case 'SET_SPEED':
        logger.info('Setting speed to:', value);
        this.adjustSpeed(video, value, { source: 'action-handler' });
        return true;

      case 'ADJUST_SPEED':
        logger.info('Adjusting speed by:', value);
        this.adjustSpeed(video, value, { relative: true, source: 'action-handler' });
        return true;

      case 'RESET_SPEED': {
        logger.info('Resetting speed');
        const preferredSpeed = this.config.getSpeedStep('fast');
        this.adjustSpeed(video, preferredSpeed, { source: 'action-handler' });
        return true;
      }

      default:
        logger.warn(`Unknown action: ${actionName}`);
        return false;
    }
  }

  /**
   * Adjust video playback speed (absolute or relative)
   * Simplified to use proven working logic from setSpeed method
   *
   * @param {HTMLMediaElement} video - Target video element
   * @param {number} value - Speed value (absolute) or delta (relative)
   * @param {Object} options - Configuration options
   * @param {boolean} options.relative - If true, value is a delta; if false, absolute speed
   * @param {string} options.source - 'internal' (user action) or 'external' (site/other)
   */
  adjustSpeed(video, value, options = {}) {
    logger.withContext(video, () => {
      logger.debug('[adjustSpeed] started', value, video);

      const { relative = false, source = 'internal' } = options;

      const src = video?.currentSrc || video?.src;
      if (!src) {
        logger.debug('adjustSpeed called on video without source', video);
        return;
      }

      const url = getBaseURL(src);
      logger.debug('[adjustSpeed]', 'url', url);

      const savedSpeed = this.config.settings.sources[url]?.speed || 1;

      let targetSpeed;
      if (value === undefined || source === 'external') {
        // Restore this video's own speed: the site's saved speed may come from another
        // video on the page.
        targetSpeed = video.vsc?.sessionSpeed ?? savedSpeed;
        logger.debug('[adjustSpeed]', 'restoring session speed (undefined value or external source)');
      } else {
        if (relative) {
          const currentSpeed = video.playbackRate < 0.1 ? 0.0 : video.playbackRate;
          targetSpeed = currentSpeed + value;

          // Snap to 1.0x when crossing the 1.0 boundary
          if ((currentSpeed > 1.0 && targetSpeed < 1.0) || (currentSpeed < 1.0 && targetSpeed > 1.0)) {
            targetSpeed = 1.0;
          }

          logger.debug('[adjustSpeed]', 'relative value');
        } else {
          logger.debug('[adjustSpeed]', 'non-relative value');
          targetSpeed = value;
        }
      }

      targetSpeed = Math.min(Math.max(targetSpeed, SPEED_LIMITS.MIN), SPEED_LIMITS.MAX);
      const numericSpeed = Number(targetSpeed.toFixed(1));
      logger.debug('[adjustSpeed]', 'numericSpeed', numericSpeed);

      this.siteHandlerManager.handleSpeedChange(video, numericSpeed);

      video.vsc?.setSpeedVal(numericSpeed);

      // Only update speed when we manually change it using an action
      if (source === 'action-handler') {
        if (video.vsc) {
          video.vsc.sessionSpeed = numericSpeed;
        }

        logger.debug('[adjustSeped]', 'source is action-handler; saving', numericSpeed, 'for url', url);

        this.config.syncSpeedValue({
          speed: numericSpeed,
          url,
        });
      }

      logger.debug(`adjustSpeed finished: ${value}`);
    });
  }

  /**
   * Seek video by specified seconds
   * @param {HTMLMediaElement} video - Video element
   * @param {number} seekSeconds - Seconds to seek
   */
  seek(video, seekSeconds) {
    // Use site-specific seeking (handlers return true if they handle it)
    this.siteHandlerManager.handleSeek(video, seekSeconds);
  }

  /**
   * Toggle pause/play
   * @param {HTMLMediaElement} video - Video element
   */
  /**
   * @returns {Promise<void>|undefined} play()'s promise when resuming, which the browser
   *   rejects if its autoplay policy refuses playback
   */
  pause(video) {
    if (video.paused) {
      logger.debug('Resuming video');
      return video.play();
    }

    logger.debug('Pausing video');
    video.pause();
  }

  /**
   * Reset speed with toggle functionality
  /**
   * Reset speed with memory toggle functionality.
   *
   * Behavior:
   *   - Not at target → remember current speed, jump to target.
   *   - At target with memory → restore remembered speed, clear memory.
   *   - At target without memory → cross-toggle to the other action's speed
   *     (e.g. reset at 1.0x jumps to preferred speed, preferred at 1.8x jumps to reset speed).
   *
   * @param {HTMLMediaElement} video - Video element
   * @param {number} target - Target speed for this action
   * @param {number} [crossTarget] - Target speed of the paired action (for cross-toggle)
   */
  resetSpeed(video, target, crossTarget) {
    if (!video.vsc) {
      logger.warn('resetSpeed called on video without controller');
      return;
    }

    const currentSpeed = video.playbackRate;

    if (currentSpeed === target) {
      if (video.vsc.speedBeforeReset !== null) {
        // Restore remembered speed
        logger.info(`Restoring remembered speed: ${video.vsc.speedBeforeReset}`);
        const rememberedSpeed = video.vsc.speedBeforeReset;
        video.vsc.speedBeforeReset = null;
        // MyNote: upstream doesn't pass source here, but we need 'action-handler'
        // so the speed change persists to our per-URL storage.
        this.adjustSpeed(video, rememberedSpeed, { source: 'action-handler' });
      } else if (crossTarget && crossTarget !== target) {
        // Cross-toggle: jump to the paired action's target
        logger.info(`Cross-toggle from ${target} to ${crossTarget}`);
        video.vsc.speedBeforeReset = currentSpeed;
        this.adjustSpeed(video, crossTarget, { source: 'action-handler' });
      }
    } else {
      // Remember current speed and jump to target
      logger.info(`Remembering speed ${currentSpeed} and resetting to ${target}`);
      video.vsc.speedBeforeReset = currentSpeed;
      this.adjustSpeed(video, target, { source: 'action-handler' });
    }
  }

  /**
   * Toggle mute
   * @param {HTMLMediaElement} video - Video element
   */
  muted(video) {
    video.muted = video.muted !== true;
  }

  /**
   * Increase volume
   * @param {HTMLMediaElement} video - Video element
   * @param {number} value - Amount to increase
   */
  volumeUp(video, value) {
    video.volume = Math.min(1, (video.volume + value).toFixed(2));
  }

  /**
   * Decrease volume
   * @param {HTMLMediaElement} video - Video element
   * @param {number} value - Amount to decrease
   */
  volumeDown(video, value) {
    video.volume = Math.max(0, (video.volume - value).toFixed(2));
  }

  /**
   * Set time marker
   * @param {HTMLMediaElement} video - Video element
   */
  setMark(video) {
    logger.debug('Adding marker');
    video.vsc.mark = video.currentTime;
  }

  /**
   * Jump to time marker, or jump back to previous position if already at marker
   * @param {HTMLMediaElement} video - Video element
   */
  jumpToMark(video) {
    // eslint-disable-next-line eqeqeq -- intentional: catches both null and undefined
    if (video.vsc.mark == null || typeof video.vsc.mark !== 'number') {
      return;
    }

    const currentTime = video.currentTime;

    if (video.vsc.positionBeforeJump !== null && Math.abs(currentTime - video.vsc.mark) < 0.05) {
      // At the marker — toggle back to where we came from
      logger.debug('Jumping back to pre-marker position');
      video.currentTime = video.vsc.positionBeforeJump;
      video.vsc.positionBeforeJump = null;
    } else {
      // Jump to marker, remembering current position
      logger.debug('Jumping to marker');
      video.vsc.positionBeforeJump = currentTime;
      video.currentTime = video.vsc.mark;
    }
  }

  /**
   * Toggle PiP mode
   * @param {HTMLMediaElement} video - Video element
   */
  togglePip(video) {
    if (video.tagName !== 'VIDEO') {
      return false;
    }

    // Not document: the top frame also controls videos in same-origin frames.
    const doc = video.ownerDocument;
    if (doc.pictureInPictureElement === video) {
      return doc.exitPictureInPicture().then(() => true);
    }

    if (video.disablePictureInPicture) {
      return false;
    }

    // Returned so a popup command can report a refusal.
    return video.requestPictureInPicture().then(() => true);
  }

  /**
   * Show controller briefly
   * @param {HTMLElement} controller - Controller element
   * @param {number} duration - Duration in ms (default 2500)
   */
  blinkController(controller, duration) {
    if (controller.blinkTimeOut !== undefined) {
      clearTimeout(controller.blinkTimeOut);
    }

    // vsc-show outranks vsc-hidden and startHidden's --visibility (inject_new.css)
    controller.classList.add('vsc-show');
    logger.debug('Showing controller temporarily with vsc-show class');

    controller.blinkTimeOut = setTimeout(() => {
      controller.classList.remove('vsc-show');
      controller.blinkTimeOut = undefined;
      logger.debug('Removing vsc-show class after timeout');
    }, duration || 2500);
  }

  /**
   * Adjust video playback speed (absolute or relative)
   * Simplified to use proven working logic from setSpeed method
   *
   * @param {HTMLMediaElement} video - Target video element
   * @param {number} value - Speed value (absolute) or delta (relative)
   * @param {Object} options - Configuration options
   * @param {boolean} options.relative - If true, value is a delta; if false, absolute speed
   * @param {string} options.source - 'internal' (user action) or 'external' (site/other)
   */
  adjustSpeed_upstream(video, value, options = {}) {
    return logger.withContext(video, () => {
      const { relative = false, source = 'internal' } = options;

      // DEBUG: Log all adjustSpeed calls to trace the mystery
      logger.debug(`adjustSpeed called: value=${value}, relative=${relative}, source=${source}`);
      const stack = new Error().stack;
      const stackLines = stack.split('\n').slice(1, 8); // First 7 stack frames
      logger.debug(`adjustSpeed call stack: ${stackLines.join(' -> ')}`);

      // Validate input
      if (!video || !video.vsc) {
        logger.warn('adjustSpeed called on video without controller');
        return;
      }

      if (typeof value !== 'number' || isNaN(value)) {
        logger.warn('adjustSpeed called with invalid value:', value);
        return;
      }

      return this._adjustSpeedInternal(video, value, options);
    });
  }

  /**
   * Internal adjustSpeed implementation (context already set)
   * @private
   */
  _adjustSpeedInternal(video, value, options) {
    const { relative = false, source = 'internal' } = options;

    // Calculate target speed
    let targetSpeed;
    if (relative) {
      // For relative changes, add to current speed
      const currentSpeed = video.playbackRate < 0.1 ? 0.0 : video.playbackRate;
      targetSpeed = currentSpeed + value;
      logger.debug(`Relative speed calculation: currentSpeed=${currentSpeed} + ${value} = ${targetSpeed}`);
    } else {
      // For absolute changes, use value directly
      targetSpeed = value;
      logger.debug(`Absolute speed set: ${targetSpeed}`);
    }

    // Clamp to valid range
    targetSpeed = Math.min(Math.max(targetSpeed, SPEED_LIMITS.MIN), SPEED_LIMITS.MAX);

    // Round to 2 decimal places to avoid floating point issues
    targetSpeed = Number(targetSpeed.toFixed(2));

    // Handle force mode for external changes - restore user preference
    if (source === 'external' && this.config.settings.forceLastSavedSpeed) {
      // In force mode, use lastSpeed instead of allowing external change
      targetSpeed = this.config.settings.lastSpeed || 1.0;
      logger.debug(`Force mode: blocking external change, restoring to ${targetSpeed}`);
    }

    // Use the proven setSpeed implementation with source tracking
    this.setSpeed(video, targetSpeed, source);
  }

  /**
   * Get user's preferred speed (always global lastSpeed)
   * Public method for tests - matches VideoController.getTargetSpeed() logic
   * @param {HTMLMediaElement} video - Video element (for API compatibility)
   * @returns {number} Current preferred speed (always lastSpeed regardless of rememberSpeed setting)
   */
  getPreferredSpeed() {
    return this.config.settings.lastSpeed || 1.0;
  }

  /**
   * Set video playback speed with complete state management
   * Unified implementation with all functionality - no fragmented logic
   * @param {HTMLMediaElement} video - Video element
   * @param {number} speed - Target speed
   * @param {string} source - Change source: 'internal' (user/extension) or 'external' (site)
   */
  setSpeed(video, speed, source = 'internal') {
    const speedValue = speed.toFixed(2);
    const numericSpeed = Number(speedValue);

    // MyNote | UPSTREAM ordering fix (disabled — our main path uses adjustSpeed, not setSpeed):
    // Upstream moves lastSpeed update BEFORE playbackRate assignment because the
    // native ratechange fires synchronously and the cooldown handler reads lastSpeed
    // as the "authoritative" speed. With the old ordering, lastSpeed is stale when
    // the handler fires, causing it to undo our own change.
    // Also: only update lastSpeed for non-external and non-init sources.
    // 'init' source: skip — don't arm fight-back with the initialization
    // default; let the first real user/site action establish authority.
    // if (source !== 'external' && source !== 'init') {
    //   this.config.settings.lastSpeed = numericSpeed;
    // }

    // 1. Set the actual playback rate via site handler
    this.siteHandlerManager.handleSpeedChange(video, numericSpeed);

    // 2. Always dispatch synthetic event with source tracking
    // This allows EventManager to distinguish our changes from external ones
    video.dispatchEvent(
      new CustomEvent('ratechange', {
        bubbles: true,
        composed: true,
        detail: {
          origin: 'videoSpeed',
          speed: speedValue,
          source: source,
        },
      })
    );

    // 3. Update UI indicator
    const speedIndicator = video.vsc?.speedIndicator;
    if (!speedIndicator) {
      logger.warn('Cannot update speed indicator: video controller UI not fully initialized');
      return;
    }
    speedIndicator.textContent = numericSpeed.toFixed(2);

    // 4. Always update page-scoped speed preference
    logger.debug(`Updating config.settings.lastSpeed from ${this.config.settings.lastSpeed} to ${numericSpeed}`);
    this.config.settings.lastSpeed = numericSpeed;

    // 5. Save to storage ONLY if rememberSpeed is enabled for cross-session persistence
    if (this.config.settings.rememberSpeed) {
      logger.debug(`Saving lastSpeed ${numericSpeed} to Chrome storage`);
      this.config.save({
        lastSpeed: this.config.settings.lastSpeed,
      });
    } else {
      logger.debug('NOT saving to storage - rememberSpeed is false');
    }

    // 6. Refresh cooldown to prevent rapid changes
    if (this.eventManager) {
      this.eventManager.refreshCoolDown();
    }
  }
}

// Create singleton instance
window.VSC.ActionHandler = ActionHandler;

// Global variables available for both browser and testing
