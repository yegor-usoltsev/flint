const hidden = "[redacted]";

const secretField =
  /^(?:authorization|cookie|set-cookie|headers|password|passwd|secret|client_secret|token|access_token|refresh_token|api_?key|signature|credentials?)$/iu;

const patterns: readonly [RegExp, string][] = [
  [
    /(?<scheme>\b[a-z][\d+.a-z-]*:\/\/)[^\s/:@]+:[^\s/@]+@/giu,
    `$<scheme>${hidden}@`,
  ],
  [
    /(?<name>[?&;](?:x-amz-[a-z-]+|access_token|refresh_token|token|code|state|client_secret|signature|sig|key)=)[^\s"&';]+/giu,
    `$<name>${hidden}`,
  ],
  [/\b(?<kind>bearer|basic|token)\s+[\w+./~=-]{8,}/giu, `$<kind> ${hidden}`],
  [/\bflint_[\w-]{16,}/gu, `flint_${hidden}`],
  [/\b(?:AKIA|ASIA)[\dA-Z]{16}\b/gu, hidden],
  [/(?<name>(?:__Host-)?flint_\w+=)[^\s;"']+/gu, `$<name>${hidden}`],
];

export const redactText = (text: string) => {
  let safe = text;

  for (const [pattern, replacement] of patterns) {
    safe = safe.replaceAll(pattern, replacement);
  }

  return safe;
};

export const isSecretField = (name: string) => secretField.test(name);
