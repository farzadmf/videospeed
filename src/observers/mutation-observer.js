import { stateManager } from '../core/state-manager.js';
import * as dom from '../utils/dom-utils.js';
import { logger } from '../utils/logger.js';

/**
 * DOM mutation observer for detecting video elements
 */

window.VSC = window.VSC || {};

// Chrome can hold back idle callbacks for as long as a busy or background tab keeps
// mutating, and each held batch keeps its records and their removed DOM alive. Past this
// many buffered records, the buffer is dropped and the flush rescans instead.
const MAX_PENDING_MUTATIONS = 1000;

export class VideoMutationObserver {
  constructor(config, onVideoFound, onVideoRemoved, mediaObserver, onRescanNeeded = () => {}) {
    this.config = config;
    this.mediaObserver = mediaObserver;
    this.onVideoFound = onVideoFound;
    this.onVideoRemoved = onVideoRemoved;
    // Asks the owner for a deep scan when media may have appeared without a mutation
    // to walk: a late custom element definition, a replaced <html>, dropped records.
    this.onRescanNeeded = onRescanNeeded;

    this.observer = null;
    this.shadowObservers = new Map();

    // Set by stop(). Disconnecting does not recall a batch already queued in an idle
    // callback; without this, that batch would start watching again. An instance is
    // never restarted: re-enabling takes effect on reload.
    this.stopped = false;

    // Names, not elements: most hyphenated tags on framework pages are never defined,
    // and holding the elements would keep detached DOM alive.
    this.awaitedDefinitions = new Set();

    // Batches from the document and shadow-root observers, behind one idle callback.
    this.idleCallbackId = null;
    this.overflowed = false;
    this.pending = [];
  }

  /**
   * Start observing DOM mutations
   * @param {Document} document - Document to observe
   */
  start(document) {
    this.observer = new MutationObserver((mutations) => {
      // Process mutations when the browser is genuinely idle — no forced timeout.
      // Sites do async post-load init that's sensitive to DOM insertions; a
      // forced timeout can fire during that window.
      this.enqueueMutations(mutations);
    });

    const observerOptions = {
      attributeFilter: ['aria-hidden', 'data-focus-method', 'style', 'class'],
      childList: true,
      subtree: true,
    };

    this.observer.observe(document, observerOptions);
    logger.debug('Video mutation observer started');
  }

  /**
   * Buffer a batch behind the one pending idle callback.
   * @param {Array<MutationRecord>} mutations
   * @private
   */
  enqueueMutations(mutations) {
    if (this.stopped || mutations.length === 0) {
      return;
    }

    if (!this.overflowed) {
      if (this.pending.length + mutations.length > MAX_PENDING_MUTATIONS) {
        this.pending = [];
        this.overflowed = true;
      } else {
        this.pending.push(...mutations);
      }
    }

    this.idleCallbackId ??= requestIdleCallback(() => this.flushMutations());
  }

  /** @private */
  flushMutations() {
    const { overflowed, pending } = this;
    this.idleCallbackId = null;
    this.overflowed = false;
    this.pending = [];

    if (this.stopped) {
      return;
    }

    // The dropped records may have added media or removed controlled media.
    if (overflowed) {
      this.reconcileTrackedMedia();
      this.onRescanNeeded();
      return;
    }

    this.processMutations(pending);
  }

  /**
   * After an overflow, remove controllers whose media left the page and recheck the rest.
   * Reads the registry directly: getControllerEntries() drops disconnected entries
   * without removing their controllers.
   * @private
   */
  reconcileTrackedMedia() {
    for (const info of [...stateManager.controllers.values()]) {
      const media = info.controller?.video || info.element;
      if (!media) {
        continue;
      }

      if (media.isConnected) {
        this.recheckVideoElement(media);
      } else {
        this.onVideoRemoved(media);
      }
    }
  }

  /**
   * Process mutation events
   * @param {Array<MutationRecord>} mutations - Mutation records
   * @private
   */
  processMutations(mutations) {
    if (this.stopped) {
      return;
    }

    mutations.forEach((mutation) => {
      switch (mutation.type) {
        case 'childList':
          this.processChildListMutation(mutation);
          break;
        case 'attributes':
          this.processAttributeMutation(mutation);
          break;
      }
    });

    // A page can drop a controller's box with no media event (YouTube's loading skeleton).
    if (mutations.some((mutation) => mutation.removedNodes.length > 0)) {
      for (const { video } of stateManager.getControllerEntries()) {
        video.vsc?.restorePlacement();
      }
    }
  }

  /**
   * Process child list mutations (added/removed nodes)
   * @param {MutationRecord} mutation - Mutation record
   * @private
   */
  processChildListMutation(mutation) {
    // Handle added nodes
    mutation.addedNodes.forEach((node) => {
      // Only process element nodes (nodeType 1)
      if (!node || node.nodeType !== Node.ELEMENT_NODE) {
        return;
      }

      // A new <html> arrives fully built in this one record (React 18 does this when
      // hydrating a whole document fails), so no later mutation reports what is in it.
      // It is the whole page, which is the deep scan's job. Controllers on the old tree
      // go with removedNodes.
      if (node === document.documentElement) {
        logger.debug('Document element replaced, rescanning');
        this.onRescanNeeded();
        return;
      }

      this.checkForVideoAndShadowRoot(node, node.parentNode || mutation.target, true);
    });

    // Handle removed nodes
    mutation.removedNodes.forEach((node) => {
      // Only process element nodes (nodeType 1)
      if (!node || node.nodeType !== Node.ELEMENT_NODE) {
        return;
      }
      this.checkForVideoAndShadowRoot(node, node.parentNode || mutation.target, false);
    });
  }

  /**
   * Process attribute mutations
   * @param {MutationRecord} mutation - Mutation record
   * @private
   */
  processAttributeMutation(mutation) {
    // Handle style and class changes that might affect video visibility
    if (mutation.attributeName === 'style' || mutation.attributeName === 'class') {
      this.handleVisibilityChanges(mutation.target);
    }

    // Handle special cases like Apple TV+ player
    if (
      (mutation.target.attributes['aria-hidden'] && mutation.target.attributes['aria-hidden'].value === 'false') ||
      mutation.target.nodeName === 'APPLE-TV-PLUS-PLAYER'
    ) {
      const flattenedNodes = dom.getShadow(document.body);
      const videoNodes = flattenedNodes.filter((x) => x.tagName === 'VIDEO');

      for (const node of videoNodes) {
        // Only add vsc the first time for the apple-tv case
        if (node.vsc && mutation.target.nodeName === 'APPLE-TV-PLUS-PLAYER') {
          continue;
        }

        if (node.vsc) {
          node.vsc.remove();
        }

        this.checkForVideoAndShadowRoot(node, node.parentNode || mutation.target, true);
      }
    }
  }

  /**
   * Handle visibility changes on elements that might contain videos
   * @param {Element} element - Element that had style/class changes
   * @private
   */
  handleVisibilityChanges(element) {
    // If the element itself is a video
    if (element.tagName === 'VIDEO' || (element.tagName === 'AUDIO' && this.config.settings.audioBoolean)) {
      this.recheckVideoElement(element);
      return;
    }

    // Check if element contains videos
    const audioEnabled = this.config.settings.audioBoolean;
    const mediaTagSelector = audioEnabled ? 'video,audio' : 'video';
    const videos = element.querySelectorAll ? element.querySelectorAll(mediaTagSelector) : [];

    videos.forEach((video) => {
      this.recheckVideoElement(video);
    });
  }

  /**
   * Re-check if a video element should have a controller attached
   * @param {HTMLMediaElement} video - Video element to recheck
   * @private
   */
  recheckVideoElement(video) {
    if (!this.mediaObserver) {
      return;
    }

    if (video.vsc) {
      // Video already has controller, check if it should be removed
      if (!this.mediaObserver.isValidMediaElement(video)) {
        logger.debug('[recheckVideoElement] Video became invalid, removing controller', video);
        video.vsc.remove();
        video.vsc = null;
      } else {
        // Video is still valid, update visibility based on current state
        video.vsc.updateVisibility();
      }
    } else {
      // Video doesn't have controller, check if it should get one
      if (this.mediaObserver.isValidMediaElement(video)) {
        logger.debug('[recheckVideoElement] Video became valid, attaching controller', video);
        this.onVideoFound(video, video.parentElement || video.parentNode);
      }
    }
  }

  /**
   * Check if node is or contains video elements
   * @param {Node} node - Node to check
   * @param {Node} parent - Parent node
   * @param {boolean} added - True if node was added, false if removed
   * @private
   */
  checkForVideoAndShadowRoot(node, parent, added) {
    // Only proceed with removal if node is missing from DOM
    if (!added && document.body?.contains(node)) {
      return;
    }

    if (node.nodeName === 'VIDEO' || (node.nodeName === 'AUDIO' && this.config.settings.audioBoolean)) {
      if (added) {
        this.onVideoFound(node, parent);
      } else {
        if (node.vsc) {
          this.onVideoRemoved(node);
        }
      }
    } else {
      if (added) {
        this.awaitDefinition(node);
      }
      this.processNodeChildren(node, parent, added);
    }
  }

  /**
   * Process children of a node recursively
   * @param {Node} node - Node to process
   * @param {Node} parent - Parent node
   * @param {boolean} added - True if node was added
   * @private
   */
  processNodeChildren(node, parent, added) {
    let children = [];

    // Handle shadow DOM
    if (node.shadowRoot) {
      this.observeShadowRoot(node.shadowRoot);
      children = Array.from(node.shadowRoot.children);
    }

    // Handle regular children
    if (node.children) {
      children = [...children, ...Array.from(node.children)];
    }

    // Process all children
    for (const child of children) {
      this.checkForVideoAndShadowRoot(child, child.parentNode || parent, added);
    }
  }

  /**
   * Set up observer for shadow root
   * @param {ShadowRoot} shadowRoot - Shadow root to observe
   */
  observeShadowRoot(shadowRoot) {
    if (this.stopped || this.shadowObservers.has(shadowRoot)) {
      return; // Already observing
    }

    const shadowObserver = new MutationObserver((mutations) => this.enqueueMutations(mutations));

    const observerOptions = {
      attributeFilter: ['aria-hidden', 'data-focus-method'],
      childList: true,
      subtree: true,
    };

    shadowObserver.observe(shadowRoot, observerOptions);
    this.shadowObservers.set(shadowRoot, shadowObserver);

    logger.debug('Shadow root observer added');
  }

  /**
   * An undefined custom element has no shadow root yet, and the upgrade that adds one
   * is not a DOM mutation. Rescan once its name is defined: define() upgrades
   * synchronously, so the roots exist by then.
   * @param {Element} element - Element met by a scan or a mutation walk
   */
  awaitDefinition(element) {
    const name = element.localName;
    if (this.stopped || !name?.includes('-') || this.awaitedDefinitions.has(name)) {
      return;
    }

    // Our own hosts are hyphenated but never defined.
    if (name.startsWith('vsc-')) {
      return;
    }

    const registry = element.ownerDocument?.defaultView?.customElements;
    if (!registry || registry.get(name)) {
      return;
    }

    this.awaitedDefinitions.add(name);
    registry.whenDefined(name).then(
      () => {
        // stop() may have run while the definition was pending.
        if (this.awaitedDefinitions.delete(name)) {
          logger.debug(`Custom element <${name}> defined, rescanning`);
          this.onRescanNeeded();
        }
      },
      // Names that can never be custom elements (font-face, annotation-xml) reject.
      () => {}
    );
  }

  /**
   * Stop observing and clean up. Final: nothing is watched or processed afterwards,
   * including batches delivered before this call.
   */
  stop() {
    this.stopped = true;

    if (this.idleCallbackId !== null) {
      cancelIdleCallback(this.idleCallbackId);
    }
    this.idleCallbackId = null;
    this.overflowed = false;
    this.pending = [];

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }

    // Clean up shadow observers
    for (const shadowObserver of this.shadowObservers.values()) {
      shadowObserver.disconnect();
    }
    this.shadowObservers.clear();
    this.awaitedDefinitions.clear();

    logger.debug('Video mutation observer stopped');
  }
}

// Create singleton instance
window.VSC.VideoMutationObserver = VideoMutationObserver;
