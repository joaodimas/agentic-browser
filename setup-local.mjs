import path from 'node:path';
import { LOCAL, privateDir } from './src/common.mjs';

privateDir(LOCAL);
privateDir(path.join(LOCAL, 'profiles'));
privateDir(path.join(LOCAL, 'config'));

console.log('Private setup is ready in local/. Start the broker with npm start.');
