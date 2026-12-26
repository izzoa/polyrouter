import {
  EVENT_TYPES,
  renderEvent,
  windowMs,
  type EventType,
  type NotificationEvent,
} from './notification.types';
import {
  defaultRenderContext,
  deepLink,
  escapeHtml,
  normalizeOrigin,
  renderBrandedEmail,
  renderNotificationChat,
  renderNotificationEmail,
  severityFor,
  validateAction,
  type RenderContext,
} from './render';

const ORIGIN = 'https://poly.example.com';
const ctx: RenderContext = { origin: ORIGIN, instanceName: 'polyrouter' };
const noLinkCtx: RenderContext = { origin: null, instanceName: 'polyrouter' };

const EVENTS: EventType[] = [
  'test',
  'provider_down',
  'request_failures_spike',
  'budget_alert',
  'budget_block',
  'weekly_spend_summary',
  'bridge_failed',
  'bridge_cache_below_breakeven',
  'agent_silent',
  'agent_failures_spike',
];

const ev = (
  type: EventType,
  fields: Record<string, string | number | boolean> = {},
): NotificationEvent => ({
  type,
  scope: { ownerUserId: 'u1' },
  fields,
});

/** Fields that exercise every multi-sentence body branch, so the byte-identity
 * assertion covers the appended estimate/basis clauses too. */
const richFields: Partial<Record<EventType, Record<string, string | number | boolean>>> = {
  budget_alert: {
    limitName: 'Prod cap',
    spent: '$9.10',
    threshold: '$9.00',
    spendEstimated: 'true',
    meteringBasis: 'notional',
  },
  budget_block: { limitName: 'Prod cap', spendEstimated: 'unknown', meteringBasis: 'notional' },
  weekly_spend_summary: { total: '$12.00', estimatedSpend: '$3.00' },
  provider_down: { providerName: 'OpenRouter' },
  request_failures_spike: { count: 12 },
  test: { channelName: 'Ops' },
  bridge_failed: {
    tier: 'night',
    attempts: 2,
    entries: 3,
    reason: 'exhausted',
    lastKind: 'rate_limit',
    turnId: 'job-1',
  },
  agent_silent: { agentName: 'nightly', afterMinutes: 60 },
  agent_failures_spike: { agentName: 'nightly', count: 5 },
  bridge_cache_below_breakeven: {
    tier: 'night',
    model: 'claude-sonnet-5-5',
    ttl: '1h',
    readPercent: 60,
    breakEvenPercent: 95,
    turns: 20,
    gapLe5mPercent: 40,
    gapLe1hPercent: 35,
    gapGt1hPercent: 25,
  },
};

describe('normalizeOrigin', () => {
  it('accepts http/https and reduces to the origin', () => {
    expect(normalizeOrigin('https://poly.example.com/dash?x=1#/costs')).toBe(ORIGIN);
    expect(normalizeOrigin('http://poly.example.com:3001')).toBe('http://poly.example.com:3001');
  });

  it('rejects hostile schemes and embedded credentials', () => {
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('ftp://poly.example.com')).toBeNull();
    expect(normalizeOrigin('https://user:pass@poly.example.com')).toBeNull();
  });

  it('suppresses LITERAL loopback only — including bracketed IPv6', () => {
    for (const raw of [
      'http://127.0.0.1:3001',
      'http://127.0.0.5:3001',
      'http://localhost:3001',
      'http://[::1]:3001', // Node keeps the brackets on hostname (codex r4)
    ]) {
      expect(normalizeOrigin(raw)).toBeNull();
    }
  });

  it('KEEPS a LAN address — correct for a self-hosted instance’s recipients', () => {
    expect(normalizeOrigin('http://192.168.1.10:3001')).toBe('http://192.168.1.10:3001');
    expect(normalizeOrigin('http://poly.local:3001')).toBe('http://poly.local:3001');
  });

  it('never throws on garbage, and treats unset as no origin', () => {
    for (const raw of ['', '   ', 'not a url', '://', undefined, null]) {
      expect(normalizeOrigin(raw as string)).toBeNull();
    }
  });
});

describe('deepLink', () => {
  it('maps each event type to its exact page URL', () => {
    expect(deepLink('provider_down', ORIGIN)).toBe(`${ORIGIN}/#/providers`);
    expect(deepLink('budget_alert', ORIGIN)).toBe(`${ORIGIN}/#/limits`);
    expect(deepLink('budget_block', ORIGIN)).toBe(`${ORIGIN}/#/limits`);
    expect(deepLink('weekly_spend_summary', ORIGIN)).toBe(`${ORIGIN}/#/costs`);
    expect(deepLink('request_failures_spike', ORIGIN)).toBe(`${ORIGIN}/#/requests`);
    expect(deepLink('test', ORIGIN)).toBe(`${ORIGIN}/#/settings`);
  });

  it('is null without an origin, and for an unknown event type', () => {
    expect(deepLink('provider_down', null)).toBeNull();
    expect(deepLink('not_an_event', ORIGIN)).toBeNull();
  });
});

describe('validateAction', () => {
  it('PRESERVES path, query, and fragment — the token is the payload', () => {
    const invite = `${ORIGIN}/accept-invite#token=s3cret`;
    expect(validateAction(invite, ORIGIN)).toBe(invite);
    const reset = `${ORIGIN}/reset?token=abc&x=1`;
    expect(validateAction(reset, ORIGIN)).toBe(reset);
  });

  it('rejects hostile scheme, credentials, and cross-origin', () => {
    expect(validateAction('javascript:alert(1)', ORIGIN)).toBeNull();
    expect(validateAction(`https://user:pass@poly.example.com/x`, ORIGIN)).toBeNull();
    expect(validateAction('https://evil.example.com/accept-invite#token=s', ORIGIN)).toBeNull();
  });

  it('is null when there is no trusted origin to compare against', () => {
    expect(validateAction(`${ORIGIN}/x`, null)).toBeNull();
  });
});

describe('bridge_failed (add-bridge-fallback D12)', () => {
  const failed = ev('bridge_failed', richFields.bridge_failed);

  it('says which tier, how many attempts and why, in words, and that no model output was sent', () => {
    expect(renderEvent(failed)).toEqual({
      title: 'polyrouter — a batch-bridged request failed',
      body: 'A batch-bridged request on tier "night" ended without a result after 2 attempts (reserved entries on the tier: 3): no other reserved entry was left that could serve it. No model output was sent.',
    });
  });

  it.each<[string, RegExp]>([
    ['exhausted', /no other reserved entry/],
    ['deadline', /ran out of time/],
    ['terminal', /the request itself was refused/],
    ['budget', /a spend limit/],
    ['gated', /no longer allowed to start/],
    ['unattended', /no client came back/],
  ])('words the reason %s', (reason, words) => {
    const { body } = renderEvent(ev('bridge_failed', { tier: 't', attempts: 1, reason }));
    expect(body).toMatch(words);
    expect(body).toContain('after 1 attempt:');
  });

  it('is a warning that links the Requests page, carrying no URL, token or id of its own', () => {
    expect(severityFor('bridge_failed')).toBe('warning');
    expect(deepLink('bridge_failed', ORIGIN)).toBe(`${ORIGIN}/#/requests`);
    const { title, body } = renderEvent(failed);
    expect(`${title} ${body}`).not.toMatch(/https?:|token|job-1|rate_limit/i);
  });
});

describe('bridge_cache_below_breakeven (add-bridge-cache-policy D13)', () => {
  const below = ev('bridge_cache_below_breakeven', richFields.bridge_cache_below_breakeven);

  it('is part of the closed vocabulary, deduped for a day, a warning that links Batches', () => {
    expect(EVENT_TYPES).toContain('bridge_cache_below_breakeven');
    expect(windowMs('bridge_cache_below_breakeven')).toBe(86_400_000);
    expect(severityFor('bridge_cache_below_breakeven')).toBe('warning');
    expect(deepLink('bridge_cache_below_breakeven', ORIGIN)).toBe(`${ORIGIN}/#/batches`);
  });

  it('says the tier, the model, the lifetime, both shares, the count and the idle gaps', () => {
    expect(renderEvent(below)).toEqual({
      title: "polyrouter — batch caching isn't paying off",
      body: "So far today (UTC), 60% of the input in one agent's batch requests on tier \"night\" came from the prompt cache (claude-sonnet-5-5, 1-hour cache lifetime, 20 requests). Batch only costs less than a fully cached live request from about 95%. Time since the agent's previous request: 5 minutes or less 40%, 5 minutes to 1 hour 35%, over 1 hour 25%. If this keeps up, take a look at the tier's batch settings.",
    });
  });

  it.each<[string, string]>([
    ['5m', '5-minute cache lifetime'],
    ['1h', '1-hour cache lifetime'],
    ['none', 'no cache lifetime sent'],
  ])('words the lifetime %s', (ttl, words) => {
    const { body } = renderEvent(ev('bridge_cache_below_breakeven', { ...below.fields, ttl }));
    expect(body).toContain(words);
  });

  it('says so when no cache share could reach break-even', () => {
    const { body } = renderEvent(
      ev('bridge_cache_below_breakeven', { ...below.fields, breakEvenPercent: 'never' }),
    );
    expect(body).toContain('no cache share would make batch cheaper');
    expect(body).not.toMatch(/never%|from about/);
  });

  it('names no prompt, body, digest, header, request or job, and no internal jargon', () => {
    const { title, body } = renderEvent(below);
    expect(`${title} ${body}`).not.toMatch(/https?:|digest|header|claim|job|bucket|turn/i);
  });
});

/** stop-pricing-subscriptions D8 (task 5.5): a budget still on the deprecated `notional` basis
 * says it also counts subscription usage recorded at API rates, decided on the basis ALONE. */
describe('the notional-basis sentence (stop-pricing-subscriptions D8)', () => {
  const SENTENCE =
    'This budget also counts subscription usage recorded at API rates before subscriptions stopped being priced.';
  const budgetTypes = ['budget_alert', 'budget_block'] as const;

  it.each(budgetTypes)('a notional %s notice carries the sentence', (type) => {
    const { body } = renderEvent(
      ev(type, {
        limitName: 'Prod cap',
        spent: '$9.10',
        threshold: '$9.00',
        meteringBasis: 'notional',
      }),
    );
    expect(body).toContain(SENTENCE);
    // the retired wording is gone
    expect(body).not.toContain('meters subscription usage');
  });

  it.each(budgetTypes)(
    'a notional %s notice carries it on the basis ALONE: no estimate field, no subscription figure',
    (type) => {
      // exactly the payload a period holding NO subscription value produces: the producer adds
      // no subscription component, so the notice cannot depend on one
      const { body } = renderEvent(ev(type, { limitName: 'Cap', meteringBasis: 'notional' }));
      expect(body).toContain(SENTENCE);
    },
  );

  it.each(budgetTypes)(
    'a cash %s notice (the basis field absent) never carries it, and states its own basis',
    (type) => {
      for (const fields of [
        { limitName: 'Cap' },
        { limitName: 'Cap', spendEstimated: 'true' },
        { limitName: 'Cap', spendEstimated: 'unknown' },
        { limitName: 'Cap', meteringBasis: 'cash' },
      ]) {
        const { body } = renderEvent(ev(type, fields));
        expect(body).not.toContain('subscription');
        expect(body).not.toContain('API rates');
        // The notice states what it meters, so it cannot be mistaken for one that merely
        // omits the legacy sentence (spend-limits, "A cash notice never carries the sentence").
        expect(body).toContain('This budget counts money spent.');
      }
    },
  );

  it('puts the sentence after the estimate clause and only on the two budget events', () => {
    const { body } = renderEvent(
      ev('budget_alert', {
        limitName: 'Cap',
        spent: '$1.00',
        threshold: '$1.00',
        spendEstimated: 'true',
        meteringBasis: 'notional',
      }),
    );
    expect(body.indexOf('estimate-priced')).toBeGreaterThan(-1);
    expect(body.indexOf(SENTENCE)).toBeGreaterThan(body.indexOf('estimate-priced'));
    for (const type of EVENTS.filter((t) => t !== 'budget_alert' && t !== 'budget_block')) {
      expect(renderEvent(ev(type, { meteringBasis: 'notional' })).body).not.toContain(SENTENCE);
    }
  });

  it('reaches the email and chat renderers unchanged', () => {
    const e = ev('budget_block', { limitName: 'Cap', meteringBasis: 'notional' });
    expect(renderNotificationEmail(e, noLinkCtx).text).toContain(SENTENCE);
    expect(renderNotificationChat(e, noLinkCtx).body).toContain(SENTENCE);
    const cash = ev('budget_block', { limitName: 'Cap' });
    expect(renderNotificationEmail(cash, noLinkCtx).text).not.toContain('subscription');
    expect(renderNotificationChat(cash, noLinkCtx).body).not.toContain('subscription');
    expect(renderNotificationEmail(cash, noLinkCtx).text).toContain(
      'This budget counts money spent.',
    );
    expect(renderNotificationChat(cash, noLinkCtx).body).toContain(
      'This budget counts money spent.',
    );
  });
});

describe.each([
  [
    'agent_silent',
    'agents',
    { agentName: 'nightly <b>', afterMinutes: 90 },
    /90 minutes/,
    86_400_000,
  ],
  [
    'agent_failures_spike',
    'requests',
    { agentName: 'nightly <b>', count: 7 },
    /7 failed/,
    3_600_000,
  ],
] as const)('%s (add-agent-health-alerts)', (type, page, fields, words, window) => {
  const event = ev(type, fields);

  it('is part of the closed vocabulary, with its window, a warning', () => {
    expect(EVENT_TYPES).toContain(type);
    expect(windowMs(type)).toBe(window);
    expect(severityFor(type)).toBe('warning');
  });

  it('names the agent and the figure, and nothing else', () => {
    const { title, body } = renderEvent(event);
    expect(title).toContain('nightly <b>');
    expect(body).toMatch(words);
    expect(`${title} ${body}`).not.toMatch(/poly_|request id|u1/);
  });

  it('links its page on a routable origin and nothing on loopback', () => {
    expect(deepLink(type, ORIGIN)).toBe(`${ORIGIN}/#/${page}`);
    expect(deepLink(type, normalizeOrigin('http://127.0.0.1:3001'))).toBeNull();
    expect(renderNotificationEmail(event, ctx).text).toContain(`${ORIGIN}/#/${page}`);
    expect(renderNotificationEmail(event, noLinkCtx).html).not.toContain('<a ');
  });

  it('escapes a hostile agent name in HTML', () => {
    const { html } = renderNotificationEmail(event, ctx);
    expect(html).toContain('nightly &lt;b&gt;');
    expect(html).not.toContain('<b>');
  });
});

describe('severityFor', () => {
  it('maps the known types', () => {
    expect(severityFor('provider_down')).toBe('failure');
    expect(severityFor('budget_block')).toBe('failure');
    expect(severityFor('budget_alert')).toBe('warning');
    expect(severityFor('request_failures_spike')).toBe('warning');
    expect(severityFor('weekly_spend_summary')).toBe('info');
    expect(severityFor('test')).toBe('info');
  });

  it('is TOTAL over arbitrary strings — an unknown type degrades to info', () => {
    expect(severityFor('who_knows')).toBe('info');
    expect(severityFor('')).toBe('info');
  });
});

describe('renderNotificationEmail', () => {
  it('text part equals the WHOLE legacy body verbatim, per event type', () => {
    for (const type of EVENTS) {
      const e = ev(type, richFields[type] ?? {});
      const legacy = renderEvent(e);
      // No link available → byte-identical to today.
      const plain = renderNotificationEmail(e, noLinkCtx);
      expect(plain.subject).toBe(legacy.title);
      expect(plain.text).toBe(legacy.body);
      // With a link → the same body, then a blank line and the URL. Nothing else.
      const linked = renderNotificationEmail(e, ctx);
      expect(linked.text).toBe(`${legacy.body}\n\n${deepLink(type, ORIGIN)!}`);
    }
  });

  it('covers the multi-sentence bodies explicitly (estimate + basis clauses)', () => {
    const e = ev('budget_alert', richFields.budget_alert);
    const legacy = renderEvent(e);
    expect(legacy.body).toContain('estimate-priced'); // multi-sentence by construction
    expect(legacy.body).toContain('subscription usage');
    expect(renderNotificationEmail(e, noLinkCtx).text).toBe(legacy.body);
  });

  it('HTML references no external resource, and at most one anchor', () => {
    for (const type of EVENTS) {
      const { html } = renderNotificationEmail(ev(type, richFields[type] ?? {}), ctx);
      // Attribute allowlist, not a substring scan: a regex for "http" would
      // miss protocol-relative and url(...) forms entirely.
      expect(html).not.toMatch(/\ssrc\s*=/i);
      expect(html).not.toMatch(/\ssrcset\s*=/i);
      expect(html).not.toMatch(/<link\b/i);
      expect(html).not.toMatch(/url\s*\(/i);
      expect(html).not.toMatch(/\bcid:/i);
      expect(html).not.toMatch(/@font-face/i);
      expect(html).not.toMatch(/<form\b|\saction\s*=/i);
      expect(html).not.toMatch(/http-equiv\s*=\s*["']?refresh/i);
      expect(html).not.toMatch(/<img\b|<image\b|<iframe\b|<script\b/i);
      const anchors = html.match(/<a\s/gi) ?? [];
      expect(anchors.length).toBe(1);
      expect(html).toContain(`href="${deepLink(type, ORIGIN)!}"`);
    }
  });

  it('omits the anchor entirely when no origin is usable', () => {
    const { html } = renderNotificationEmail(ev('provider_down', { providerName: 'X' }), noLinkCtx);
    expect(html).not.toMatch(/<a\s/i);
    expect(html).not.toMatch(/href=/i);
  });
});

describe('escaping', () => {
  const hostile = `<script>alert("x")&'`;

  it('escapes hostile values in every dynamic slot, text unchanged', () => {
    const e = ev('provider_down', { providerName: hostile });
    const legacy = renderEvent(e);
    const out = renderNotificationEmail(e, ctx);
    // Text keeps them raw (inert there), exactly as before this change.
    expect(out.text).toBe(`${legacy.body}\n\n${deepLink('provider_down', ORIGIN)!}`);
    expect(out.text).toContain(hostile);
    // HTML: no live markup, no attribute break.
    expect(out.html).not.toContain('<script>');
    expect(out.html).toContain('&lt;script&gt;');
    expect(out.html).toContain('&quot;');
    expect(out.html).toContain('&#39;');
  });

  it('escapes the footer instance identity and the subject too', () => {
    const hostileCtx: RenderContext = { origin: ORIGIN, instanceName: hostile };
    const { html } = renderBrandedEmail(
      { subject: hostile, body: hostile, action: null },
      hostileCtx,
    );
    expect(html).not.toContain('<script>');
    expect((html.match(/&lt;script&gt;/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it('escapes an action URL in attribute position', () => {
    const tricky = `${ORIGIN}/x?a=1&b=2`;
    const { html } = renderBrandedEmail({ subject: 's', body: 'b', action: tricky }, ctx);
    expect(html).toContain('href="https://poly.example.com/x?a=1&amp;b=2"');
    expect(escapeHtml('a"b')).toBe('a&quot;b');
  });
});

describe('the action is inline, never duplicated', () => {
  const link = `${ORIGIN}/reset-password?token=abc`;

  it('strips the URL from the HTML body and carries it on the button instead', () => {
    const body = `Reset your password: ${link}`;
    const { text, html } = renderBrandedEmail(
      { subject: 'Reset', body, action: link, actionLabel: 'Reset password' },
      ctx,
    );
    // The raw URL is not printed as VISIBLE TEXT — a full token URL written out
    // and linked to itself is noise that wraps badly. It lives in the href only.
    const visible = html.replace(/href="[^"]*"/g, 'href=""');
    expect(visible).not.toContain('reset-password?token=abc');
    expect(html).toContain('Reset your password:');
    // Exactly one anchor: the button, carrying the real destination.
    expect((html.match(/<a\s/gi) ?? []).length).toBe(1);
    expect(html).toContain(`href="${escapeHtml(link)}"`);
    expect(html).toContain('Reset password</a>');
    expect(html).toContain('display:inline-block'); // a button, not a text link
    // The TEXT part is the caller's wording VERBATIM — a text-only recipient
    // still gets a URL they can copy, exactly once.
    expect(text).toBe(body);
    expect((text.match(/reset-password/g) ?? []).length).toBe(1);
  });

  it('the footer explains the ACTUAL reason, not a false subscription claim', () => {
    // Default (channel-delivered events) keeps the subscription wording…
    const evt = renderNotificationEmail(ev('provider_down', { providerName: 'X' }), ctx);
    expect(evt.html).toContain('notification channel on this instance is subscribed');
    // …but transactional mail is NOT sent because anything is subscribed.
    const { html } = renderBrandedEmail(
      {
        subject: 'Invite',
        body: 'b',
        action: link,
        footerNote: 'Sent because an administrator invited you.',
      },
      ctx,
    );
    expect(html).toContain('Sent because an administrator invited you.');
    expect(html).not.toContain('subscribed to this event');
  });

  it('renders blank-line-separated paragraphs instead of one run-on line', () => {
    const body = `First para.\n\nSecond para:\n${link}\n\nThird para.`;
    const { html } = renderBrandedEmail({ subject: 's', body, action: link }, ctx);
    expect((html.match(/margin-bottom:10px/g) ?? []).length).toBe(3);
    expect(html).toContain('First para.');
    expect(html).toContain('Third para.');
    expect(html).not.toContain('EXAMPLE');
  });

  it('a body WITHOUT the URL keeps the button — the link IS the point there', () => {
    const { text, html } = renderBrandedEmail(
      {
        subject: 'Provider unavailable',
        body: 'The circuit breaker is open.',
        action: `${ORIGIN}/#/providers`,
      },
      ctx,
    );
    expect((html.match(/<a\s/gi) ?? []).length).toBe(1);
    expect(html).toContain('Open polyrouter');
    // A real filled button, not an underlined text link.
    expect(html).toContain('display:inline-block');
    expect(html).toContain('border-radius:8px');
    expect(html).toContain('text-decoration:none');
    expect(text).toBe(`The circuit breaker is open.\n\n${ORIGIN}/#/providers`);
  });

  it('escapes a hostile action even while linkifying in place', () => {
    const nasty = `${ORIGIN}/x?a=1&b=2`;
    const { html } = renderBrandedEmail(
      { subject: 's', body: `Go here: ${nasty}`, action: nasty },
      ctx,
    );
    expect(html).toContain('href="https://poly.example.com/x?a=1&amp;b=2"');
    expect(html).not.toContain('a=1&b=2"'); // raw ampersand never emitted
  });
});

describe('renderNotificationChat', () => {
  it('carries severity, explicit format, and the link on its own line', () => {
    const e = ev('provider_down', { providerName: 'OpenRouter' });
    const legacy = renderEvent(e);
    const out = renderNotificationChat(e, ctx);
    expect(out).toMatchObject({ title: legacy.title, type: 'failure', format: 'text' });
    expect(out.body).toBe(`${legacy.body}\n${ORIGIN}/#/providers`);
  });

  it('body is byte-identical to today when no link is available', () => {
    for (const type of EVENTS) {
      const e = ev(type, richFields[type] ?? {});
      expect(renderNotificationChat(e, noLinkCtx).body).toBe(renderEvent(e).body);
    }
  });
});

describe('defaultRenderContext', () => {
  it('names the product and carries the origin through', () => {
    expect(defaultRenderContext(ORIGIN)).toEqual({ origin: ORIGIN, instanceName: 'polyrouter' });
    expect(defaultRenderContext(null).origin).toBeNull();
  });
});
