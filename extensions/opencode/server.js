import { GeminiAppOpenCodePlugin } from './index.js';
import { GeminiAppOpenCodeV2Plugin, OPENCODE_V2_PLUGIN_ID } from './v2.js';

export const GeminiAppOpenCodeServerPlugin = {
  id: OPENCODE_V2_PLUGIN_ID,
  server: GeminiAppOpenCodePlugin,
  setup: GeminiAppOpenCodeV2Plugin.setup,
};
export default GeminiAppOpenCodeServerPlugin;
