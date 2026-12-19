const h = require('../src/native/hongguo.js');
(async () => {
  const list = await h.fetchEpisodeList('7664958856774044697');
  console.log('TITLE:', list.series_title, '| TOTAL:', list.total, '| SOURCE:', list.source || 'api');
  const ep = list.episodes[0];
  console.log('EP1 vid:', ep.vid, 'index:', ep.vid_index);
  const play = await h.fetchPlayUrlSingle(ep.vid, list.series_id);
  console.log('PLAY url:', play.url ? play.url.slice(0, 90) + '...' : null);
  console.log('PLAY spadeA:', play.spadeA ? 'yes' : 'no', '| codec:', play.codec, '| source:', play.source);
  if (play.spadeA) {
    const key = h.deriveKey(play.spadeA);
    console.log('KEY derived:', key ? key.toString('hex') : 'FAILED');
  }
})().catch(e => { console.error('ERR:', e.message); process.exit(1); });
