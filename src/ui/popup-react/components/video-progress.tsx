import { VideoItem } from '../use-inventory';

function formatTime(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = String(s % 60).padStart(2, '0');

  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

// The pill's colour for a segment whose category has none.
const SEGMENT_COLOR = '#12c712';

const percent = (part: number, whole: number) => `${Math.min(100, (part / whole) * 100)}%`;

/** A slim bar and one line of times, the same figures the on-page pill shows. */
export const VideoProgress = ({ video }: { video: VideoItem }) => {
  const { bufferedEnd, currentTime, duration, muted, playing, segments, speed, volume } = video;

  // Not loaded far enough to know its length.
  if (duration === 0) {
    return null;
  }

  if (duration === null) {
    return (
      <div className="text-base-content/60 col-span-full font-mono text-[11px] tabular-nums">
        <span className="text-error">● live</span> · {formatTime(currentTime)}
      </div>
    );
  }

  // Remaining real time, at the current speed, as the pill shows it.
  const left = (duration - currentTime) / (speed || 1);

  return (
    <div className="col-span-full flex flex-col gap-1 py-0.5">
      {/* The pill's layers and colours: track, buffered, segments, then played in red. */}
      <div className="bg-base-content/10 relative h-1 overflow-hidden rounded-full">
        <div
          className="bg-base-content/25 absolute inset-y-0 left-0"
          style={{ width: percent(bufferedEnd, duration) }}
        />
        {segments
          .filter((s) => !s.full)
          .map((s) => (
            <div
              className="absolute inset-y-0"
              key={`${s.start}-${s.end}`}
              style={{
                backgroundColor: s.color ?? SEGMENT_COLOR,
                left: percent(s.start, duration),
                width: percent(s.end - s.start, duration),
              }}
            />
          ))}
        {/* Snapshots arrive once a second; easing over that second keeps a playing bar moving. */}
        <div
          className={`absolute inset-y-0 left-0 rounded-full bg-red-600 ${playing ? 'transition-[width] duration-1000 ease-linear' : ''}`}
          style={{ width: percent(currentTime, duration) }}
        />
      </div>

      <div className="text-base-content/60 flex justify-between font-mono text-[11px] tabular-nums">
        <span>
          {formatTime(currentTime)} / {formatTime(duration)}
        </span>
        <span>{Math.round((currentTime / duration) * 100)}%</span>
        {segments
          .filter((s) => s.full)
          .map((s) => (
            <span
              className="rounded-sm px-1 font-semibold text-black"
              key={s.label}
              style={{ backgroundColor: s.color ?? SEGMENT_COLOR }}
            >
              {s.label}
            </span>
          ))}
        {(muted || volume < 1) && <span>{muted ? '🔇' : `🔊${Math.round(volume * 100)}%`}</span>}
        <span>−{formatTime(left)}</span>
      </div>
    </div>
  );
};
