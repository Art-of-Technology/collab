import 'server-only';

// The names Resend documents for its errors: https://resend.com/docs/api-reference/errors
const RESEND_ERROR_NAMES = new Set([
  'application_error', 'concurrent_idempotent_requests', 'daily_quota_exceeded', 'daily_search_quota_exceeded',
  'dns_lookup_failed', 'email_above_quota', 'forge_not_enabled', 'forge_unavailable', 'invalid_attachment',
  'invalid_idempotent_request', 'invalid_idempotency_key', 'invalid_parameter', 'invalid_permission',
  'method_not_allowed', 'missing_api_key', 'missing_required_field', 'missing_required_parameter',
  'monthly_quota_exceeded', 'not_found', 'rate_limit_exceeded', 'resource_in_use', 'resource_locked',
  'restricted_api_key', 'return_path_unavailable', 'service_unavailable', 'suspended_api_key', 'validation_error',
]);

// A piece of text is this many letters or digits in a row. A shorter one occurs in any two texts and identifies nothing.
const PIECE = 4;

// Shared sender for invitations and other transactional email.
export async function sendEmail({
  to,
  subject,
  html,
  text,
  // A default on purpose (CLB-1575): with EMAIL_FROM unset, email still goes out from a domain Resend has verified.
  from = process.env.EMAIL_FROM?.trim() || 'Collab <collab@updates.weezboo.com>',
}: {
  to: string;
  subject: string;
  html: string;
  text?: string;
  from?: string;
}) {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    return { success: false, error: 'Email delivery is not configured. Contact your workspace administrator.' };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, html, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      // Resend's own reason for the refusal, when its body carries one. Resend may repeat what it was sent, whole or in
      // part, so its reply is not logged as it arrived.
      // A whole value that was sent is cut out of the message first, whatever its case. The name is left out when it
      // holds one.
      // A piece is four letters or digits in a row, whatever the case. Then each word of the message is cut out as a
      // whole when one of its pieces occurs in the key, the recipient, the subject or a body, so a piece inside a longer
      // word goes with it. That takes an ordinary word too when it shares a piece with the email: the more an email says,
      // the less of the reply can be shown. A piece Resend rewrites, as by escaping or encoding it, is not recognised.
      // The sender address is configuration, not correspondence, so a piece it holds is kept in what is left.
      // The name is logged as it is when it is one Resend documents for an error. Another name is logged only when it is
      // an error name, lowercase letters, digits and underscores, and holds no piece of what was sent. Any other reads
      // [removed].
      // A body that is not JSON, or that cannot be read, leaves the line as the status alone.
      const refusal = await response.json().catch(() => null);
      const sent = [apiKey, to, subject, text, html].filter((part): part is string => Boolean(part));
      // Each whole value sent, as a pattern that finds it whatever its case.
      const whole = sent.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      // Whether the text holds a whole value that was sent.
      const holdsWhole = (text: string) => whole.some(part => new RegExp(part, 'iu').test(text));
      const folded = sent.map(part => part.toLowerCase());
      const sender = from.toLowerCase();
      const repeats = (piece: string) => !sender.includes(piece) && folded.some(part => part.includes(piece));
      // Whether any piece of the text occurs in what was sent.
      const holdsPiece = (text: string) => Array.from(text.matchAll(/[\p{L}\p{N}]+/giu), ([run]) => run.toLowerCase())
        .some(run => Array.from({ length: run.length - PIECE + 1 }, (_, at) => run.slice(at, at + PIECE)).some(repeats));
      const without = (value: string) => whole
        .reduce((left, part) => left.replace(new RegExp(part, 'giu'), '[removed]'), value)
        .replace(/\S+/g, word => (holdsPiece(word) ? '[removed]' : word));
      const explained = typeof refusal?.name === 'string' && typeof refusal?.message === 'string';
      const name = explained && !holdsWhole(refusal.name) && (RESEND_ERROR_NAMES.has(refusal.name)
        || (/^[a-z][a-z0-9_]*$/.test(refusal.name) && !holdsPiece(refusal.name))) ? refusal.name : '[removed]';
      console.error('Resend email request failed', explained
        ? { status: response.status, name, message: without(refusal.message) }
        : { status: response.status });
      return { success: false, error: 'The email service did not accept the message. Please retry from workspace invitations.' };
    }
    const result = await response.json();
    if (typeof result?.id === 'string' && result.id.trim()) {
      return { success: true, messageId: result.id };
    }
  } catch {
    // A timeout can happen after acceptance; never resend automatically.
  }
  console.error('Resend email request could not be confirmed');
  return { success: false, error: 'Email delivery could not be confirmed. Check the recipient inbox before retrying.' };
}

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]!);

export async function sendWorkspaceInvitationEmail({
  to,
  inviterName,
  workspaceName,
  invitationToken,
  invitationUrl,
}: {
  to: string;
  inviterName: string;
  workspaceName: string;
  invitationToken: string;
  invitationUrl?: string;
}) {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || 'https://collab.weez.boo';
  const url = invitationUrl || new URL(`/workspace-invitation/${encodeURIComponent(invitationToken)}`, appUrl).href;
  const subject = `${inviterName} invited you to join ${workspaceName}`;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2>You've been invited to join ${escapeHtml(workspaceName)}</h2>
      <p>${escapeHtml(inviterName)} has invited you to collaborate on Collab.</p>
      <div style="margin: 30px 0;">
        <a href="${escapeHtml(url)}" style="background-color: #22c55e; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; display: inline-block;">
          Accept Invitation
        </a>
      </div>
      <p>Or copy and paste this URL into your browser:</p>
      <p style="margin-bottom: 30px; word-break: break-all;">
        <a href="${escapeHtml(url)}" style="color: #22c55e; text-decoration: underline;">${escapeHtml(url)}</a>
      </p>
      <p style="color: #666; font-size: 14px;">This invitation will expire in 7 days.</p>
    </div>
  `;
  return sendEmail({
    to, subject, html,
    text: `${inviterName} invited you to join ${workspaceName} on Collab.\n\nAccept invitation: ${url}\n\nThis invitation expires in 7 days.`,
  });
}
