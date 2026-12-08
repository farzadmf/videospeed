import { INVENTORY_KIND, INVENTORY_PORT, MESSAGE_TYPES } from '@shared/constants';

export const openOptions = () => chrome.runtime.openOptionsPage();

export type MediaEntry = {
  /** seconds; where the buffered range around the playhead ends */
  bufferedEnd: number;
  /** seconds */
  currentTime: number;
  /** seconds; null for a live stream */
  duration: number | null;
  id: string;
  inView: boolean;
  /** '' when the page provides none; the popup names it by position */
  label: string;
  muted: boolean;
  /** paused after it started, and not at its end */
  paused: boolean;
  playing: boolean;
  /** SponsorBlock-style marks on the timeline, in seconds; full covers the whole video */
  segments: { color: string | null; end: number; full: boolean; label: string; start: number }[];
  speed: number;
  /** pixels visible in the top-level viewport */
  visibleArea: number;
  /** 0 to 1 */
  volume: number;
};

export type FrameSnapshot = {
  entries: MediaEntry[];
  frameToken: string;
  isTop: boolean;
  kind: typeof INVENTORY_KIND.SNAPSHOT;
  /** Where the frame sits among the page's videos, one number per frame level; null until known */
  place: number[] | null;
  url: string;
};

export type CommandOutcome = {
  action: VideoAction;
  commandId: number;
  kind: typeof INVENTORY_KIND.OUTCOME;
  outcome: 'applied' | 'refused' | 'unknown-target';
  target: string;
};

/** A popup action, named the way the page's action handler names it. */
export type VideoAction = {
  name: string;
  value?: number;
};

type InventoryHandlers = {
  onOutcome: (outcome: CommandOutcome) => void;
  onSnapshot: (snapshot: FrameSnapshot) => void;
};

/**
 * Open the inventory port to every frame of the active tab. Chrome fans one port out
 * to all of them, and closing the popup disconnects it, which stops their reporting.
 * @returns `close` to close the port, and `sendCommand` to act on one video
 */
export function connectInventory({ onOutcome, onSnapshot }: InventoryHandlers) {
  let port: chrome.runtime.Port | undefined;
  let closed = false;

  // A key pressed in the moment between the popup opening and the port existing
  // would otherwise be lost.
  const pending: unknown[] = [];

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (tabId === undefined || closed) {
      return;
    }

    port = chrome.tabs.connect(tabId, { name: INVENTORY_PORT });
    port.onMessage.addListener((message: CommandOutcome | FrameSnapshot) => {
      if (message.kind === INVENTORY_KIND.OUTCOME) {
        onOutcome(message);
      } else {
        onSnapshot(message);
      }
    });

    // A page with no content script never answers; nothing to do but stop listening.
    // That disconnect sets lastError, and Chrome logs an extension error for any
    // lastError the handler does not read.
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      port = undefined;
    });

    for (const message of pending.splice(0)) {
      port.postMessage(message);
    }
  });

  return {
    close: () => {
      closed = true;
      port?.disconnect();
    },

    // Every frame receives it; only the frame that owns the target acts, and it echoes
    // commandId back so the outcome can be matched to this command.
    sendCommand: (commandId: number, target: string, action: VideoAction) => {
      const message = { action, commandId, target, type: MESSAGE_TYPES.INVENTORY_COMMAND };
      if (port) {
        port.postMessage(message);
      } else if (!closed) {
        pending.push(message);
      }
    },
  };
}

/**
 * Send a command through executeScript, which carries the popup key press into the
 * page as a user gesture; PiP needs one. activeTab does not reach cross-origin frames.
 * @returns whether the script ran; the outcome comes back on the port
 */
export async function sendCommandWithGesture(commandId: number, target: string, action: VideoAction) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) {
    return false;
  }

  const message = { action, commandId, target, type: MESSAGE_TYPES.INVENTORY_COMMAND };
  try {
    await chrome.scripting.executeScript({
      args: [message],
      func: (detail) => {
        document.documentElement.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail }));
      },
      target: { allFrames: true, tabId: tab.id },
      world: 'MAIN',
    });
    return true;
  } catch {
    return false;
  }
}

export type VscStatus =
  { reachable: false } | { abort: boolean; controllerCount: number; initialized: boolean; reachable: true };

export function getStatus(): Promise<VscStatus> {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs[0]?.id;

      if (tabId === undefined) {
        resolve({ reachable: false });
        return;
      }

      chrome.tabs.sendMessage(tabId, { type: MESSAGE_TYPES.STATUS }, (reply) => {
        if (chrome.runtime.lastError || !reply) {
          resolve({ reachable: false });
          return;
        }
        resolve({ reachable: true, ...reply });
      });
    });
  });
}
