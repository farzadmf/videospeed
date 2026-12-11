/**
 * YouTube-specific handler
 */
import { map } from 'lodash-es';

import { SPB_CATEGORIES } from '../shared/defaults.js';
import { hashPrefix } from '../utils/hash.js';
import { logger } from '../utils/logger.js';
import { playBeep } from '../utils/sound.js';
import { BaseSiteHandler } from './base-handler.js';

window.VSC = window.VSC || {};

/** ?v= on a watch page, the path on Shorts */
function currentVideoId() {
  const url = new URL(location.href);
  return url.searchParams.get('v') ?? url.pathname.match(/^\/shorts\/([^/?#]+)/)?.[1] ?? null;
}

/** A SponsorBlock category's display name, such as "Self-promotion" */
function categoryLabel(name) {
  const known = SPB_CATEGORIES.find((c) => c.name === name)?.label;
  if (known) {
    return known;
  }
  const words = name.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export class YouTubeHandler extends BaseSiteHandler {
  constructor(settings) {
    super(settings);

    this.settings = settings;

    const yt = this.settings.sites.youtube;
    this.spb_sound_enabled = yt.spb_sound_enabled;
    this.spb_skip_sound = yt.spb_skip_sound;
    this.spb_unskip_sound = yt.spb_unskip_sound;
    this.spb_enabled = yt.spb_enabled;
    this.spb_interval = yt.spb_interval;
    this.spb_categories = yt.spb_categories;
    this.spb_categoriesByName = new Map(yt.spb_categories.map((c) => [c.name, c]));

    this.segments = [];
    this.segmentDivs = [];
    this.skipHistory = [];
    this.skippedSegmentIds = new Set();
    this.skipSegmentsIntervalId = null;
    this.handleTimeUpdateForSkip = null;
  }

  /**
   * Check if this handler applies to YouTube
   * @returns {boolean} True if on YouTube
   */
  static matches() {
    // youtube-nocookie.com serves the same player for privacy-enhanced embeds.
    // music.youtube.com stays out: different player shell.
    return location.hostname === 'www.youtube.com' || location.hostname === 'www.youtube-nocookie.com';
  }

  /**
   * Get YouTube-specific controller positioning
   * @param {HTMLElement} parent - Parent element
   * @param {HTMLElement} video - Video element
   * @returns {Object} Positioning information
   */
  getControllerPosition(parent) {
    // YouTube requires special positioning to ensure controller is on top
    const targetParent = parent.parentElement;

    // MyNote: upstream detects embedded YouTube via #player-controls and inserts
    // into the grandparent (#player) to fix a stacking context issue. Disabled
    // because #player-controls also exists on regular YouTube (ytd-video-preview),
    // causing wrong insertion point and YouTube crashes.
    // See: https://github.com/igrigorik/videospeed/commit/be7a896
    // UPSTREAM UPDATE: now scopes the query to targetParent.parentElement to avoid
    // falsely matching a global #player-controls on the desktop site.
    //
    // if (
    //   targetParent &&
    //   targetParent.parentElement &&
    //   targetParent.parentElement.querySelector('#player-controls')
    // ) {
    //   targetParent = targetParent.parentElement;
    // }

    return {
      insertionPoint: targetParent,
      insertionMethod: 'firstChild',
      targetParent: targetParent,
    };
  }

  /**
   * Initialize YouTube-specific functionality
   * @param {Document} document - Document object
   */
  initialize(document) {
    super.initialize(document);

    // Set up YouTube-specific CSS handling
    this.setupYouTubeCSS();
  }

  /**
   * Set up YouTube-specific functionality
   */
  setup({ onHide, onShow, shadowManager, signal, spyDiv, video }) {
    super.setup();

    // Set up YouTube-specific CSS handling
    this.setupYouTubeCSS();

    this.onHide = onHide;
    this.onShow = onShow;
    this.shadowManager = shadowManager;
    this.signal = signal;
    this.spyDiv = spyDiv;
    this.video = video;

    this.target = video.closest('.html5-video-player');

    this.setupObserver();
    this.startSkipSegments();
  }

  setupObserver() {
    this.observer = new MutationObserver(() => {
      if (this.signal.aborted) {
        this.disconnect();
        return;
      }

      const shouldHide = getComputedStyle(this.spyDiv).getPropertyValue('--should-hide');
      if (shouldHide === 'yes') {
        this.onHide();
      } else {
        this.onShow();
      }
    });

    this.observe();
  }

  observe() {
    this.observer.observe(this.target, { attributes: true, attributeFilter: ['class'] });
  }

  disconnect() {
    this.observer.disconnect();
  }

  /**
   * Handle site-specific cleanup
   */
  cleanup() {
    this.stopSkipSegments();
    super.cleanup();

    this.observer?.disconnect();
  }

  /**
   * Set up YouTube-specific CSS classes and positioning
   * @private
   */
  setupYouTubeCSS() {
    // YouTube has complex CSS that can hide our controller
    // The inject.css already handles this, but we could add dynamic adjustments here
    logger.debug('YouTube CSS setup completed');
  }

  /**
   * Check if video should be ignored on YouTube
   * @param {HTMLMediaElement} video - Video element
   * @returns {boolean} True if video should be ignored
   */
  shouldIgnoreVideo(video) {
    // Ignore thumbnail videos and ads
    return (
      video.classList.contains('video-thumbnail') || video.parentElement?.classList.contains('ytp-ad-player-overlay')
    );
  }

  /**
   * Get YouTube-specific video container selectors
   * @returns {Array<string>} CSS selectors
   */
  getVideoContainerSelectors() {
    return ['.html5-video-player', '#movie_player', '.ytp-player-content'];
  }

  /**
   * Handle special video detection for YouTube
   * @param {Document} document - Document object
   * @returns {Array<HTMLMediaElement>} Additional videos found
   */
  detectSpecialVideos(document) {
    const videos = [];

    // Look for videos in iframes (embedded players)
    try {
      const iframes = document.querySelectorAll('iframe[src*="youtube.com"]');
      iframes.forEach((iframe) => {
        try {
          const iframeDoc = iframe.contentDocument;
          if (iframeDoc) {
            const iframeVideos = iframeDoc.querySelectorAll('video');
            videos.push(...Array.from(iframeVideos));
          }
        } catch {
          // Cross-origin iframe, ignore
        }
      });
    } catch (e) {
      logger.debug(`Could not access YouTube iframe videos: ${e.message}`);
    }

    return videos;
  }

  /**
   * Handles sponsored segments from the video that can be skipped.
   * Uses SponsorBlock's privacy-preserving hash-prefix endpoint so the plaintext
   * videoID never leaves the browser.
   * @param {string|null} videoId
   * @returns {Promise<Array<{start: number, end: number, category: string}>>}
   */
  async initSkipSegments(videoId) {
    if (!this.spb_enabled) {
      return [];
    }

    logger.info('[initSkipSegments] videoId', videoId);

    if (!videoId) {
      return [];
    }

    let segments = [];
    try {
      const prefix = await hashPrefix(videoId, 4);
      const params = new URLSearchParams();
      params.set('categories', JSON.stringify(this.spb_categories.map((c) => c.name)));
      params.set('actionTypes', JSON.stringify(['skip', 'full']));

      const res = await fetch(`https://sponsor.ajay.app/api/skipSegments/${prefix}?${params}`);
      const json = await res.json();

      const match = Array.isArray(json) ? json.find((v) => v.videoID === videoId) : null;
      if (match && Array.isArray(match.segments)) {
        segments = map(match.segments, (r) => {
          const cfg = this.spb_categoriesByName.get(r.category);
          return {
            actionType: r.actionType,
            category: r.category,
            color: cfg?.color,
            end: Math.floor(r.segment[1]),
            should_skip: cfg?.should_skip ?? false,
            start: Math.ceil(r.segment[0]),
          };
        });
      }
    } catch (err) {
      logger.info('[initSkipSegments] error', err);
    }

    logger.info('[initSkipSegments] segments', segments);
    return segments;
  }

  /**
   * Start skip-segment monitoring: periodic API fetch + timeupdate listener for auto-skip.
   */
  startSkipSegments() {
    this.stopSkipSegments();

    const fetchAndUpdate = async () => {
      const videoId = currentVideoId();
      const newSegments = await this.initSkipSegments(videoId);

      // A video switch during the fetch makes its result stale.
      if (currentVideoId() !== videoId) {
        return;
      }

      const dataChanged =
        newSegments.length !== this.segments.length ||
        newSegments.some((s, i) => s.start !== this.segments[i].start || s.end !== this.segments[i].end);

      // Re-sync even when data is unchanged: segments may be missing from the
      // DOM (never rendered, or removed by a YouTube re-render).
      const domStale = !this.#hasSegmentsRendered();

      if (!dataChanged && !domStale) {
        return;
      }

      this.#clearSegments();
      this.segments = newSegments;
      this.#renderSegments();
      this.#publishSegments();
    };

    // YouTube reuses the element for the next video: clear on a new source, then fetch
    // once its metadata, and so its URL, is in.
    this.handleSourceChange = () => this.#resetSegments();
    this.handleMetadata = () => fetchAndUpdate();
    this.video.addEventListener('loadstart', this.handleSourceChange);
    this.video.addEventListener('loadedmetadata', this.handleMetadata);

    const startInterval = () => {
      fetchAndUpdate();

      if (this.spb_interval && this.spb_interval > 0) {
        this.skipSegmentsIntervalId = setInterval(fetchAndUpdate, this.spb_interval * 1000);
      }
    };

    this.handleTimeUpdateForSkip = () => this.checkSkipSegments();
    this.video.addEventListener('timeupdate', this.handleTimeUpdateForSkip);

    if (this.video.readyState === HTMLMediaElement.HAVE_ENOUGH_DATA) {
      startInterval();
    } else {
      this.video.addEventListener('canplaythrough', () => startInterval(), { once: true });
    }
  }

  /**
   * Stop skip-segment monitoring and clean up timers/listeners.
   */
  stopSkipSegments() {
    if (this.skipSegmentsIntervalId !== null) {
      clearInterval(this.skipSegmentsIntervalId);
      this.skipSegmentsIntervalId = null;
    }

    if (this.handleTimeUpdateForSkip && this.video) {
      this.video.removeEventListener('timeupdate', this.handleTimeUpdateForSkip);
      this.handleTimeUpdateForSkip = null;
    }

    if (this.handleSourceChange && this.video) {
      this.video.removeEventListener('loadstart', this.handleSourceChange);
      this.video.removeEventListener('loadedmetadata', this.handleMetadata);
      this.handleSourceChange = null;
      this.handleMetadata = null;
    }
  }

  /**
   * Manually skip the current sponsor segment.
   * Also re-skips segments after an undo. Pushes to skipHistory so undo still works.
   * @param {HTMLMediaElement} video - Video element
   */
  doSkip(video) {
    const currentTime = video.currentTime;

    // Find segment we're currently inside, or the next upcoming one
    const segment =
      this.segments.find((s) => currentTime >= s.start && currentTime < s.end) ||
      this.segments.find((s) => s.start > currentTime);

    if (!segment) {
      return;
    }

    const segmentId = `${segment.start}:${segment.end}`;
    logger.info(`[doSkip] Skipping segment ${segmentId} (${segment.start}s → ${segment.end}s)`);

    this.#skipSegment(segment);
  }

  /**
   * Undo the last auto-skip by seeking back.
   * The segment stays in skippedSegmentIds to prevent auto-re-skip;
   * use doSkip to manually re-skip.
   * @param {HTMLMediaElement} video - Video element
   */
  undoSkip(video) {
    if (this.skipHistory.length === 0) {
      return;
    }

    const entry = this.skipHistory.pop();
    video.currentTime = entry.position;
    logger.info(`[undoSkip] Seeking back to ${entry.position}`);

    if (this.spb_sound_enabled) {
      const soundUrl = window.VSC._soundUrls?.[this.spb_unskip_sound];
      playBeep(soundUrl, video.muted ? 0 : video.volume);
    }
  }

  /**
   * Check if current playback position falls within a sponsor segment and auto-skip.
   * @private
   */
  checkSkipSegments() {
    if (!this.video) {
      return;
    }

    const currentTime = this.video.currentTime;

    for (const segment of this.segments) {
      if (!segment.should_skip) {
        continue;
      }

      const segmentId = `${segment.start}:${segment.end}`;

      if (this.skippedSegmentIds.has(segmentId)) {
        continue;
      }

      if (currentTime >= segment.start && currentTime < segment.end) {
        logger.info(`[checkSkipSegments] Skipping segment ${segmentId} (${segment.start}s → ${segment.end}s)`);

        this.#skipSegment(segment);

        break;
      }
    }
  }

  /**
   * Skips the video to the end of the given segment, records it in history,
   * and plays a notification sound if enabled.
   * @param {object} segment - The segment to skip, with `start` and `end` properties (seconds).
   */
  #skipSegment(segment) {
    const segmentId = `${segment.start}:${segment.end}`;

    this.skipHistory.push({ position: this.video.currentTime, segment });
    this.skippedSegmentIds.add(segmentId);
    this.video.currentTime = segment.end;

    if (this.spb_sound_enabled) {
      const soundUrl = window.VSC._soundUrls?.[this.spb_skip_sound];
      playBeep(soundUrl, this.video.muted ? 0 : this.video.volume);
    }
  }

  /**
   * Render the cached segments as overlay divs on the controller's progress bar.
   * Full segments span the whole bar; skip segments sit above the live progress
   * line so they stay visible.
   * @private
   */
  #renderSegments() {
    const container = this.shadowManager.progressLineContainer;
    if (!container) {
      return;
    }
    const totalDuration = this.video.duration;

    // A full-video label marks the whole video, as SponsorBlock shows it: a tag, not a
    // timeline segment, which would cover the real segments.
    for (const segment of this.segments.filter((s) => s.actionType === 'full')) {
      const tag = document.createElement('span');
      tag.className = 'vsc-full-label';
      tag.textContent = categoryLabel(segment.category);
      tag.style.backgroundColor = segment.color ?? '';
      this.shadowManager.topContainer?.appendChild(tag);
    }

    this.segments
      .filter((s) => s.actionType !== 'full')
      .forEach((segment) => {
        const segmentDiv = document.createElement('div');
        segmentDiv.className = 'vsc-progress-line-segment';

        const leftPercent = (segment.start / totalDuration) * 100;
        const widthPercent = ((segment.end - segment.start) / totalDuration) * 100;
        segmentDiv.style.left = `${leftPercent}%`;
        segmentDiv.style.width = `${widthPercent}%`;
        segmentDiv.style.zIndex = '3';

        if (segment.color) {
          segmentDiv.style.backgroundColor = segment.color;
        }

        this.segmentDivs.push(segmentDiv);
        container.appendChild(segmentDiv);
      });
  }

  /**
   * Remove all rendered segment divs from the progress bar.
   * @private
   */
  #resetSegments() {
    this.#clearSegments();
    this.segments = [];
    this.skipHistory = [];
    this.skippedSegmentIds.clear();
    this.#publishSegments();
  }

  /** For the popup's progress bar. */
  #publishSegments() {
    if (!this.video?.vsc) {
      return;
    }

    this.video.vsc.skipSegments = this.segments.map((s) => ({
      color: s.color ?? null,
      end: s.end,
      full: s.actionType === 'full',
      label: categoryLabel(s.category),
      start: s.start,
    }));
  }

  #clearSegments() {
    // Query the live container; cached divs may be orphaned (YouTube re-rendered
    // the subtree), so container.removeChild on them would throw.
    const container = this.shadowManager.progressLineContainer;
    container?.querySelectorAll('.vsc-progress-line-segment').forEach((div) => div.remove());
    this.shadowManager.topContainer?.querySelectorAll('.vsc-full-label').forEach((tag) => tag.remove());
    this.segmentDivs = [];
  }

  /**
   * Whether the rendered segment divs match the cached segment data and are
   * still attached to the progress-line container. Detects a desync between our
   * cached data and what's actually in the DOM.
   * @returns {boolean} True if the DOM is in sync with the cached segments
   * @private
   */
  #hasSegmentsRendered() {
    // Count what the live container holds. parentNode is unreliable: it survives
    // the container being detached, so a div can look attached while off-screen.
    const container = this.shadowManager.progressLineContainer;
    if (!container || !container.isConnected) {
      return false;
    }
    const full = this.segments.filter((s) => s.actionType === 'full').length;
    return (
      container.querySelectorAll('.vsc-progress-line-segment').length === this.segments.length - full &&
      (this.shadowManager.topContainer?.querySelectorAll('.vsc-full-label').length ?? 0) === full
    );
  }
}

// Create singleton instance
window.VSC.YouTubeHandler = YouTubeHandler;
