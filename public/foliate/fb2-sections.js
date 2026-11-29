import * as CFI from './epubcfi.js';

/**
 * Bucketing rule for the FB2 body: the one place that decides how a book's
 * top-level blocks are grouped into reader sections.
 *
 * Why this module exists rather than living inside `fb2.js`: the rule used to be
 * duplicated in `test/fb2-section-split.test.js`, so the test pinned a copy and a
 * divergence between production and test could not have been noticed. Here the
 * converter (`fb2.js`) and the test import the same function (`#40` review).
 *
 * The rule is byte-bounded, not chapter-bounded: a single huge chapter still
 * splits, and a chapter that alone exceeds the limit goes into its own bucket
 * because it cannot be split here. Splitting never drops or reorders a block, so
 * the concatenated text is unchanged — which is what keeps saved positions and
 * KOReader anchors valid (`src/kosync-position.js` scans the same text).
 */

/** Weight limit of one bucket, in characters of `outerHTML` (≈ bytes for Cyrillic UTF-8 markup). */
export const STITCH_MAX_BYTES = 220 * 1024;

/**
 * Byte weight of one block.
 * @param {Element} el
 * @returns {number}
 */
export function blockBytes(el) {
  try {
    return (el.outerHTML || '').length;
  } catch {
    return 0;
  }
}

/**
 * Group blocks into buckets that each stay under `limit`.
 *
 * Returns plain arrays of the elements, so the caller decides how to wrap them:
 * `fb2.js` wraps every bucket in a `div.fb2-body` (and a small body in one div),
 * the test only counts. Keeping the DOM work out of here is what makes the rule
 * testable without a real document.
 *
 * @param {Element[]} els top-level blocks of the first <body>, in document order
 * @param {number} [limit] bucket weight limit
 * @returns {Element[][]} buckets, each non-empty; one bucket when `total <= limit`
 */
export function bucketizeBlocks(els, limit = STITCH_MAX_BYTES) {
  const list = (els || []).filter(Boolean);
  if (!list.length) return [];
  const total = list.reduce((sum, el) => sum + blockBytes(el), 0);
  if (total <= limit) return [list];

  const buckets = [];
  let current = null;
  for (const el of list) {
    const size = blockBytes(el);
    /* `current` is null on the first block, and `fits` is false for a block that
       alone exceeds `limit` — both cases open a new bucket. */
    const fits = current && current.bytes + size <= limit;
    if (!fits) {
      current = { bytes: 0, els: [] };
      buckets.push(current);
    }
    current.els.push(el);
    current.bytes += size;
  }
  return buckets.map((b) => b.els);
}

/** Map CFIs saved against the old single div.fb2-body onto its bucket wrappers.
 * The XHTML path is html → body → wrapper → top-level block. Descendants keep
 * their original path. A range can cover blocks now living in different docs.
 */
export function resolveBucketCFI(cfi, starts, sections) {
  const parts = CFI.parse(cfi);
  const spine = (parts.parent ?? parts).shift();
  const index = CFI.fake.toIndex(spine);
  const direct = { index, anchor: doc => CFI.toRange(doc, parts) };
  if (spine.at(-1)?.id === 'fb2-bucket') return direct;
  if (index > 0) {
    // Before splitting, the notes bodies immediately followed the fiction.
    // Interim unmarked bucket CFIs use the same spine numbers. A path which
    // cannot resolve in the old notes document belongs to the interim layout.
    const notesIndex = starts.length - 1 + index;
    if (sections[notesIndex]) {
      try {
        const doc = sections[notesIndex].createDocument();
        const range = direct.anchor(doc);
        // toRange can clamp an invalid child step to the first/last node.
        // Require the same DOM path, including any stored element IDs.
        const actual = CFI.parse(CFI.fromRange(range));
        const samePath = end => {
          const [expected] = CFI.collapse(parts, end);
          const [found] = CFI.collapse(actual, end);
          return expected.length === found.length && expected.every((step, i) =>
            step.index === found[i].index && (step.offset ?? 0) === (found[i].offset ?? 0)
            && (!step.id || step.id === found[i].id));
        };
        if (samePath(false) && samePath(true)) {
          return { ...direct, index: notesIndex };
        }
      } catch { /* use the current spine */ }
    }
    return direct;
  }

  const locate = (end) => {
    const [path] = CFI.collapse(parts, end);
    const step = path?.[2];
    if (path?.[0]?.index !== 4 || path?.[1]?.index !== 2 || !step || step.index % 2) return null;
    const block = step.index / 2 - 1;
    let bucket = starts.length - 1;
    while (bucket >= 0 && starts[bucket] > block) bucket--;
    if (bucket < 0) return null;
    const local = path.slice();
    local[2] = { ...step, index: step.index - 2 * starts[bucket] };
    return { bucket, path: [local] };
  };
  const first = locate(false);
  const last = locate(true);
  if (!first || !last) return direct;
  const segments = starts.slice(first.bucket, last.bucket + 1).map((_, offset) => {
    const index = first.bucket + offset;
    return { index, anchor(doc) {
      const range = doc.createRange();
      range.selectNodeContents(doc.body);
      if (index === first.bucket) {
        const start = CFI.toRange(doc, first.path);
        range.setStart(start.startContainer, start.startOffset);
      }
      if (index === last.bucket) {
        const end = CFI.toRange(doc, last.path);
        range.setEnd(end.endContainer, end.endOffset);
      }
      return range;
    } };
  });
  return { ...segments[0], segments };
}
