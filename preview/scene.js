
(async () => {
  const q = new URLSearchParams(location.search);
  const scene = q.get('scene') || 'short';
  const say = t => parent.postMessage({ scene, t }, '*');
  window.addEventListener('error', e => say('ERROR ' + e.message));
  window.addEventListener('unhandledrejection', e => say('REJECT ' + (e.reason && e.reason.message)));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  while (!db) await sleep(20);
  await sleep(500);
  const short = [
    ['assistant', '*He looks up from the map.* You made it.'], ['user', 'Barely. The bridge was out.'],
    ['assistant', 'Sit. You look frozen.'], ['user', '*drops into the chair* Is there tea?'],
    ['assistant', '*He slides a cup over.* Already poured.'], ['user', 'You knew I was coming?'],
    ['assistant', 'I hoped.'], ['user', 'That is a different thing.'], ['assistant', '*A small smile.* It is.'],
  ];
  const long = [
    ['assistant', '*The lamp on the desk has burned down to a thin blue line, and the room smells like cedar and cold rain. Kael does not turn around when the door opens. He knows the sound of your boots by now, the small drag of the left heel, the pause before you step over the loose board.*\n\n"You took the long way," he says. "I counted. Eleven minutes from the gate, and it should have been six."\n\n*He finally looks over his shoulder. The scar along his jaw pulls when he tries not to smile, and he fails at it anyway.* "Tell me you were not followed. Then tell me what you found, and do not leave out the part you think I will be angry about."'],
    ['user', '*I shake the rain out of my hair and set the wet satchel on the table, right on top of the reports he spent all evening sorting.* Nobody followed me. I doubled back twice, went through the fish market, and waited behind the bell tower until the watch changed.\n\nThe part you will be angry about is that I went inside.'],
    ['assistant', '*Silence. The kind that has weight. He sets the pen down very carefully, lines it up with the edge of the desk, and only then lets out the breath he was holding.*\n\n"Inside," he repeats. "The building with one door, two guards, and a dog the size of a horse."\n\n*He crosses the room in four steps and turns your hands over, checking your palms and your wrists, looking for blood that is not there. His thumbs are warm. He does not let go right away.*\n\n"I am not angry," he says at last, quieter. "I am trying to work out how I would have gotten you back."'],
  ];
  const mk = list => list.map(([role, content], i) => ({ role, content, timestamp: 1766650000000 + i * 60000 }));
  const words = 'amber river lantern winter copper hollow silver garden whisper shoulder window morning kettle velvet corner thunder'.split(' ');
  let n = 1; const rnd = m => (n = (n * 1103515245 + 12345) % 2147483648) % m;
  const huge = Array.from({ length: 3201 }, (_, i) => [i % 2 ? 'user' : 'assistant', Array.from({ length: i % 2 ? 2 : 6 }, () => 'He ' + Array.from({ length: 9 }, () => words[rnd(16)]).join(' ') + '.').join(' ')]);
  const char = { id: 'preview-' + scene, name: 'Kael', personality: 'A quiet guard.', openingMessage: 'Hi.', createdAt: 1 };
  await dbPut('characters', char);
  await dbPut('chats', { id: char.id, messages: mk(scene.startsWith('long') ? long : scene === 'huge' ? huge : short) });
  await loadCharacters();
  Object.assign(settings, { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'fake', persona: { name: 'Aly', description: '' }, temperature: 0.6 });
  if (scene === 'off') settings.starrySky = false;
  if (scene === 'picture') {
    const c = document.createElement('canvas'); c.width = 200; c.height = 400; const x = c.getContext('2d');
    x.fillStyle = '#274'; x.fillRect(0, 0, 200, 400); x.fillStyle = '#e95'; x.fillRect(40, 60, 120, 120);
    settings.chatBg = { data: c.toDataURL('image/png'), blur: 4 };
  }
  applyChatBg();
  const t0 = performance.now();
  await openChat(char.id);
  document.activeElement.blur();
  await sleep(400);
  say('opened in ' + Math.round(performance.now() - t0 - 400) + ' ms, sky=' + document.getElementById('chat-screen').classList.contains('has-sky') + ', live=' + document.getElementById('chat-sky').classList.contains('sky-live') + ', width=' + innerWidth);
  if (scene === 'longtop') document.getElementById('messages-container').scrollTop = 0;
  if (scene === 'send' || scene === 'huge') {
    for (const text of ['Is the harbor open yet?', 'Then we go tonight.']) {
      document.getElementById('message-input').value = text;
      const t = performance.now();
      await sendMessage();
      while (memoryJobs.size) await sleep(20);
      const last = fakeRequests.filter(r => r.stream).at(-1);
      say(`sent; saved=${currentChat.messages.length}, in prompt=${last.messages.length}, first=${last.messages[1].content.slice(0, 24)}, took ${Math.round(performance.now() - t)} ms`);
    }
  }
  if (scene === 'undo') {
    window.fakeReply = '*He leans against the counter and studies you.* *You smirk and tilt your head.* "You always do that when you are hiding something."';
    document.getElementById('message-input').value = 'Nothing happened. Really.';
    await sendMessage();
    say('saved: ' + currentChat.messages.at(-1).content);
  }
  if (scene === 'checking') { window.checkDelay = 14000; document.getElementById('message-input').value = 'Nothing happened. Really.'; void sendMessage(); }
  if (scene === 'switch') { openSettings(); await sleep(300); document.getElementById('dont-play-as-me').closest('.form-group').scrollIntoView({ block: 'center' }); }
  if (scene === 'error') {
    window.fakeError = { status: 429, body: { error: { code: '1305', message: 'overloaded' } } };
    settings.provider = 'zai'; settings.model = 'glm-5.3';
    document.getElementById('message-input').value = 'Hello?';
    void sendMessage();
  }
  if (scene === 'shoot') { setInterval(() => shootStar(), 1500); }
  if (scene === 'settings') { openSettings(); await sleep(300); document.getElementById('settings-appearance').scrollIntoView({ block: 'start' }); }
  if (scene === 'gpu' || scene === 'gpustop') {
    myGpuControl = async action => {
      if (action === 'stop') { const e = friendlyFailure('Network error. Try again.'); e.noAnswer = true; throw e; }
      return { state: 'ready', gpu: 'RTX 3090', dph: 0.31, since: Date.now() / 1000 - 4330 };
    };
    settings.provider = 'mygpu'; settings.model = 'rented-gpu/cydonia-24b-v4.3'; settings.apiKey = '';
    openSettings(); await sleep(500);
    if (scene === 'gpustop') await stopMyGpu();
    document.getElementById('mygpu-control').scrollIntoView({ block: 'center' });
    say(document.getElementById('mygpu-status').textContent);
  }
})();
