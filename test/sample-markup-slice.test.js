import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countMarkupChars,
  sliceMarkup,
  collectMarkupRefs,
  collectCssRefs
} from '../src/services/sample-markup-slice.js';

test('countMarkupChars counts visible code points, collapses whitespace around blocks, and honors maxCount', () => {
  assert.equal(countMarkupChars(''), 0);
  assert.equal(countMarkupChars(null), 0);
  assert.equal(countMarkupChars('   \n\t  '), 0);

  const fb2 = `
    <section>
      <title><p>  Глава   1  </p></title>
      <!-- hidden comment with lots of text -->
      <?pagebreak number="1"?>
      <p>Привет   <emphasis>мир</emphasis>!</p>
      <p>  Вторая   строка.  </p>
    </section>
  `;
  // "Глава 1" (7) + "Привет мир!" (11) + "Вторая строка." (14) = 32
  assert.equal(countMarkupChars(fb2), 32);
  assert.equal(countMarkupChars(fb2, { maxCount: 10 }), 10);
  assert.equal(countMarkupChars(fb2, { maxCount: 0 }), 0);

  // Ignores script, style, svg, binary text content
  const withOpaque = `
    <style>body { font-family: serif; } /* css text */</style>
    <script>const secret = "should not count"; if (a < b) alert(1);</script>
    <svg xmlns="http://www.w3.org/2000/svg"><title>Hidden SVG</title><svg><text>Nested SVG</text></svg></svg>
    <binary id="cover.jpg" content-type="image/jpeg">AAAAABBBBBCCCCC</binary>
    <p>Visible</p>
  `;
  assert.equal(countMarkupChars(withOpaque), 7);
});

test('countMarkupChars and sliceMarkup decode XML/HTML entities and never split entities or surrogate pairs', () => {
  const entitiesMarkup = '<p>&laquo;A&nbsp;&mdash;&nbsp;B&raquo; &ndash; &hellip; &ldquo;x&rdquo; &lsquo;y&rsquo; &copy;&sect;&bull;&deg;&times;&minus; &amp;&lt;&gt;&quot;&apos; &#8212;&#x2014; hel&shy;lo</p>';
  // «A — B» – … “x” ‘y’ ©§•°×− &<>"' —— hello
  const expectedDecoded = '\u00ABA \u2014 B\u00BB \u2013 \u2026 \u201Cx\u201D \u2018y\u2019 \u00A9\u00A7\u2022\u00B0\u00D7\u2212 &<>"\' \u2014\u2014 hello';
  assert.equal(countMarkupChars(entitiesMarkup), [...expectedDecoded].length);

  // Never splits mid-entity: cut right around &mdash; and &laquo;
  const quoted = '<p>&laquo;Hello&mdash;world&raquo;</p>';
  assert.equal(countMarkupChars(quoted), 13);
  const cut1 = sliceMarkup(quoted, 1);
  assert.deepEqual(cut1, { markup: '<p>&laquo;</p>', chars: 1, truncated: true });
  const cut7 = sliceMarkup(quoted, 7);
  assert.deepEqual(cut7, { markup: '<p>&laquo;Hello&mdash;</p>', chars: 7, truncated: true });

  // Soft hyphen &shy; contributes 0 visible chars and is not left dangling at truncation edge
  assert.equal(countMarkupChars('<p>hel&shy;lo</p>'), 5);
  assert.deepEqual(sliceMarkup('<p>hel&shy;lo</p>', 3), { markup: '<p>hel</p>', chars: 3, truncated: true });
  assert.deepEqual(sliceMarkup('<p>hel&shy;lo</p>', 5), { markup: '<p>hel&shy;lo</p>', chars: 5, truncated: false });

  // UTF-16 surrogate pairs (emoji / astral planes) count as 1 code point and never split
  const emoji = '<p>😀🚀𝕳end</p>';
  assert.equal(countMarkupChars(emoji), 6);
  const cutEmoji = sliceMarkup(emoji, 2);
  assert.deepEqual(cutEmoji, { markup: '<p>😀🚀</p>', chars: 2, truncated: true });
  assert.equal([...cutEmoji.markup.replace(/<[^>]+>/g, '')].length, 2);
  // Ensure no lone surrogates in sliced output
  for (let i = 0; i < cutEmoji.markup.length; i++) {
    const c = cutEmoji.markup.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      const next = cutEmoji.markup.charCodeAt(i + 1);
      assert.ok(next >= 0xDC00 && next <= 0xDFFF, 'high surrogate must be paired');
      i++;
    } else {
      assert.ok(c < 0xDC00 || c > 0xDFFF, 'unexpected lone low surrogate');
    }
  }
});

test('sliceMarkup preserves FB2 sections, epigraphs, poems, emphasis, footnotes, images and closes tags in reverse order', () => {
  const fb2 = `<section id="ch1">` +
    `<title><p>Chapter One</p></title>` +
    `<epigraph><p>Brief quote</p><text-author>Author</text-author></epigraph>` +
    `<image l:href="#fig1.jpg"/>` +
    `<poem><stanza><v>First verse line</v><v>Second <emphasis>italic</emphasis> line</v></stanza></poem>` +
    `<p>Body text with <a l:href="#n1" type="note">[1]</a> and <strong>bold secret tail</strong>.</p>` +
    `</section>`;

  // Cut right inside <emphasis>italic</emphasis>
  // "Chapter One"(11) + "Brief quote"(11) + "Author"(6) + "First verse line"(16) + "Second "(7) + "ita"(3) = 54
  const res = sliceMarkup(fb2, 54);
  assert.equal(res.truncated, true);
  assert.equal(res.chars, 54);
  assert.equal(
    res.markup,
    `<section id="ch1">` +
      `<title><p>Chapter One</p></title>` +
      `<epigraph><p>Brief quote</p><text-author>Author</text-author></epigraph>` +
      `<image l:href="#fig1.jpg"/>` +
      `<poem><stanza><v>First verse line</v><v>Second <emphasis>ita</emphasis></v></stanza></poem></section>`
  );
  assert.ok(!res.markup.includes('secret'));
  assert.equal(countMarkupChars(res.markup), res.chars);

  // Namespaced open tags close with exact original prefix
  const ns = '<fb:section><fb:p><fb:emphasis>HelloWorld</fb:emphasis></fb:p></fb:section>';
  const nsRes = sliceMarkup(ns, 5);
  assert.deepEqual(nsRes, {
    markup: '<fb:section><fb:p><fb:emphasis>Hello</fb:emphasis></fb:p></fb:section>',
    chars: 5,
    truncated: true
  });
});

test('sliceMarkup handles EPUB XHTML void tags when htmlVoidTags is true', () => {
  const xhtml = '<div class="ch"><h1>Title</h1><p>Line 1<br>Line 2<img src="img/a.jpg" alt="Fig"><hr>Line 3 extra tail</p></div>';
  const res = sliceMarkup(xhtml, 18, { htmlVoidTags: true });
  assert.equal(res.truncated, true);
  // "Title"(5) + "Line 1"(6) + "Line 2"(6) + "L"(1) = 18
  assert.equal(res.chars, 18);
  assert.equal(res.markup, '<div class="ch"><h1>Title</h1><p>Line 1<br>Line 2<img src="img/a.jpg" alt="Fig"><hr>L</p></div>');
  assert.ok(!res.markup.includes('</br>'));
  assert.ok(!res.markup.includes('</img>'));
  assert.ok(!res.markup.includes('</hr>'));
  assert.equal(countMarkupChars(res.markup), res.chars);

  // With selfCloseVoidTags: true (EPUB XHTML), both bare void tags and paired <br></br> / <img></img> become valid self-closing XML
  const pairedXhtml = '<p>Line 1<br></br>Line 2<img src="a.jpg" alt="Fig"></img><hr>End</p>';
  const fullSelfClosed = sliceMarkup(pairedXhtml, 100, { htmlVoidTags: true, selfCloseVoidTags: true });
  assert.deepEqual(fullSelfClosed, {
    markup: '<p>Line 1<br/>Line 2<img src="a.jpg" alt="Fig"/><hr/>End</p>',
    chars: 15,
    truncated: false
  });
  const cutSelfClosed = sliceMarkup(pairedXhtml, 12, { htmlVoidTags: true, selfCloseVoidTags: true });
  assert.deepEqual(cutSelfClosed, {
    markup: '<p>Line 1<br/>Line 2</p>',
    chars: 12,
    truncated: true
  });
  // Void tag buffered at exact limit (no trailing visible chars) is also self-closed when flushed
  const trailingVoid = sliceMarkup('<p>Hello<img src="end.jpg"></img></p>', 5, { htmlVoidTags: true, selfCloseVoidTags: true });
  assert.deepEqual(trailingVoid, {
    markup: '<p>Hello<img src="end.jpg"/></p>',
    chars: 5,
    truncated: false
  });
});

test('sliceMarkup strips <script> and comments while preserving <style> and <svg> verbatim without counting', () => {
  const html = `<!-- leading comment -->` +
    `<style>.lead { font-style: italic; } div > p { margin: 0; }</style>` +
    `<script src="evil.js"/>` +
    `<script type="text/javascript">if (a < b && c > d) { hack(); }</script>` +
    `<div class="cover"><svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="cover.jpg"/></svg></div>` +
    `<p>Visible<!-- inline --> text here</p>`;

  const res = sliceMarkup(html, 7, { htmlVoidTags: true });
  assert.equal(res.truncated, true);
  assert.equal(res.chars, 7);
  assert.equal(
    res.markup,
    `<style>.lead { font-style: italic; } div > p { margin: 0; }</style>` +
    `<div class="cover"><svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="cover.jpg"/></svg></div>` +
    `<p>Visible</p>`
  );
  assert.ok(!res.markup.includes('<script'));
  assert.ok(!res.markup.includes('hack()'));
  assert.ok(!res.markup.includes('<!--'));
  assert.equal(countMarkupChars(res.markup), 7);

  // Full fit also strips script and comments, preserves style
  const full = sliceMarkup(html, 100, { htmlVoidTags: true });
  assert.equal(full.truncated, false);
  assert.equal(full.chars, 17); // "Visible text here"
  assert.ok(!full.markup.includes('script'));
  assert.ok(!full.markup.includes('comment'));
  assert.ok(full.markup.includes('<style>.lead { font-style: italic; } div > p { margin: 0; }</style>'));
});

test('sliceMarkup strips <script> elements nested inside <svg> and <style> while preserving normal <svg>', () => {
  const svgWithScripts =
    '<svg xmlns="http://www.w3.org/2000/svg">' +
    '<script>alert(1)</script>' +
    '<script xlink:href="evil.js"/>' +
    '<script/>' +
    '<svg:script type="text/ecmascript">steal()</svg:script>' +
    '<g><svg><script>nested()</script><text>ok</text></svg></g>' +
    '<text>ok</text>' +
    '</svg><p>Body</p>';

  const res = sliceMarkup(svgWithScripts, 100, { htmlVoidTags: true, selfCloseVoidTags: true });
  assert.equal(res.chars, 4);
  assert.equal(res.truncated, false);
  assert.equal(
    res.markup,
    '<svg xmlns="http://www.w3.org/2000/svg"><g><svg><text>ok</text></svg></g><text>ok</text></svg><p>Body</p>'
  );
  assert.doesNotMatch(res.markup, /<script|alert|steal|nested|evil\.js/i);

  // Unclosed <script> inside <svg> must not swallow </svg>
  const unclosedInner = '<svg><script>alert(1)</svg><p>Ok</p>';
  const unclosedRes = sliceMarkup(unclosedInner, 10, { htmlVoidTags: true });
  assert.equal(unclosedRes.markup, '<svg></svg><p>Ok</p>');

  // <script> inside <style> (valid child in XHTML) is stripped while normal CSS stays intact
  const styleWithScript = '<style><script>alert(1)</script>.a { font-family: "Brush Script"; }</style><p>Ok</p>';
  const styleRes = sliceMarkup(styleWithScript, 10, { htmlVoidTags: true });
  assert.equal(styleRes.markup, '<style>.a { font-family: "Brush Script"; }</style><p>Ok</p>');

  // collectMarkupRefs ignores self-closing <script> inside <svg>
  const { assetRefs } = collectMarkupRefs('<svg><script href="evil.js"/><image xlink:href="good.png"/></svg>');
  assert.deepEqual([...assetRefs], ['good.png']);
});

test('sliceMarkup trims mid-word cuts at word boundary after 80% and cleans trailing whitespace', () => {
  // "Alpha beta gamma delta": "Alpha beta g" is 12 chars; boundary after "Alpha beta" is at 10 (> 12*0.8 = 9.6)
  const r1 = sliceMarkup('<p>Alpha beta gamma delta</p>', 12);
  assert.deepEqual(r1, { markup: '<p>Alpha beta</p>', chars: 10, truncated: true });

  // Boundary at 5 ("Hello") <= 15*0.8 (12) -> do NOT roll back too far
  const r2 = sliceMarkup('<p>Hello supercalifragilistic</p>', 15);
  assert.deepEqual(r2, { markup: '<p>Hello supercali</p>', chars: 15, truncated: true });

  // Cut right at end of word (next char is space) -> do NOT roll back to previous word
  const r3 = sliceMarkup('<p>Alpha beta gamma</p>', 10);
  assert.deepEqual(r3, { markup: '<p>Alpha beta</p>', chars: 10, truncated: true });

  // Limit lands on whitespace between words -> trims trailing whitespace cleanly
  const r4 = sliceMarkup('<p>Alpha   beta</p>', 6);
  assert.deepEqual(r4, { markup: '<p>Alpha</p>', chars: 5, truncated: true });

  // Limit lands on whitespace right before inline tag -> no trailing space and no empty inline tag
  const r5 = sliceMarkup('<p>Alpha <em>beta</em></p>', 6);
  assert.deepEqual(r5, { markup: '<p>Alpha</p>', chars: 5, truncated: true });

  // Exact boundary between paragraphs -> no empty second <p></p>
  const r6 = sliceMarkup('<p>Alpha</p><p>Beta</p>', 5);
  assert.deepEqual(r6, { markup: '<p>Alpha</p>', chars: 5, truncated: true });
});

test('sliceMarkup handles CDATA sections cleanly without decoding literal entities inside CDATA', () => {
  const cdata = '<p><![CDATA[Alpha &mdash; beta gamma]]></p>';
  // Inside CDATA, "&mdash;" is 7 literal chars: "Alpha &mdash; beta gamma" = 24 chars
  assert.equal(countMarkupChars(cdata), 24);

  const full = sliceMarkup(cdata, 100);
  assert.deepEqual(full, { markup: cdata, chars: 24, truncated: false });

  // Cut inside CDATA closes ]]> and outer </p> cleanly
  const cut = sliceMarkup(cdata, 15);
  assert.equal(cut.truncated, true);
  assert.equal(cut.markup, '<p><![CDATA[Alpha &mdash;]]></p>');
  assert.equal(cut.chars, 13);
  assert.equal(countMarkupChars(cut.markup), cut.chars);

  // Unclosed CDATA is closed safely
  const unclosed = '<p><![CDATA[Hello world';
  const unclosedFull = sliceMarkup(unclosed, 100);
  assert.deepEqual(unclosedFull, { markup: '<p><![CDATA[Hello world]]></p>', chars: 11, truncated: false });
});

test('sliceMarkup tolerates malformed closing tags, unclosed tags, and > inside quoted attributes', () => {
  // Stray closing tag </div> ignored; unclosed <i> closed before </p>; unclosed <section> closed at EOF
  const messy = '<section><p data-expr="a > b"><i>Hello</div></p><p>World';
  const full = sliceMarkup(messy, 100);
  assert.deepEqual(full, {
    markup: '<section><p data-expr="a > b"><i>Hello</i></p><p>World</p></section>',
    chars: 10,
    truncated: false
  });

  // Mixed-case closing tag normalized to match opening tag name
  const mixed = '<P>Hello</p>';
  assert.deepEqual(sliceMarkup(mixed, 100), {
    markup: '<P>Hello</P>',
    chars: 5,
    truncated: false
  });
});

test('countMarkupChars matches sliceMarkup counts across every cut point', () => {
  const complex = `
    <section>
      <title><p>  Intro &mdash; Part 1  </p></title>
      <!-- ignored comment -->
      <style>.x { color: red; }</style>
      <script>alert("x")</script>
      <p>Hello   <em>  brave\nnew  </em>  world😀!</p>
      <p>Next <strong>bold &laquo;quote&raquo;</strong> end.</p>
    </section>
  `;
  const total = countMarkupChars(complex);
  const full = sliceMarkup(complex, total);
  assert.equal(full.truncated, false);
  assert.equal(full.chars, total);
  assert.equal(countMarkupChars(full.markup), total);

  for (let limit = 0; limit <= total + 2; limit++) {
    const sliced = sliceMarkup(complex, limit);
    assert.ok(sliced.chars <= limit, `limit=${limit} chars=${sliced.chars}`);
    assert.equal(sliced.truncated, limit < total, `limit=${limit}`);
    assert.equal(countMarkupChars(sliced.markup), sliced.chars, `mismatch at limit=${limit}: ${sliced.markup}`);
  }
});

test('collectMarkupRefs extracts FB2 fragment IDs and EPUB relative asset refs while ignoring comments/scripts/externals', () => {
  const markup = `
    <!-- <image l:href="#commented.jpg"/> <img src="commented.png"/> -->
    <script>const s = '<img src="script-img.png"/>';</script>
    <style>
      @import "styles/theme.css";
      body { background: url('../images/bg%201.png?v=2#top'); }
    </style>
    <coverpage><image l:href="#cover.jpg"/></coverpage>
    <p>See <a l:href="#note%201" type="note">[1]</a> and <a xlink:href="#note2">[2]</a></p>
    <p>External <a href="https://example.com/a">web</a> <a href="mailto:a@b.com">mail</a> <a href="tel:+123">tel</a> <a href="javascript:void(0)">js</a></p>
    <img src="../Images/fig%201.jpg?size=lg#frag" srcset="img-1x.png 1x, img-2x.png 2x, data:image/png;base64,AAAA 3x"/>
    <img srcset="tight1.jpg,tight2.jpg"/>
    <video poster="media/thumb.webp"/>
    <div style="background-image: url(&quot;../Images/inline-bg.svg&quot;); mask: url(#mask1);"></div>
    <svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="../Images/svg-cover.jpeg"/><use href="#icon-star"/></svg>
    <a href="chapter2.xhtml#sec1">Next</a>
    <img src="data:image/gif;base64,R0lGODlh"/>
    <img src="//cdn.example.com/remote.png"/>
    <a href="#bad%ZZid">malformed percent</a>
  `;

  const { fragmentIds, assetRefs } = collectMarkupRefs(markup);

  assert.deepEqual([...fragmentIds].sort(), [
    'bad%ZZid',
    'cover.jpg',
    'icon-star',
    'note 1',
    'note2'
  ]);

  assert.deepEqual([...assetRefs].sort(), [
    '../Images/fig 1.jpg',
    '../Images/inline-bg.svg',
    '../Images/svg-cover.jpeg',
    '../images/bg 1.png',
    'chapter2.xhtml',
    'img-1x.png',
    'img-2x.png',
    'media/thumb.webp',
    'styles/theme.css',
    'tight1.jpg',
    'tight2.jpg'
  ]);
});

test('collectCssRefs extracts relative url() and @import paths and ignores comments, data:, http(s):, and #', () => {
  const css = `
    /* @import "ignored.css"; background: url("ignored.png"); */
    @import "base.css";
    @import 'print.css' print;
    @import url("../shared/reset.css?v=1");
    @font-face {
      font-family: "Book";
      src: url('../Fonts/My%20Serif.woff2?#iefix') format('woff2'),
           url(../Fonts/My%20Serif.ttf#font) format('truetype');
    }
    .box {
      background: url("data:image/svg+xml;utf8,<svg/>"),
                  url(https://example.com/a.png),
                  url(http://example.com/b.png),
                  url(//cdn.example.com/c.png),
                  url(#grad),
                  url(images/ornament.png);
    }
  `;

  assert.deepEqual([...collectCssRefs(css)].sort(), [
    '../Fonts/My Serif.ttf',
    '../Fonts/My Serif.woff2',
    '../shared/reset.css',
    'base.css',
    'images/ornament.png',
    'print.css'
  ]);

  assert.deepEqual([...collectCssRefs('')], []);
  assert.deepEqual([...collectCssRefs(null)], []);

  // Unterminated CSS comment and escaped quotes inside strings
  const trickyCss = `
    .a { content: "/* not a comment */ \\"quoted\\""; background: url("img/a\\ b.png"); }
    /* unterminated comment url("never.png")
  `;
  assert.deepEqual([...collectCssRefs(trickyCss)], ['img/a b.png']);
});

test('edge cases: DOCTYPE declarations, bare ampersands, custom entities, stray <, unclosed blocks, and empty/invalid limits', () => {
  const withDoctype = '<!DOCTYPE html [<!ENTITY nb "&#160;">]><p>A & B &custom; x < 5</p>';
  // "A & B &custom; x < 5" -> 20 chars
  assert.equal(countMarkupChars(withDoctype), 20);
  // Never splits &custom; mid-entity (at limit 8: "A & B" = 5, plus space + "&custom;" (8) = 14 > 8 -> stops before &custom;)
  const cutCustom = sliceMarkup(withDoctype, 8);
  assert.deepEqual(cutCustom, { markup: '<p>A & B</p>', chars: 5, truncated: true });

  // Invalid numeric entities fall back cleanly without crashing; &#173; (soft hyphen) is 0 chars
  assert.equal(countMarkupChars('<p>&#0;&#xD800;&#x110000;&#173;ok</p>'), '&#0;&#xD800;&#x110000;ok'.length);

  // SVG containing comment and CDATA does not confuse nested svg matcher
  const svgWithCdata = '<svg><!-- </svg> --><![CDATA[</svg>]]><text>Hidden</text></svg><p>Ok</p>';
  assert.equal(countMarkupChars(svgWithCdata), 2);
  assert.deepEqual(sliceMarkup(svgWithCdata, 10), { markup: svgWithCdata, chars: 2, truncated: false });

  // Unclosed <style>, unclosed tag at EOF, null/zero/NaN limits, and 0-char SVG-only fragment
  assert.deepEqual(sliceMarkup('<style>.a{color:red}', 10), {
    markup: '<style>.a{color:red}</style>',
    chars: 0,
    truncated: false
  });
  assert.deepEqual(sliceMarkup('<p>Hi</p><span class="cut', 10), {
    markup: '<p>Hi</p>',
    chars: 2,
    truncated: false
  });
  assert.deepEqual(sliceMarkup('', 10), { markup: '', chars: 0, truncated: false });
  assert.deepEqual(sliceMarkup(null, 10), { markup: '', chars: 0, truncated: false });
  assert.deepEqual(sliceMarkup('<p>Hello</p>', -5), { markup: '', chars: 0, truncated: true });
  assert.deepEqual(sliceMarkup('<p>Hello</p>', Number.NaN), { markup: '', chars: 0, truncated: true });
  assert.deepEqual(sliceMarkup('<div><svg><image xlink:href="c.jpg"/></svg></div>', 0), {
    markup: '<div><svg><image xlink:href="c.jpg"/></svg></div>',
    chars: 0,
    truncated: false
  });
});
