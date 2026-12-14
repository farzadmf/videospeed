import { formatSpeed } from '../shared/constants.js';
import { ControlsManager } from '../ui/controls-manager.js';
import { FlashRing, pulse } from '../ui/flash-ring.js';
import { claimTitle, clearTitleProgress, releaseTitle, showTitleProgress } from '../ui/page-title.js';
import { placeInPlayer } from '../ui/player-box.js';
import { ShadowDOMManager } from '../ui/shadow-dom-manager.js';
import { logger } from '../utils/logger.js';
import { getBaseURL } from '../utils/url.js';
import { stateManager } from './state-manager.js';

/**
 * Video Controller class for managing individual video elements
 */

window.VSC = window.VSC || {};

const MAX_RESTORES = 3;
const RESTORE_WINDOW_MS = 10000;

export class VideoController {
  /**
   * @param {HTMLMediaElement & { vsc?: VideoController }} target - Video element
   * @param {VideoSpeedConfig} config - Config
   */
  constructor({ actionHandler, config, parent, shouldStartHidden = false, siteHandlerManager, target }) {
    // Return existing controller if already attached
    if (target.vsc) {
      return target.vsc;
    }

    this.video = target;
    this.parent = target.parentElement || parent;
    this.config = config;
    this.actionHandler = actionHandler;
    this.controlsManager = new ControlsManager(actionHandler, config);
    this.shadowManager = new ShadowDOMManager(target);
    this.shouldStartHidden = shouldStartHidden;
    this.siteHandlerManager = siteHandlerManager;

    this.targetObserver = null;
    this.intersectionObserver = null;
    this.videoResizeObserver = null;
    this.controllerDiv = null;
    // Null when anchor positioning is off: the ring has no anchor to follow.
    this.flashRing = null;
    // Set by insertIntoDOM when the controller sits in the video's player box
    this.placement = null;
    this.placementAbandoned = false;
    this.restoreTimes = [];
    this.pulseAnimation = null;
    // Set by a site handler that marks segments on the progress line (SponsorBlock), so
    // the popup can draw them too: [{color, end, full, start}], in seconds.
    this.skipSegments = [];

    this.scrollListener = null;
    this.resizeListener = null;

    this.isVisible = true;

    this.abortController = new AbortController();
    this.signal = this.abortController.signal;

    // Throttled scroll listener for smooth updates
    this.scrollTicking = false;
    this.resizeTicking = false;

    this.scrollListener = () => {
      if (!this.scrollTicking) {
        requestAnimationFrame(() => {
          logger.verbose('[scrollListener] Video is visible; adjusting location');
          this.shadowManager.adjustLocation();
          this.scrollTicking = false;
        });
        this.scrollTicking = true;
      }
    };
    this.resizeListener = () => {
      if (!this.resizeTicking) {
        requestAnimationFrame(() => {
          logger.verbose('[resizeListener] Video is visible; adjusting location');
          this.shadowManager.adjustLocation();
          this.resizeTicking = false;
        });
        this.resizeTicking = true;
      }
    };

    // Adding this to DOM in the same location as upstream VSC to listen for style changes etc.
    this.spyDiv = document.createElement('div');
    this.spyDiv.setAttribute('id', 'vsc-spy');

    this.siteHandlerManager.setup({
      // The handler reports the site's own controls autohiding. VSC stays visible
      // through that on purpose, so these are deliberately empty.
      onHide: () => {},
      onShow: () => {},
      shadowManager: this.shadowManager,
      signal: this.signal,
      spyDiv: this.spyDiv,
      video: target,
    });

    // This video's own speed for the page visit: where it started, then the last speed
    // a speed action set. Play, seek, and site rate resets restore this rather than the
    // site's saved speed, so one video's change does not leak into the others.
    this.sessionSpeed = undefined;
    this.volume = 0;

    // Generate unique controller ID for badge tracking
    this.controllerId = this.generateControllerId(target);

    // Transient reset memory (not persisted, instance-specific)
    this.speedBeforeReset = null;
    this.positionBeforeJump = null;

    // Attach controller to video element first (needed for adjustSpeed)
    target.vsc = this;

    // Register with state manager immediately after controller is attached
    stateManager.registerController(this);

    this.wrapperDiv = document.createElement('vsc-controller');

    // Create UI (async — shadow CSS is fetched lazily on first controller)
    this.initializeControls();

    logger.info('VideoController initialized for video element');
  }

  /**
   * Initialize video speed based on settings.
   *
   * Defers until metadata is loaded when readyState < 1 — setting
   * playbackRate before the player has initialized can race with the
   * site's own init sequence.
   * @private
   */
  initializeSpeed() {
    const targetSpeed = this.getTargetSpeed();

    this.sessionSpeed = targetSpeed;

    // Just making sure?!
    this.video.playbackRate = targetSpeed;

    if (!this.actionHandler || targetSpeed === this.video.playbackRate) {
      return;
    }

    if (this.video.readyState < 1) {
      logger.debug('Deferring initializeSpeed until loadedmetadata');
      const handler = () => {
        // The wait outlives removal: bail if another controller took over this
        // video, and re-read the target because it can change while we wait.
        if (this.video.vsc !== this || !this.actionHandler) {
          return;
        }

        const deferredSpeed = this.getTargetSpeed();
        this.sessionSpeed = deferredSpeed;
        if (deferredSpeed !== this.video.playbackRate) {
          this.actionHandler.adjustSpeed(this.video, deferredSpeed, { source: 'internal' });
        }
      };
      this.video.addEventListener('loadedmetadata', handler, { once: true, signal: this.signal });
    } else {
      logger.debug('Setting initial speed via adjustSpeed');
      this.actionHandler.adjustSpeed(this.video, targetSpeed, { source: 'internal' });
    }
  }

  /**
   * Get target speed based on rememberSpeed setting and update reset binding
   * @param {HTMLMediaElement} media - Optional media element (defaults to this.video)
   * @returns {number} Target speed
   * @private
   */
  getTargetSpeed(media = this.video) {
    // playbackRate is a restricted double: assigning undefined/NaN throws.
    // With rememberSpeed on, no stored speed, and lastSpeed null, no branch
    // below assigns, so the default has to be a real number.
    let targetSpeed = 1.0;

    const videoSrc = getBaseURL(media.currentSrc || media.src);
    logger.debug('[getTargetSpeed]', 'videoSrc', videoSrc);
    const storedSpeed = this.config.settings.sources[videoSrc]?.speed;
    logger.debug('[getTargetSpeed]', 'storedSpeed', storedSpeed);

    if (this.config.settings.rememberSpeed) {
      if (storedSpeed) {
        logger.debug('[getTargetSpeed] Using stored speed for video', storedSpeed);
        targetSpeed = storedSpeed;
      } else if (this.config.settings.lastSpeed) {
        // Global behavior - use lastSpeed for all videos
        // targetSpeed = this.config.settings.lastSpeed || 1.0;
        targetSpeed = 1.0;
        logger.debug('[getTargetSpeed] Global mode: using lastSpeed', targetSpeed);
      }
    } else {
      // Per-video behavior - use stored speed for this specific video
      // targetSpeed = storedSpeed || 1.0;
      targetSpeed = 1.0;
      // logger.debug(`Per-video mode: using speed ${targetSpeed} for ${videoSrc}`);
      logger.debug('[getTargetSpeed]', 'Remember speed not enabled; using default 1.0 speed');
    }

    return targetSpeed;
  }

  /**
   * Initialize video controller UI
   * @returns {HTMLElement} Controller wrapper element
   * @private
   */
  async initializeControls() {
    logger.debug('initializeControls Begin');

    const document = this.video.ownerDocument;
    const speed = formatSpeed(this.video.playbackRate);
    const volume = this.video.volume;

    logger.debug(`Speed variable set to: ${speed}`);

    this.wrapperDiv.style.setProperty('--opacity', this.config.settings.controllerOpacity);

    // Apply all CSS classes at once to prevent race condition flash
    const cssClasses = ['vsc-main'];

    if (this.hasNoSource()) {
      cssClasses.push('vsc-nosource');
    }

    // Only the setting persists. shouldStartHidden reflects a video that was invisible
    // at attach time, so show() may clear it once the video appears.
    this.shadowManager.userHidden = Boolean(this.config.settings.startHidden);

    if (this.config.settings.startHidden || this.shouldStartHidden) {
      // MyNote: using CSS variables instead.
      // cssClasses.push('vsc-hidden');

      this.wrapperDiv.style.setProperty('--visibility', 'hidden');
      this.wrapperDiv.style.setProperty('--controller-visibility', 'hidden');

      logger.debug('Starting controller hidden');
    }
    // When startHidden=false, use natural visibility (no special class needed)

    // Apply all classes at once to prevent visible flash
    this.wrapperDiv.className = cssClasses.join(' ');

    // MyNote: I don't think these apply to me?
    // // Set positioning styles with calculated position
    // // Use inline styles without !important so CSS rules can override
    // let styleText = `
    //   position: absolute !important;
    //   z-index: 9999999 !important;
    //   top: ${position.top};
    //   left: ${position.left};
    // `;
    //
    // wrapper.style.cssText = styleText;

    // MyNote: using my own things instead of this
    // // Create shadow DOM with relative positioning inside shadow root
    // const shadow = window.VSC.ShadowDOMManager.createShadowDOM(wrapper, {
    //   top: '0px', // Position relative to shadow root since wrapper is already positioned
    //   left: '0px', // Position relative to shadow root since wrapper is already positioned
    //   speed: speed,
    //   opacity: this.config.settings.controllerOpacity,
    //   buttonSize: this.config.settings.controllerButtonSize,
    // });

    // Set before createShadowDOM so the adjustLocation() no-op guard is active
    this.shadowManager.anchorPositioning = Boolean(this.config.settings.anchorPositioning);

    // Create shadow DOM (awaits lazy CSS fetch on first call)
    await this.shadowManager.createShadowDOM(this.wrapperDiv, {
      buttonSize: this.config.settings.controllerButtonSize,
      speed,
      volume,
    });

    // Set up control events
    this.controlsManager.setupControlEvents({
      shadow: this.shadowManager.shadow,
      video: this.video,
      wrapperDiv: this.wrapperDiv,
    });

    // Insert into DOM based on site-specific rules
    this.insertIntoDOM(document, this.wrapperDiv);

    // Enable anchor positioning now that the host is in the DOM; falls back to JS if unsupported.
    // The host always carries exactly one mode marker, so you can tell which is active.
    if (
      this.shadowManager.anchorPositioning &&
      this.shadowManager.enableAnchorPositioning(this.wrapperDiv, this.placement)
    ) {
      this.wrapperDiv.classList.add('vsc-anchored');
      this.flashRing = new FlashRing(
        this.video,
        this.shadowManager.anchorName,
        this.config.settings.flashRing,
        this.placement
      );
    } else {
      this.shadowManager.anchorPositioning = false;
      this.wrapperDiv.classList.add('vsc-js-positioned');
    }

    // Thought about doing this directly in `createShadowDOM`, but I think doing
    // getBoundingClientRect etc needs the element(s) to already be inserted in DOM.
    this.shadowManager.adjustLocation();

    // Debug: Log final classes on controller
    logger.info(`Controller classes after creation: ${this.wrapperDiv.className}`);

    this.controllerDiv = this.shadowManager.controllerDiv;

    // Before initializeSpeed(): its write fires a ratechange that must reach the listener.
    this.rateChangeRoot = this.actionHandler.eventManager?.observeShadowRateChange(this.video.getRootNode()) ?? null;

    this.initializeSpeed();
    this.startHandlers();
    this.renderInitialValues();

    logger.debug('initializeControls End');
  }

  /**
   * Paint the readouts once at attach. Their handlers only fire during playback, so a
   * controller on a paused video would keep the '...' placeholders until it played.
   * @private
   */
  renderInitialValues() {
    try {
      this.setVolumeVal(this.video.volume);

      // Keep the placeholders until the duration is known; loadedmetadata and
      // durationchange paint the times then.
      if (!Number.isFinite(this.video.duration)) {
        return;
      }

      this.setProgressVal();

      if (this.video.buffered.length > 0) {
        this.setBufferVal(this.video.buffered.end(this.video.buffered.length - 1) / this.video.duration);
      }
    } catch (error) {
      logger.warn(`[renderInitialValues] Failed to paint initial values: ${error.message}`);
    }
  }

  /** Place the controller again when the page dropped its box, or moved the video out of it. */
  restorePlacement() {
    if (!this.placement || !this.video.isConnected) {
      return;
    }

    const boxHoldsVideo = this.placement.box.isConnected && this.placement.box.contains(this.video);
    if (this.wrapperDiv.isConnected && boxHoldsVideo) {
      return;
    }

    // The box dropped only the controller: it removes what it did not add, so inserting
    // again would loop. The cap stops any other loop.
    const now = Date.now();
    this.restoreTimes = this.restoreTimes.filter((t) => now - t < RESTORE_WINDOW_MS);
    this.restoreTimes.push(now);
    if (boxHoldsVideo || this.restoreTimes.length > MAX_RESTORES) {
      logger.warn('[placement] the page keeps removing the controller from its player; using the page root');
      this.placementAbandoned = true;
    }

    this.insertIntoDOM(document, this.wrapperDiv);

    // The new place can differ, or be the page root when the player no longer renders it.
    this.wrapperDiv.style.setProperty('position', this.placement ? 'absolute' : 'fixed');
    if (this.placement) {
      this.wrapperDiv.style.setProperty('z-index', String(this.placement.zIndex));
    } else {
      this.wrapperDiv.style.removeProperty('z-index');
    }

    this.flashRing?.remove();
    this.flashRing = new FlashRing(
      this.video,
      this.shadowManager.anchorName,
      this.config.settings.flashRing,
      this.placement
    );
  }

  /** The player placement needs CSS anchoring: the box is not where the pill shows. */
  wantsPlayerPlacement() {
    const { anchorPositioning, controllerInPlayer } = this.config.settings;
    return Boolean(anchorPositioning && controllerInPlayer && CSS.supports?.('anchor-name', '--a'));
  }

  /**
   * Insert controller into DOM with site-specific positioning
   * @param {Document} document - Document object
   * @param {HTMLElement} wrapper - Wrapper element to insert
   * @private
   */
  insertIntoDOM(document, wrapper) {
    const fragment = document.createDocumentFragment();
    fragment.appendChild(wrapper);

    const inPlayer = this.wantsPlayerPlacement() && !this.placementAbandoned;
    this.placement = inPlayer ? placeInPlayer(this.video) : null;

    if (this.placement) {
      if (this.placement.slot) {
        wrapper.slot = this.placement.slot;
      }
      this.placement.box.appendChild(fragment);
    } else {
      // CSS anchor names are tree-scoped, so the host must share the video's tree to
      // resolve position-anchor: the video's shadow root, or document.body if none.
      const root = this.video.getRootNode();
      const host = root instanceof ShadowRoot ? root : document.body;
      host.appendChild(fragment);
    }

    // Get site-specific positioning information
    const { insertionPoint, insertionMethod } = this.siteHandlerManager.getControllerPosition(this.parent, this.video);

    switch (insertionMethod) {
      case 'beforeParent':
        // insertionPoint.parentElement.insertBefore(fragment, insertionPoint);
        insertionPoint.parentElement.insertBefore(this.spyDiv, insertionPoint);
        break;

      case 'afterParent':
        // insertionPoint.parentElement.insertBefore(fragment, insertionPoint.nextSibling);
        insertionPoint.parentElement.insertBefore(this.spyDiv, insertionPoint.nextSibling);
        break;

      case 'firstChild':
      default:
        // insertionPoint.insertBefore(wrapper, insertionPoint.firstChild);
        insertionPoint.insertBefore(this.spyDiv, insertionPoint.firstChild);
        break;
    }

    logger.debug(`Controller inserted using ${insertionMethod} method`, wrapper);
  }

  /**
   * Set up event handlers for media events
   * @private
   */
  setupEventHandlers() {
    const mediaEventAction = (event) => {
      const targetSpeed = this.sessionSpeed ?? this.getTargetSpeed(event.target);

      // Lifecycle restore, not a user choice — don't persist to lastSpeed.
      logger.info(`Media event ${event.type}: restoring speed to ${targetSpeed}`);
      this.actionHandler.adjustSpeed(event.target, targetSpeed, { source: 'init' });
    };

    if (!this.handlePlay) {
      this.handlePlay = mediaEventAction.bind(this);
      this.video.addEventListener('play', this.handlePlay, { signal: this.signal });
    }
    if (!this.handleSeek) {
      // Don't restore speed on seeked if the video hasn't loaded data yet —
      // the player may still be initializing.
      this.handleSeek = (event) => {
        if (event.target.readyState < 2) {
          return;
        }
        mediaEventAction.call(this, event);
      };
      this.video.addEventListener('seeked', this.handleSeek, { signal: this.signal });
    }

    // A site that switches videos in place (YouTube) can drop the box with the
    // controller in it while the video stays in view, so the in-view check misses it.
    for (const type of ['loadstart', 'play']) {
      this.video.addEventListener(type, () => this.restorePlacement(), { signal: this.signal });
    }

    // `emptied` is the only signal when a page unloads media by clearing the source and
    // calling load(): nothing loads, so no `loadstart` follows.
    for (const type of ['emptied', 'loadstart']) {
      this.video.addEventListener(type, () => this.syncSourceAvailability(), { signal: this.signal });
    }

    for (const type of ['emptied', 'ended', 'pause', 'play']) {
      this.video.addEventListener(type, () => this.updatePausedMarker(), { signal: this.signal });
    }
    this.updatePausedMarker();

    // The title shows the video that played last; one already playing at attach counts.
    this.video.addEventListener('play', () => claimTitle(this), { signal: this.signal });
    if (!this.video.paused) {
      claimTitle(this);
    }

    /**
     * Handle timeupdate to display a progress bar.
     * @param {Event} event - Time update event
     */
    const timeUpdateAction = () => {
      this.setProgressVal();
    };

    /**
     * Handle progress to update the buffer line.
     * @param {Event} event - Progress event
     */
    const progressAction = () => {
      if (this.video.buffered.length === 0) {
        return;
      }

      const buffered = this.video.buffered.end(this.video.buffered.length - 1) / this.video.duration;
      this.setBufferVal(buffered);
    };

    /**
     * Handle timeupdate to display a progress bar.
     * @param {Event} event - Time update event
     */
    const volumeChangeAction = () => {
      const volume = this.video.volume;

      this.setVolumeVal(volume);
    };

    if (!this.handleTimeUpdate) {
      this.handleTimeUpdate = timeUpdateAction.bind(this);
      this.video.addEventListener('timeupdate', this.handleTimeUpdate, { signal: this.signal });
    }
    if (!this.handleProgress) {
      this.handleProgress = progressAction.bind(this);
      this.video.addEventListener('progress', this.handleProgress, { signal: this.signal });
    }
    if (!this.handleVolumeChange) {
      this.handleVolumeChange = volumeChangeAction.bind(this);
      this.video.addEventListener('volumechange', this.handleVolumeChange, { signal: this.signal });
    }

    // duration is often NaN at attach, so repaint when it becomes known rather than
    // waiting for playback.
    if (!this.handleDurationKnown) {
      this.handleDurationKnown = timeUpdateAction.bind(this);
      this.video.addEventListener('loadedmetadata', this.handleDurationKnown, { signal: this.signal });
      this.video.addEventListener('durationchange', this.handleDurationKnown, { signal: this.signal });
    }

    logger.debug('Added essential media event handlers: play, seeked');
  }

  /**
   * Set up mutation observer for src attribute changes
   * @private
   */
  setupMutationObserver() {
    if (this.targetObserver) {
      return;
    }

    this.targetObserver = new MutationObserver((mutations) => {
      if (this.signal.aborted) {
        this.targetObserver.disconnect();
        return;
      }

      mutations.forEach((mutation) => {
        if (mutation.type === 'attributes' && mutation.attributeName === 'src') {
          logger.debug('Mutation of A/V element detected');
          if (!this.syncSourceAvailability()) {
            this.actionHandler.adjustSpeed(this.video);
            this.shadowManager.adjustLocation();
          }
        }
      });
    });

    // currentSrc is a property, not an attribute, so it never makes a record.
    this.targetObserver.observe(this.video, {
      attributeFilter: ['src'],
    });
  }

  /**
   * Whether the video has nothing to play and nothing it could load. A page that
   * unloads media (removeAttribute('src') or src = '', then load()) leaves currentSrc
   * on the last resource, and the src property of an empty attribute resolves to the
   * page URL, so neither tells. Media that has data stays available: removing src
   * without load() keeps the old resource playing.
   * @returns {boolean}
   */
  hasNoSource() {
    const video = this.video;
    if (video.readyState >= 2) {
      return false;
    }

    return !video.getAttribute('src') && !video.srcObject && !video.querySelector('source');
  }

  /**
   * Re-derive vsc-nosource, the final hide: a speed flash cannot show the controller
   * of unloaded media, such as a spent ad video left over the real one.
   * @returns {boolean} whether the video has no source
   */
  syncSourceAvailability() {
    const noSource = this.hasNoSource();
    this.wrapperDiv?.classList.toggle('vsc-nosource', noSource);

    return noSource;
  }

  setupIntersectionObserver() {
    if (this.video.tagName === 'AUDIO') {
      return;
    }
    if (this.intersectionObserver) {
      return;
    }

    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (this.signal.aborted) {
          this.intersectionObserver.disconnect();
          return;
        }

        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            logger.debug('[setupIntersectionObserver] Video is visible; showing and adjusting location');
            this.isVisible = true;
            this.restorePlacement();
            this.shadowManager.show();
            this.shadowManager.adjustLocation();
            this.startScrollListener();
            this.startResizeListener();
          } else {
            logger.debug('[setupIntersectionObserver] Video is not visible; hiding controller');
            this.isVisible = false;
            this.shadowManager.hide();
            this.stopScrollListener();
            this.stopResizeListener();
          }
        });
      },
      { threshold: 0.1 }
    );

    this.intersectionObserver.observe(this.video);
  }

  setupVideoResizeObserver() {
    // Anchor mode: the browser places the controller, and adjustLocation() does nothing.
    if (this.videoResizeObserver || this.shadowManager.anchorPositioning) {
      return;
    }

    this.videoResizeObserver = new ResizeObserver(() => this.shadowManager.adjustLocation());

    this.videoResizeObserver.observe(this.video);
  }

  // Anchor mode skips the scroll and resize listeners, as setupVideoResizeObserver does.
  startScrollListener() {
    if (this.shadowManager.anchorPositioning) {
      return;
    }
    window.addEventListener('scroll', this.scrollListener, { signal: this.signal });
  }
  stopScrollListener() {
    window.removeEventListener('scroll', this.scrollListener);
  }

  startResizeListener() {
    if (this.shadowManager.anchorPositioning) {
      return;
    }
    window.addEventListener('resize', this.resizeListener, { signal: this.signal });
  }
  stopResizeListener() {
    window.removeEventListener('resize', this.resizeListener);
  }

  startHandlers() {
    // Set up event handlers
    this.setupEventHandlers();

    // Set up mutation observer for src changes
    this.setupMutationObserver();
    this.setupIntersectionObserver();
    this.setupVideoResizeObserver();
  }

  stopHandlers() {
    // Remove event listeners by aborting
    this.abortController.abort();

    this.handlePlay = null;
    this.handleSeek = null;

    this.handleTimeUpdate = null;
    this.handleVolumeChange = null;

    // Disconnect mutation observer
    this.targetObserver?.disconnect();
    this.intersectionObserver?.disconnect();
    this.videoResizeObserver?.disconnect();

    this.targetObserver = null;
    this.intersectionObserver = null;
    this.videoResizeObserver = null;
  }

  /** Mark the pill of a video the user paused, not one that never started or ended. */
  updatePausedMarker() {
    const started = this.video.currentTime > 0 || this.video.played.length > 0;
    const paused = this.video.paused && started && !this.video.ended;
    this.wrapperDiv?.classList.toggle('vsc-paused', Boolean(this.config.settings.pillPausedMarker && paused));
  }

  /** Show which video an action reached. */
  flash() {
    this.flashRing?.flash();

    // A new flash restarts the pulse, as it restarts the ring.
    this.pulseAnimation?.cancel();
    if (this.controllerDiv) {
      this.pulseAnimation = pulse(this.controllerDiv, this.config.settings.flashRing.color);
    }
  }

  /** Show that the browser refused an action on this video. */
  flashFailure() {
    this.flashRing?.flashFailure();
  }

  /**
   * Remove controller and clean up
   */
  remove() {
    logger.debug('Removing VideoController');

    // Remove DOM element
    this.wrapperDiv?.remove();
    this.flashRing?.remove();
    releaseTitle(this);

    this.shadowManager.disableAnchorPositioning();

    this.stopHandlers();

    this.actionHandler.eventManager?.unobserveShadowRateChange(this.rateChangeRoot);
    this.rateChangeRoot = null;

    stateManager.removeController(this.controllerId);

    // Remove reference from video element
    delete this.video.vsc;

    logger.debug('VideoController removed successfully');
  }

  /**
   * Generate unique controller ID for badge tracking
   * @param {HTMLElement} target - Video/audio element
   * @returns {string} Unique controller ID
   * @private
   */
  generateControllerId(target) {
    const timestamp = Date.now();
    const src = target.currentSrc || target.src || 'no-src';
    const tagName = target.tagName.toLowerCase();

    // Create a simple hash from src for uniqueness
    const srcHash = src.split('').reduce((hash, char) => {
      hash = (hash << 5) - hash + char.charCodeAt(0);
      return hash & hash; // Convert to 32-bit integer
    }, 0);

    const random = Math.floor(Math.random() * 1000);
    return `${tagName}-${Math.abs(srcHash)}-${timestamp}-${random}`;
  }

  /**
   * Check if the video element is currently visible
   * @returns {boolean} True if video is visible
   */
  isVideoVisible() {
    logger.debug('[isVideoVisible] start', this.video);

    // Check if video is still connected to DOM
    if (!this.video.isConnected) {
      logger.debug('[isVideoVisible] video is NOT connected');
      return false;
    }

    if (this.video.tagName === 'AUDIO') {
      logger.debug('[isVideoVisible] audio element; not checking visibility');
      return true;
    }

    // Check computed style for visibility. opacity is excluded for the same reason as
    // in shouldStartHidden: sites toggle it for fades and poster overlays.
    const style = window.getComputedStyle(this.video);
    if (style.display === 'none' || style.visibility === 'hidden') {
      logger.debug('[isVideoVisible] video style makes it hidden');
      return false;
    }

    // Check if video has reasonable dimensions
    const rect = this.video.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      logger.debug('[isVideoVisible] video has width or height set to 0');
      return false;
    }

    logger.debug('[isVideoVisible] video IS visible');
    return true;
  }

  /**
   * Match the controller's visibility to the video's.
   * Called when the video's style or class changes.
   */
  updateVisibility() {
    // The display action sets vsc-manual on the host, so the state is the user's choice.
    if (this.wrapperDiv?.classList.contains('vsc-manual')) {
      return;
    }

    // Audio players are often invisible by design but still controllable, so their
    // controller follows the audio setting rather than the element's visibility.
    const shouldShow = this.video.tagName === 'AUDIO' ? this.config.settings.audioBoolean : this.isVideoVisible();

    // start/stopHandlers rebuild observers, so only run them on an actual change.
    if (shouldShow === this.isVisible) {
      return;
    }

    this.isVisible = shouldShow;

    if (shouldShow) {
      this.shadowManager.show();
      this.startHandlers();
      logger.debug('Showing controller - video became visible');
    } else {
      this.shadowManager.hide();
      this.stopHandlers();
      logger.debug('Hiding controller - video became invisible');
    }
  }

  /**
   * Set speed indicator's text
   * @param {number|string} value - Speed value
   */
  setSpeedVal(value) {
    logger.debug(`setSpeedVal: ${value}`);
    this.shadowManager.speed(value);
  }

  /**
   * Set volume indicator's text
   * @param {number|string} value - Volume value
   */
  setVolumeVal(value) {
    logger.debug(`setVolumeVal: ${value}`);
    this.shadowManager.volume(value);
  }

  /**
   * Set buffer indicator's width
   * @param {number|string} value - Buffer value
   */
  setBufferVal(value) {
    const percent = ((Number(value) || 0) * 100).toFixed(1);

    this.shadowManager.bufferLine.style.width = `${percent}%`;
  }

  /**
   * Set progress indicator's text and width
   */
  setProgressVal() {
    const { currentTime, duration } = this.video;
    const hourAlwaysVisible = duration >= 3600;

    const progress = currentTime / duration;
    const percent = ((Number(progress) || 0) * 100).toFixed(1);

    if (progress > 0.0001 && progress < 1.0 && this.isVisible && !this.video.loop) {
      showTitleProgress(this, percent);
    } else {
      clearTitleProgress(this);
    }

    // this.shadowManager.controllerDiv.style.display = 'flex';
    this.shadowManager.progress({ percent, hourAlwaysVisible });

    this.shadowManager.current(currentTime);
    this.shadowManager.total(duration);
  }
}

// Create singleton instance
window.VSC.VideoController = VideoController;

// Global variables available for both browser and testing
