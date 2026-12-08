// Reading display options: theme, font, size, spacing, page width, focus mode.
// Applied through CSS variables and data attributes on <html>.

import { settings } from './settings.js';

const THEME_COLORS = { dark: '#14151a', light: '#f7f6f2', sepia: '#f4ecd8' };
const mq = matchMedia('(prefers-color-scheme: light)');

export function applyDisplay() {
  const root = document.documentElement;
  const pref = settings.get('theme');
  const theme = pref === 'auto' || !THEME_COLORS[pref] ? (mq.matches ? 'light' : 'dark') : pref;
  root.dataset.theme = theme;
  root.dataset.font = settings.get('font');
  root.dataset.width = settings.get('pageWidth');
  root.dataset.focus = settings.get('focusMode') ? 'on' : 'off';
  root.style.setProperty('--font-size', settings.get('fontSize') + 'px');
  root.style.setProperty('--line-height', settings.get('lineSpacing'));
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[theme]);
}

applyDisplay();
mq.addEventListener('change', applyDisplay);
