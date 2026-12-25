import { z } from "zod";

const UNKNOWN_ERROR_MESSAGE = "Unknown error";

const ErrorWithCode = z.looseObject({ code: z.string() });
const ErrorWithSubErrors = z.looseObject({ errors: z.array(z.unknown()) });

function formatErrorInternal(cause: unknown, visited: Set<unknown>): string {
  const stringValue = z.string().safeParse(cause);

  if (stringValue.success) {
    return stringValue.data.trim().length > 0 ? stringValue.data : UNKNOWN_ERROR_MESSAGE;
  }

  if (cause === null || cause === undefined) {
    return UNKNOWN_ERROR_MESSAGE;
  }

  if (cause instanceof Error) {
    if (visited.has(cause)) {
      return cause.name?.trim() || "Error";
    }

    visited.add(cause);

    const name = cause.name?.trim() || "Error";
    const trimmedMessage = cause.message?.trim() ?? "";
    const subErrors = ErrorWithSubErrors.safeParse(cause);

    if (subErrors.success) {
      const subMessages: string[] = [];
      const seen = new Set<string>();

      for (const sub of subErrors.data.errors) {
        const formatted = formatErrorInternal(sub, visited).trim();

        if (!formatted || formatted === UNKNOWN_ERROR_MESSAGE || seen.has(formatted)) continue;
        seen.add(formatted);
        subMessages.push(formatted);
      }

      if (trimmedMessage.length > 0) {
        return subMessages.length > 0
          ? `${trimmedMessage} (${subMessages.join("; ")})`
          : cause.message;
      }

      if (subMessages.length > 0) {
        return `${name}: ${subMessages.join("; ")}`;
      }
    }

    if (trimmedMessage.length > 0) {
      return cause.message;
    }

    if (cause.cause !== undefined) {
      const causeText = formatErrorInternal(cause.cause, visited).trim();

      if (causeText.length > 0 && causeText !== UNKNOWN_ERROR_MESSAGE) {
        return `${name}: ${causeText}`;
      }
    }

    const code = ErrorWithCode.safeParse(cause).data?.code.trim();

    if (code) {
      return `${name}: ${code}`;
    }

    return name;
  }

  const text = String(cause);

  return text.trim().length > 0 ? text : UNKNOWN_ERROR_MESSAGE;
}

/**
 * Formats an unknown thrown value into a non-empty error message suitable for
 * request-log persistence. Handles Node.js `AggregateError` (whose `.message`
 * is commonly `""`), blank-message `Error` instances (checking `cause`, `code`,
 * then `name`), and blank strings/nullish values.
 */
export function formatErrorMessage(cause: unknown): string {
  return formatErrorInternal(cause, new Set());
}
