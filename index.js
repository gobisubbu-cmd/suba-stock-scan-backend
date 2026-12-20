const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '40mb' }));

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5';

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const ALERT_FROM_EMAIL = process.env.ALERT_FROM_EMAIL || 'SUBA Stock Alerts <onboarding@resend.dev>';
const CRON_SECRET = process.env.CRON_SECRET;

const { runPutawayReminder } = require('./putaway-reminder');

const EXTRACTION_PROMPT = `You are looking at a photo or PDF of a stock/inventory document. This could be a
handwritten stock register page or chit, a printed stock ledger, a supplier purchase invoice,
a delivery challan, a sales/tax invoice, a credit note / return, or a spare-parts price list.

Return ONLY a single JSON object (no markdown fences, no commentary, no explanation) with this
exact shape:

{
  "document": {
    "documentType": "purchase_invoice" | "delivery_challan" | "sales_invoice" | "credit_note" | "stock_register" | "price_list" | "other",
    "documentNumber": string | null,   // invoice/DC/order number if shown
    "documentDate": string | null,     // date as written on the document
    "partyName": string | null         // the OTHER party's name: supplier name on a purchase invoice, customer name on a delivery challan or sales invoice
  },
  "items": [
    {
      "particulars": string,       // item name / description, required
      "partCode": string | null,   // part number / item code / SKU / catalogue code for this line, if shown ANYWHERE on the row (a dedicated "Part No." / "Code" / "Item Code" column, or a code printed alongside/before the item name) - see rule below, this is important
      "unit": string | null,       // e.g. "Nos", "Kg", "Mtr" - null if not shown
      "quantity": number | null,   // quantity / stock shown for this line, else null
      "rackNo": string | null,     // rack / bin / location code if shown
      "hsnCode": string | null,    // HSN/SAC code if shown
      "avgCost": number | null,    // unit cost / rate if shown
      "reorderLevel": number | null // reorder / minimum level if shown
    }
  ]
}

Rules:
- If a field is not present in the document, use null - do not guess or invent values.
- Only include item rows that clearly represent a stock item; skip headers, totals, and signatures.
- Numbers must be plain numbers (no currency symbols, no commas, no unit words like "Nos").
- Handwriting is often messy — do your best reading; if a value is genuinely illegible, use null rather than guessing.
- partCode is critical: this document will be matched against a master catalogue of thousands of parts by their code, so read every row carefully for a part/item code, even if it's just a short alphanumeric string near the item name rather than in a clearly labelled column (e.g. "40.05.919P", "42.00.413"). If genuinely no code appears anywhere on a line, use null.
- documentType: use "purchase_invoice" only if this document is a bill FROM a supplier TO this business; use "delivery_challan" for a DC/delivery note; use "sales_invoice" for a tax/sale invoice this business issued to a customer; use "stock_register" or "price_list" if there's no single named counterparty (e.g. an internal stock list); use "other" if unsure.
- Return valid JSON only. The entire response must be parseable with JSON.parse.`;

function stripCodeFences(text) {
  let t = text.trim();
  if (t.startsWith('```')) {
    t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  }
  return t;
}

app.get('/health', (req, res) => {
  res.json({ ok: true, hasKey: Boolean(ANTHROPIC_API_KEY), hasEmailKey: Boolean(RESEND_API_KEY) });
});

app.post('/api/send-email', async (req, res) => {
  try {
    if (!RESEND_API_KEY) {
      return res.status(500).json({ error: 'Server is missing RESEND_API_KEY. Set it in Render environment variables.' });
    }
    const { to, subject, text, html } = req.body || {};
    if (!to || !subject || (!text && !html)) {
      return res.status(400).json({ error: 'to, subject, and text or html are required.' });
    }

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: ALERT_FROM_EMAIL,
        to: Array.isArray(to) ? to : [to],
        subject,
        text: text || undefined,
        html: html || undefined,
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      const message = data?.message || 'Email send failed.';
      return res.status(response.status).json({ error: message });
    }

    return res.json({ ok: true, id: data.id });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unexpected server error.' });
  }
});

app.post('/api/extract', async (req, res) => {
  try {
    if (!ANTHROPIC_API_KEY) {
      return res.status(500).json({ error: 'Server is missing ANTHROPIC_API_KEY. Set it in Render environment variables.' });
    }
    const { mimeType, base64Data } = req.body || {};
    if (!mimeType || !base64Data) {
      return res.status(400).json({ error: 'mimeType and base64Data are required.' });
    }

    const isPdf = mimeType === 'application/pdf';
    const contentBlock = isPdf
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64Data } }
      : { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64Data } };

    const headers = {
      'content-type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    };
    if (isPdf) {
      headers['anthropic-beta'] = 'pdfs-2024-09-25';
    }

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 4096,
        messages: [
          {
            role: 'user',
            content: [contentBlock, { type: 'text', text: EXTRACTION_PROMPT }],
          },
        ],
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      const message = data?.error?.message || 'AI extraction request failed.';
      return res.status(response.status).json({ error: message });
    }

    const textBlock = (data.content || []).find((b) => b.type === 'text');
    if (!textBlock) {
      return res.status(502).json({ error: 'No text returned from AI model.' });
    }

    let parsed;
    try {
      parsed = JSON.parse(stripCodeFences(textBlock.text));
    } catch (e) {
      return res.status(502).json({ error: 'Could not parse AI response as JSON.', raw: textBlock.text });
    }

    let items;
    let document = null;
    if (Array.isArray(parsed)) {
      // Backward-compatible: older prompt shape, a bare array of items.
      items = parsed;
    } else if (parsed && Array.isArray(parsed.items)) {
      items = parsed.items;
      document = parsed.document || null;
    } else {
      return res.status(502).json({ error: 'AI response was not in the expected shape.', raw: textBlock.text });
    }

    return res.json({ items, document });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unexpected server error.' });
  }
});

// ---------------------------------------------------------------------------
// SUBA Service & TA portal: read engineers' handwritten TA bills, service
// reports and tickets from photos / scanned pages (added 20 Dec 2026).
// Same ANTHROPIC_API_KEY as the stock scan. Body: { images: [{mimeType, base64Data}] }
// ---------------------------------------------------------------------------
const TA_PROMPT = `These pages are a SUBA Kitchen System and Solutionz service engineer's paperwork for one or more
trips: the handwritten "TA bill" / travelling expenses sheet(s), the service report(s) (often pink, numbered SR),
and the tickets / receipts stuck behind them (train e-tickets, bus tickets, lodge bills, auto receipts, purchase bills).
Pages are numbered from 1 in the order given.

Return ONLY one JSON object (no markdown fences, no commentary) of this shape:
{
  "taSheets": [{
    "pages": [number],                 // page numbers of this TA sheet (a sheet can run to 2 pages)
    "engineerNames": [string],         // names written as the claimant(s)
    "billDate": "YYYY-MM-DD" | null,
    "receivedByAccounts": "YYYY-MM-DD" | null, // "received" stamp / date written by accounts, if any
    "advance": number | null,          // advance taken from office, read carefully (often 3,000 / 5,000 / 7,000 / 15,000)
    "writtenTotal": number | null,     // grand total as the engineer wrote it
    "balanceWritten": number | null,   // balance written at the bottom (minus = engineer refunds); advance + balance should equal total
    "totalInWords": string | null,
    "rows": [{
      "date": "YYYY-MM-DD" | null,
      "srNo": string | null,
      "customer": string | null,       // customer / purpose of the visit for this row
      "from": string | null, "to": string | null,
      "mode": string | null,           // train / bus / AC bus / auto / share auto / rapido / metro / bike km / lodge ...
      "km": number | null,             // when the row is own-bike kilometres
      "travel": number | null,         // train / bus fare column
      "local": number | null,          // local conveyance column
      "stay": number | null,           // lodging column
      "da": number | null,             // DA / food column
      "other": number | null,          // other expenses column
      "rowTotal": number | null,       // the row total as written
      "note": string | null            // remarks on the row, e.g. "no ticket", "MD approval", "2 persons", "night work"
    }],
    "accountsMarks": string | null     // anything written in another hand by accounts (corrections, ticks, "?")
  }],
  "serviceReports": [{
    "page": number, "srNo": string | null, "date": "YYYY-MM-DD" | null, "customer": string | null, "place": string | null,
    "contact": string | null, "brand": string | null, "model": string | null, "serial": string | null,
    "callType": string | null, "complaint": string | null, "workDone": string | null, "spares": string | null,
    "timeIn": "HH:MM" | null, "timeOut": "HH:MM" | null, "engineers": [string], "customerSignName": string | null,
    "jobStatus": string | null
  }],
  "tickets": [{
    "page": number, "kind": "train" | "bus" | "lodge" | "auto" | "metro" | "purchase" | "other",
    "date": "YYYY-MM-DD" | null, "from": string | null, "to": string | null, "amount": number | null,
    "classOrType": string | null,      // e.g. 3A, SL, Tatkal, AC sleeper
    "passengers": [string], "vendor": string | null
  }],
  "unreadable": [string]               // anything you could not read but which matters
}

Rules:
- Use null for anything not shown or not readable. Do not guess numbers; read them exactly as written.
- Numbers are plain numbers (no Rs, no commas). Dates are DD/MM in India: convert to YYYY-MM-DD; if the year
  is not written take it from the nearest date on the same sheet.
- Copy each TA sheet row as written, even if the arithmetic is wrong - the portal checks the sums itself.
- If a value is struck out and replaced, use the replacement and mention the change in "note".`;

app.post('/api/extract-ta', async (req, res) => {
  try {
    if (!ANTHROPIC_API_KEY) {
      return res.status(500).json({ error: 'Server is missing ANTHROPIC_API_KEY. Set it in Render environment variables.' });
    }
    const images = (req.body && req.body.images) || [];
    if (!Array.isArray(images) || !images.length || images.length > 40) {
      return res.status(400).json({ error: 'Send 1 to 40 images.' });
    }
    const content = [];
    images.forEach((im, i) => {
      content.push({ type: 'text', text: `Page ${i + 1}:` });
      content.push({ type: 'image', source: { type: 'base64', media_type: im.mimeType || 'image/jpeg', data: im.base64Data } });
    });
    content.push({ type: 'text', text: TA_PROMPT });
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 16000, messages: [{ role: 'user', content }] }),
    });
    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: data?.error?.message || 'AI extraction request failed.' });
    }
    const textBlock = (data.content || []).find((b) => b.type === 'text');
    if (!textBlock) return res.status(502).json({ error: 'No text returned from AI model.' });
    try {
      return res.json(JSON.parse(stripCodeFences(textBlock.text)));
    } catch (e) {
      return res.status(502).json({ error: 'Could not parse AI response as JSON.', raw: textBlock.text });
    }
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unexpected server error.' });
  }
});

app.post('/api/putaway-reminder', async (req, res) => {
  try {
    if (!CRON_SECRET) {
      return res.status(500).json({ error: 'Server is missing CRON_SECRET. Set it in Render environment variables.' });
    }
    if (req.get('x-cron-secret') !== CRON_SECRET) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }
    const result = await runPutawayReminder({ RESEND_API_KEY, ALERT_FROM_EMAIL });
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unexpected server error.' });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`SUBA stock-scan backend listening on port ${PORT}`);
});
