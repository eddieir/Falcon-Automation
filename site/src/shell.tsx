import type {ReactNode} from 'react';
import {Theme} from '@astryxdesign/core/theme';
import {falconTheme} from './themes/falcon/falcon.js';

// Wraps every page so Astryx components pick up the falcon theme in dark mode.
export default function Shell({children}: {children: ReactNode}) {
  return <Theme theme={falconTheme} mode="dark">{children}</Theme>;
}
