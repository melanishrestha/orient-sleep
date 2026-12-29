import { sendCode } from './email.js'
import { PRICE, discount, question } from '../public/quiz.js'

// Run behind the Worker's owner-only report guard and request limits.
// All timestamps are UTC milliseconds. Prices are integral USD.
const HOUR = 3_600_000
const RETENTION = 30 * 24 * HOUR
// Linked visits expire together on the earliest agreement, even if the code
// was used much later. A return visit can never restart the retention clock.
const expired = "(agreed_at IS NULL OR agreement_version IS NOT 'v1' OR agreed_at<=? OR started<=?)"
const retained = `v.agreed_at>? AND v.started>? AND v.agreement_version='v1' AND NOT EXISTS
  (SELECT 1 FROM visits prior WHERE prior.email=v.email AND ${expired})`
const cutoff = (now=Date.now()) => Array(4).fill(now - RETENTION)

// Read paths enforce this same cutoff between scheduled cleanup runs.
export async function purge(env) {
  const db = env.DB
  const before = cutoff()
  const old = `SELECT id FROM visits WHERE ${expired} OR email IN
    (SELECT email FROM visits WHERE email IS NOT NULL AND ${expired})`
  // One transaction, dependent records first. The predicate uses only
  // visits, so deleting orders or offers cannot change the selection.
  const results = await db.batch(['events','orders','offers','visits'].map(table =>
    sql(db,'DELETE FROM ' + table + ' WHERE ' + (table === 'visits' ? 'id' : 'visit') + ' IN (' + old + ')', ...before)))
  return { visits:results[3].meta.changes, events:results[0].meta.changes }
}

const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const EMAIL = /^[^\s<>@,;:()"]{1,64}@[^\s<>@,;:()"]+\.[a-z]{2,63}$/i
const tag = x => typeof x === 'string' && !/[@<>\u0000-\u001f]/.test(x) ? x.trim().slice(0, 120) : ''
const ready = env => !!(env.RESEND_API_KEY?.trim() && env.MAIL_FROM?.trim())
const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control':'private, no-store' } })
const ok = data => json({ ok: true, ...data })
const fail = (error, status = 400) => json({ ok:false, error }, status)
const sql = (db, query, ...values) => db.prepare(query).bind(...values)
const event = (db, id, at, kind, detail = '') => sql(db,
  'INSERT INTO events(visit, at, kind, detail) VALUES (?,?,?,?)', id, at, kind, detail)

// The lead belongs to the first claim. A purchase on a later visit is
// credited once to the first visit, without moving that visitor's answers.
const snapshot = `SELECT v.*,o.visit AS lead,o.issued,o.arm,o.discount,o.code,o.sent,
  o.reminder,o.reminded,o.stopped,o.unsubscribe,o.delivery,p.purchased,p.amount
  FROM visits v LEFT JOIN offers o ON o.email=v.email
  LEFT JOIN orders p ON p.email=o.email AND p.mode='test'`
const find = (db, id) => sql(db, snapshot + ' WHERE (v.id=? OR v.resume=?) AND ' + retained, id, id,...cutoff()).first()
function row(s, id, access, report = false) {
  const r = {
    id, started:s.started, source:s.source, campaign:s.campaign, ad:s.ad, medium:s.medium,
    term:s.term, agreedAt:s.agreed_at, agreementVersion:s.agreement_version, answers:JSON.parse(s.answers), events:[],
  }
  if (!s.email) return r
  r.email = s.email
  // An email address alone is not proof that this person owns an offer.
  if (!access && !report) return r
  if (report) {
    r.first = s.lead === s.id
    r.leadId = s.lead
  } else {
    r.code = s.code
  }
  r.offeredAt = s.issued
  r.arm = s.arm
  r.discount = s.discount
  r.consent = !!s.reminder && s.stopped === null
  r.unsubscribed = s.stopped !== null
  r.remindedAt = s.reminded ?? undefined
  if (s.purchased !== null && (!report || r.first)) {
    r.purchasedAt = s.purchased
    r.paid = s.amount
  }
  return r
}
const toEvent = e => ({ type:e.kind, at:e.at, detail:e.detail })
const chronological = (a, b) => a.at - b.at

async function current(env, id, delivery, verified = false) {
  const s = await find(env.DB, id)
  if (!s) return fail('Visit not found. Start again.', 404)
  const access = id === s.resume || verified || (!ready(env) && !s.sent)
  const view = row(s, id, access)
  const log = await sql(env.DB,'SELECT at,kind,detail FROM events WHERE visit=? ORDER BY at,id',s.id).all()
  view.events = log.results.map(toEvent)
  if (!access && s.email) view.events = view.events.filter(e => ["start","shown","answer","result","claim"].includes(e.type))
  return ok({
    row:view,
    delivery:delivery || s.mail_status || undefined,
    unsubscribeToken:access && s.email ? s.unsubscribe : undefined,
  })
}

// Read full cohorts in keyset pages. Neither the most recent N events nor
// interactions, leads or checkout opens are a count of buyers.
async function report(db) {
  const visits = new Map(), before = cutoff()
  let after = ''
  for (;;) {
    const {results} = await sql(db, snapshot + ' WHERE v.id>? AND ' + retained + ' ORDER BY v.id LIMIT 2000', after,...before).all()
    for (const s of results) visits.set(s.id, row(s, s.id, true, true))
    if (results.length < 2000) break
    after = results.at(-1).id
  }
  let last = 0
  for (;;) {
    const {results} = await sql(db,'SELECT * FROM events WHERE id>? ORDER BY id LIMIT 10000',last).all()
    for (const e of results) visits.get(e.visit)?.events.push(toEvent(e))
    if (results.length < 10000) break
    last = results.at(-1).id
  }
  const rows = [...visits.values()].sort((a,b) => b.started - a.started)
  for (const r of rows) r.events.sort(chronological)
  return ok({ rows })
}

// Only the fields needed for transactional mail cross this boundary.
async function deliver(env, s, origin, reminder, key) {
  try {
    return await sendCode({env, email:s.email, code:s.code, discount:s.discount,
      origin, resume:s.resume, unsubscribe:s.unsubscribe, reminder, key})
  } catch {
    return 'failed'
  }
}

// Never rely on SQLite connection-local changes() across D1 statements.
// A unique revision lets each batch append events only for its own write.
function written(db, id, revision, at, kind, detail) {
  return sql(db,`INSERT INTO events(visit,at,kind,detail)
    SELECT id,?,?,? FROM visits WHERE id=? AND revision=?`,at,kind,detail,id,revision)
}

async function start(db, data, now) {
  const id = data.id, source = tag(data.source) || 'Direct', revision = crypto.randomUUID()
  await db.batch([
    sql(db,`INSERT OR IGNORE INTO visits (id,started,source,campaign,ad,medium,term,agreed_at,agreement_version,revision)
      VALUES (?,?,?,?,?,?,?,?,'v1',?)`,id,now,source,tag(data.campaign),tag(data.ad),tag(data.medium),tag(data.term),now,revision),
    written(db,id,revision,now,'start',source),
    written(db,id,revision,now,'shown','Q1 · ' + question(0,[]).title),
  ])
}

async function answer(db, s, data, now) {
  const answers = JSON.parse(s.answers), {index, value} = data
  if (s.email) return fail('This quiz is complete. Start a new quiz to change answers.',409)
  if (!Number.isInteger(index) || index < 0 || index >= 6 || index > answers.length) return fail('Finish the previous question first.')
  const q = question(index,answers)
  if (!Number.isInteger(value) || !q.options[value]) return fail('Select an available answer.')
  if (answers[index] !== value) {
    answers.length = index
    answers.push(value)
  }
  const next = index+1, revision = crypto.randomUUID()
  const [updated] = await db.batch([
    sql(db,'UPDATE visits SET answers=?,revision=? WHERE id=? AND answers=? AND email IS NULL',
      JSON.stringify(answers),revision,s.id,s.answers),
    written(db,s.id,revision,now,'answer','Q'+next+' · '+q.options[value]),
    written(db,s.id,revision,now,next === 6 ? 'result' : 'shown',next === 6 ? '' : 'Q'+(next+1)+' · '+question(next,answers).title),
  ])
  if (!updated.meta.changes) return fail('The quiz has changed. Refresh to continue.',409)
}

async function claim(env, s, data, now, origin) {
  const db = env.DB
  const answers = JSON.parse(s.answers)
  if (answers.length !== 6) return fail('Complete the quiz before requesting a code.')
  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : ''
  if (!EMAIL.test(email) || email.length > 254 || /[\u0000-\u001f]/.test(email)) return fail('Enter a valid email address.')
  if (s.email && s.email !== email) return fail('Start another quiz to use a different email.',409)

  const [armDraw, priceDraw] = crypto.getRandomValues(new Uint32Array(2))
  const arm = armDraw < 0x80000000 ? 'random' : 'personalized'
  const amount = arm === 'random' ? [2,4,6][Math.floor(priceDraw * 3 / 2**32)] : discount(answers)
  const generated = 'ORIENT-' + crypto.randomUUID().replaceAll('-','').slice(0,12).toUpperCase()
  // A new participant can reuse an address immediately after its old cohort
  // expires, even if the hourly cleanup has not yet run.
  if (await sql(db,'SELECT 1 FROM visits WHERE email=? AND '+expired+' LIMIT 1',email,...cutoff(now).slice(0,2)).first()) await purge(env)
  const revision = crypto.randomUUID()
  const [linked] = await db.batch([
    sql(db,`UPDATE visits SET email=?, revision=?, resume=coalesce(resume,?)
      WHERE id=? AND answers=? AND (email IS NULL OR email=?)`,email,revision,crypto.randomUUID(),s.id,s.answers,email),
    sql(db,`INSERT INTO offers(email,visit,code,issued,arm,discount,reminder,unsubscribe)
      SELECT ?,?,?,?,?,?,?,? FROM visits WHERE id=? AND revision=? ON CONFLICT(email) DO NOTHING`,
      email,s.id,generated,now,arm,amount,Number(data.consent === true),crypto.randomUUID(),s.id,revision),
    sql(db,`INSERT INTO events(visit,at,kind,detail) SELECT id,?,'claim','Code requested'
      FROM visits WHERE id=? AND email=? AND answers=?`,now,s.id,email,s.answers),
  ])
  if (!linked.meta.changes) return fail('Refresh to see your latest quiz.',409)
  const offer = await find(db,s.id)
  if (!offer?.lead) return fail('This visit has expired. Please start again.',410)
  let key = 'code-' + crypto.randomUUID()
  if (ready(env)) {
    // Reserve before sending. Retrying a failed or interrupted delivery
    // from this visit reuses its provider key, even if the response was lost.
    const held = await sql(db,`UPDATE offers SET attempted=?,
      request_key=CASE WHEN request_visit=? AND delivery IN ('failed','pending')
        THEN request_key ELSE ? END, request_visit=?,delivery='pending',
      sends=CASE WHEN window_start IS NULL OR window_start<=? THEN 1 ELSE sends+1 END,
      window_start=CASE WHEN window_start IS NULL OR window_start<=? THEN ? ELSE window_start END
      WHERE email=? AND (attempted IS NULL OR attempted<=?)
      AND (window_start IS NULL OR window_start<=? OR sends<3)
      AND NOT EXISTS(SELECT 1 FROM orders WHERE email=offers.email)
      RETURNING request_key`,now,s.id,key,s.id,now-24*HOUR,now-24*HOUR,now,email,now-60_000,now-24*HOUR).first()
    if (!held) {
      await db.batch([
        sql(db,"UPDATE visits SET mail_status='suppressed' WHERE id=?",s.id),
        event(db,s.id,now,'email_suppressed'),
      ])
      return current(env,data.id,'suppressed')
    }
    key = held.request_key
  }
  const delivery = await deliver(env,offer,origin,false,key)
  await db.batch([
    sql(db,`UPDATE offers SET delivery=?,sent=CASE WHEN ?='sent' THEN ? ELSE sent END WHERE email=?`,delivery,delivery,now,email),
    sql(db,'UPDATE visits SET mail_status=? WHERE id=?',delivery,s.id),
    event(db,s.id,Date.now(),'email_'+delivery),
  ])
  return current(env,data.id,delivery)
}

const allowedActions = new Set(['click','focus','blur','back','visible','hidden','scroll','change','hover','copy','exit','viewport'])
const allowedDetail = /^(q[1-6]-)?(option-[0-3]|back|start|continue|profile|submit|privacy|details|insights|reminder|email|claim|copy|checkout|apply|purchase|code|restart|unsubscribe|close|quiz|result|offer|receipt|mobile|desktop|tablet|0|25|50|75|100|home|help|test|shop|menu|agree|advice|inbox|gate|resend|offer|privacyDone|dismiss)$/
async function interactions(db,s,data,now) {
  if (!Array.isArray(data.items)) return fail('Missing interaction list.')
  // Never record key events, user-provided text, or input values.
  const items = data.items.slice(0,40).filter(i => i && allowedActions.has(i.type)).map(i => ({
    type:i.type,
    detail:typeof i.detail === 'string' && allowedDetail.test(i.detail) ? i.detail : '',
    at:Number.isSafeInteger(i.at) && i.at >= s.started && i.at <= now ? i.at : now,
  })).slice(0,Math.max(0,300-s.interactions))
  if (!items.length) return ok({recorded:0})
  const revision = crypto.randomUUID()
  const [saved] = await db.batch([
    sql(db,'UPDATE visits SET interactions=interactions+?,revision=? WHERE id=? AND interactions+?<=300',items.length,revision,s.id,items.length),
    sql(db,`INSERT INTO events(visit,at,kind,detail)
      SELECT ?,json_extract(value,'$.at'),json_extract(value,'$.type'),json_extract(value,'$.detail')
      FROM json_each(?) WHERE EXISTS(SELECT 1 FROM visits WHERE id=? AND revision=?)`,s.id,JSON.stringify(items),s.id,revision),
  ])
  return ok({recorded:saved.meta.changes ? items.length : 0})
}

async function checkout(env, s, data, now) {
  if (!s.email) return fail('Request a code first.')
  const db = env.DB
  if (data.action === 'checkout') {
    await db.batch([
      sql(db,'UPDATE visits SET checkout=coalesce(checkout,?) WHERE id=?',now,s.id),
      event(db,s.id,now,'checkout'),
    ])
    return current(env,data.id)
  }
  const code = typeof data.code === 'string' ? data.code.trim().toUpperCase() : ''
  if (!code || code !== s.code) {
    await event(db,s.id,now,'code_rejected','Code did not match').run()
    return fail('That code does not match this offer.')
  }
  if (s.purchased !== null) return fail('This code was already used.',409)
  if (data.action === 'apply') {
    await event(db,s.id,now,'apply','$'+s.discount+' off').run()
    return current(env,data.id,undefined,true)
  }
  // The unique address constraint is the final authority. Batch the event with
  // the order and record it only when this request won the checkout race.
  const order = crypto.randomUUID()
  const [created] = await db.batch([
    sql(db,`INSERT INTO orders(id,email,visit,purchased,amount)
      SELECT ?,email,?,?,?-discount FROM offers WHERE email=? AND code=?
      ON CONFLICT(email) DO NOTHING`,order,s.id,now,PRICE,s.email,code),
    sql(db,`INSERT INTO events(visit,at,kind,detail)
      SELECT visit,purchased,'purchase','$'||amount||' (test)' FROM orders WHERE id=?`,order),
  ])
  if (!created.meta.changes) return fail('This code was already used.',409)
  return current(env,data.id,undefined,true)
}

async function stop(db, token, now) {
  if (typeof token !== 'string' || !ID.test(token)) return fail('Invalid unsubscribe link.')
  const active = await sql(db,'SELECT visit FROM offers WHERE unsubscribe=?',token).first()
  if (!active || !await find(db,active.visit)) return fail('Invalid unsubscribe link.',404)
  const [updated] = await db.batch([
    sql(db,'UPDATE offers SET stopped=coalesce(stopped,?) WHERE unsubscribe=?',now,token),
    sql(db,`INSERT INTO events(visit,at,kind,detail) SELECT visit,?,'unsubscribe',''
      FROM offers WHERE unsubscribe=? AND stopped=? AND NOT EXISTS
      (SELECT 1 FROM events e WHERE e.visit=offers.visit AND e.kind='unsubscribe')`,now,token,now),
  ])
  return updated.meta.changes ? ok({unsubscribed:true}) : fail('Invalid unsubscribe link.',404)
}

// Scheduled in small batches. Claim the reminder atomically just before
// sending it. Repeated runs use the same provider idempotency key. Never
// send real reminders to addresses entered during preview testing.
export async function reminders(env, origin) {
  const db = env.DB, now = Date.now()
  const eligible = `reminder=1 AND stopped IS NULL AND reminded IS NULL AND issued<=?
    AND NOT EXISTS (SELECT 1 FROM orders p WHERE p.email=offers.email)`
  const where = eligible + (ready(env) ? ' AND sent IS NOT NULL' : ' AND sent IS NULL')
  const due = await sql(db,'SELECT visit FROM offers WHERE '+where+' ORDER BY issued LIMIT 20',now-48*HOUR).all()
  const counts = {sent:0, failed:0, preview:0}
  for (const {visit} of due.results) {
    const s = await find(db,visit)
    if (!s) continue
    const held = await sql(db,'UPDATE offers SET reminded=? WHERE visit=? AND '+where,now,visit,now-48*HOUR).run()
    if (!held.meta.changes) continue
    const delivery = await deliver(env,s,origin,true,'reminder-'+visit)
    counts[delivery]++
    const writes = [event(db,visit,Date.now(),'reminder_'+delivery)]
    if (delivery === 'failed') writes.push(sql(db,'UPDATE offers SET reminded=NULL WHERE visit=?',visit))
    await db.batch(writes)
  }
  return counts
}

// The Worker validates origin, authenticates the team report, and rate
// limits requests before delegating to this handler.
export async function api(request, env) {
  if (request.method !== 'POST') return fail('Use POST.',405)
  if (!env.DB) return fail('Storage is unavailable.',503)
  const data = await request.json().catch(() => null)
  if (!data || typeof data.action !== 'string') return fail('Invalid request.')
  const db = env.DB, now = Date.now(), {action,id} = data
  if (action === 'report') return report(db)
  if (action === 'unsubscribe') return stop(db,data.token,now)
  if (typeof id !== 'string' || !ID.test(id)) return fail('Invalid visit.')
  if (action === 'start') {
    if (data.agree !== true) return fail('Please agree to the 30-day tester data policy to continue.',403)
    await start(db,data,now)
    return current(env,id)
  }
  if (action === 'status') return current(env,id)
  const s = await find(db,id)
  if (!s) return fail('Visit not found. Start again.',404)
  if (action === 'answer') return await answer(db,s,data,now) || current(env,id)
  if (action === 'claim') return claim(env,s,data,now,env.PUBLIC_ORIGIN || new URL(request.url).origin)
  if (action === 'interactions') return interactions(db,s,data,now)
  if (['checkout','apply','purchase'].includes(action)) return checkout(env,s,data,now)
  return fail('Unknown action.')
}
