// Dev server only: the build prerenders this markup instead.
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import Shell from '../shell';
import Home from '../Home';

flushSync(() => createRoot(document.getElementById('root')!).render(<Shell><Home /></Shell>));
