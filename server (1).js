const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const axios = require('axios');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PAYNOW_INTEGRATION_ID = process.env.PAYNOW_INTEGRATION_ID;
const PAYNOW_INTEGRATION_KEY = process.env.PAYNOW_INTEGRATION_KEY;
const PAYNOW_INITIATE_URL = 'https://www.paynow.co.zw/interface/initiatetransaction';

if (!PAYNOW_INTEGRATION_ID || !PAYNOW_INTEGRATION_KEY) {
  console.error('Missing required environment variables: PAYNOW_INTEGRATION_ID and PAYNOW_INTEGRATION_KEY');
}

// In-memory store (replace with PostgreSQL / MongoDB for persistent production storage)
const transactions = new Map();
const notifications = [];

function logNotification(recipientType, message, channel = 'whatsapp') {
  const entry = {
    id: 'NOTIF-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
    recipientType,
    channel,
    message,
    createdAt: new Date().toISOString()
  };
  notifications.unshift(entry);
  if (notifications.length > 500) notifications.pop();
  return entry;
}

function generatePaynowHash(fieldsObj, integrationKey) {
  let concat = '';
  Object.keys(fieldsObj).forEach((key) => {
    if (key.toLowerCase() === 'hash') return;
    const val = fieldsObj[key] !== undefined && fieldsObj[key] !== null ? String(fieldsObj[key]) : '';
    concat += val;
  });
  concat += integrationKey;
  return crypto.createHash('sha512').update(concat, 'utf8').digest('hex').toUpperCase();
}

function parsePaynowFormResponse(rawText) {
  const result = {};
  if (!rawText || typeof rawText !== 'string') return result;
  rawText.split('&').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx > -1) {
      const k = decodeURIComponent(pair.slice(0, idx)).trim().toLowerCase();
      const v = decodeURIComponent(pair.slice(idx + 1)).trim();
      result[k] = v;
    }
  });
  return result;
}

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'Mulex Backend API',
    paynowIntegrationId: PAYNOW_INTEGRATION_ID || null,
    timestamp: new Date().toISOString()
  });
});

app.post('/api/paynow/initiate', async (req, res) => {
  try {
    const body = req.body || {};
    const incomingPayload = body.payload || body;
    const integrationId = PAYNOW_INTEGRATION_ID;
    const integrationKey = PAYNOW_INTEGRATION_KEY;

    if (!integrationId || !integrationKey) {
      return res.status(500).json({
        ok: false,
        error: 'Server configuration error: PAYNOW_INTEGRATION_ID and PAYNOW_INTEGRATION_KEY environment variables are required.'
      });
    }

    const reference = String(incomingPayload.reference || ('MULEX-' + Date.now()));
    const amountNum = Number(incomingPayload.amount || incomingPayload.amountUSD || 0);
    const amount = amountNum > 0 ? amountNum.toFixed(2) : '1.00';
    const authemail = String(incomingPayload.authemail || incomingPayload.email || 'payments@mulexmarket.co.zw');
    const returnurl = String(incomingPayload.returnurl || 'https://mulexmarket.co.zw/?paynow_status=paid');
    const resulturl = String(incomingPayload.resulturl || returnurl);
    const additionalinfo = String(incomingPayload.additionalinfo || incomingPayload.itemSummary || 'Mulexmarket Payment');

    const paynowFields = {
      id: integrationId,
      reference,
      amount,
      additionalinfo,
      returnurl,
      resulturl,
      authemail,
      status: 'Message'
    };

    paynowFields.hash = generatePaynowHash(paynowFields, integrationKey);

    const formParams = new URLSearchParams();
    Object.entries(paynowFields).forEach(([k, v]) => formParams.append(k, v));

    const paynowRes = await axios.post(PAYNOW_INITIATE_URL, formParams.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 15000
    });

    const parsed = parsePaynowFormResponse(paynowRes.data);
    const statusLower = (parsed.status || '').toLowerCase();

    if (statusLower === 'ok' && parsed.browserurl) {
      transactions.set(reference, {
        reference,
        amount,
        authemail,
        additionalinfo,
        status: 'pending',
        pollUrl: parsed.pollurl || '',
        browserUrl: parsed.browserurl,
        createdAt: new Date().toISOString()
      });

      logNotification('mulex', `Initiated Paynow payment ${reference} for $${amount} (${additionalinfo}).`, 'system');

      return res.json({
        ok: true,
        reference,
        amount,
        browserurl: parsed.browserurl,
        pollurl: parsed.pollurl || '',
        raw: parsed
      });
    }

    const fallbackQs = new URLSearchParams({
      id: integrationId,
      reference,
      amount,
      authemail,
      returnurl
    });
    const fallbackUrl = `https://www.paynow.co.zw/Payment/Link/?${fallbackQs.toString()}`;

    transactions.set(reference, {
      reference,
      amount,
      authemail,
      additionalinfo,
      status: 'initiated_link',
      browserUrl: fallbackUrl,
      createdAt: new Date().toISOString()
    });

    return res.json({
      ok: true,
      reference,
      amount,
      browserurl: fallbackUrl,
      paynowResponse: parsed
    });
  } catch (err) {
    console.error('Paynow initiate error:', err.message);
    return res.status(500).json({
      ok: false,
      error: 'Failed to initiate Paynow transaction',
      details: err.message
    });
  }
});

app.post('/api/paynow/webhook', (req, res) => {
  const data = req.body || {};
  const reference = String(data.reference || '');
  const status = String(data.status || 'Paid');
  const paynowReference = String(data.paynowreference || '');
  const amount = String(data.amount || '');

  if (reference && transactions.has(reference)) {
    const existing = transactions.get(reference);
    transactions.set(reference, {
      ...existing,
      status,
      paynowReference,
      paidAmount: amount || existing.amount,
      updatedAt: new Date().toISOString()
    });
  } else if (reference) {
    transactions.set(reference, {
      reference,
      status,
      paynowReference,
      paidAmount: amount,
      updatedAt: new Date().toISOString()
    });
  }

  logNotification('mulex', `Paynow webhook update for ${reference || 'unknown'}: status=${status}, ref=${paynowReference}, amount=$${amount}`, 'webhook');
  res.status(200).send('OK');
});

app.get('/api/paynow/status/:reference', async (req, res) => {
  const ref = req.params.reference;
  const tx = transactions.get(ref);
  if (!tx) {
    return res.status(404).json({ ok: false, error: 'Transaction not found' });
  }

  if (tx.pollUrl && tx.status === 'pending') {
    try {
      const pollResp = await axios.post(tx.pollUrl, '', { timeout: 10000 });
      const parsed = parsePaynowFormResponse(pollResp.data);
      if (parsed.status) {
        tx.status = parsed.status;
        tx.paynowReference = parsed.paynowreference || tx.paynowReference || '';
        tx.updatedAt = new Date().toISOString();
        transactions.set(ref, tx);
      }
    } catch (e) {
      console.warn('Poll check skipped:', e.message);
    }
  }

  return res.json({ ok: true, transaction: tx });
});

app.post('/api/notifications/dispatch', (req, res) => {
  const { buyerMsg, sellerMsg, mulexMsg } = req.body || {};
  const created = [];
  if (buyerMsg) created.push(logNotification('buyer', buyerMsg, 'whatsapp'));
  if (sellerMsg) created.push(logNotification('seller', sellerMsg, 'whatsapp'));
  if (mulexMsg) created.push(logNotification('mulex', mulexMsg, 'whatsapp'));
  res.json({ ok: true, count: created.length, notifications: created });
});

app.get('/api/notifications', (req, res) => {
  res.json({ ok: true, notifications });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Mulex backend running on port ${PORT}`);
});
