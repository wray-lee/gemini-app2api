export const ACCOUNT_APP_URI = 'ui://gemini-app/account.html';
export const ACCOUNT_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const ACCOUNT_APP_RESOURCE = Object.freeze({
  uri: ACCOUNT_APP_URI,
  name: 'Gemini App Account & Quota',
  description: 'Interactive OAuth sign-in, subscription tier, and live quota panel for mcp-gemini-app.',
  mimeType: ACCOUNT_APP_MIME_TYPE,
  _meta: {
    ui: {
      prefersBorder: false,
    },
  },
});

import {
  ACCOUNT_APP_LOCALES,
  resolveAccountAppLocale,
  ACCOUNT_APP_I18N,
  SERIALIZED_I18N,
} from './account-app-i18n.js';
import { ACCOUNT_APP_CSS, AVATAR_DATA_URI } from './account-app-styles.js';
import { renderAccountAppRuntimeScript } from './account-app-runtime.js';
import { ACCOUNT_APP_STATE_JS } from './account-app-state.js';
import { ACCOUNT_APP_ACTIONS_JS } from './account-app-actions.js';
import { ACCOUNT_APP_VIEWS_ANTIGRAVITY_JS } from './account-app-views-antigravity.js';
import { ACCOUNT_APP_VIEWS_CARDS_JS } from './account-app-views-cards.js';
import { ACCOUNT_APP_MAIN_JS } from './account-app-main.js';

export {
  ACCOUNT_APP_LOCALES,
  resolveAccountAppLocale,
  ACCOUNT_APP_I18N,
};

const ACCOUNT_APP_SCRIPT = [
  renderAccountAppRuntimeScript({
    serializedI18n: SERIALIZED_I18N,
    avatarDataUri: AVATAR_DATA_URI,
  }),
  ACCOUNT_APP_STATE_JS,
  ACCOUNT_APP_ACTIONS_JS,
  ACCOUNT_APP_VIEWS_ANTIGRAVITY_JS,
  ACCOUNT_APP_VIEWS_CARDS_JS,
  ACCOUNT_APP_MAIN_JS,
].join('\n\n');

const ACCOUNT_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>Gemini App</title>
<style>
${ACCOUNT_APP_CSS}
</style>
</head>
<body>
<div id="root" class="wrap"></div>
<script>
(() => {
${ACCOUNT_APP_SCRIPT}
})();
</script>
</body>
</html>
`;

export function renderAccountAppHtml({ autoCheckUpdates = false } = {}) {
  return ACCOUNT_APP_HTML.replace('/*AUTO_VERSION*/false', autoCheckUpdates === true ? 'true' : 'false');
}
