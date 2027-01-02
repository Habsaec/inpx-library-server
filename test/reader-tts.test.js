import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  alignSpokenText,
  cleanTtsText,
  clampTtsRate,
  createMotionDetector,
  formatSleepLeft,
  normalizeTtsSettings,
  parseTtsSsmlSegments,
  prettyVoiceName,
  sleepFadeVolume,
  TTS_MOTION_LEVELS,
  TTS_SETTING_DEFAULTS,
  wordLengthAt,
} from '../public/reader-shared/reader-tts.js';

const NS = 'xmlns="http://www.w3.org/2001/10/synthesis"';

describe('parseTtsSsmlSegments', () => {
  it('pairs each mark with the sentence that follows it', () => {
    const ssml = `<speak ${NS} xml:lang="ru"><mark name="0"/>Первая фраза. <mark name="1"/>Вторая  фраза.</speak>`;
    assert.deepEqual(parseTtsSsmlSegments(ssml), [
      { mark: '0', text: 'Первая фраза.' },
      { mark: '1', text: 'Вторая фраза.' },
    ]);
  });

  it('keeps unmarked lead text, decodes entities and treats break as a space', () => {
    const ssml = `<speak ${NS}>Вступ<break/>ление <mark name="3"/>Tom &amp; Jerry &#x2014; &lt;ok&gt;<emphasis>!</emphasis></speak>`;
    assert.deepEqual(parseTtsSsmlSegments(ssml), [
      { mark: null, text: 'Вступ ление' },
      { mark: '3', text: 'Tom & Jerry — <ok>!' },
    ]);
  });

  it('handles prefixed elements and empty input', () => {
    assert.deepEqual(parseTtsSsmlSegments('<ns:speak><ns:mark name="7"/>Hi</ns:speak>'), [{ mark: '7', text: 'Hi' }]);
    assert.deepEqual(parseTtsSsmlSegments(''), []);
    assert.deepEqual(parseTtsSsmlSegments(null), []);
  });
});

describe('cleanTtsText', () => {
  it('drops footnote markers and soft hyphens', () => {
    assert.equal(cleanTtsText('Сло­во[12] и {3} ещё*. Конец'), 'Слово и ещё. Конец');
  });
  it('keeps markers when asked', () => {
    assert.equal(cleanTtsText('Слово[12]', { skipNoteRefs: false }), 'Слово[12]');
  });
});

describe('alignSpokenText', () => {
  it('maps spoken chars onto the source and skips extra source chars', () => {
    const spoken = 'Слово и ещё';
    const source = 'Сло­во[12] и ещё';
    const map = alignSpokenText(spoken, source);
    assert.equal(map[0], 0);
    assert.equal(map[3], 4);
    assert.equal(map[5], -1);
    assert.equal(source[map[6]], 'и');
    assert.equal(source[map[10]], 'ё');
  });
});

describe('helpers', () => {
  it('wordLengthAt', () => {
    assert.equal(wordLengthAt('Как-то раз, однажды', 0), 6);
    assert.equal(wordLengthAt('Как-то раз, однажды', 7), 3);
    assert.equal(wordLengthAt('...', 0), 1);
  });

  it('formatSleepLeft', () => {
    assert.equal(formatSleepLeft(65_000), '1:05');
    assert.equal(formatSleepLeft(3_600_000 + 61_000), '1:01:01');
    assert.equal(formatSleepLeft(-5), '0:00');
  });

  it('prettyVoiceName', () => {
    assert.equal(prettyVoiceName({ name: 'ru-ru-x-ruf-local' }), 'ru-RU · ruf');
    assert.equal(prettyVoiceName({ name: 'en-us-x-sfg#male_1-network' }, { network: 'сеть' }), 'en-US · sfg male 1 (сеть)');
    assert.equal(prettyVoiceName({ name: 'ru-RU-language' }, { isDefault: 'по умолчанию' }), 'ru-RU (по умолчанию)');
    assert.equal(prettyVoiceName({ name: 'Google русский', localService: false }, { network: 'сеть' }), 'Google русский (сеть)');
  });

  it('normalizeTtsSettings fills defaults and clamps', () => {
    const s = normalizeTtsSettings({ ttsRate: 9, ttsPitch: 'x', ttsHighlight: 'bogus', ttsParaPause: 5, ttsFollow: false });
    assert.equal(s.ttsRate, 3);
    assert.equal(s.ttsPitch, 1);
    assert.equal(s.ttsHighlight, TTS_SETTING_DEFAULTS.ttsHighlight);
    assert.equal(s.ttsParaPause, 0);
    assert.equal(s.ttsFollow, false);
    assert.equal(s.ttsHlColor, 'yellow');
    assert.equal(clampTtsRate('1.234'), 1.23);
  });
});

describe('sleep timer helpers', () => {
  it('sleepFadeVolume fades only in the last minute', () => {
    assert.equal(sleepFadeVolume(5 * 60_000), 1);
    assert.equal(sleepFadeVolume(60_000), 1);
    assert.equal(sleepFadeVolume(30_000), 0.63);
    assert.equal(sleepFadeVolume(0), 0.25);
    assert.equal(sleepFadeVolume(-1000), 0.25);
  });

  it('createMotionDetector: quiet on a table; high fires on one tilt', () => {
    const moved = createMotionDetector(TTS_MOTION_LEVELS.high);
    const g = 9.81;
    let t = 0;
    assert.equal(moved(0, 0, g, t), false);
    for (let i = 0; i < 50; i++) assert.equal(moved(0.01 * (i % 3), -0.01, g + 0.02 * (i % 2), (t += 200)), false);
    const tilt = (deg) => [0, g * Math.sin((deg * Math.PI) / 180), g * Math.cos((deg * Math.PI) / 180)];
    assert.equal(moved(...tilt(4), (t += 200)), true);
  });

  it('createMotionDetector: medium ignores short jolts (bed), fires on a sustained wobble (hand)', () => {
    const g = 9.81;
    const tilt = (deg) => [0, g * Math.sin((deg * Math.PI) / 180), g * Math.cos((deg * Math.PI) / 180)];
    // Someone turns over next to the phone: a 0.4 s jolt, then still again — 5 Hz like Android.
    let moved = createMotionDetector(TTS_MOTION_LEVELS.medium);
    let t = 0;
    const bed = [0, 0, 0, 0, 12, -12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    assert.equal(bed.some((deg) => moved(...tilt(deg), (t += 200))), false);
    // In a hand: the phone keeps tilting back and forth by ~10° for a few seconds.
    moved = createMotionDetector(TTS_MOTION_LEVELS.medium);
    t = 0;
    moved(...tilt(0), t);
    const hand = Array.from({ length: 20 }, (_, i) => (i % 2 ? 10 : -10));
    assert.equal(hand.some((deg) => moved(...tilt(deg), (t += 200))), true);
    // Low wants a longer and stronger movement than medium.
    moved = createMotionDetector(TTS_MOTION_LEVELS.low);
    t = 0;
    moved(...tilt(0), t);
    assert.equal(hand.slice(0, 5).some((deg) => moved(...tilt(deg), (t += 200))), false);
  });
});

it('starts at visible text even with repeated words and collapsed whitespace', async () => {
  const { visibleSpeech } = await import('../public/reader-shared/reader-tts.js');
  assert.equal(visibleSpeech('раз два раз три', 'раз  два\nраз три', 9), 'раз три');
  assert.equal(visibleSpeech('раз два', 'раз два', 0), 'раз два');
  assert.equal(visibleSpeech('раз', 'раз  ', 3), '');
});

describe('Foliate TTS on legacy WebView', () => {
  it('keeps UTF-16 ranges across inline nodes without Intl.Segmenter', async () => {
    const { getSegmenter } = await import('../public/foliate/tts.js');
    const original = Intl.Segmenter;
    try {
      Intl.Segmenter = undefined;
      const ranges = (mode, nodes) => Array.from(getSegmenter('ru', mode)(nodes, (...args) => args), entry => entry[1]);
      assert.deepEqual(ranges('sentence', ['Перв', 'ая! ', 'Ещё? Конец']), [[0, 0, 1, 4], [2, 0, 2, 5], [2, 5, 2, 10]]);
      assert.deepEqual(ranges('word', ['😀 Тес', 'т, два']), [[0, 3, 1, 1], [1, 3, 1, 6]]);
      assert.deepEqual(ranges('sentence', ['']), []);
    } finally {
      Intl.Segmenter = original;
    }
  });
});
