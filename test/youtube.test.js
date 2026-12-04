'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInput, classifyError } = require('../server/youtube');
const tools = require('../server/tools');

test('playlist links in their common shapes', () => {
  const list = 'PLgDd2xTZI2FmrilKzSNJlWBpOKmJUfZCk';
  const want = { kind: 'playlist', url: `https://www.youtube.com/playlist?list=${list}` };
  assert.deepEqual(parseInput(`https://www.youtube.com/playlist?list=${list}`), want);
  assert.deepEqual(parseInput(`  https://youtube.com/playlist?list=${list}&si=abc  `), want);
  assert.deepEqual(parseInput(`https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${list}&index=3`), want);
  assert.deepEqual(parseInput(`https://music.youtube.com/playlist?list=${list}`), want);
  assert.deepEqual(parseInput(`https://m.youtube.com/playlist?list=${list}`), want);
  assert.deepEqual(parseInput(`www.youtube.com/playlist?list=${list}`), want);
  assert.deepEqual(parseInput(list), want);
});

test('auto-generated mixes keep their seed video', () => {
  const p = parseInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ');
  assert.equal(p.kind, 'playlist');
  assert.equal(p.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ');
});

test('single videos', () => {
  const want = { kind: 'video', videoId: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' };
  assert.deepEqual(parseInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), want);
  assert.deepEqual(parseInput('https://youtu.be/dQw4w9WgXcQ?t=10'), want);
  assert.deepEqual(parseInput('https://www.youtube.com/shorts/dQw4w9WgXcQ'), want);
  assert.deepEqual(parseInput('dQw4w9WgXcQ'), want);
});

test('anything that is not YouTube is refused', () => {
  for (const bad of ['', 'hello world', 'https://evil.example.com/playlist?list=PL123', 'file:///etc/passwd', 'https://youtube.com.evil.io/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/']) {
    assert.throws(() => parseInput(bad), (err) => err.code === 'BAD_URL', `should reject: ${bad}`);
  }
  // Injection attempts never reach the command line as options.
  assert.throws(() => parseInput('--exec=rm -rf /'), (err) => err.code === 'BAD_URL');
  const p = parseInput('https://www.youtube.com/playlist?list=PLabc12345678&x=--exec');
  assert.equal(p.url, 'https://www.youtube.com/playlist?list=PLabc12345678');
});

test('yt-dlp failures map to actionable messages', () => {
  const cases = [
    ['ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies', 'BOT_CHECK'],
    ["ERROR: [youtube] abc: Sign in to confirm you're not a bot.", 'BOT_CHECK'],
    ['ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.', 'AGE_RESTRICTED'],
    ["ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video", 'PRIVATE'],
    ['ERROR: [youtube] abc: Video unavailable. This video is not available', 'UNAVAILABLE'],
    ['ERROR: [youtube] abc: The uploader has not made this video available in your country', 'GEO_BLOCKED'],
    ['ERROR: [youtube] abc: Join this channel to get access to members-only content', 'MEMBERS_ONLY'],
    ['ERROR: [youtube:tab] PLx: The playlist does not exist.', 'NO_PLAYLIST'],
    ['ERROR: unable to download video data: HTTP Error 403: Forbidden', 'FORBIDDEN'],
    ['ERROR: [youtube] abc: Requested format is not available. Use --list-formats', 'NO_FORMAT'],
    ['WARNING: [youtube] abc: nsig extraction failed: Some formats may be missing\nERROR: [youtube] abc: Signature extraction failed', 'JS_RUNTIME'],
    ['ERROR: [youtube] abc: HTTP Error 429: Too Many Requests', 'RATE_LIMITED'],
    ['ERROR: Unable to download webpage: <urlopen error [Errno -3] Temporary failure in name resolution>', 'NETWORK'],
    ['ERROR: something nobody has seen before', 'YTDLP_FAILED'],
  ];
  for (const [stderr, code] of cases) {
    const err = classifyError(stderr);
    assert.equal(err.code, code, stderr.slice(0, 60));
    assert.ok(err.message.length > 10);
    assert.ok(err.detail && !err.detail.startsWith('ERROR:'));
  }
  assert.match(classifyError(cases[0][0]).message, /cookies|proxy|own computer/);
});

test('yt-dlp is always given a JavaScript runtime', () => {
  const args = tools.ytDlpBaseArgs();
  const i = args.indexOf('--js-runtimes');
  assert.ok(i >= 0, '--js-runtimes is passed');
  assert.equal(args[i + 1], `node:${process.execPath}`);
  assert.ok(args.includes('--ignore-config'));
});

test('extra arguments from the environment are split like a shell would', () => {
  assert.deepEqual(tools._splitArgs('--extractor-args "youtube:player_client=web,tv" --sleep-interval 2'),
    ['--extractor-args', 'youtube:player_client=web,tv', '--sleep-interval', '2']);
  assert.deepEqual(tools._splitArgs("--add-header 'X-Test: a b'"), ['--add-header', 'X-Test: a b']);
});
