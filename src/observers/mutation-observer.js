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

// Our own UI hosts (vsc-controller, vsc-flash, ...). Never watch or walk them.
const isOwnHost = (element) => element.localName?.startsWith('vsc-');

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
    // Names also met inside a shadow root or a frame, where document.getElementsByTagName
    // cannot find the upgraded elements.
    this.shadowAwaitedDefinitions = new Set();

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

    // One batch often holds many records for the same element; handle each element once.
    const revealTargets = new Set();
    const visibilityTargets = new Set();
    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        this.processChildListMutation(mutation);
        continue;
      }

      const { attributeName, target } = mutation;
      if (attributeName === 'style' || attributeName === 'class') {
        visibilityTargets.add(target);
      }
      if (
        target.nodeName === 'APPLE-TV-PLUS-PLAYER' ||
        (attributeName === 'aria-hidden' && target.getAttribute('aria-hidden') === 'false')
      ) {
        revealTargets.add(target);
      }
    }

    const rechecked = new Set();
    for (const target of visibilityTargets) {
      this.handleVisibilityChanges(target, rechecked);
    }
    for (const target of revealTargets) {
      this.processRevealTarget(target, rechecked);
    }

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
   * Check the videos inside a revealed element: its subtree and open shadow roots, including its own shadow root,
   * where Apple TV+ keeps its <video>. Only the target's subtree is walked, not the whole page.
   * @param {Element} target - Element that became aria-hidden="false", or <apple-tv-plus-player>
   * @param {Set<HTMLMediaElement>} rechecked - Media already rechecked in this flush
   * @private
   */
  processRevealTarget(target, rechecked) {
    if (!target.isConnected) {
      return;
    }

    const isApplePlayer = target.nodeName === 'APPLE-TV-PLUS-PLAYER';
    for (const video of this.findVideosInSubtree(target)) {
      if (!video.vsc) {
        this.checkForVideoAndShadowRoot(video, video.parentNode || target, true);
        continue;
      }

      // Every attribute change on the Apple TV+ player lands here; attach once only.
      if (isApplePlayer) {
        continue;
      }

      if (!video.vsc.wrapperDiv?.isConnected) {
        video.vsc.remove();
        this.checkForVideoAndShadowRoot(video, video.parentNode || target, true);
        continue;
      }

      // Refresh a healthy controller in place; a rebuild loses its state.
      if (!rechecked.has(video)) {
        rechecked.add(video);
        this.recheckVideoElement(video);
      }
    }
  }

  /**
   * Collect the <video> elements in `target` and in the open shadow roots below it, and watch those roots.
   * @param {Element} target
   * @returns {Array<HTMLVideoElement>}
   * @private
   */
  findVideosInSubtree(target) {
    const videos = [];
    const pending = [target];

    while (pending.length > 0) {
      const root = pending.pop();
      let element = root === target ? target : root.firstElementChild;

      while (element) {
        const own = isOwnHost(element);
        if (!own) {
          if (element.localName === 'video') {
            videos.push(element);
          }
          if (element.shadowRoot) {
            this.observeShadowRoot(element.shadowRoot);
            pending.push(element.shadowRoot);
          }
        }

        element = dom.nextElementIn(root, element, !own);
      }
    }

    return videos;
  }

  /**
   * Handle visibility changes on elements that might contain videos
   * @param {Element} element - Element that had style/class changes
   * @param {Set<HTMLMediaElement>} rechecked - Media already rechecked in this flush
   * @private
   */
  handleVisibilityChanges(element, rechecked) {
    if (!element.isConnected) {
      return;
    }

    const audioEnabled = this.config.settings.audioBoolean;
    const isMedia = element.tagName === 'VIDEO' || (element.tagName === 'AUDIO' && audioEnabled);

    // A leaf that is not media holds no light-DOM media.
    if (!isMedia && !element.firstElementChild) {
      return;
    }

    const videos = isMedia ? [element] : element.querySelectorAll(audioEnabled ? 'video,audio' : 'video');
    for (const video of videos) {
      if (!rechecked.has(video)) {
        rechecked.add(video);
        this.recheckVideoElement(video);
      }
    }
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
    if (isOwnHost(node)) {
      return;
    }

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
    if (node.shadowRoot) {
      this.observeShadowRoot(node.shadowRoot);
      this.processChildren(node.shadowRoot, parent, added);
    }

    this.processChildren(node, parent, added);
  }

  /**
   * Walk the element children of `node` without copying them to an array.
   * @param {Node} node - Element or ShadowRoot
   * @param {Node} parent - Parent node
   * @param {boolean} added - True if node was added
   * @private
   */
  processChildren(node, parent, added) {
    // Read the sibling first: handling a child can move it.
    for (let child = node.firstElementChild; child;) {
      const next = child.nextElementSibling;
      this.checkForVideoAndShadowRoot(child, child.parentNode || parent, added);
      child = next;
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
   * synchronously, so the roots exist by then. Skip the rescan when no upgraded element
   * gained a shadow root; light-DOM components (Polymer with ShadyDOM) do not.
   * @param {Element} element - Element met by a scan or a mutation walk
   */
  awaitDefinition(element) {
    const name = element.localName;
    if (this.stopped || !name?.includes('-') || isOwnHost(element)) {
      return;
    }

    const registry = element.ownerDocument?.defaultView?.customElements;
    if (!registry || registry.get(name)) {
      return;
    }

    if (element.getRootNode() !== document) {
      this.shadowAwaitedDefinitions.add(name);
    }

    if (this.awaitedDefinitions.has(name)) {
      return;
    }

    this.awaitedDefinitions.add(name);
    registry.whenDefined(name).then(
      () => {
        // stop() may have run while the definition was pending.
        if (!this.awaitedDefinitions.delete(name)) {
          return;
        }

        const seenOutsideDocument = this.shadowAwaitedDefinitions.delete(name);
        if (!seenOutsideDocument && !this.hasUpgradedShadowRoot(name)) {
          return;
        }

        logger.debug(`Custom element <${name}> defined, rescanning`);
        this.onRescanNeeded();
      },
      // Names that can never be custom elements (font-face, annotation-xml) reject.
      () => this.shadowAwaitedDefinitions.delete(name)
    );
  }

  /**
   * @param {string} name - Custom element name
   * @returns {boolean} True if a light-DOM element with this name gained an open shadow root
   * @private
   */
  hasUpgradedShadowRoot(name) {
    for (const element of document.getElementsByTagName(name)) {
      if (element.shadowRoot) {
        return true;
      }
    }

    return false;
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
    this.shadowAwaitedDefinitions.clear();

    logger.debug('Video mutation observer stopped');
  }
}

// Create singleton instance
window.VSC.VideoMutationObserver = VideoMutationObserver;
