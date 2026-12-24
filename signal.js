// Signalling client: join, receive over Server-Sent Events, send over POST (sends are chained so they keep their order).
export async function join(role, report = () => {}) {
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { id } = await (await post('/api/join', { role })).json();
  const handlers = new Set();
  let inbox = Promise.resolve();
  const es = new EventSource('/api/events?id=' + id);
  es.onerror = () => report('event stream to the bench server dropped');
  es.onmessage = e => {
    const m = JSON.parse(e.data);
    // handlers run one message at a time (offer before its candidates)
    inbox = inbox.then(async () => { for (const h of handlers) await h(m); }).catch(err => { console.error('signal handler', err); report(`signal handler: ${err && err.message || err}`); });
  };
  let outbox = Promise.resolve();
  return {
    id,
    on: h => handlers.add(h),
    send: (to, data) => (outbox = outbox.then(() => post('/api/send', { from: id, to, data })).catch(() => {})),
  };
}
