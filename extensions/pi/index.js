import * as piAi from '@earendil-works/pi-ai';
import { registerGeminiAppExtension } from './provider.js';
import { notifyUpdate } from '../../src/gateway/update-check.mjs';

export default function (pi) {
  pi.on?.('session_start', (_, ctx) => {
    if (ctx?.hasUI && ctx.ui?.notify) notifyUpdate('pi', msg => ctx.ui.notify(msg, 'info'));
  });
  registerGeminiAppExtension(pi, {
    createProvider: piAi.createProvider,
    createAssistantMessageEventStream: piAi.createAssistantMessageEventStream,
    getCurrentSystemPrompt: piAi.getCurrentSystemPrompt,
    getCurrentTools: piAi.getCurrentTools,
    toToolDeclaration: piAi.toToolDeclaration,
  });
}
