export type RefusalCode =
  | "not_granted"
  | "audience_too_wide"
  | "not_found"
  | "not_owner"
  | "source_unknown"
  | "stale_version"
  | "holds_secret";

/** A request open-memory refused. The message says what failed and what to do. */
export class Refusal extends Error {
  override readonly name = "Refusal";
  readonly code: RefusalCode;
  /** What the log records about it besides the code. Never note text. */
  readonly detail: Readonly<Record<string, string>>;

  constructor(code: RefusalCode, message: string, detail: Record<string, string> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }

  toJSON(): { code: RefusalCode; message: string } {
    return { code: this.code, message: this.message };
  }
}

export function isRefusal(error: unknown): error is Refusal {
  return error instanceof Error && error.name === "Refusal" && typeof (error as Refusal).code === "string";
}

export type OpenMemoryErrorCode = "config_error" | "invalid_note" | "bad_request";

/** A mistake in configuration, a note file or a request; never an access decision. */
export class OpenMemoryError extends Error {
  override readonly name = "OpenMemoryError";
  readonly code: OpenMemoryErrorCode;
  /** The fields at fault, each named by its path (for example `grants.notes.write:company`). */
  readonly fields: string[];

  constructor(code: OpenMemoryErrorCode, message: string, fields: string[] = []) {
    super(message);
    this.code = code;
    this.fields = fields;
  }
}
