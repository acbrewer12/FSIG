// Run: node hcp-worker/test/worker.test.mjs
// Exercises the Worker against an in-memory fake Housecall Pro API.
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { db, calls, now } from './fake-hcp.mjs';

const env = { HCP_API_KEY: 'test-key', APP_PASSCODE: 'open sesame', ALLOWED_ORIGINS: 'https://hwfs.dpdns.org' };
async function call(path, body, pass = 'open sesame', origin = 'https://hwfs.dpdns.org') {
  const r = await worker.fetch(new Request('https://w.example' + path, {
    method: body ? 'POST' : 'GET', headers: { 'X-App-Passcode': pass, Origin: origin, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined }), env);
  return { status: r.status, cors: r.headers.get('Access-Control-Allow-Origin'), data: await r.json() };
}

// Auth + CORS
assert.equal((await call('/check', null, 'wrong')).status, 401);
assert.equal((await call('/check', null, '')).status, 401);
const ok = await call('/check');
assert.equal(ok.status, 200); assert.equal(ok.cors, 'https://hwfs.dpdns.org');
assert.equal((await call('/check', null, 'open sesame', 'https://evil.example')).cors, null);
assert.equal((await call('/health')).data.configured, true);

// Lead: customer only, no job
const lead = { customer: { name: 'Pat Example', phone: '(555) 010-2000', email: '' }, address: { street: '1 Test Rd', city: 'Town', state: 'TX', zip: '75001' }, wantJob: false };
let r = await call('/push', lead);
assert.equal(r.status, 200, JSON.stringify(r.data));
assert.equal(r.data.customerCreated, true); assert.equal(r.data.hcpJobId, null);
assert.equal(db.customers.length, 1); assert.equal(db.customers[0].mobile_number, '5550102000');
const cusId = r.data.hcpCustomerId;

// Same phone, different formatting -> matched, not duplicated
r = await call('/push', { ...lead, customer: { name: 'Pat Example', phone: '555-010-2000' } });
assert.equal(r.data.customerCreated, false); assert.equal(r.data.hcpCustomerId, cusId); assert.equal(db.customers.length, 1);

// Scheduled -> job with schedule and line items (cents)
r = await call('/push', { ...lead, hcpCustomerId: cusId, wantJob: true, appRef: 'FS-0001',
  schedule: { start: '2026-12-05T14:00:00.000Z', end: '2026-12-05T23:00:00.000Z' },
  lineItems: [{ name: 'Fence stain', unitPrice: '1234.50', quantity: 1 }], notes: 'gate code 1234' });
assert.equal(r.data.jobCreated, true);
const job = db.jobs[0];
assert.equal(job.line_items[0].unit_price, 123450);
assert.deepEqual(job.tags, ['Crew App']);
assert.equal(job.schedule.scheduled_start, '2026-12-05T14:00:00.000Z');
assert.equal(db.customers[0].addresses.length, 1, 'address reused');
const jobId = r.data.hcpJobId;

// Second Invoice Ready tap -> same job, no duplicate
r = await call('/push', { ...lead, hcpCustomerId: cusId, hcpJobId: jobId, wantJob: true });
assert.equal(r.data.jobCreated, false); assert.equal(r.data.hcpJobId, jobId); assert.equal(db.jobs.length, 1);

// Reschedule from the app
r = await call('/push', { ...lead, hcpCustomerId: cusId, hcpJobId: jobId, wantJob: true, pushSchedule: true,
  schedule: { start: '2026-12-08T14:00:00.000Z' } });
assert.equal(db.jobs[0].schedule.scheduled_start, '2026-12-08T14:00:00.000Z');
assert.equal(r.data.hcpUpdatedAt, db.jobs[0].updated_at);

// Contact change from the app
await call('/push', { ...lead, customer: { name: 'Pat Q Example', phone: '5550102000', email: 'pat@example.com' }, hcpCustomerId: cusId, updateCustomer: true });
assert.equal(db.customers[0].email, 'pat@example.com'); assert.equal(db.customers[0].last_name, 'Q Example');

// New address for the same customer
await call('/push', { ...lead, hcpCustomerId: cusId, address: { street: '9 Other Ln', city: 'Town', state: 'TX', zip: '75002' } });
assert.equal(db.customers[0].addresses.length, 2);

// Job without any address -> clear error
const r2 = await call('/push', { customer: { name: 'No Addr', email: 'na@example.com' }, address: {}, wantJob: true });
assert.equal(r2.status, 400);
assert.match(r2.data.error, /street address/);

// Pull: everything, then only newer
r = await call('/pull?since=');
assert.equal(r.data.jobs.length, 1);
const nj = r.data.jobs[0];
assert.equal(nj.stage, 'scheduled'); assert.equal(nj.total, 1234.5); assert.equal(nj.fromApp, true);
assert.equal(nj.customer.phone, '5550102000');
r = await call('/pull?since=' + encodeURIComponent(r.data.now));
assert.equal(r.data.jobs.length, 0);

// Delete from the app -> unscheduled + note (API can't cancel)
r = await call('/delete', { hcpJobId: jobId, label: 'Pat Example' });
assert.equal(r.status, 200, JSON.stringify(r.data));
assert.equal(r.data.unscheduled, true);
assert.equal(db.jobs[0].work_status, 'needs scheduling');
assert.match(db.jobs[0].notes[0].content, /Deleted in the crew app.*Pat Example.*cancel/);
r = await call('/delete', { hcpJobId: jobId });           // second time: already unscheduled, still ok
assert.equal(r.status, 200); assert.equal(r.data.unscheduled, false);
assert.equal((await call('/delete', {})).status, 400);

// Deleted job in HCP -> reported, not re-created
db.jobs[0].deleted_at = now();
r = await call('/push', { ...lead, hcpCustomerId: cusId, hcpJobId: jobId, wantJob: true });
assert.equal(r.data.jobDeleted, true); assert.equal(db.jobs.length, 1);
assert.equal((await call('/delete', { hcpJobId: jobId })).data.alreadyGone, true);
db.jobs[0].deleted_at = null; db.jobs[0].canceled_at = now(); db.jobs[0].work_status = 'user canceled';
r = await call('/pull?since=');
assert.equal(r.data.jobs[0].deleted, true); assert.equal(r.data.jobs[0].stage, 'cancelled');

// Bad key -> readable error
const r3 = await worker.fetch(new Request('https://w.example/check', { headers: { 'X-App-Passcode': 'open sesame' } }), { ...env, HCP_API_KEY: 'nope' });
assert.match((await r3.json()).error, /rejected the API key/);

console.log('All worker tests passed (' + calls.length + ' fake HCP calls).');
