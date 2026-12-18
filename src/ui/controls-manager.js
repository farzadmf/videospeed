/**
 * Control button interactions and event handling
 */
import { isTouchpadScroll, matchesWheelInput, wheelInputFromEvent } from '../shared/key-codes.js';
import { logger } from '../utils/logger.js';

window.VSC = window.VSC || {};

export class ControlsManager {
  constructor(actionHandler, config) {
    this.actionHandler = actionHandler;
    this.config = config;
  }

  /**
   * Set up control button event listeners
   * @param {ShadowRoot} shadow - Shadow root containing controls
   */
  setupControlEvents({ shadow, wrapperDiv }) {
    this.setupDragHandler({ shadow, wrapperDiv });
    this.setupButtonHandlers(shadow);
    this.setupWheelHandler(shadow);
    this.setupClickPrevention(shadow);
  }

  /**
   * Set up drag and double-click-to-reset handlers for speed indicator
   * Uses pointer events for unified mouse + touch support
   * @param {ShadowRoot} shadow - Shadow root
   * @private
   */
  setupDragHandler({ shadow, wrapperDiv }) {
    const draggables = shadow.querySelectorAll('.draggable');

    draggables.forEach((draggable) => {
      // Pointer-based drag (unified mouse + touch)
      draggable.addEventListener(
        'pointerdown',
        (event) => {
          const draggable = event.target.closest('.draggable');
          const actionName = draggable.dataset['action'];

          this.actionHandler.runAction({ actionItem: actionName, event, wrapperDiv });

          event.stopPropagation();
          event.preventDefault();
        },
        true
      );

      // Double-click / double-tap to reset speed (only on the main controller area, not buttons)
      draggable.addEventListener(
        'dblclick',
        (event) => {
          if (event.target.closest('button')) {
            return;
          }

          const resetBinding = this.config.getActionByName('reset');
          const resetValue = resetBinding?.value || resetBinding?.action?.value || 1.0;
          this.actionHandler.runAction({
            actionItem: { action: { name: 'reset' }, value: resetValue },
            event,
            wrapperDiv,
          });
          event.stopPropagation();
          event.preventDefault();
        },
        true
      );
    });
  }

  /**
   * Set up button click handlers
   * @param {ShadowRoot} shadow - Shadow root
   * @private
   */
  setupButtonHandlers(shadow) {
    shadow.querySelectorAll('button').forEach((button) => {
      // Click handler
      button.addEventListener(
        'click',
        (event) => {
          const actionItem = this.config.getActionByName(event.target.dataset['action']);

          this.actionHandler.runAction({ actionItem, event });
          event.stopPropagation();
        },
        true
      );

      // Touch handler to prevent conflicts
      button.addEventListener(
        'touchstart',
        (event) => {
          event.stopPropagation();
        },
        true
      );
    });
  }

  /**
   * Read the mouse wheel over the controller as a shortcut input. A notch becomes a code (WheelUp/WheelDown) that
   * is looked up in the key binding table. With no wheel binding (the default), the page scrolls as usual.
   *
   * The listener stays on the controller: a document-level wheel listener suppresses the legacy `mousewheel` event
   * that some players use for their own volume control.
   *
   * @param {ShadowRoot} shadow - Shadow root
   * @private
   */
  setupWheelHandler(shadow) {
    const controller = shadow.querySelector('#vsc-pill');

    // On feeds the controller slides under a pointer that only scrolls past; that is never intent.
    const HOVER_DWELL_MS = 300;
    let hoverStart = 0;

    controller.addEventListener('mouseenter', (e) => {
      hoverStart = e.timeStamp;
    });

    controller.addEventListener('mouseleave', () => {
      hoverStart = 0;
    });

    controller.addEventListener(
      'wheel',
      (event) => {
        const input = wheelInputFromEvent(event);
        const actionItem = input && this.config.settings.keyBindings.find((b) => matchesWheelInput(b, input));
        if (!actionItem) {
          return;
        }

        if (event.timeStamp - hoverStart < HOVER_DWELL_MS) {
          logger.debug('Wheel ignored: hover dwell threshold not met');
          return;
        }

        if (isTouchpadScroll(event)) {
          logger.debug('Wheel ignored: touchpad scroll');
          return;
        }

        // A notch that runs an action must not also scroll the page, whatever exclusiveKeys says.
        event.preventDefault();

        // The event starts in this controller's shadow root, so runAction acts on this controller's video only.
        this.actionHandler.runAction({ actionItem, event });
      },
      { passive: false }
    );
  }

  /**
   * Set up click prevention for controller container
   * @param {ShadowRoot} shadow - Shadow root
   * @private
   */
  setupClickPrevention(shadow) {
    const controller = shadow.querySelector('#vsc-pill');

    // Prevent clicks from bubbling up to page
    controller.addEventListener('click', (e) => e.stopPropagation(), false);
    controller.addEventListener('mousedown', (e) => e.stopPropagation(), false);
  }
}

// Create singleton instance
window.VSC.ControlsManager = ControlsManager;
