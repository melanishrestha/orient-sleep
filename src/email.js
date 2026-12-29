// Send only the offer and a private checkout link. Never include quiz responses,
// acquisition tags or personal details in the message or its subject line.
import { PRICE } from '../public/quiz.js'

const ENDPOINT = 'https://api.resend.com/emails'
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const ADDRESS = /^[^\s<>@,;:()"]{1,64}@[^\s<>@,;:()"]+\.[a-z]{2,63}$/i
const validLine = s => typeof s === 'string' && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(s)
const validAddress = s => validLine(s) && s.length <= 254 && ADDRESS.test(s)
function validSender(s) {
  if (!validLine(s)) return false
  if (validAddress(s)) return true
  const named = s.match(/^[^<>@,;]{1,100}\s*<([^<>]+)>$/)
  return !!named && validAddress(named[1])
}

function validOrigin(input) {
  if (!validLine(input)) return false
  try {
    const url = new URL(input)
    // The Worker supplies a trusted public origin, never a redirect or query.
    return (input === url.origin || input === url.origin + '/') &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
  } catch {
    return false
  }
}

const entities = { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }
const escapeHtml = s => String(s).replace(/[&<>"']/g,c=>entities[c])

function message({ code, discount, origin, resume, unsubscribe, reminder }) {
  const root = new URL(origin).origin
  const link = root + '/?resume=' + resume
  const optOut = root + '/unsubscribe.html#' + unsubscribe
  const total = PRICE - discount
  const title = reminder ? 'Your code is still available.' : 'Here’s your sleep test code.'
  const intro = reminder
    ? 'You asked for one reminder if your code went unused. This is the only reminder we’ll send.'
    : 'You requested a code after taking the Orient Sleep quiz.'
  const instructions = 'Open the test checkout and apply this code once. Keep this link private.'
  const footer = 'Independent demo. No affiliation with Orion Sleep. No payment will be taken and no kit will ship.'
  const amount = 'Save $' + discount + ' on the $' + PRICE + ' at-home sleep test. Your test total is $' + total + '.'
  const subject = reminder
    ? 'Your requested reminder · Orient Sleep quiz demo'
    : 'Your code for the Orient Sleep quiz demo'
  const text = [
    title, intro, amount, code, instructions, link, footer,
    'Unsubscribe from reminders at ' + optOut,
  ].join('\n\n')

  // Inline styles, a fluid single column and no remote images or tracking pixels.
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background-color:#f6f4ed;color:#1d2025">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;background-color:#f6f4ed">
<tr><td align="center" style="padding:24px 12px">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="max-width:552px;background-color:#fffefa;border-radius:18px;border:1px solid #e4e1d8">
<tr><td style="padding:30px 26px;font:16px/1.55 Arial,Helvetica,sans-serif;color:#1d2025">
<div style="font-size:22px;font-weight:bold;letter-spacing:-.6px">Orient Sleep <span style="font-size:14px;color:#555a62;font-weight:normal;letter-spacing:0">&nbsp; / &nbsp;Independent demo</span></div>
<h1 style="font:normal 36px/1.12 Georgia,serif;color:#16181b;margin:30px 0 14px;letter-spacing:-.65px">${escapeHtml(title)}</h1>
<p style="margin:0 0 22px;color:#474944">${escapeHtml(intro)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff4ff;border-radius:12px">
<tr><td align="center" style="padding:22px 10px;font-family:Arial,Helvetica,sans-serif">
<div style="font-size:14px;color:#244e97;font-weight:bold">Your one-use code</div>
<div style="font:bold 21px/1.4 'Courier New',monospace;margin:8px 0 12px;color:#11284a;word-break:break-word">${escapeHtml(code)}</div>
<div style="font-size:16px;color:#1d2c49;line-height:1.55">At-home sleep test &nbsp; $${PRICE}<br>Discount &nbsp; −$${discount}<br><strong>Test total &nbsp; $${total}</strong></div>
</td></tr></table>
<p style="margin:20px 0 18px">${escapeHtml(instructions)}</p>
<table role="presentation" cellspacing="0" cellpadding="0"><tr><td bgcolor="#245aea" style="border-radius:9px">
<a href="${escapeHtml(link)}" style="text-decoration:none;color:#ffffff;font-weight:bold;font-family:Arial,Helvetica,sans-serif;padding:14px 22px;display:inline-block;border:1px solid #245aea;border-radius:9px">Open test checkout</a>
</td></tr></table>
<div style="margin-top:30px;padding-top:20px;border-top:1px solid #e4e1d8;font-size:14px;line-height:1.55;color:#555a62">
${escapeHtml(footer)}<br><br><a style="color:#1949b3;text-decoration:underline" href="${escapeHtml(optOut)}">Unsubscribe from reminders</a>
</div>
</td></tr></table>
</td></tr></table>
</body></html>`

  const headers = reminder ? {
    'List-Unsubscribe': '<' + root + '/api/unsubscribe/' + unsubscribe + '>',
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  } : undefined
  return { subject, text, html, headers }
}

// A successful API response confirms provider acceptance, not inbox delivery.
// Permit one retry with exactly the same message and idempotency key.
export async function sendCode({env,email,code,discount,origin,resume,unsubscribe,reminder,key}) {
  const secret = env?.RESEND_API_KEY
  const from = env?.MAIL_FROM
  if (!secret?.trim() || !from?.trim()) return 'preview'
  if (!validLine(secret) || !validSender(from) || !validAddress(email) ||
      !validOrigin(origin) || !UUID.test(resume) || !UUID.test(unsubscribe) ||
      !validLine(key) || !/^[a-zA-Z0-9._:/-]{1,256}$/.test(key) ||
      !validLine(code) || !/^[A-Z0-9-]{1,40}$/.test(code) ||
      ![2,4,6].includes(discount)) return 'failed'

  const body = JSON.stringify({from, to:[email], ...message({code,discount,origin,resume,unsubscribe,reminder})})
  const headers = {
    'Content-Type':'application/json',
    'Authorization':'Bearer ' + secret.trim(),
    'Idempotency-Key':key,
  }
  for (let attempt=0; attempt<2; attempt++) {
    let delay = 350
    try {
      const res = await fetch(ENDPOINT, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(5000), headers, body,
      })
      if (res.ok) {
        const accepted = await res.json().catch(() => null)
        return !accepted?.error && typeof accepted?.id === 'string' && accepted.id.trim() ? 'sent' : 'failed'
      }
      await res.body?.cancel().catch(()=>{})
      if (res.status !== 429 && res.status !== 408 && res.status < 500) return 'failed'
      const after = res.headers.get('retry-after')
      if (after) {
        const wait = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()
        if (!Number.isFinite(wait) || wait > 2000) return 'failed'
        delay = Math.max(delay, wait)
      }
    } catch {
      // Network errors and timeouts may follow acceptance. Keep the same key.
    }
    if (!attempt) await new Promise(resolve=>setTimeout(resolve,delay))
  }
  return 'failed'
}
