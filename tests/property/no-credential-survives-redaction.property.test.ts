/**
 * Property: no credential-shaped value survives ACP's redaction, whatever text surrounds it, however deep it is nested,
 * wherever the text is cut, and a digest the store holds is exempt from the long-base64 rule alone.
 *
 * Bugs this property covers:
 * - d4ff6314 one shared credential-shape list, so a bare long-base64 secret no longer reaches the reviewer's output
 * - 9566c823 an exemption covers only a bound ACP digest and only the long-base64 rule (#1254, #1255)
 */
import { describe, expect, it } from "vitest";

import {
  hasCredentialShape,
  REDACTED,
  redactCredentialShapes,
  redactCredentialValues,
  withholdCutFragment,
  type EvidenceField,
} from "../../src/core/credential-shapes.ts";
import { forAll, type Random } from "./random.ts";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UPPER_DIGIT = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const LOWER_DIGIT = "abcdefghijklmnopqrstuvwxyz0123456789";
const HEX = "0123456789abcdef";
const BASE64 = `${ALNUM}+/`;

/** A secret as it is written (`text`) and the part of it that must never be shown (`value`). */
interface Secret {
  text: string;
  value: string;
}

const SECRETS: ReadonlyArray<(rng: Random) => Secret> = [
  (rng) => {
    const value = `gh${rng.pick(["p", "o", "u", "s", "r"])}_${rng.string(ALNUM, rng.int(16, 40))}`;
    return { text: value, value };
  },
  (rng) => {
    const value = `sk-${rng.string(`${ALNUM}_-`, rng.int(20, 48))}`;
    return { text: value, value };
  },
  (rng) => {
    const value = `nsec1${rng.string(LOWER_DIGIT, rng.int(20, 60))}`;
    return { text: value, value };
  },
  (rng) => {
    const value = `-----BEGIN ${rng.pick(["", "RSA ", "EC ", "OPENSSH "])}PRIVATE KEY-----`;
    return { text: value, value };
  },
  (rng) => {
    const value = `xox${rng.pick(["b", "a", "p", "r", "s"])}-${rng.string(`${ALNUM}-`, rng.int(3, 30))}`;
    return { text: value, value };
  },
  (rng) => {
    const value = `github_pat_${rng.string(`${ALNUM}_`, rng.int(20, 60))}`;
    return { text: value, value };
  },
  (rng) => {
    const value = `AKIA${rng.string(UPPER_DIGIT, 16)}`;
    return { text: value, value };
  },
  (rng) => {
    const value = `${rng.string("0123456789", rng.int(8, 10))}:AA${rng.string(`${ALNUM}_-`, rng.int(30, 40))}`;
    return { text: value, value };
  },
  (rng) => {
    const value = rng.string(`${ALNUM}._~+/-`, rng.int(20, 50));
    return { text: `${rng.pick(["Bearer", "bearer", "BEARER"])}${rng.pick([" ", "  ", "\t"])}${value}`, value };
  },
  (rng) => {
    const value = `eyJ${rng.string(`${ALNUM}_-`, rng.int(10, 30))}.${rng.string(`${ALNUM}_-`, rng.int(10, 30))}.${rng.string(`${ALNUM}_-`, rng.int(0, 30))}`;
    return { text: value, value };
  },
  (rng) => {
    const key = `${rng.pick(["", "GH_", "ACP_", "MY_APP_"])}${rng.pick(["TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "API_KEY", "APIKEY", "PRIVATE_KEY"])}${rng.pick(["", "_VALUE", "_2"])}`;
    const value = rng.string(`${ALNUM}!@#$%^&*()[]{}:;,.?`, rng.int(8, 30));
    return { text: `${key}${rng.pick(["=", " = ", "= "])}${value}`, value };
  },
  (rng) => {
    const value = `${rng.string(BASE64, rng.int(60, 120))}${rng.pick(["", "=", "=="])}`;
    return { text: value, value };
  },
];

/** Characters a secret can be set apart by: none of them is part of any shape's head. */
const SEPARATORS = [" ", "\n", "\t", " (", ") ", " \"", "\" ", " '", "' ", ", ", "; ", " <", "> ", " [", "] ", " | "];
const NOISE_WORDS = ["error", "status", "failed:", "at", "line", "42", "run_", "ok", "the", "path", "/tmp/x", "→", "é", "日本"];

const noise = (rng: Random): string =>
  Array.from({ length: rng.int(0, 6) }, () => rng.pick(NOISE_WORDS)).join(rng.pick([" ", "\n", " - "]));

/** Free text holding `count` secrets, each with a separator on both sides, and where each secret's value starts. */
const textWithSecrets = (rng: Random, count: number): { text: string; secrets: Secret[]; starts: number[] } => {
  let text = noise(rng);
  const secrets: Secret[] = [];
  const starts: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const secret = rng.pick(SECRETS)(rng);
    text += rng.pick(SEPARATORS);
    starts.push(text.length + secret.text.lastIndexOf(secret.value));
    text += secret.text;
    text += rng.pick(SEPARATORS) + noise(rng);
    secrets.push(secret);
  }
  return { text, secrets, starts };
};

const strings = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      out.push(key);
      strings(nested, out);
    }
  }
  return out;
};

describe("no credential-shaped value survives redaction", () => {
  it("free text: every secret is gone, no shape is left, and a second pass changes nothing", async () => {
    await forAll(300, (rng) => {
      const { text, secrets } = textWithSecrets(rng, rng.int(0, 4));
      const out = redactCredentialShapes(text);
      expect(hasCredentialShape(out), JSON.stringify(out)).toBe(false);
      for (const secret of secrets) expect(out.includes(secret.value), `${secret.value} in ${JSON.stringify(out)}`).toBe(false);
      expect(redactCredentialShapes(out)).toBe(out);
      if (secrets.length === 0 && !hasCredentialShape(text)) expect(out).toBe(text);
    });
  });

  it("nested records: no key or value anywhere keeps a shape, and an untouched record is returned as it was", async () => {
    const tree = (rng: Random, depth: number, planted: Secret[]): unknown => {
      const leaf = (): string => {
        if (rng.bool(0.3)) {
          const { text, secrets } = textWithSecrets(rng, 1);
          planted.push(...secrets);
          return text;
        }
        return noise(rng);
      };
      if (depth >= rng.int(1, 4)) return leaf();
      if (rng.bool()) return Array.from({ length: rng.int(0, 3) }, () => tree(rng, depth + 1, planted));
      const record: Record<string, unknown> = {};
      for (let i = 0; i < rng.int(0, 3); i += 1) {
        const key = rng.bool(0.15) ? leaf() : `${rng.pick(["detail", "message", "stderr", "facts", "note"])}${i}`;
        record[key] = tree(rng, depth + 1, planted);
      }
      return record;
    };
    await forAll(200, (rng) => {
      const planted: Secret[] = [];
      const input = tree(rng, 0, planted);
      const { value, redacted } = redactCredentialValues(input, { path: ["findings"], store: "artifact" });
      for (const text of strings(value)) expect(hasCredentialShape(text), JSON.stringify(text)).toBe(false);
      const all = strings(value).join("\n");
      for (const secret of planted) expect(all.includes(secret.value), secret.value).toBe(false);
      if (!redacted) expect(value).toBe(input);
      if (planted.length > 0) expect(redacted).toBe(true);
    });
  });

  it("a text cut at a limit keeps no part of a secret the cut went through", async () => {
    await forAll(300, (rng) => {
      const { text, secrets, starts } = textWithSecrets(rng, rng.int(1, 3));
      // A private key block's header is the marker, not the secret, and has spaces a cut may stop at by design.
      const cuttable = [...secrets.keys()].filter((i) => !/\s/.test(secrets[i]!.value));
      if (cuttable.length === 0) return;
      const which = rng.pick(cuttable);
      const start = starts[which]!;
      const cut = start + rng.int(1, secrets[which]!.value.length);
      const kept = withholdCutFragment(text.slice(0, cut));
      expect(kept.text.length, JSON.stringify(kept.text)).toBeLessThanOrEqual(start);
      expect(kept.withheld).toBe(cut - kept.text.length);
      // What is kept is then redacted like any text: nothing whole before the cut survives either.
      const out = redactCredentialShapes(kept.text);
      expect(hasCredentialShape(out)).toBe(false);
      for (const [i, secret] of secrets.entries()) if (i < which) expect(out.includes(secret.value)).toBe(false);
    });
  });

  it("a digest the store holds is exempt from the long-base64 rule and from nothing else", async () => {
    await forAll(200, (rng) => {
      const hex = (): string => rng.string(HEX, 64);
      const bound = new Set<string>();
      for (let i = 0; i < rng.int(1, 3); i += 1) bound.add(hex());
      const unbound = Array.from({ length: rng.int(1, 3) }, hex);
      const field: EvidenceField = {
        path: ["findings"],
        store: "artifact",
        site: {
          writer: "BLIND_REVIEW",
          runId: "run_000000000000000000000000",
          registry: {
            records: () => false,
            recordsForRun: () => false,
            checkoutsOf: () => [],
            runWorktrees: () => [],
            boundReference: (_runId, token) => bound.has(token.replace(/^sha256:/, "")),
          },
        },
      };
      const parts: Array<{ text: string; keep: boolean; value: string }> = [
        ...[...bound].map((h) => ({ text: rng.bool() ? `sha256:${h}` : h, keep: true, value: h })),
        ...unbound.map((h) => ({ text: rng.bool() ? `sha256:${h}` : h, keep: false, value: h })),
        // A bound digest's hex inside another shape is that shape, and is not exempt from it.
        ...[...bound].filter(() => rng.bool()).map((h) => ({ text: `ghp_${h}`, keep: false, value: `ghp_${h}` })),
        ...[...bound].filter(() => rng.bool(0.3)).map((h) => ({ text: `Bearer ${h}`, keep: false, value: h })),
      ];
      const text = rng.shuffle(parts).map((part) => `${noise(rng)}${rng.pick([" ", "\n", " ("])}${part.text}${rng.pick([" ", ")", "\n"])}`).join("");
      const out = redactCredentialShapes(text, field);
      expect(hasCredentialShape(out, field), JSON.stringify(out)).toBe(false);
      for (const part of parts) {
        if (part.keep && !parts.some((other) => !other.keep && other.value.includes(part.value))) {
          expect(out.includes(part.value), `bound ${part.text} kept`).toBe(true);
        }
        if (!part.keep) expect(out.includes(part.text), `${part.text} redacted`).toBe(false);
      }
      expect(out.includes(REDACTED)).toBe(true);
    });
  });
});
