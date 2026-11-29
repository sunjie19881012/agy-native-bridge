import { cleanPairText, validHostId } from '../shared/pairing.mjs';

function parseCreateTime(value) {
  let time = value;
  if (typeof value === 'string') time = Date.parse(value);
  else if (value && typeof value === 'object') {
    const seconds = typeof value.seconds === 'string' && /^\d+$/.test(value.seconds) ? Number(value.seconds) : value.seconds;
    const nanos = value.nanos ?? 0;
    time = Number.isFinite(seconds) && Number.isInteger(nanos) && nanos >= 0 && nanos < 1e9
      ? seconds * 1000 + Math.floor(nanos / 1e6) : null;
  }
  return Number.isFinite(time) ? time : null;
}

export async function readConversationInfo(conversationId, { env = process.env, fetch = globalThis.fetch } = {}) {
  const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: csrf } = env;
  if (!address || !csrf || !validHostId(conversationId)) return null;
  try {
    const base = new URL('http://' + address);
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
        || base.username || base.password || base.pathname !== '/' || base.hash || base.search) return null;
    const response = await fetch(new URL('/product.v1.ConversationService/GetConversation', base), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': csrf },
      body: JSON.stringify({ conversationId })
    });
    if (!response.ok) return null;
    const payload = await response.json();
    const conversation = payload?.conversation ?? payload;
    const clean = value => cleanPairText(typeof value === 'string' ? value.replaceAll(csrf, '[已遮盖]') : value, 80);
    if (!conversation || typeof conversation !== 'object' || Array.isArray(conversation)) return null;
    return {
      title: clean(conversation.annotations?.title) ?? clean(conversation.state?.summary),
      createTime: parseCreateTime(conversation.metadata?.createTime)
    };
  } catch { return null; }
}

export async function readConversationTitle(conversationId, options) {
  return (await readConversationInfo(conversationId, options))?.title ?? null;
}
