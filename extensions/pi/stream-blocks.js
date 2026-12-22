import { splitCompleteCodePoints } from './stream-support.js';

export function createStreamBlockEmitter({
  partial,
  stream,
  model,
  onResponse,
  prefixBytes,
}) {
  let started = false;
  let localCallbackFailed = false;
  let textBuffer = '';
  let pendingSurrogate = '';
  let pendingThinkingSurrogate = '';
  let publishedBytes = 0;
  let publishedThoughtBytes = 0;
  let toolCallCount = 0;
  let textBlock = null;
  let thinkingBlock = null;
  let hasToolCalls = false;

  function ensureThinkingBlock() {
    if (!thinkingBlock) {
      thinkingBlock = { type: 'thinking', thinking: '' };
      partial.content.push(thinkingBlock);
      const contentIndex = partial.content.length - 1;
      stream.push({ type: 'thinking_start', contentIndex, partial });
    }
    return thinkingBlock;
  }

  function emitRawThinking(delta) {
    if (!delta) return;
    const block = ensureThinkingBlock();
    block.thinking += delta;
    publishedThoughtBytes += Buffer.byteLength(delta, 'utf8');
    const contentIndex = partial.content.indexOf(block);
    stream.push({
      type: 'thinking_delta',
      contentIndex,
      delta,
      partial,
    });
  }

  function endThinkingBlock({ flushPending = true } = {}) {
    if (pendingThinkingSurrogate) {
      pendingThinkingSurrogate = '';
      if (flushPending) {
        emitRawThinking('\uFFFD');
      }
    }
    if (thinkingBlock) {
      const contentIndex = partial.content.indexOf(thinkingBlock);
      if (contentIndex !== -1) {
        stream.push({
          type: 'thinking_end',
          contentIndex,
          content: thinkingBlock.thinking,
          partial,
        });
      }
      thinkingBlock = null;
    }
  }

  function emitThinking(delta) {
    if (!delta) return;
    endTextBlock({ flushPending: true });
    const combined = pendingThinkingSurrogate + delta;
    const { ready, trailing } = splitCompleteCodePoints(combined);
    pendingThinkingSurrogate = trailing;
    if (ready) {
      emitRawThinking(ready);
    }
  }

  function ensureTextBlock() {
    if (!textBlock) {
      textBlock = { type: 'text', text: '' };
      partial.content.push(textBlock);
      const contentIndex = partial.content.length - 1;
      stream.push({ type: 'text_start', contentIndex, partial });
    }
    return textBlock;
  }

  function emitRawText(delta) {
    if (!delta) return;
    const block = ensureTextBlock();
    block.text += delta;
    publishedBytes += Buffer.byteLength(delta, 'utf8');
    const contentIndex = partial.content.indexOf(block);
    stream.push({
      type: 'text_delta',
      contentIndex,
      delta,
      partial,
    });
  }

  function endTextBlock({ flushPending = true } = {}) {
    if (pendingSurrogate) {
      pendingSurrogate = '';
      if (flushPending) {
        emitRawText('\uFFFD');
      }
    }
    if (textBlock) {
      const contentIndex = partial.content.indexOf(textBlock);
      if (contentIndex !== -1) {
        stream.push({
          type: 'text_end',
          contentIndex,
          content: textBlock.text,
          partial,
        });
      }
      textBlock = null;
    }
  }

  function emitText(delta) {
    if (!delta) return;
    endThinkingBlock({ flushPending: true });
    const combined = pendingSurrogate + delta;
    const { ready, trailing } = splitCompleteCodePoints(combined);
    pendingSurrogate = trailing;
    if (ready) {
      emitRawText(ready);
    }
  }

  async function startOutput({ flushAll = false } = {}) {
    if (!started) {
      try {
        await onResponse?.({ status: 200, headers: {} }, model);
      } catch (cbErr) {
        localCallbackFailed = true;
        throw cbErr;
      }
      started = true;
      stream.push({ type: 'start', partial });
    }
    if (textBuffer.length > 0) {
      const toFlush = textBuffer;
      textBuffer = '';
      emitText(toFlush);
    }
    if (flushAll && pendingSurrogate) {
      pendingSurrogate = '';
      emitRawText('\uFFFD');
    }
  }

  function resetPreOutputBuffer() {
    textBuffer = '';
    pendingSurrogate = '';
    pendingThinkingSurrogate = '';
  }

  function bufferText(delta) {
    textBuffer += delta;
    const { ready } = splitCompleteCodePoints(textBuffer);
    return Buffer.byteLength(ready, 'utf8') >= prefixBytes;
  }

  function emitToolCall({ id, name, arguments: parsedArgs, argsDelta, rawBytes }) {
    hasToolCalls = true;
    toolCallCount++;
    const toolBlock = {
      type: 'toolCall',
      id,
      name,
      arguments: parsedArgs,
    };
    partial.content.push(toolBlock);
    const contentIndex = partial.content.length - 1;
    stream.push({ type: 'toolcall_start', contentIndex, partial });
    stream.push({ type: 'toolcall_delta', contentIndex, delta: argsDelta, partial });
    publishedBytes += rawBytes;
    stream.push({ type: 'toolcall_end', contentIndex, toolCall: toolBlock, partial });
  }

  function markLocalCallbackFailed() {
    localCallbackFailed = true;
  }

  function getOutputCommitState() {
    return {
      publishedBytes: started ? publishedBytes : 0,
      toolCallCount: started ? toolCallCount : 0,
      streamCommitted: started,
    };
  }

  return {
    get started() {
      return started;
    },
    get localCallbackFailed() {
      return localCallbackFailed;
    },
    get publishedBytes() {
      return publishedBytes;
    },
    get publishedThoughtBytes() {
      return publishedThoughtBytes;
    },
    get toolCallCount() {
      return toolCallCount;
    },
    get hasToolCalls() {
      return hasToolCalls;
    },
    get hasVisibleText() {
      return publishedBytes > 0 || textBuffer.trim().length > 0;
    },
    emitThinking,
    emitText,
    endThinkingBlock,
    endTextBlock,
    startOutput,
    resetPreOutputBuffer,
    bufferText,
    emitToolCall,
    markLocalCallbackFailed,
    getOutputCommitState,
  };
}
