// The programs for the tests of the video tool, or { missing: reason } when
// one is not there.
import { withLocalTools } from '../../video/local-tools.mjs';
import { findTools } from '../../video/tools.mjs';

export const videoTools = () => findTools(withLocalTools()).catch(e => ({ missing: e.message }));
