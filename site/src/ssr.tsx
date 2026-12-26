import {renderToString} from 'react-dom/server';
import Shell from './shell';
import HowItWorks from './HowItWorks';
import Install from './Install';
import Demo from './Demo';
import Home from './Home';

export const pages = {
  index: () => renderToString(<Shell><Home /></Shell>),
  'how-it-works': () => renderToString(<Shell><HowItWorks /></Shell>),
  install: () => renderToString(<Shell><Install /></Shell>),
  demo: () => renderToString(<Shell><Demo /></Shell>),
};
