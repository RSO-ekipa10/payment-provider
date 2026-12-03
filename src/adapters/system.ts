import { randomBytes } from "node:crypto";
import type { Clock, IdGenerator } from "../usecases/ports.js";

export const systemClock: Clock = { now: () => new Date() };

/** The prefix and 18 random bytes as base64url: 24 characters without padding, 144 bits that nobody can guess. */
export const newId = (prefix: string): string => `${prefix}_${randomBytes(18).toString("base64url")}`;

export const randomIds: IdGenerator = {
  newSessionId: () => newId("cs"),
  newPayoutId: () => newId("po"),
  newEventId: () => newId("evt"),
};
