import * as dom from '../utils/dom-utils.js';
import { logger } from '../utils/logger.js';

/**
 * Media element observer for finding and tracking video/audio elements
 */

window.VSC = window.VSC || {};

// Bounds the length of our own task, well inside one 16 ms frame. It is not a guess
// about when the page is ready.
const DEEP_SCAN_SLICE_MS = 4;
const DEEP_SCAN_CLOCK_INTERVAL = 64;

// A live iterator over `root` whose next nextNode() returns the element after `element`.
function iteratorAt(root, element) {
  const iterator = (root.ownerDocument || root).createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
  let cur = iterator.nextNode();
  while (cur && cur !== element) {
    cur = iterator.nextNode();
  }

  return iterator;
}

export class MediaElementObserver {
  constructor(config, siteHandler) {
    this.config = config;
    this.siteHandler = siteHandler;
  }

  /**
   * Lightweight scan that avoids expensive shadow DOM traversal
   * Used during initial load to avoid blocking page performance
   * @param {Document} document - Document to scan
   * @returns {Array<HTMLMediaElement>} Found media elements
   */
  scanForMediaLight(document) {
    const mediaElements = [];
    const audioEnabled = this.config.settings.audioBoolean;
    const mediaTagSelector = audioEnabled ? 'video,audio' : 'video';

    try {
      // Only do basic DOM query, no shadow DOM traversal
      const regularMedia = Array.from(document.querySelectorAll(mediaTagSelector));
      mediaElements.push(...regularMedia);

      // Find site-specific media elements (usually lightweight)
      const siteSpecificMedia = this.siteHandler.detectSpecialVideos(document);
      mediaElements.push(...siteSpecificMedia);

      // Filter out ignored videos
      const filteredMedia = mediaElements.filter((media) => {
        return !this.siteHandler.shouldIgnoreVideo(media);
      });

      logger.info(
        `Light scan found ${filteredMedia.length} media elements (${mediaElements.length} total, ${mediaElements.length - filteredMedia.length} filtered out)`
      );
      logger.debug('[scanForMediaLight]', 'filteredMedia', filteredMedia);
      return filteredMedia;
    } catch (error) {
      logger.error(`Light media scan failed: ${error.message}`);
      return [];
    }
  }

  /**
   * Walk a document and every open shadow root and same-origin frame below it.
   * Read-only, so media is reported, not attached. Run it inside
   * dom.runInBackground(): it gives the page a turn after each slice, so a large
   * document makes no long task. A NodeIterator tolerates DOM changes between
   * slices, and the mutation observer reports what is added meanwhile.
   * @param {Document} document
   * @param {Object} report
   * @param {Function} report.onCustomElement - Each hyphenated element with no shadow root
   * @param {Function} report.onMedia - Each video, and each audio when audio is on
   * @param {Function} report.onShadowRoot - Each open shadow root
   * @param {Function} [isActive] - Checked after each pause; false abandons the walk
   * @returns {Promise<boolean>} false when abandoned
   */
  async scanDeep(document, { onCustomElement, onMedia, onShadowRoot }, isActive = () => true) {
    const audioEnabled = this.config.settings.audioBoolean;
    const pending = [document];
    let visited = 0;
    let sliceStart = performance.now();

    while (pending.length > 0) {
      const root = pending.pop();

      // Blink keeps a live NodeIterator registered on the document until GC, and each one slows every
      // Node.remove() on the page. Walk element links instead; create an iterator only when the walk must pause,
      // because only an iterator keeps its place while the page changes the DOM.
      let iterator = null;
      let element = root.firstElementChild;

      while (element) {
        const name = element.localName;
        if (name.startsWith('vsc-')) {
          // Our own UI: never watch its shadow root.
        } else if (name === 'video' || (name === 'audio' && audioEnabled)) {
          onMedia(element);
        } else if (element.shadowRoot) {
          onShadowRoot(element.shadowRoot);
          pending.push(element.shadowRoot);
        } else if (name === 'iframe') {
          const frameDocument = this.unmanagedFrameDocument(element);
          if (frameDocument) {
            pending.push(frameDocument);
          }
        } else if (name.includes('-')) {
          onCustomElement(element);
        }

        // With an iterator, assume more remains; nextNode() says otherwise after the pause.
        const next = iterator ? null : dom.nextElementIn(root, element);

        // The clock is read every few elements: reading it per element costs more
        // than the walk.
        visited += 1;
        if (
          (iterator || next) &&
          visited % DEEP_SCAN_CLOCK_INTERVAL === 0 &&
          performance.now() - sliceStart >= DEEP_SCAN_SLICE_MS
        ) {
          iterator ??= iteratorAt(root, element);
          if (!(await this.yieldSlice(isActive))) {
            return false;
          }
          sliceStart = performance.now();

          element = iterator.nextNode();
          continue;
        }

        element = iterator ? iterator.nextNode() : next;
      }

      // Small roots finish without reaching a clock check; check between roots too.
      if (pending.length > 0 && performance.now() - sliceStart >= DEEP_SCAN_SLICE_MS) {
        if (!(await this.yieldSlice(isActive))) {
          return false;
        }
        sliceStart = performance.now();
      }
    }

    logger.debug(`Deep scan visited ${visited} elements`);
    return true;
  }

  /**
   * Give the page a turn between deep scan slices.
   * @param {() => boolean} isActive
   * @returns {Promise<boolean>} False when the scan must stop
   * @private
   */
  async yieldSlice(isActive) {
    await dom.yieldToPage();
    return isActive();
  }

  /**
   * A same-origin frame's document, unless a VSC instance there scans it. A frame
   * reachable from the top skips its own scan (see initialize()) but still has an
   * instance, so `skipped` decides, not the instance alone.
   * @param {HTMLIFrameElement} frame
   * @returns {Document|null}
   * @private
   */
  unmanagedFrameDocument(frame) {
    try {
      const instance = frame.contentWindow?.VSC_controller;
      return instance && !instance.skipped ? null : frame.contentDocument;
    } catch {
      // Cross-origin frame: not ours to read.
      return null;
    }
  }

  /**
   * Check if media element is valid for controller attachment
   * @param {HTMLMediaElement} media - Media element to check
   * @returns {boolean} True if valid
   */
  isValidMediaElement(media) {
    logger.verbose('[isValidMediaElement] start', media);

    // Skip videos that are not in the DOM
    if (!media.isConnected) {
      logger.verbose('[isValidMediaElement] Video not in DOM');
      return false;
    }

    // Browsers ignore playbackRate on a MediaStream source and report no error.
    // The controller would show the wrong speed.
    if (typeof MediaStream === 'function' && media.srcObject instanceof MediaStream) {
      logger.debug('[isValidMediaElement] Media rejected: MediaStream source ignores playbackRate');
      return false;
    }

    // Skip audio elements when audio support is disabled
    if (media.tagName === 'AUDIO') {
      logger.verbose(
        '[isValidMediaElement] Audio element detected - audioBoolean status:',
        this.config.settings.audioBoolean
      );
      return this.config.settings.audioBoolean;
    }

    // Let site handler have final say on whether to ignore this video
    if (this.siteHandler.shouldIgnoreVideo(media)) {
      logger.verbose('[isValidMediaElement] Video ignored by site handler');
      return false;
    }

    // MyNote: why would a video with client rect of all zeros be valid?
    const { height, width } = media.getBoundingClientRect();
    if (width === 0 && height === 0) {
      logger.verbose('[isValidMediaElement] Video has width and height both zero!');
      return false;
    }

    logger.verbose('[isValidMediaElement] media is valid', media);

    // Accept all connected media elements that pass site handler validation
    // Visibility and size will be handled by controller initialization
    return true;
  }

  /**
   * Check if media element should start with hidden controller
   * @param {HTMLMediaElement} media - Media element to check
   * @returns {boolean} True if controller should start hidden
   */
  shouldStartHidden(media) {
    // For audio elements, only hide controller if audio support is disabled
    // Audio players are often intentionally invisible but still functional
    if (media.tagName === 'AUDIO') {
      if (!this.config.settings.audioBoolean) {
        logger.debug('Audio controller hidden - audio support disabled');
        return true;
      }

      // Audio elements can be functional even when invisible
      // Only hide if the audio element is explicitly disabled or has no functionality
      if (media.disabled || media.style.pointerEvents === 'none') {
        logger.debug('Audio controller hidden - element disabled or no pointer events');
        return true;
      }

      // Keep audio controllers visible even for hidden audio elements
      logger.debug('Audio controller will start visible (audio elements can be invisible but functional)');
      return false;
    }

    // For video elements, check visibility - only hide controllers for truly invisible media elements.
    // opacity is excluded: sites fade videos in, and some park the video at opacity 0
    // behind a poster.
    const style = window.getComputedStyle(media);
    if (style.display === 'none' || style.visibility === 'hidden') {
      logger.debug('Video not visible, controller will start hidden');
      return true;
    }

    // All visible media elements get visible controllers regardless of size
    return false;
  }

  /**
   * Find the best parent element for controller positioning
   * @param {HTMLMediaElement} media - Media element
   * @returns {HTMLElement} Parent element for positioning
   */
  findControllerParent(media) {
    const positioning = this.siteHandler.getControllerPosition(media.parentElement, media);
    return positioning.targetParent || media.parentElement;
  }
}

// Create singleton instance
window.VSC.MediaElementObserver = MediaElementObserver;
