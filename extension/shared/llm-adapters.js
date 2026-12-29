/**
 * shared/llm-adapters.js
 * Single source of truth for BYOK LLM providers — loaded as a plain classic
 * script (no bundler/ES modules in this project) both by the Settings popup
 * (for the Provider dropdown) and the content script (for the "Test LLM"
 * preview button's actual API call), so neither can drift out of sync with
 * what's actually implemented.
 *
 * To add a new provider: add one adapter instance to LLM_ADAPTERS below. It
 * appears in the Settings dropdown and the Test LLM flow automatically — no
 * other UI file needs to change. (It DOES need to be registered here; there's
 * no reflection-based auto-discovery of adapter classes.)
 */
(function (global) {
  'use strict';

  const inContentScript = typeof window !== 'undefined' && location.protocol !== 'chrome-extension:';
  async function remoteCall(provider, operation, payload) {
    const response = await chrome.runtime.sendMessage({ type: 'LLM_REQUEST', payload: { provider, operation, ...payload } });
    if (!response?.ok) throw new Error(response?.error || 'Provider request failed');
    return response.text;
  }
  let activeRequests = 0;
  const waitingRequests = [];
  async function apiFetch(url, options) {
    if (activeRequests >= 3) await new Promise(resolve => waitingRequests.push(resolve));
    activeRequests++;
    try {
      return await fetch(url, { ...options, signal: AbortSignal.timeout(60000) });
    } finally {
      activeRequests--;
      waitingRequests.shift()?.();
    }
  }


  class LlmAdapter {
    constructor({ id, label, modelPlaceholder }) {
      this.id               = id;               // stored value, e.g. 'openai'
      this.label             = label;             // dropdown display text, e.g. 'OpenAI'
      this.modelPlaceholder = modelPlaceholder;  // Model field placeholder hint only, never a default
    }
    /* eslint-disable no-unused-vars */
    async callApi(apiKey, model, prompt) {
      throw new Error(`${this.constructor.name} must implement callApi()`);
    }
    async callVisionApi(apiKey, model, base64Data, mimeType, prompt) {
      throw new Error(`${this.constructor.name} does not support vision input`);
    }
    /* eslint-enable no-unused-vars */
  }

  class OpenAIAdapter extends LlmAdapter {
    constructor() {
      super({ id: 'openai', label: 'OpenAI', modelPlaceholder: 'gpt-4o-mini' });
    }
    async callApi(apiKey, model, prompt) {
      if (inContentScript) return remoteCall(this.id, 'text', { prompt });
      const res = await apiFetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `OpenAI HTTP ${res.status}`);
      if (data.choices?.[0]?.finish_reason === 'length') throw new Error('Provider truncated the translation');
      return data.choices?.[0]?.message?.content ?? '';
    }
    async callVisionApi(apiKey, model, base64Data, mimeType, prompt) {
      if (inContentScript) return remoteCall(this.id, 'vision', { prompt, base64Data, mimeType });
      const res = await apiFetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64Data}` } },
          { type: 'text', text: prompt },
        ] }] }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `OpenAI HTTP ${res.status}`);
      if (data.choices?.[0]?.finish_reason === 'length') throw new Error('Provider truncated the translation');
      return data.choices?.[0]?.message?.content ?? '';
    }
  }

  class AnthropicAdapter extends LlmAdapter {
    constructor() {
      super({ id: 'anthropic', label: 'Anthropic', modelPlaceholder: 'claude-haiku-4-5-20251001' });
    }
    async callApi(apiKey, model, prompt) {
      if (inContentScript) return remoteCall(this.id, 'text', { prompt });
      const res = await apiFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model, max_tokens: 4096, messages: [{ role: 'user', content: prompt }] }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `Anthropic HTTP ${res.status}`);
      if (data.stop_reason === 'max_tokens') throw new Error('Provider truncated the translation');
      return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('') || '';
    }
    async callVisionApi(apiKey, model, base64Data, mimeType, prompt) {
      if (inContentScript) return remoteCall(this.id, 'vision', { prompt, base64Data, mimeType });
      const res = await apiFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model, max_tokens: 4096, messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64Data } },
          { type: 'text', text: prompt },
        ] }] }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `Anthropic HTTP ${res.status}`);
      if (data.stop_reason === 'max_tokens') throw new Error('Provider truncated the translation');
      return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('') || '';
    }
  }

  class GeminiAdapter extends LlmAdapter {
    constructor() {
      // gemini-1.5-flash was retired from the v1beta generateContent endpoint —
      // gemini-2.5-flash is the current fast/cheap default. This is only a
      // placeholder hint (see LlmAdapter doc comment); the Model field is free
      // text, so an already-saved older model name isn't touched by this.
      super({ id: 'gemini', label: 'Gemini', modelPlaceholder: 'gemini-2.5-flash' });
    }
    _extractText(data) {
      if (data.candidates?.[0]?.finishReason === 'MAX_TOKENS') throw new Error('Provider truncated the translation');
      // Filter flagged thinking parts (thought:true), then take only the last text part.
      // Gemini 2.5 thinking models sometimes emit reasoning as an unflagged first part
      // followed by the actual answer as a second part — joining all would include the reasoning.
      const parts = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought);
      const texts = parts.map(p => p.text || '').filter(Boolean);
      return texts[texts.length - 1] ?? '';
    }
    async callApi(apiKey, model, prompt) {
      if (inContentScript) return remoteCall(this.id, 'text', { prompt });
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await apiFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
      return this._extractText(data);
    }
    async callVisionApi(apiKey, model, base64Data, mimeType, prompt) {
      if (inContentScript) return remoteCall(this.id, 'vision', { prompt, base64Data, mimeType });
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await apiFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [
          { inlineData: { mimeType, data: base64Data } },
          { text: prompt },
        ] }] }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
      return this._extractText(data);
    }
  }

  const LLM_ADAPTERS = [new OpenAIAdapter(), new AnthropicAdapter(), new GeminiAdapter()];

  global.WT_LLM_ADAPTERS = LLM_ADAPTERS;
  global.getLlmAdapter = (id) => LLM_ADAPTERS.find(a => a.id === id) || null;
})(typeof window !== 'undefined' ? window : self);
