
// Fake AI server for the preview. Nothing here talks to a real provider.
const realFetch = window.fetch.bind(window);
window.fakeRequests = [];
window.fakeReply = 'The rain has almost stopped. He tilts his head toward the open window. "Listen. You can hear the harbor again."';
window.fetch = async (url, init = {}) => {
  url = String(url);
  if (!init.body) return realFetch(url, init).catch(() => { throw new TypeError('Failed to fetch'); });
  const body = JSON.parse(init.body);
  fakeRequests.push(body);
  if (window.fakeError) { const e = window.fakeError; return new Response(JSON.stringify(e.body), { status: e.status }); }
  if (/^\[Check of your last reply/.test(body.messages.at(-1).content)) {
    const n = body.messages.at(-1).content.split('\n').filter(l => /^\d+\. /.test(l)).filter(l => /You smirk/.test(l)).map(l => parseInt(l));
    await new Promise(r => setTimeout(r, window.checkDelay || 60));
    return new Response(JSON.stringify({ choices: [{ message: { content: n.join(', ') || '0' } }] }));
  }
  if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content: 'They met at the harbor and trust each other.' } }] }));
  const words = window.fakeReply.split(/(?<= )/);
  return new Response(new ReadableStream({
    async start(c) {
      const send = o => c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(o) + '\n\n'));
      for (const w of words) { send({ choices: [{ delta: { content: w } }] }); await new Promise(r => setTimeout(r, 8)); }
      send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      c.close();
    },
  }), { status: 200 });
};
