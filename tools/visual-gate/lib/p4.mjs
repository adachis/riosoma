// P4: the diff-box prompt.  The reviewer gets the before screen, the after
// screen with numbered red boxes, and a zoomed before/after crop pair for each
// box, plus the app's noise table and the PR's stated intent.  Haiku 5.5 reads
// first; a "fail" is escalated to Terra (low) and Terra's verdict is final.

export const MODELS = {
  primary: { provider: 'anthropic', model: 'claude-haiku-5-5', keyEnv: 'ANTHROPIC_API_KEY' },
  escalation: { provider: 'openai', model: 'gpt-6.1-terra', effort: 'low', keyEnv: 'OPENAI_API_KEY' },
};
export const MAX_TOKENS = 8192; // reasoning models spend the cap on thinking; 2500 cut answers off in testing

export function buildPrompt({ screenId, noise = {}, intent = '', boxes }) {
  const notes = (noise.notes || []).map((n) => `- ${n}`).join('\n') || '- (none listed)';
  const intended = intent.trim() || '(none stated; treat every visible change as unplanned unless it is listed noise)';
  return [
    'You review UI changes in a pull request.  You compare a screen before and after the change.',
    `Screen: ${screenId}.  Viewport: 1280x720.`,
    '',
    'You get these images, in order:',
    '1. BEFORE: the full screen on the base branch.',
    '2. AFTER: the full screen on the PR branch.  Red numbered rectangles mark every region that differs by pixels.',
    `3. For each box 1..${boxes.length}: a zoomed BEFORE crop, then a zoomed AFTER crop of the same region.`,
    '',
    'Known noise for this app.  Differences that are only this are not regressions:',
    notes,
    '',
    'What this PR says it changes on purpose:',
    intended,
    '',
    'Classify every box as one of:',
    '- "noise": matches the noise list (timestamps, ids, avatars, spinner angles, anti-aliasing).',
    '- "intended": matches what the PR says it changes.',
    '- "regression": anything else that a user would notice or that looks broken: wrong or missing text, color drift, clipped or overlapping elements, overflow, misalignment, a banner or badge that should not be there, a layout that moved without being asked.',
    'A box may be a small part of a larger regression; judge the AFTER image as a whole too.',
    'Be strict about real breakage and relaxed about listed noise.  When unsure whether a change is noise, say regression.',
    '',
    'Reply with JSON only, no prose, no code fence:',
    '{"verdict":"pass"|"fail","boxes":[{"id":1,"class":"noise"|"intended"|"regression","reason":"short"}],"summary":"one sentence"}',
    'verdict is "fail" if and only if at least one box is a regression.',
  ].join('\n');
}

export function imageParts(before, after) {
  const parts = [
    { label: 'BEFORE (full screen)', png: before.full },
    { label: 'AFTER (full screen, changed regions boxed in red)', png: after.annotated },
  ];
  for (const c of after.crops) {
    parts.push({ label: `Box ${c.id} BEFORE (zoomed)`, png: c.before });
    parts.push({ label: `Box ${c.id} AFTER (zoomed)`, png: c.after });
  }
  return parts;
}

export function parseVerdict(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error(`no JSON object in reply: ${s.slice(0, 120)}`);
  const j = JSON.parse(s.slice(a, b + 1));
  const boxes = Array.isArray(j.boxes) ? j.boxes : [];
  const hasRegression = boxes.some((x) => x && x.class === 'regression');
  // The boxes are the evidence; a verdict that disagrees with them is repaired toward "fail".
  let verdict = j.verdict === 'fail' || hasRegression ? 'fail' : j.verdict === 'pass' ? 'pass' : null;
  if (!verdict) throw new Error(`reply has no verdict: ${s.slice(0, 120)}`);
  return { verdict, boxes, summary: String(j.summary || '') };
}

async function post(fetchImpl, url, headers, body) {
  const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

export async function callAnthropic({ fetchImpl = fetch, key, model, prompt, images }) {
  const content = [];
  for (const im of images) {
    content.push({ type: 'text', text: im.label });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: im.png.toString('base64') } });
  }
  content.push({ type: 'text', text: prompt });
  const r = await post(fetchImpl, 'https://api.anthropic.com/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
    model, max_tokens: MAX_TOKENS, messages: [{ role: 'user', content }],
  });
  return { text: (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(''), usage: r.usage || {} };
}

export async function callOpenAI({ fetchImpl = fetch, key, model, effort, prompt, images }) {
  const content = [];
  for (const im of images) {
    content.push({ type: 'text', text: im.label });
    content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + im.png.toString('base64') } });
  }
  content.push({ type: 'text', text: prompt });
  const r = await post(fetchImpl, 'https://api.openai.com/v1/chat/completions', { authorization: `Bearer ${key}` }, {
    model, reasoning_effort: effort, max_completion_tokens: MAX_TOKENS, messages: [{ role: 'user', content }],
  });
  return { text: r.choices?.[0]?.message?.content || '', usage: r.usage || {} };
}

function keyFor(spec, env) {
  const k = env[spec.keyEnv];
  if (!k) throw new Error(`${spec.keyEnv} is not set`);
  return k;
}

/**
 * Review one screen.  `diff` comes from diffPngs.  Returns
 * { verdict, source, primary, escalation, summary, boxes }.
 * Zero diff boxes passes without a model call.
 */
export async function reviewScreen({ screenId, before, diff, noise, intent, env = process.env, fetchImpl = fetch, models = MODELS }) {
  if (diff.boxes.length === 0) {
    return { verdict: 'pass', source: 'pixels', summary: 'No pixel differences.', boxes: [] };
  }
  const prompt = buildPrompt({ screenId, noise, intent, boxes: diff.boxes });
  const images = imageParts({ full: before }, diff);
  const out = { primary: null, escalation: null };

  let primary = null;
  try {
    const p = models.primary;
    const r = await callAnthropic({ fetchImpl, key: keyFor(p, env), model: p.model, prompt, images });
    primary = { ...parseVerdict(r.text), model: p.model, usage: r.usage };
    out.primary = primary;
  } catch (e) {
    out.primary = { error: String(e.message || e), model: models.primary.model };
  }

  if (primary && primary.verdict === 'pass') {
    return { ...out, verdict: 'pass', source: models.primary.model, summary: primary.summary, boxes: primary.boxes };
  }

  // Primary said fail, or could not answer: ask Terra.  Terra's answer is final.
  try {
    const e = models.escalation;
    const r = await callOpenAI({ fetchImpl, key: keyFor(e, env), model: e.model, effort: e.effort, prompt, images });
    const esc = { ...parseVerdict(r.text), model: e.model, usage: r.usage };
    out.escalation = esc;
    return { ...out, verdict: esc.verdict, source: e.model, summary: esc.summary, boxes: esc.boxes };
  } catch (err) {
    out.escalation = { error: String(err.message || err), model: models.escalation.model };
    if (primary) {
      // Terra is down; keep Haiku's fail rather than letting it through.
      return { ...out, verdict: 'fail', source: `${models.primary.model} (unconfirmed)`, summary: primary.summary, boxes: primary.boxes };
    }
    return { ...out, verdict: 'error', source: 'none', summary: 'Neither reviewer answered.', boxes: [] };
  }
}
