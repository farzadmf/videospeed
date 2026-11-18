import { LOG_LEVELS } from '@shared/constants';
import { ReactNode } from 'react';

import { Theme, applyTheme } from '../../theme';
import { Settings } from '../use-options';
import { CheckboxField, SelectField, TextField } from './fields';

type Props = {
  settings: Settings;
  update: (patch: Partial<Settings>) => void;
};

const THEME_OPTIONS = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

// ERROR(2) through VERBOSE(6), as the original page offered.
const LOG_LEVEL_OPTIONS = [
  { value: LOG_LEVELS.ERROR, label: '2: ERROR' },
  { value: LOG_LEVELS.WARNING, label: '3: WARNING' },
  { value: LOG_LEVELS.INFO, label: '4: INFO' },
  { value: LOG_LEVELS.DEBUG, label: '5: DEBUG' },
  { value: LOG_LEVELS.VERBOSE, label: '6: TRACE (VERBOSE)' },
];

const POPUP_PROGRESS_OPTIONS = [
  { value: 'selected', label: 'Selected video' },
  { value: 'all', label: 'Every video' },
];

const Group = ({ children }: { children: ReactNode }) => <div className="flex flex-col gap-1">{children}</div>;

const WithHint = ({ hint, title }: { hint: string; title: string }) => (
  <>
    {title}
    <br />
    <em className="text-base-content/70 text-base">{hint}</em>
  </>
);

// Indented under a heading, with the label column kept at the width of the others.
const SubField = ({ children, label }: { children: ReactNode; label: string }) => (
  <label className="flex items-center gap-3 py-1.5">
    <span className="w-56 pl-4 text-base">{label}</span>
    {children}
  </label>
);

export const GeneralSettings = ({ settings, update }: Props) => (
  <Group>
    <SelectField
      label="Theme"
      value={settings.theme}
      options={THEME_OPTIONS}
      onChange={(v) => {
        applyTheme(v as Theme);
        update({ theme: v as Theme });
      }}
    />
    <CheckboxField checked={settings.enabled} label="Enable" onChange={(v) => update({ enabled: v })} />
  </Group>
);

export const ControllerSettings = ({ settings, update }: Props) => (
  <Group>
    <CheckboxField
      checked={settings.startHidden}
      label="Hide controller by default"
      onChange={(v) => update({ startHidden: v })}
    />
    <CheckboxField
      checked={settings.anchorPositioning}
      label={
        <WithHint
          hint="On by default. Turn off to position the controller with JS scroll/resize tracking instead."
          title="Anchor positioning"
        />
      }
      onChange={(v) => update({ anchorPositioning: v })}
    />
    <CheckboxField
      checked={settings.controllerInPlayer}
      disabled={!settings.anchorPositioning}
      label={
        <WithHint
          hint="Puts the controller in the video's player, so page menus cover it and the player clips it. Needs anchor positioning; applies on the next page load."
          title="Controller inside the player"
        />
      }
      onChange={(v) => update({ controllerInPlayer: v })}
    />
    <TextField
      label="Controller opacity"
      type="number"
      value={settings.controllerOpacity}
      onChange={(v) => update({ controllerOpacity: Number(v) })}
    />
    <TextField
      label="Controller button size"
      type="number"
      value={settings.controllerButtonSize}
      onChange={(v) => update({ controllerButtonSize: Number(v) })}
    />
    <CheckboxField
      checked={settings.pillPausedMarker}
      label={<WithHint hint="An amber glow on the controller while its video is paused" title="Mark a paused video" />}
      onChange={(v) => update({ pillPausedMarker: v })}
    />
    <CheckboxField
      checked={settings.flashOnShortcut}
      label={<WithHint hint="Flash the videos a keyboard shortcut on the page changed" title="Flash on shortcuts" />}
      onChange={(v) => update({ flashOnShortcut: v })}
    />

    <div className="pt-1.5">
      <WithHint hint="Shows which video an action reached" title="Flash ring" />
    </div>
    <SubField label="Colour on success">
      <input
        className="h-10 w-16 cursor-pointer"
        type="color"
        value={settings.flashRing.color}
        onChange={(e) => update({ flashRing: { ...settings.flashRing, color: e.target.value } })}
      />
    </SubField>
    <SubField label="Colour on failure">
      <input
        className="h-10 w-16 cursor-pointer"
        type="color"
        value={settings.flashRing.failureColor}
        onChange={(e) => update({ flashRing: { ...settings.flashRing, failureColor: e.target.value } })}
      />
    </SubField>
    <SubField label="Width (px)">
      <input
        className="input input-bordered flex-1"
        min={1}
        type="number"
        value={settings.flashRing.width}
        onChange={(e) => update({ flashRing: { ...settings.flashRing, width: Number(e.target.value) } })}
      />
    </SubField>
  </Group>
);

export const PlaybackSettings = ({ settings, update }: Props) => (
  <Group>
    <CheckboxField
      checked={settings.rememberSpeed}
      label="Remember playback speed"
      onChange={(v) => update({ rememberSpeed: v })}
    />
    <CheckboxField
      checked={settings.forceLastSavedSpeed}
      label={
        <WithHint
          hint="Useful for video players that override the speeds set by VideoSpeed"
          title="Force last saved speed"
        />
      }
      onChange={(v) => update({ forceLastSavedSpeed: v })}
    />
    <CheckboxField
      checked={settings.audioBoolean}
      label="Work on audio"
      onChange={(v) => update({ audioBoolean: v })}
    />
  </Group>
);

export const ExclusiveKeysSetting = ({ settings, update }: Props) => (
  <CheckboxField
    checked={settings.exclusiveKeys}
    label={
      <WithHint hint="When possible, prevent websites from also handling VSC shortcut keys" title="Exclusive keys" />
    }
    onChange={(v) => update({ exclusiveKeys: v })}
  />
);

export const PopupSettings = ({ settings, update }: Props) => (
  <Group>
    <SelectField
      label="Show progress for"
      value={settings.popupProgress}
      options={POPUP_PROGRESS_OPTIONS}
      onChange={(v) => update({ popupProgress: v as Settings['popupProgress'] })}
    />
    <CheckboxField
      checked={settings.popupPausedMarker}
      label={<WithHint hint="A pause icon and a dashed outline on a paused video's row" title="Mark paused videos" />}
      onChange={(v) => update({ popupPausedMarker: v })}
    />
  </Group>
);

export const BlockedSites = ({ settings, update }: Props) => (
  <label className="flex flex-col gap-1 py-1">
    <span className="text-base">Sites on which the extension is disabled, one per line. Regex supported.</span>
    <textarea
      className="textarea textarea-bordered h-40 w-full font-mono text-base"
      value={settings.blacklist.join('\n')}
      onChange={(e) => update({ blacklist: e.target.value.split('\n') })}
    />
  </label>
);

export const AdvancedSettings = ({ settings, update }: Props) => (
  <SelectField
    label="Log level"
    value={settings.logLevel}
    options={LOG_LEVEL_OPTIONS}
    onChange={(v) => update({ logLevel: Number(v) })}
  />
);
