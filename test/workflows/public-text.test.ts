/**
 * public-text.test.ts — The one rule that makes endpoint-supplied text safe to publish (US-35).
 *
 * The order is the behaviour: controls first, then the endpoint's key, then the bound. Any other
 * order leaves a piece of the key behind - a key the cut crosses, or one the endpoint split with an
 * escape sequence - and the whole point of the rule is that no surface gets to choose.
 */

import { describe, expect, it } from "vite-plus/test";
import { createPublicText, respellable } from "../../src/workflows/public-text.js";

const KEY = "sekrit-endpoint-value";
/** Server text long enough that a bound applied before the redaction would cut through the key. */
function textEndingInKey(filler: number): string {
  return `${"x".repeat(filler)}${KEY}`;
}

describe("public text", () => {
  it("replaces every copy of the endpoint's key", () => {
    const text = createPublicText(KEY);

    expect(text.shown(`auth ${KEY} then ${KEY}`)).toBe("auth [redacted] then [redacted]");
  });

  it("leaves text alone when the endpoint has no key", () => {
    expect(createPublicText().shown(`auth ${KEY}`)).toBe(`auth ${KEY}`);
  });

  // A key of no bytes, whether written empty or spelled only in control sequences, is that same absence
  // and not a needle: a needle of no bytes opens a span of nothing at every position of the scan.
  it("leaves text alone when the endpoint's key has no bytes of its own", () => {
    expect(createPublicText("").shown(`auth ${KEY}`)).toBe(`auth ${KEY}`);
    expect(createPublicText("\u001B[0m").shown("auth \u001B[0mx")).toBe("auth x");
  });

  it("redacts a key the endpoint split with a control sequence", () => {
    const text = createPublicText(KEY);

    expect(text.shown("auth sek\u001B[0mrit-endpoint-value")).toBe("auth [redacted]");
  });

  // Published text is published again: `readRefusal` bounds an entry here and the caller that names
  // the refusal publishes the result. A key that is part of the marker must not redact that marker.
  it("publishes already published text again unchanged, whatever the key spells", () => {
    const text = createPublicText("red");

    const reported = text.bounded("the value is red here");
    expect(reported).toBe("the value is [redacted] here");

    expect(text.shown(reported)).toBe("the value is [redacted] here");
    expect(text.bounded(text.shown("the value is red here"))).toBe("the value is [redacted] here");
    expect(text.shown("a marker the endpoint echoed: [redacted]")).toBe("a marker the endpoint echoed: [redacted]");
  });

  // The hardest key of all: one that starts where the marker does - the shape the credential check now
  // refuses, kept here because the scan must still hold if a key like it ever reaches it. The marker
  // stays the marker and every other copy of the key is still replaced.
  it("leaves the marker whole for a key that starts where the marker does", () => {
    const text = createPublicText("[");

    const published = text.shown("echo [redacted] and a fresh [ here");

    expect(published).toBe("echo [redacted] and a fresh [redacted] here");
    expect(text.shown(published)).toBe(published);
  });

  // Every way a copy of the key and a marker span can meet, and the text each one publishes. Where the
  // two spans overlap, their union goes as one marker; a copy wholly inside a marker leaves that marker
  // whole, which is what makes publishing published text again the identity. Six of these keys are
  // refused by `resolveWorkflowEndpoint` now (`[`, `][`, `d]x`, `redacted]S`, `[redacted]SECRET`,
  // `a[redacted]b`: each re-spells the marker), so no run carries them; they stay pinned here because
  // the merged spans are the reason that refusal is a narrowing rather than the only thing standing
  // between those keys and publication.
  for (const [key, text, published] of [
    ["red", "a [redacted] b", "a [redacted] b"],
    ["[redacted]", "x [redacted] y", "x [redacted] y"],
    ["[", "[redacted] [", "[redacted] [redacted]"],
    ["][", "a ][ b", "a [redacted] b"],
    ["[redacted]SECRET", "value=[redacted]SECRET&done", "value=[redacted]&done"],
    ["redacted]S", "a [redacted]S b", "a [redacted] b"],
    ["d]x", "a [redacted]x b", "a [redacted] b"],
    ["a[redacted]b", "echo a[redacted]b back", "echo [redacted] back"],
  ] as const) {
    it(`publishes ${JSON.stringify(text)} for the key ${JSON.stringify(key)} that meets a marker there`, () => {
      const publisher = createPublicText(key);

      expect(publisher.shown(text)).toBe(published);
      expect(publisher.shown(published)).toBe(published);
    });
  }

  it("cuts after the key is replaced, so the bound cannot leave a fragment of it", () => {
    const text = createPublicText(KEY);

    const reported = text.bounded(textEndingInKey(295));

    expect(reported).toBe(`${"x".repeat(295)}[reda\u2026`);
    expect(reported).not.toContain("sekrit");
  });

  it("bounds long text with an ellipsis and leaves text of the bound whole", () => {
    const text = createPublicText();
    const atTheBound = textEndingInKey(300 - KEY.length);

    expect(text.bounded(atTheBound)).toBe(atTheBound);
    expect(text.bounded(`${atTheBound}x`).endsWith("\u2026")).toBe(true);
  });
});

// What this rule publishes is what the model reads and Pi persists, and it claims its guarantee over
// every credential the configuration can carry, not the ones a test author thought to type. The claim
// rests on the boundary argument in `respellable` rather than on the size of this sweep: the keys that
// could re-spell a marker are refused where the credential is admitted, and for the rest a copy of the
// key is either inside a span the rule replaced or inside a marker's own spelling. What is left for a
// configurable key, and what this sweep checks, is that no copy of it stands and republishing is the
// identity.
describe("the rule swept over every credential the configuration admits", () => {
  const MARKER = "[redacted]";
  /** The marker's own code units: the only bytes that can touch a marker's edges. */
  const GLYPHS = [...new Set(MARKER)];
  const SPLITS = Array.from({ length: MARKER.length + 1 }, (_, at) => at);

  /** Every word of zero to `max` code units over the marker's alphabet. */
  function words(max: number): string[] {
    const all: string[] = [""];
    let frontier = [""];
    for (let length = 1; length <= max; length++) {
      frontier = frontier.flatMap((word) => GLYPHS.map((glyph) => `${word}${glyph}`));
      all.push(...frontier);
    }
    return all;
  }

  // Keys of up to three code units, so every one that can touch a marker's edge at that length is here,
  // plus the marker one code unit away from itself: a byte of it deleted, or one of its own inserted.
  const shapes = new Set([
    ...words(3),
    MARKER,
    ...GLYPHS.flatMap((glyph) => [
      ...SPLITS.map((at) => `${MARKER.slice(0, at)}${glyph}${MARKER.slice(at)}`),
      ...SPLITS.slice(0, -1).map((at) => `${MARKER.slice(0, at)}${MARKER.slice(at + 1)}`),
    ]),
  ]);
  // The empty word is not a credential (`USABLE_CREDENTIAL` is `+`-quantified), and the oracle below
  // finds a needle of no bytes at every position, so it would report a copy no marker covers.
  const keys = [...shapes].filter((key) => key !== "" && !respellable(key));

  /** Texts short enough to sit anywhere in or beside a marker, and one marker with what an endpoint wrote round it. */
  const texts = [
    ...words(2),
    ...words(1).flatMap((before) => words(1).map((after) => `${before}${MARKER}${after}`)),
    `${MARKER}${MARKER}`,
    "[[redacted]]",
  ];

  /** Where a copy of the key and a marker can meet: before it, after it, inside a run of either. */
  function beside(key: string): string[] {
    return words(1).flatMap((pad) => [
      `${pad}${key}${MARKER}`,
      `${MARKER}${key}${pad}`,
      `${MARKER}${key}${MARKER}${key}`,
      `${key}${pad}${MARKER}${key}`,
    ]);
  }

  /** Whether `key` stands in `published` at a copy no marker of `published` covers. */
  function survives(published: string, key: string): boolean {
    for (let at = published.indexOf(key); at >= 0; at = published.indexOf(key, at + 1)) {
      let covered = false;
      // `lastIndexOf` clamps a negative fromIndex to 0, so walking off the front needs its own stop.
      for (
        let start = published.lastIndexOf(MARKER, at);
        start >= 0;
        start = start > 0 ? published.lastIndexOf(MARKER, start - 1) : -1
      )
        if (at + key.length <= start + MARKER.length) covered = true;
      if (!covered) return true;
    }
    return false;
  }

  it("publishes no key copy of its own, and republishes as the identity", () => {
    const breaks: string[] = [];
    let pairs = 0;
    for (const key of keys) {
      const publisher = createPublicText(key);
      for (const text of [...texts, ...beside(key)]) {
        pairs++;
        const first = publisher.shown(text);
        const why = `key ${JSON.stringify(key)} text ${JSON.stringify(text)} published ${JSON.stringify(first)}`;
        if (publisher.shown(first) !== first) breaks.push(`republished differently: ${why}`);
        if (survives(first, key)) breaks.push(`key survives: ${why}`);
      }
    }
    // Guards against a sweep that proved nothing: the work happened, the keys are the interesting ones,
    // and the shapes the boundary rule refuses are a real part of the swept space, not all of it.
    expect(keys.length).toBeGreaterThan(400);
    expect(pairs).toBeGreaterThan(90_000);
    expect(keys).toContain("red");
    expect(keys).toContain(MARKER);
    expect([...shapes].filter((key) => respellable(key)).length).toBeGreaterThan(150);
    expect(breaks.slice(0, 6)).toEqual([]);
  });

  // What the credential rule keeps out of reach, pinned at the scan so the reason for it is in the
  // tests and not only in a commit message: for a key that re-spells the marker, the endpoint's own
  // bytes repeating round a published marker spell the key again, and a further pass redacts that copy.
  // None of these three keys can be configured now, and the scan still behaves this way for them, which
  // is what makes the refusal a narrowing rather than the only thing standing in the way.
  for (const [key, text, published, republished] of [
    ["a[redacted]b", "aa[redacted]bb", "a[redacted]b", "[redacted]"],
    ["[redacted]SECRET", "value=[redacted]SECRETSECRET&done", "value=[redacted]SECRET&done", "value=[redacted]&done"],
    ["][", "]][", "][redacted]", "[redacted]"],
  ] as const) {
    it(`publishes the reassembled key ${JSON.stringify(key)} and keeps the second pass honest`, () => {
      const publisher = createPublicText(key);

      expect(publisher.shown(text)).toBe(published);
      expect(publisher.shown(published)).toBe(republished);
    });
  }
});
