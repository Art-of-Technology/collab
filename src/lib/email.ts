import 'server-only';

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
      // Resend's own name for the refusal (https://resend.com/docs/api-reference/errors). It is logged only when the
      // body is JSON whose name is a code of at most 64 lower-case letters and underscores, and holds no value that was
      // sent. A name holds one when the letters of the key, the recipient, the subject or a body are in it in the same
      // order, whatever their case and whatever else either has between them, such as spaces, digits or underscores.
      // Nothing else of the answer is logged: the message is free text and may repeat what was sent, the key, the
      // recipient, the subject or a body, whole or in part, and the same goes for any other field.
      // A body that is not JSON, or that cannot be read, leaves the line as the status alone.
      const refusal = await response.json().catch(() => null);
      const name = typeof refusal?.name === 'string' ? refusal.name : '';
      const letters = (value: string) => value.toLowerCase().replace(/[^a-z]/g, '');
      const sent = [apiKey, to, subject, html, text].map(part => part ? letters(part) : '');
      const isErrorName = /^[a-z_]{1,64}$/.test(name) && !sent.some(part => part && letters(name).includes(part));
      console.error('Resend email request failed', isErrorName ? { status: response.status, name } : { status: response.status });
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
