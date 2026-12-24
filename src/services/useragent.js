// The User-Agent every vidilearn request sends: who we are and where to find us, so site owners
// can identify and contact the project instead of seeing a disguised browser or search crawler.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { version } = require('../../package.json');

export const REPO_URL = 'https://github.com/Alfo-Tech-Lab/vidilearn';
export const USER_AGENT = `vidilearn/${version} (+${REPO_URL})`;
