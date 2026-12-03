// TATTVA's brain proxy, shared by the local server (server.mjs) and the Vercel functions (api/tattva/*).
// The OpenAI key stays on the server.
//   status()                     -> { online, models, locked }
//   chat(body)                   -> { message, model }       (throws HttpError)
//   guard(headers, { host })     -> null | HttpError         (same-origin + optional access code)
const OPENAI = 'https://api.openai.com/v1';
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const LIMITS = { messages: 40, chars: 24000, tools: 16, body: 256 * 1024 };


export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
export const key = () => process.env.OPENAI_API_KEY || '';
export async function candidateModels() {
  return [(process.env.OPENAI_MODEL || 'gpt-4.1').trim()];
}

export async function status() {
  return { online: !!key(), models: key() ? (await candidateModels()).slice(0, 3) : [], locked: !!process.env.TATTVA_ACCESS_CODE };
}

/**
 * Who may spend the key. Local: this machine only (TATTVA_ALLOW_LAN=1 opens the LAN). Deployed: requests must come
 * from the app's own origin (stops other websites from using it), plus the access code when TATTVA_ACCESS_CODE is set.
 */
export function guard(headers, { host, loopback = null } = {}) {
  if (loopback === false && process.env.TATTVA_ALLOW_LAN !== '1' && process.env.JARVIS_ALLOW_LAN !== '1') return new HttpError(403, 'TATTVA only answers on localhost');
  const origin = headers.get('origin');
  if (origin && host) { try { if (new URL(origin).host !== host) return new HttpError(403, 'cross-origin requests are not allowed'); } catch { return new HttpError(403, 'bad origin'); } }
  const code = process.env.TATTVA_ACCESS_CODE;
  if (code && headers.get('x-tattva-code') !== code) return new HttpError(401, 'access code required: open the app with ?code=YOUR_CODE');
  return null;
}

/** Keep only what a chat turn needs, and cap its size, so the proxy can't be used as a general-purpose LLM relay. */
function sanitize(body) {
  const { messages, tools } = body || {};
  if (!Array.isArray(messages) || !messages.length) throw new HttpError(400, 'messages missing');
  const clean = messages.slice(-LIMITS.messages).map((m) => {
    if (!m || !ROLES.has(m.role)) throw new HttpError(400, 'bad message role');
    const out = { role: m.role, content: String(m.content ?? '').slice(0, LIMITS.chars) };
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = String(m.tool_call_id);
    return out;
  });
  if (tools && (!Array.isArray(tools) || tools.length > LIMITS.tools)) throw new HttpError(400, 'too many tools');
  return { messages: clean, tools: tools?.length ? tools : undefined };
}

/** Server-side OpenAI chat with the existing browser tool execution protocol. */
export async function chat(body) {
  if (!key()) throw new HttpError(503, 'OPENAI_API_KEY is not set. Add it to .env and restart the server.');
  const { messages, tools } = sanitize(body);
  const [model] = await candidateModels();
  let r;
  try {
    r = await fetch(OPENAI + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, tools, max_completion_tokens: 1600 }),
      signal: AbortSignal.timeout(50000),
    });
  } catch { throw new HttpError(502, 'OpenAI could not be reached. Please try again.'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const hint = r.status === 401 ? 'Check OPENAI_API_KEY.' : r.status === 429 ? 'Check your OpenAI quota and billing, or try again shortly.' : 'Check OPENAI_MODEL and try again.';
    throw new HttpError(r.status === 401 ? 401 : 502, 'OpenAI request failed (' + r.status + '). ' + hint);
  }
  const message = data.choices?.[0]?.message;
  if (!message || (!message.content && !message.tool_calls?.length)) throw new HttpError(502, 'OpenAI returned no answer.');
  return { message, model: data.model || model };
}

export const BODY_LIMIT = LIMITS.body;
