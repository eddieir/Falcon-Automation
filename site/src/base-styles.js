// Shared by every entry and by ssr.tsx: self-hosted fonts, then Astryx's reset/base CSS,
// then the falcon theme, then our own page-level rules (which must load last to win).
import './fonts.js';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import './themes/falcon/falcon.css';
import './styles/page.css';
