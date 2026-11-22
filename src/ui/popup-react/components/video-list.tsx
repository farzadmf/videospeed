import { useHotkey } from '@tanstack/react-hotkeys';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { LuPause, LuPlay } from 'react-icons/lu';

import { SELECT_NEXT_ARROW, SELECT_NEXT_KEY, SELECT_PREVIOUS_ARROW, SELECT_PREVIOUS_KEY } from '../shortcuts';
import { VideoItem } from '../use-inventory';
import { PopupProgress } from '../use-settings';
import { VideoProgress } from './video-progress';

// Fixed widths for every column but the label, so each row lines up with the others:
// label, play mark, speed, in-view badge.
const ROW_COLUMNS = 'grid grid-cols-[minmax(0,1fr)_1rem_3rem_4.5rem]';

type Props = {
  compact: boolean;
  onSelect: (id: string) => void;
  onSelectNext: () => void;
  onSelectPrevious: () => void;
  pausedMarker: boolean;
  progressFor: PopupProgress;
  selectedId: string | undefined;
  videos: VideoItem[];
};

export const VideoList = ({
  compact,
  onSelect,
  onSelectNext,
  onSelectPrevious,
  pausedMarker,
  progressFor,
  selectedId,
  videos,
}: Props) => {
  useHotkey({ key: SELECT_NEXT_KEY }, onSelectNext);
  useHotkey({ key: SELECT_NEXT_ARROW }, onSelectNext);
  useHotkey({ key: SELECT_PREVIOUS_KEY }, onSelectPrevious);
  useHotkey({ key: SELECT_PREVIOUS_ARROW }, onSelectPrevious);

  // The list scrolls on a page with many videos; keep the selected row in sight, with
  // scroll-padding leaving a margin so it never sits on the edge.
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!compact) {
      listRef.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [compact, selectedId]);

  // Compact: exactly three rows, the selected one and one on each side. Rows differ in
  // height (the selected one carries its progress), so the window is measured.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) {
      return;
    }

    list.style.maxHeight = '';
    if (!compact) {
      return;
    }

    const rows = [...list.children] as HTMLElement[];
    if (rows.length === 0) {
      return;
    }

    // Before the selection settles, the first rows: leaving the full height for that
    // moment makes the popup open large and then shrink.
    const selected = Math.max(
      0,
      rows.findIndex((row) => row.dataset.selected === 'true')
    );
    const first = Math.max(0, Math.min(selected - 1, rows.length - 3));
    const last = Math.min(rows.length - 1, first + 2);
    const top = rows[first].offsetTop;
    const padding = rows[0].offsetTop;

    list.style.maxHeight = `${rows[last].offsetTop + rows[last].offsetHeight - top + 2 * padding}px`;
    list.scrollTop = top - padding;
  }, [compact, selectedId, videos.length]);

  return (
    <ul className="relative flex max-h-72 scroll-py-12 flex-col gap-0.5 overflow-y-auto p-0.5" ref={listRef}>
      {videos.map((video) => {
        const selected = video.id === selectedId;
        const markPaused = pausedMarker && video.paused;

        // Paused wins over selected: the selection still shows in the row's background.
        const outline = markPaused ? 'outline-2 outline-warning' : selected ? 'outline-1 outline-primary' : '';

        return (
          <li data-selected={selected} key={video.id}>
            <button
              className={`${ROW_COLUMNS} w-full items-center gap-2 rounded px-2 py-1 text-left text-sm ${
                selected ? 'bg-primary/20' : 'hover:bg-base-content/10 opacity-50 hover:opacity-100'
              } ${outline}`}
              onClick={() => onSelect(video.id)}
            >
              <span className="min-w-0 truncate" title={video.label}>
                {video.label}
              </span>

              <span className="flex justify-center">
                {video.playing && <LuPlay size={12} />}
                {markPaused && <LuPause className="text-warning" size={12} />}
              </span>

              <span className="text-base-content/70 text-right tabular-nums">{video.speed.toFixed(1)}x</span>

              <span
                className={`badge badge-xs w-full ${video.inView ? 'badge-success' : 'badge-ghost text-base-content/60'}`}
              >
                {video.inView ? 'in view' : 'off-screen'}
              </span>

              {(selected || progressFor === 'all') && <VideoProgress video={video} />}
            </button>
          </li>
        );
      })}
    </ul>
  );
};
