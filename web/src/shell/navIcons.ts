// The picture of each place in the sidebar and the palette: the renderer's area icons plus the eight places' own.
import {
  IconDeviceDesktop,
  IconHome,
  IconKey,
  IconSettings,
  IconSettingsAutomation,
  type Icon,
} from '@tabler/icons-react';
import { AREA_ICONS } from '../render/icons';

export const NAV_ICONS: Readonly<Record<string, Icon>> = {
  ...AREA_ICONS,
  Home: IconHome,
  System: IconDeviceDesktop,
  Settings: IconSettings,
  Environment: IconSettingsAutomation,
  'Sign-ins': IconKey,
};
