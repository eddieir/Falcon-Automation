import {defineTheme} from '@astryxdesign/core/theme';
import {neutralTheme} from '@astryxdesign/theme-neutral/built';

// Falcon: Astryx neutral, retuned to the Cyber Layer direction: black stage, sharp red actions,
// Space Grotesk + JetBrains Mono. Cool blue = Falcon's measurements; amber = waiting for a person.
const c = {
  paper: '#000000', paper2: '#0b0b0b', paper3: '#050505',
  ink: '#ffffff', ink2: '#e6e6e6', muted: '#a3a3a3',
  rule: '#232323', rule2: '#3a3a3a',
  red: '#c81b1c', redInk: '#ffffff', redSoft: '#2a0909', redText: '#ff5a5a',
  amber: 'oklch(82% 0.15 80)', amberInk: 'oklch(18% 0.04 75)', amberSoft: 'oklch(29% 0.05 80)',
  cool: 'oklch(77% 0.12 245)', coolSoft: 'oklch(29% 0.05 245)',
  ok: 'oklch(76% 0.15 150)', okSoft: 'oklch(24.5% 0.03 150)', bad: 'oklch(70% 0.17 25)', badSoft: 'oklch(24.5% 0.035 25)',
};
const both = (v: string): [string, string] => [v, v];

export const falconTheme = defineTheme({
  name: 'falcon',
  extends: neutralTheme,
  typography: {
    scale: {base: 16, ratio: 1.2},
    body: {family: 'Space Grotesk', fallbacks: 'ui-sans-serif, system-ui, sans-serif'},
    heading: {weight: 'medium', weights: {1: 'medium', 2: 'medium', 3: 'medium'}},
    code: {family: 'JetBrains Mono', fallbacks: 'ui-monospace, monospace'},
  },
  radius: {base: 0, multiplier: 1},
  tokens: {
    '--color-background-body': both(c.paper),
    '--color-background-surface': both(c.paper2),
    '--color-background-card': both(c.paper2),
    '--color-background-popover': both(c.paper2),
    '--color-background-muted': both(c.paper3),
    '--color-text-primary': both(c.ink),
    '--color-text-secondary': both(c.muted),
    '--color-text-accent': both(c.redText),
    '--color-border': both(c.rule),
    '--color-border-emphasized': both(c.rule2),
    '--color-border-control': both(c.rule2),
    '--color-accent': both(c.red),
    '--color-on-accent': both(c.redInk),
    '--color-success': both(c.ok),
    '--color-success-muted': both(c.okSoft),
    '--color-error': both(c.bad),
    '--color-error-muted': both(c.badSoft),
    '--color-data-categorical-blue': both(c.cool),
    '--focus-outline-color': c.ink,
    '--radius-element': '0px',
    '--radius-container': '0px',
    '--radius-inner': '0px',
  },
  // Console chips: state only, a soft tint and its own colour as text. No loud fills.
  components: {
    button: {
      'variant:primary': {color: c.redInk},
    },
    badge: {
      'variant:success': {backgroundColor: c.okSoft, color: c.ok},
      'variant:info': {backgroundColor: c.coolSoft, color: c.cool},
      'variant:warning': {backgroundColor: c.amberSoft, color: c.amber},
      'variant:error': {backgroundColor: c.badSoft, color: c.bad},
    },
  },
});
