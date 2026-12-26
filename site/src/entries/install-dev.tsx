// Dev server only: the build prerenders this markup instead.
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import Shell from '../shell';
import Install from '../Install';

flushSync(() => createRoot(document.getElementById('root')!).render(<Shell><Install /></Shell>));
