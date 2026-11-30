// fsig-hcp: a small bridge between the crew app and the Housecall Pro API.
// Endpoints: GET /health, GET /check, POST /push (app -> HCP), GET /pull (HCP -> app).
//
// The Housecall Pro API key lives only here, as a Worker secret. The app calls
// this Worker with a shared passcode, and the Worker exposes only the narrow
// actions the app needs (it is not a general proxy to Housecall Pro).
//
// Secrets: HCP_API_KEY, APP_PASSCODE.  Vars: ALLOWED_ORIGINS (comma list).

const HCP = 'https://api.housecallpro.com';
const APP_TAG = 'Crew App';

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    try {
      if (url.pathname === '/' || url.pathname === '/health') {
        return json({ ok: true, service: 'fsig-hcp', configured: !!(env.HCP_API_KEY && env.APP_PASSCODE) }, 200, cors);
      }
      if (!env.HCP_API_KEY || !env.APP_PASSCODE) {
        return json({ ok: false, error: 'Worker is missing its Housecall Pro key or passcode.' }, 503, cors);
      }
      if (!(await passcodeOk(request.headers.get('X-App-Passcode') || '', env.APP_PASSCODE))) {
        return json({ ok: false, error: 'Wrong app passcode.' }, 401, cors);
      }
      if (url.pathname === '/check' && request.method === 'GET') {
        await hcp(env, 'GET', '/customers?page=1&page_size=1');
        return json({ ok: true }, 200, cors);
      }
      if (url.pathname === '/push' && request.method === 'POST') {
        return json(await push(env, await request.json()), 200, cors);
      }
      if (url.pathname === '/delete' && request.method === 'POST') {
        return json(await removeJob(env, await request.json()), 200, cors);
      }
      if (url.pathname === '/pull' && request.method === 'GET') {
        return json(await pull(env, url.searchParams.get('since') || ''), 200, cors);
      }
      return json({ ok: false, error: 'Not found' }, 404, cors);
    } catch (e) {
      // HCP errors -> 502; our own validation errors keep their status
      const status = e.fromHcp ? 502 : (e.status >= 400 && e.status < 500 ? e.status : 500);
      return json({ ok: false, error: e.message || String(e) }, status, cors);
    }
  },
};

// ── Push: app -> Housecall Pro ──────────────────────────────────────────────
// Body: { hcpCustomerId?, hcpJobId?, customer{name,phone,email},
//         address{street,city,state,zip}, updateCustomer, wantJob,
//         schedule{start,end} (ISO), pushSchedule, lineItems[{name,description,unitPrice,quantity}],
//         notes, appRef }
// Links or creates the customer (matched by phone, then email), makes sure the
// address exists, creates the job when wanted, and pushes schedule changes.
// HCP gives every job its own invoice, which the admin sends from HCP.
export async function push(env, b) {
  b = b || {};
  const c = b.customer || {};
  const a = b.address || {};

  // 1. Customer
  let customer = null;
  if (b.hcpCustomerId) customer = await getOrNull(env, '/customers/' + encodeURIComponent(b.hcpCustomerId));
  if (customer && customer.deleted_at) customer = null;
  if (!customer) customer = await findCustomer(env, c);
  let customerCreated = false;
  if (!customer) {
    if (!clean(c.name) && !digits(c.phone) && !clean(c.email)) throw httpError(400, 'Customer name, phone or email is needed.');
    customer = await createCustomer(env, c, a);
    customerCreated = true;
  } else if (b.updateCustomer) {
    const upd = customerBody(c);
    delete upd.tags; delete upd.notifications_enabled;
    if (Object.keys(upd).length) customer = (await hcp(env, 'PUT', '/customers/' + encodeURIComponent(customer.id), upd)) || customer;
  }

  // 2. Address
  let addressId = null;
  if (clean(a.street)) addressId = await findOrAddAddress(env, customer, a);

  // 3. Job
  let job = null, jobDeleted = false, jobCreated = false;
  if (b.hcpJobId) {
    job = await getOrNull(env, '/jobs/' + encodeURIComponent(b.hcpJobId));
    if (!job || job.deleted_at) { job = null; jobDeleted = true; }
  }
  if (!job && b.wantJob && !jobDeleted) {
    if (!addressId) {
      const addrs = await listAddresses(env, customer);
      addressId = addrs[0] && addrs[0].id;
    }
    if (!addressId) throw httpError(400, 'A street address is needed to create the job in Housecall Pro.');
    const items = lineItems(b.lineItems, b.appRef);
    const body = {
      customer_id: customer.id,
      address_id: addressId,
      line_items: items,
      tags: [APP_TAG],
      notes: clean(b.notes).slice(0, 5000) || undefined,
    };
    const sch = scheduleBody(b.schedule);
    if (sch) body.schedule = { scheduled_start: sch.start_time, scheduled_end: sch.end_time, arrival_window: 0 };
    job = await hcp(env, 'POST', '/jobs', body);
    jobCreated = true;
  } else if (job && b.pushSchedule) {
    const sch = scheduleBody(b.schedule);
    if (sch) {
      await hcp(env, 'PUT', '/jobs/' + encodeURIComponent(job.id) + '/schedule', sch);
      job = (await getOrNull(env, '/jobs/' + encodeURIComponent(job.id))) || job;
    }
  }

  return {
    ok: true,
    hcpCustomerId: customer.id,
    hcpAddressId: addressId,
    customerCreated,
    hcpJobId: job ? job.id : null,
    jobCreated,
    jobDeleted,
    invoiceNumber: job ? (job.invoice_number || null) : null,
    hcpUpdatedAt: job ? (job.updated_at || null) : (customer.updated_at || null),
    job: job ? normJob(job) : null,
  };
}

// ── Delete: app -> Housecall Pro ────────────────────────────────────────────
// HCP's API has no delete or cancel for jobs or customers. The closest safe
// step: take the job off the schedule and leave a note, so the admin can
// cancel it in HCP with one tap. Body: { hcpJobId, label }
export async function removeJob(env, b) {
  b = b || {};
  if (!b.hcpJobId) throw httpError(400, 'hcpJobId is needed.');
  const path = '/jobs/' + encodeURIComponent(b.hcpJobId);
  const job = await getOrNull(env, path);
  if (!job || job.deleted_at || job.canceled_at) return { ok: true, alreadyGone: true };
  let unscheduled = false;
  try { await hcp(env, 'DELETE', path + '/schedule'); unscheduled = true; }
  catch (e) { if (!(e.status >= 400 && e.status < 500)) throw e; } // already unscheduled
  const when = new Date().toISOString().slice(0, 10);
  await hcp(env, 'POST', path + '/notes', { content: 'Deleted in the crew app on ' + when + (b.label ? ' (' + clean(b.label).slice(0, 200) + ')' : '') + '. Please cancel this job in Housecall Pro.' });
  return { ok: true, alreadyGone: false, unscheduled, invoiceNumber: job.invoice_number || null };
}

// ── Pull: Housecall Pro -> app ──────────────────────────────────────────────
// Returns jobs changed since `since` (ISO), newest first, up to 300.
export async function pull(env, since) {
  const sinceMs = since ? Date.parse(since) : 0;
  const out = [];
  for (let page = 1; page <= 3; page++) {
    const res = await hcp(env, 'GET', '/jobs?page=' + page + '&page_size=100&sort_by=updated_at&sort_direction=desc');
    const list = (res && res.jobs) || [];
    let older = 0;
    for (const j of list) {
      const t = Date.parse(j.updated_at || j.created_at || '') || 0;
      if (sinceMs && t && t <= sinceMs) { older++; continue; }
      out.push(normJob(j));
    }
    // Sorted newest-first: once a page is mostly older than `since`, stop.
    if (list.length < 100 || (sinceMs && older > list.length / 2)) break;
  }
  return { ok: true, now: new Date().toISOString(), jobs: out };
}

export function normJob(j) {
  const cu = j.customer || {};
  const ad = j.address || {};
  const sc = j.schedule || {};
  const ws = clean(j.work_status).toLowerCase();
  return {
    id: j.id,
    invoiceNumber: j.invoice_number || null,
    workStatus: ws,
    stage: stageFor(ws),
    deleted: !!(j.deleted_at || j.canceled_at),
    updatedAt: j.updated_at || j.created_at || null,
    total: typeof j.total_amount === 'number' ? j.total_amount / 100 : null,
    outstanding: typeof j.outstanding_balance === 'number' ? j.outstanding_balance / 100 : null,
    description: clean(j.description),
    tags: Array.isArray(j.tags) ? j.tags : [],
    fromApp: Array.isArray(j.tags) && j.tags.includes(APP_TAG),
    customer: {
      id: cu.id || null,
      name: [clean(cu.first_name), clean(cu.last_name)].filter(Boolean).join(' ') || clean(cu.company),
      phone: clean(cu.mobile_number || cu.home_number || cu.work_number),
      email: clean(cu.email),
    },
    address: { id: ad.id || null, street: clean(ad.street), city: clean(ad.city), state: clean(ad.state), zip: clean(ad.zip) },
    scheduledStart: sc.scheduled_start || null,
    scheduledEnd: sc.scheduled_end || null,
  };
}

// HCP work_status -> app pipeline stage
export function stageFor(ws) {
  if (!ws) return 'lead';
  if (ws.includes('cancel')) return 'cancelled';  // "user canceled" / "pro canceled"
  if (ws.includes('complete')) return 'complete';
  if (ws.includes('progress')) return 'in-progress';
  if (ws === 'scheduled') return 'scheduled';
  return 'lead'; // unscheduled / needs scheduling
}

function lineItems(list, appRef) {
  const items = (Array.isArray(list) ? list : [])
    .filter(li => li && clean(li.name))
    .slice(0, 50)
    .map(li => ({
      name: clean(li.name).slice(0, 200),
      description: clean(li.description).slice(0, 1000),
      unit_price: toCents(li.unitPrice),
      quantity: Math.max(0, Math.round((Number(li.quantity) || 1) * 100) / 100),
    }));
  if (!items.length) items.push({ name: 'Job ' + (clean(appRef) || ''), description: 'Price to be added', unit_price: 0, quantity: 1 });
  return items;
}

function scheduleBody(s) {
  if (!s || !s.start || isNaN(Date.parse(s.start))) return null;
  const start = new Date(s.start);
  let end = s.end && !isNaN(Date.parse(s.end)) ? new Date(s.end) : new Date(start.getTime() + 9 * 3600e3);
  if (end <= start) end = new Date(start.getTime() + 9 * 3600e3);
  return { start_time: start.toISOString(), end_time: end.toISOString(), arrival_window: 0, notify: false, notify_pro: false };
}

async function getOrNull(env, path) {
  try { return await hcp(env, 'GET', path); }
  catch (e) { if (e.status === 404) return null; throw e; }
}

async function findCustomer(env, c) {
  const phone = digits(c.phone).slice(-10);
  const email = clean(c.email).toLowerCase();
  if (phone.length === 10) {
    const hit = await searchCustomers(env, phone, cu =>
      [cu.mobile_number, cu.home_number, cu.work_number].some(n => digits(n).slice(-10) === phone));
    if (hit) return hit;
  }
  if (email) {
    const hit = await searchCustomers(env, email, cu => clean(cu.email).toLowerCase() === email);
    if (hit) return hit;
  }
  return null;
}

async function searchCustomers(env, q, match) {
  const res = await hcp(env, 'GET', '/customers?page=1&page_size=25&q=' + encodeURIComponent(q));
  const list = (res && res.customers) || [];
  return list.find(match) || null;
}

async function createCustomer(env, c, a) {
  const body = customerBody(c);
  body.notifications_enabled = false;
  body.tags = [APP_TAG];
  if (clean(a.street)) body.addresses = [addressBody(a)];
  return hcp(env, 'POST', '/customers', body);
}

function customerBody(c) {
  const parts = clean(c.name).split(/\s+/).filter(Boolean);
  const body = {};
  if (parts.length) body.first_name = parts[0];
  if (parts.length > 1) body.last_name = parts.slice(1).join(' ');
  if (clean(c.email)) body.email = clean(c.email);
  if (digits(c.phone).length >= 10) body.mobile_number = digits(c.phone).slice(-10);
  return body;
}

async function listAddresses(env, customer) {
  if (Array.isArray(customer.addresses)) return customer.addresses;
  const res = await hcp(env, 'GET', '/customers/' + encodeURIComponent(customer.id) + '/addresses');
  return (res && res.addresses) || [];
}

async function findOrAddAddress(env, customer, a) {
  const addrs = await listAddresses(env, customer);
  const key = addrKey(a.street, a.zip);
  const hit = addrs.find(x => addrKey(x.street, x.zip) === key)
    || (!digits(a.zip) && addrs.find(x => addrKey(x.street, '') === key));
  if (hit) return hit.id;
  const created = await hcp(env, 'POST', '/customers/' + encodeURIComponent(customer.id) + '/addresses', addressBody(a));
  if (Array.isArray(customer.addresses)) customer.addresses.push(created);
  return created.id;
}

function addressBody(a) {
  return {
    street: clean(a.street),
    city: clean(a.city),
    state: clean(a.state),
    zip: clean(a.zip),
    country: 'US',
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────
async function hcp(env, method, path, body) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(HCP + path, {
      method,
      headers: {
        Authorization: 'Token ' + env.HCP_API_KEY,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 && attempt < 3) { await sleep(800 * (attempt + 1)); continue; }
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!r.ok) {
      const detail = (data && (data.error || data.message || data.errors && JSON.stringify(data.errors))) || text.slice(0, 200);
      const msg = r.status === 401 ? 'Housecall Pro rejected the API key.' : 'Housecall Pro error ' + r.status + (detail ? ': ' + detail : '');
      const err = httpError(r.status, msg);
      err.fromHcp = true;
      throw err;
    }
    return data;
  }
}

async function passcodeOk(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return given.length > 0 && diff === 0;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-App-Passcode',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, 'Content-Type': 'application/json' } });
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function clean(s) { return String(s == null ? '' : s).trim(); }
function digits(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }
function toCents(v) { const n = Number(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? Math.round(n * 100) : 0; }
function addrKey(street, zip) { return clean(street).toLowerCase().replace(/[^a-z0-9]/g, '') + '|' + digits(zip).slice(0, 5); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
