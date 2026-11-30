// In-memory fake of the Housecall Pro API, installed as globalThis.fetch.
import assert from 'node:assert/strict';

export const db = { customers: [], jobs: [], n: 0 };
export const id = p => p + '_' + (++db.n);
let lastT = 0;
export const now = () => new Date(lastT = Math.max(Date.now(), lastT + 1)).toISOString();
export const calls = [];

export const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push(method + ' ' + u.pathname);
  if (init.headers.Authorization !== 'Token test-key') return res(401, { error: 'bad key' });
  let m;
  if (method === 'GET' && u.pathname === '/customers') {
    const q = (u.searchParams.get('q') || '').toLowerCase();
    return res(200, { customers: db.customers.filter(c => !q || JSON.stringify(c).toLowerCase().includes(q)) });
  }
  if (method === 'POST' && u.pathname === '/customers') {
    const c = { id: id('cus'), ...body, addresses: (body.addresses || []).map(a => ({ id: id('adr'), ...a })), updated_at: now() };
    db.customers.push(c); return res(201, c);
  }
  if ((m = u.pathname.match(/^\/customers\/([^/]+)$/))) {
    const c = db.customers.find(x => x.id === m[1]); if (!c) return res(404, {});
    if (method === 'PUT') { Object.assign(c, body, { updated_at: now() }); }
    return res(200, c);
  }
  if ((m = u.pathname.match(/^\/customers\/([^/]+)\/addresses$/))) {
    const c = db.customers.find(x => x.id === m[1]);
    if (method === 'GET') return res(200, { addresses: c.addresses });
    const a = { id: id('adr'), ...body }; c.addresses.push(a); return res(201, a);
  }
  if (method === 'POST' && u.pathname === '/jobs') {
    const c = db.customers.find(x => x.id === body.customer_id);
    const a = c.addresses.find(x => x.id === body.address_id);
    assert.ok(a, 'job address belongs to customer');
    const j = { id: id('job'), invoice_number: 1000 + db.n, customer: c, address: a, line_items: body.line_items, tags: body.tags,
      work_status: body.schedule ? 'scheduled' : 'unscheduled', schedule: body.schedule || {},
      total_amount: body.line_items.reduce((s, li) => s + li.unit_price * li.quantity, 0), updated_at: now() };
    db.jobs.push(j); return res(201, j);
  }
  if (method === 'GET' && u.pathname === '/jobs') {
    const list = [...db.jobs].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return res(200, { jobs: list });
  }
  if ((m = u.pathname.match(/^\/jobs\/([^/]+)$/))) {
    const j = db.jobs.find(x => x.id === m[1]); return j ? res(200, j) : res(404, {});
  }
  if ((m = u.pathname.match(/^\/jobs\/([^/]+)\/schedule$/)) && method === 'DELETE') {
    const j = db.jobs.find(x => x.id === m[1]);
    if (!j.schedule || !j.schedule.scheduled_start) return res(422, { error: 'not scheduled' });
    j.schedule = {}; j.work_status = 'needs scheduling'; j.updated_at = now(); return res(204, {});
  }
  if ((m = u.pathname.match(/^\/jobs\/([^/]+)\/notes$/)) && method === 'POST') {
    const j = db.jobs.find(x => x.id === m[1]);
    (j.notes = j.notes || []).push({ id: id('note'), content: body.content }); j.updated_at = now(); return res(201, {});
  }
  if ((m = u.pathname.match(/^\/jobs\/([^/]+)\/schedule$/)) && method === 'PUT') {
    const j = db.jobs.find(x => x.id === m[1]);
    j.schedule = { scheduled_start: body.start_time, scheduled_end: body.end_time }; j.work_status = 'scheduled'; j.updated_at = now();
    return res(200, j.schedule);
  }
  return res(404, { error: 'no route ' + method + ' ' + u.pathname });
};
export function res(status, obj) { return new Response(status === 204 ? null : JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } }); }

