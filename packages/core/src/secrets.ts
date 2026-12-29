/** A kind of secret and how to spot one. */
export interface SecretPattern {
  /** How refusals, the log and `[secret removed: …]` name it, such as "GitHub token". */
  name: string;
  /** What to refuse or take out: the whole match. Use a lookbehind for words that should stay. */
  pattern: RegExp;
}

/** A key by its published prefix: not part of a longer word or name, though an escape such as `\n` or `%3D` may stand before it. */
const key = (name: string, source: string): SecretPattern => ({
  name,
  pattern: new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt]|%[0-9A-Fa-f]{2}))(?:${source})`),
});

/** Letters in either case, for a pattern whose other parts tell cases apart. */
const anyCase = (words: string): string => words.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);

/** What stands between "token" and the token: `: `, `=`, `" is `, `:** `, a table's `|`. */
const AROUND = "[\\s\"'`*_|]{0,12}";
const SEPARATOR = `${AROUND}(?:=>|:=|[:=|]|\\b(?:is|are)\\b)${AROUND}`;
const LABEL = `(?:(?:${anyCase("api|access|secret|private|encryption|webhook|auth")})[ _-]?${anyCase("key")}|${["secret", "token", "password", "passwd", "passcode", "pwd"].map(anyCase).join("|")})[sS]?`;
/** `TOKEN_PROD`, `token (prod)`; but `token_id` and `secret_name` name something else. */
const QUALIFIER = `(?:(?!_(?:${anyCase("id|name|path|ref|url|arn")})(?![A-Za-z]))_[A-Za-z0-9]{1,12}){0,2}(?:\\s?\\([^()\\n]{1,30}\\))?`;
/** Mixed as only a generated key is: digits in two places, or a digit among both cases. Not a blockchain address. */
const RANDOM =
  "(?!0x[0-9a-fA-F]{40}(?![0-9a-fA-F]))(?=[A-Za-z0-9]{16})(?:(?=[A-Za-z]{0,100}[0-9]{1,100}[A-Za-z]{1,100}[0-9])|(?=[A-Za-z]{0,100}[0-9])(?=(?:[a-z0-9]{0,100}[A-Z]){3})(?=(?:[A-Z0-9]{0,100}[a-z]){3}))";

/**
 * What `write.secrets` looks for by default: keys whose format their makers publish, private keys, sign-in
 * tokens, passwords inside a URL, and long random text right after a word such as "token" or "password".
 * Not a chosen password in a sentence, and not card, phone or ID numbers, which look like ordinary numbers.
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = Object.freeze([
  {
    name: "private key",
    // With key text after it: a sentence may name the header alone. Cut short, it runs to the end of that text.
    pattern:
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?=[\s\S]{0,300}?[A-Za-z0-9+/]{32})(?:[\s\S]{0,20000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|[A-Za-z0-9+/=\s\\:,-]*)/,
  },
  key("AWS access key", "(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])"),
  {
    name: "AWS secret key",
    pattern: new RegExp(
      `(?<=secret[ _-]?(?:access[ _-]?)?key${SEPARATOR})[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])`,
      "i",
    ),
  },
  key("GitHub token", "gh[oprsu]_[A-Za-z0-9_.-]{36,}|github_pat_[A-Za-z0-9_]{50,}"),
  key("GitLab token", "glpat-[A-Za-z0-9_-]{20,}"),
  key("Slack token", "xox[a-z]-[A-Za-z0-9-]{10,}|xapp-[0-9]-[A-Za-z0-9-]{10,}"),
  key(
    "Slack webhook",
    "https://hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9_]{8,}/[A-Za-z0-9_/]{16,}",
  ),
  key("Anthropic key", "sk-ant-[A-Za-z0-9_-]{20,}"),
  key("OpenAI key", "sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}"),
  key("API key", "sk-(?:or-v1-)?(?=[A-Za-z]{0,60}[0-9])[A-Za-z0-9]{32,}"),
  key("Google key", "AIza[A-Za-z0-9_-]{35}|ya29\\.[A-Za-z0-9_-]{20,}|GOCSPX-[A-Za-z0-9_-]{20,}"),
  key("Stripe key", "[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/]{24,}"),
  key("Shopify token", "shp(?:at|ca|pa|ss|ua)_[A-Fa-f0-9]{32}"),
  key("Square token", "sq0(?:atp|csp)-[A-Za-z0-9_-]{22,}"),
  key("Twilio key", "SK[0-9a-f]{32}(?![A-Za-z0-9])"),
  key("SendGrid key", "SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}"),
  key("Resend key", "re_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}"),
  key("npm token", "npm_[A-Za-z0-9]{36}"),
  key("PyPI token", "pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}"),
  key("Linear key", "lin_(?:api|oauth)_[A-Za-z0-9]{32,}"),
  key("Notion token", "ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{43}(?![A-Za-z0-9])"),
  key("Atlassian token", "AT(?:ATT|CTT)3[A-Za-z0-9_=-]{40,}"),
  key("Hugging Face token", "hf_[A-Za-z0-9]{30,}"),
  key("Groq key", "gsk_[A-Za-z0-9]{40,}"),
  key("xAI key", "xai-[A-Za-z0-9]{40,}"),
  key("Replicate token", "r8_[A-Za-z0-9]{37}"),
  key("Databricks token", "dapi[0-9a-f]{32}"),
  key("DigitalOcean token", "do[opr]_v1_[0-9a-f]{64}"),
  key("Supabase key", "sb_secret_[A-Za-z0-9_-]{20,}|sbp_[0-9a-f]{40}"),
  key("Vault token", "hv[bs]\\.[A-Za-z0-9_-]{24,}"),
  key("Grafana token", "glsa_[A-Za-z0-9]{32}_[0-9a-f]{8}"),
  key("Docker token", "dckr_(?:pat|oat)_[A-Za-z0-9_-]{20,}"),
  key("Figma token", "figd_[A-Za-z0-9_-]{36,}"),
  key("PostHog key", "phx_[A-Za-z0-9]{40,}"),
  key("age key", "AGE-SECRET-KEY-1[A-Z0-9]{50,}"),
  key("Telegram bot token", "(?:bot)?[0-9]{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])"),
  {
    name: "sign-in token",
    pattern: /(?<![A-Za-z0-9-])eyJ[\w-]{10,2000}\.eyJ[\w-]{10,8000}\.[\w-]{10,2000}/,
  },
  { name: "Azure storage key", pattern: /(?<=(?:AccountKey|SharedAccessKey)=)[A-Za-z0-9+/]{40,}={0,2}/ },
  { name: "signed link", pattern: /(?<=[?&](?:X-Amz-Signature|X-Goog-Signature|sig)=)[A-Za-z0-9%+/=]{40,}/ },
  {
    // Up to the last @, which a password may hold too. Not a port, and not a stand-in for a password: the word
    // itself, the user's name again, YOUR_PASSWORD, <password>, $DB_PASSWORD or ***.
    name: "password in a URL",
    pattern:
      /(?<=(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/([^\s:@/${}<>]{0,100}):)(?![0-9]{1,5}[/?#,;])(?!\1@|[<{[*…]|%[({s]|#\{|\$[A-Z{(]|[Yy]our|(?:password|passwd|pass|pw|pwd|secret|token|postgres|guest|root|admin|changeme|change-me|example|x+|\.+|[A-Z][A-Z_-]+)@)\S{1,200}(?=@(?!sha[0-9])[A-Za-z0-9[])/,
  },
  {
    name: "authorization header",
    pattern:
      /(?<=\bauthorization["']?\s{0,3}[:=]\s{0,3}["']?(?:basic|bearer|token)\s|\bbearer\s)(?=[a-z_-]{0,200}[0-9])[\w+/=.~-]{16,}/i,
  },
  {
    name: "key or password",
    pattern: new RegExp(
      `(?<![A-Za-z0-9])${RANDOM}(?<=${LABEL}${QUALIFIER}${SEPARATOR}|--[a-z-]{0,30}(?:token|password|secret|key)\\s{1,3})[^\\s"'\`|<>()\\]]{16,}`,
    ),
  },
]);

/** What a secret taken out of a text leaves behind. */
export const secretRemoved = (name: string): string => `[secret removed: ${name}]`;

/** The patterns as the library runs them: its own copies, so a caller's flags and `lastIndex` can't matter. */
export const compileSecrets = (patterns: readonly SecretPattern[]): SecretPattern[] =>
  patterns.map(({ name, pattern }) => ({
    name,
    pattern: new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, "")}g`),
  }));

/** The names of the kinds of secret in a text, given patterns from `compileSecrets`. */
export function findSecrets(text: string, patterns: readonly SecretPattern[]): string[] {
  return patterns.filter((p) => text.search(p.pattern) !== -1).map((p) => p.name);
}

/** The text with each secret replaced by its kind, given patterns from `compileSecrets`. */
export function removeSecrets(text: string, patterns: readonly SecretPattern[]): string {
  return patterns.reduce((t, p) => t.replace(p.pattern, () => secretRemoved(p.name)), text);
}
