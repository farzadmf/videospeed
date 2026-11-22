type Props = {
  compact: boolean;
  count: number;
};

// Outside every section and identical in both modes, so toggling compact never moves it.
export const ListHeader = ({ compact, count }: Props) => (
  <div
    className={`text-base-content/60 mx-4 mt-3 flex h-6 items-center justify-between border-b px-1 text-[10px] font-semibold tracking-wide whitespace-nowrap uppercase ${
      compact ? 'border-success/40' : 'border-warning/40'
    }`}
  >
    <span>
      {count} {count === 1 ? 'video' : 'videos'}
    </span>
    <span className={compact ? 'text-success' : 'text-warning'}>compact mode {compact ? 'on' : 'off'}</span>
  </div>
);
