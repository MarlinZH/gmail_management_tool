import express, { Request, Response } from 'express';
import { google, gmail_v1 } from 'googleapis';
import { oauth2Client } from './auth';

const router = express.Router();

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';

// Middleware to check authentication
const requireAuth = (req: Request, res: Response, next: any) => {
  if (!req.session || !req.session.tokens) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  oauth2Client.setCredentials(req.session.tokens);
  next();
};

/**
 * GET /api/gmail/messages
 * Fetch messages from Gmail inbox
 */
router.get('/messages', requireAuth, async (req: Request, res: Response) => {
  try {
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const maxResults = parseInt(req.query.maxResults as string) || 100;

    const listResponse = await gmail.users.messages.list({
      userId: 'me',
      maxResults: maxResults,
      q: req.query.q as string || ''
    });

    const messages = listResponse.data.messages || [];

    if (messages.length === 0) {
      return res.json({ emails: [], count: 0 });
    }

    const emailPromises = messages.map(async (message) => {
      const msg = await gmail.users.messages.get({
        userId: 'me',
        id: message.id!,
        format: 'metadata',
        metadataHeaders: ['From', 'Subject', 'Date']
      });

      const headers = msg.data.payload?.headers || [];
      const from = headers.find(h => h.name === 'From')?.value || 'Unknown';
      const subject = headers.find(h => h.name === 'Subject')?.value || 'No Subject';
      const date = headers.find(h => h.name === 'Date')?.value || '';

      const emailMatch = from.match(/<(.+?)>/) || from.match(/([^\s]+@[^\s]+)/);
      const senderEmail = emailMatch ? emailMatch[1] : from;

      return {
        id: message.id,
        sender: senderEmail,
        senderFull: from,
        subject: subject,
        date: date,
        snippet: msg.data.snippet || '',
        threadId: msg.data.threadId,
        labelIds: msg.data.labelIds || []
      };
    });

    const emails = await Promise.all(emailPromises);

    res.json({
      emails: emails,
      count: emails.length
    });
  } catch (error: any) {
    console.error('Error fetching messages:', error);
    res.status(500).json({ error: 'Failed to fetch messages', details: error.message });
  }
});

/**
 * List message ids matching a query, following pagination up to `limit`.
 */
async function listIds(gmail: gmail_v1.Gmail, q: string, limit: number): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;

  do {
    const res = await gmail.users.messages.list({
      userId: 'me',
      q,
      maxResults: Math.min(500, limit - ids.length),
      pageToken
    });
    ids.push(...(res.data.messages || []).map(m => m.id!));
    pageToken = res.data.nextPageToken || undefined;
  } while (pageToken && ids.length < limit);

  return ids;
}

/**
 * GET /api/gmail/senders
 * Count inbox messages by sender, largest first.
 * Query: maxResults (default 2000)
 */
router.get('/senders', requireAuth, async (req: Request, res: Response) => {
  try {
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const limit = Math.max(1, parseInt(req.query.maxResults as string) || 2000);
    const ids = await listIds(gmail, 'in:inbox', limit);

    const senderMap = new Map<string, any>();
    let failed = 0;

    // Small batches keep the requests under Gmail's per-user rate limit
    for (let i = 0; i < ids.length; i += 20) {
      await Promise.all(ids.slice(i, i + 20).map(async (id) => {
        try {
          const msg = await gmail.users.messages.get({
            userId: 'me',
            id,
            format: 'metadata',
            metadataHeaders: ['From', 'Subject', 'Date']
          }, { retry: true });

          const headers = msg.data.payload?.headers || [];
          const header = (name: string) =>
            headers.find(h => h.name?.toLowerCase() === name)?.value || '';
          const from = header('from') || 'Unknown';
          const subject = header('subject') || 'No Subject';

          const emailMatch = from.match(/<(.+?)>/) || from.match(/([^\s]+@[^\s]+)/);
          const senderEmail = (emailMatch ? emailMatch[1] : from).toLowerCase();

          if (!senderMap.has(senderEmail)) {
            senderMap.set(senderEmail, {
              sender: senderEmail,
              senderFull: from,
              count: 0,
              emails: [],
              category: categorizeSender(senderEmail, subject)
            });
          }

          const senderData = senderMap.get(senderEmail);
          senderData.count++;
          senderData.emails.push({ id, subject, date: header('date') });
        } catch (error: any) {
          failed++;
          console.error(`Error processing message ${id}:`, error.message);
        }
      }));
    }

    const senders = Array.from(senderMap.values())
      .sort((a, b) => b.count - a.count);

    res.json({
      senders,
      count: senders.length,
      scanned: ids.length - failed,
      failed
    });
  } catch (error: any) {
    console.error('Error fetching senders:', error);
    res.status(500).json({ error: 'Failed to fetch senders', details: error.message });
  }
});

/**
 * POST /api/gmail/analyze-ai
 * Analyze inbox using AI service
 */
router.post('/analyze-ai', requireAuth, async (req: Request, res: Response) => {
  try {
    const { emails, senders } = req.body;

    if (!emails || emails.length === 0) {
      return res.status(400).json({ error: 'No emails provided for analysis' });
    }

    const response = await fetch(`${AI_SERVICE_URL}/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ emails, senders })
    });

    if (!response.ok) {
      throw new Error(`AI service returned ${response.status}`);
    }

    const analysis = await response.json();
    
    res.json(analysis);
  } catch (error: any) {
    console.error('AI analysis failed:', error);
    
    res.json({
      summary: {
        total_emails: req.body.emails?.length || 0,
        unique_senders: req.body.senders?.length || 0,
        category_breakdown: {},
        ai_service_status: 'unavailable'
      },
      recommendations: [
        '⚠️ AI service is currently unavailable',
        'Using basic analysis instead',
        'Start the AI service with: cd ai-service && python main.py'
      ],
      sender_insights: [],
      patterns: {}
    });
  }
});

/**
 * POST /api/gmail/archive
 * Remove all inbox messages from the given senders from the inbox.
 * Nothing is deleted. Only previews unless "confirm": true is sent.
 * Body: { senders: string[], confirm?: boolean }
 */
router.post('/archive', requireAuth, async (req: Request, res: Response) => {
  try {
    const { senders, confirm } = req.body;

    // Plain addresses only, so a value cannot add its own search operators
    const isAddress = (s: unknown) =>
      typeof s === 'string' && /^[^\s"(){}<>]+@[^\s"(){}<>]+$/.test(s);

    if (!Array.isArray(senders) || senders.length === 0 || !senders.every(isAddress)) {
      return res.status(400).json({ error: 'senders must be a list of email addresses' });
    }

    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const results: { sender: string; count: number }[] = [];

    for (const sender of senders as string[]) {
      const ids = await listIds(gmail, `in:inbox from:"${sender}"`, Infinity);

      if (confirm === true) {
        // batchModify accepts at most 1000 ids per call
        for (let i = 0; i < ids.length; i += 1000) {
          await gmail.users.messages.batchModify({
            userId: 'me',
            requestBody: { ids: ids.slice(i, i + 1000), removeLabelIds: ['INBOX'] }
          });
        }
      }

      results.push({ sender, count: ids.length });
    }

    res.json({
      archived: confirm === true,
      total: results.reduce((n, r) => n + r.count, 0),
      results
    });
  } catch (error: any) {
    console.error('Error archiving messages:', error);
    res.status(500).json({ error: 'Failed to archive messages', details: error.message });
  }
});

function categorizeSender(email: string, subject: string): string {
  const lowerEmail = email.toLowerCase();
  const lowerSubject = subject.toLowerCase();

  if (
    lowerEmail.includes('newsletter') ||
    lowerEmail.includes('promo') ||
    lowerEmail.includes('marketing') ||
    lowerSubject.includes('sale') ||
    lowerSubject.includes('offer') ||
    lowerSubject.includes('discount')
  ) {
    return 'promotional';
  }

  if (
    lowerEmail.includes('facebook') ||
    lowerEmail.includes('twitter') ||
    lowerEmail.includes('linkedin') ||
    lowerEmail.includes('instagram') ||
    lowerEmail.includes('notification')
  ) {
    return 'social';
  }

  if (
    lowerEmail.includes('billing') ||
    lowerEmail.includes('invoice') ||
    lowerEmail.includes('receipt') ||
    lowerSubject.includes('payment')
  ) {
    return 'billing';
  }

  if (
    lowerSubject.includes('security') ||
    lowerSubject.includes('alert') ||
    lowerSubject.includes('verify') ||
    lowerSubject.includes('suspicious')
  ) {
    return 'security';
  }

  if (
    lowerEmail.includes('no-reply') ||
    lowerEmail.includes('noreply') ||
    lowerSubject.includes('confirmation') ||
    lowerSubject.includes('order')
  ) {
    return 'transactional';
  }

  return 'work';
}

export default router;
