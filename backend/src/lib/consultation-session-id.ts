export interface ConsultationSessionIdentity {
  expertId: number;
  userId: number;
}

const CONSULTATION_SESSION_PATTERN = /^expert-([1-9]\d*)-user-([1-9]\d*)$/;

/**
 * Parse the only session-id format owned by the expert consultation domain.
 * Canonicalization rejects leading zeroes and values outside safe integers so
 * every endpoint agrees on one object identity.
 */
export function parseConsultationSessionId(value: string): ConsultationSessionIdentity | null {
  if (value.length > 120) return null;
  const match = CONSULTATION_SESSION_PATTERN.exec(value);
  if (!match) return null;
  const expertId = Number(match[1]);
  const userId = Number(match[2]);
  if (!Number.isSafeInteger(expertId) || !Number.isSafeInteger(userId)) return null;
  if (`expert-${expertId}-user-${userId}` !== value) return null;
  return { expertId, userId };
}

/** The prefix is a reserved namespace even when the rest of the value is malformed. */
export function isConsultationSessionNamespace(value: string): boolean {
  return value.startsWith("expert-");
}
