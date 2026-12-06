// Live check of chat parameter compatibility (see docs/provider-compat.md).
// Run `npm run build` first. Credentials come from the environment only.
import { streamChatCompletion } from '../dist/openai.js';

const env = process.env;
const targets = [
  env.OPENAI_API_KEY && { baseUrl: 'https://api.openai.com/v1', apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL },
  env.OLLAMA_MODEL && { baseUrl: env.OLLAMA_BASE_URL || 'http://localhost:11434/v1', apiKey: env.OLLAMA_API_KEY || 'ollama', model: env.OLLAMA_MODEL, providerKind: 'ollama' },
].filter(Boolean);

if (!targets.length || targets.some(target => !target.model)) {
  console.error('Set OPENAI_API_KEY and OPENAI_MODEL, and/or OLLAMA_MODEL (optional OLLAMA_BASE_URL, OLLAMA_API_KEY).');
  process.exit(2);
}

const loggingFetch = async (url, init) => {
  const { messages: _messages, ...params } = JSON.parse(init.body);
  const response = await fetch(url, init);
  console.log('  sent', JSON.stringify(params), '->', response.status);
  return response;
};

for (const target of targets) {
  for (const reasoningEffort of [undefined, 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    console.log(`${target.baseUrl} ${target.model} effort=${reasoningEffort ?? '(omitted)'}`);
    try {
      const reply = await streamChatCompletion({ ...target, reasoningEffort },
        [{ role: 'user', content: 'Reply with the single word: ok' }], undefined, loggingFetch);
      console.log('  ok:', JSON.stringify(reply.slice(0, 80)));
    } catch (error) {
      process.exitCode = 1;
      console.log('  FAILED:', error.message);
    }
  }
}
